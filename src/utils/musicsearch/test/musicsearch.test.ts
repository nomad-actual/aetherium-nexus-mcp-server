import test from 'ava'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.d.ts'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { getConfig } from '../../config.ts'
import type { AetheriumConfig } from '../../../types.ts'
import { enrichBandcampHits, enrichBeatportHits, parseBandcampReleasePage, parseBeatportFormats } from '../enrich.ts'
import { amazonBlockReason, parseAmazonResults } from '../sources/amazon.ts'
import { mapSearXNGResults, searchSearXNG } from '../sources/searxng.ts'
import { getFallbackSources, getPrimarySources } from '../index.ts'
import { extractFormats, hasLossless, sortLosslessFirst } from '../formats.ts'
import { runMusicSearch, formatMusicSearch } from '../../../tools/musicsearch.ts'
import type { IMusicSource, MusicSourceOutcome } from '../types.ts'

const fixtures = (name: string): string =>
    readFileSync(fileURLToPath(new URL(`fixtures/${name}`, import.meta.url)), 'utf8')

// Only the music section matters for the orchestration tests.
function testConfig(overrides: { music?: Partial<AetheriumConfig['music']> } = {}): AetheriumConfig {
    const base = getConfig()
    return { ...base, music: { ...base.music, ...overrides.music } }
}

function stubSource(
    id: string,
    outcome: MusicSourceOutcome | (() => Promise<MusicSourceOutcome>),
): IMusicSource {
    return {
        id,
        name: id,
        search: async () => (typeof outcome === 'function' ? outcome() : outcome),
    }
}

const noSignal = new AbortController().signal

/** Extract the text payload of a tool result (formatMusicSearch only emits text). */
function textOf(r: CallToolResult): string {
    const c = r.content[0]
    if (c.type !== 'text') throw new Error('expected text content')
    return c.text
}

// ---------------------------------------------------------------------------
// Amazon
// ---------------------------------------------------------------------------

test('amazon: real bot-detection page is detected', (t) => {
    const reason = amazonBlockReason(200, fixtures('amazon-error.html'))
    t.truthy(reason)
    t.true(/bot-detection/i.test(reason!))
})

test('amazon: Akamai interstitial PoW challenge is detected (not a false empty)', (t) => {
    const reason = amazonBlockReason(200, fixtures('amazon-interstitial.html'))
    t.truthy(reason)
    t.true(/interstitial/i.test(reason ?? ''))
})

test('amazon: captcha page is detected', (t) => {
    const reason = amazonBlockReason(200, fixtures('amazon-captcha.html'))
    t.truthy(reason)
    t.true(/CAPTCHA/i.test(reason!))
})

test('amazon: 403/503 are detected', (t) => {
    t.truthy(amazonBlockReason(403, '<html>ok</html>'))
    t.truthy(amazonBlockReason(503, '<html>ok</html>'))
    t.is(amazonBlockReason(200, '<html>ok</html>'), null)
})

test('amazon: parses items with price, dedupes and skips linkless widgets', (t) => {
    const hits = parseAmazonResults(fixtures('amazon-results.html'), 'https://www.amazon.com', 10)

    t.is(hits.length, 3)
    t.is(hits[0].title, 'Random Access Memories')
    t.is(hits[0].artist, 'Daft Punk')
    t.is(hits[0].price, '$12.99')
    // Tracking params (ref=...) are stripped; the /dp/<ASIN> path is canonical.
    t.is(hits[0].url, 'https://www.amazon.com/dp/B000145704')
    t.is(hits[1].title, 'Homework')
    t.is(hits[1].artist, undefined)
    t.is(hits[2].title, 'Get Lucky (Single)')
    t.is(hits[2].price, '$1.29')
    // /dp/<ASIN>/ref=...?dib=... path-format links normalize the same way
    t.is(hits[2].url, 'https://www.amazon.com/dp/B000XYZ999')
})

test('amazon: respects maxResults', (t) => {
    const hits = parseAmazonResults(fixtures('amazon-results.html'), 'https://www.amazon.com', 1)
    t.is(hits.length, 1)
})

test('amazon: empty page yields no hits', (t) => {
    t.is(parseAmazonResults(fixtures('empty.html'), 'https://www.amazon.com', 10).length, 0)
})

// ---------------------------------------------------------------------------
// Orchestration (stubbed sources, no network)
// ---------------------------------------------------------------------------

test('runMusicSearch: fallback not run when a primary finds results', async (t) => {
    let fallbackCalled = false
    const result = await runMusicSearch(
        'daft punk',
        testConfig(),
        noSignal,
        {
            primary: [
                stubSource('bandcamp', { source: 'bandcamp', status: 'found', hits: [{ title: 'X', url: 'u' }] }),
                stubSource('amazon', { source: 'amazon', status: 'empty' }),
            ],
            fallback: [stubSource('discogs', () => {
                fallbackCalled = true
                return Promise.resolve({ source: 'discogs', status: 'empty' })
            })],
        },
    )

    t.false(fallbackCalled)
    t.false(result.fallbackRan)
    t.is(result.fallback.length, 0)
    t.is(result.primary.length, 2)
})

test('runMusicSearch: fallback runs when all primaries are empty', async (t) => {
    const result = await runMusicSearch(
        'obscure release',
        testConfig(),
        noSignal,
        {
            primary: [
                stubSource('bandcamp', { source: 'bandcamp', status: 'empty' }),
                stubSource('amazon', { source: 'amazon', status: 'unavailable', reason: 'blocked' }),
            ],
            fallback: [
                stubSource('discogs', {
                    source: 'discogs',
                    status: 'found',
                    hits: [{ title: 'Obscure Release (Vinyl)', url: 'https://www.discogs.com/1' }],
                }),
            ],
        },
    )

    t.true(result.fallbackRan)
    t.is(result.fallback.length, 1)
    if (result.fallback[0].status === 'found') {
        t.is(result.fallback[0].hits[0].title, 'Obscure Release (Vinyl)')
    } else {
        t.fail('expected discogs to be found')
    }
})

test('runMusicSearch: unavailable primaries still trigger the fallback pass', async (t) => {
    let fallbackCalled = false
    const result = await runMusicSearch(
        'x',
        testConfig(),
        noSignal,
        {
            primary: [stubSource('amazon', { source: 'amazon', status: 'unavailable', reason: 'blocked' })],
            fallback: [stubSource('discogs', () => {
                fallbackCalled = true
                return Promise.resolve({ source: 'discogs', status: 'empty' })
            })],
        },
    )

    t.true(fallbackCalled)
    t.true(result.fallbackRan)
})

test('runMusicSearch: throwing source becomes unavailable, others still run', async (t) => {
    const result = await runMusicSearch(
        'x',
        testConfig(),
        noSignal,
        {
            primary: [
                {
                    id: 'broken',
                    name: 'Broken',
                    search: async () => {
                        throw new Error('kaboom')
                    },
                },
                stubSource('bandcamp', { source: 'bandcamp', status: 'empty' }),
            ],
            fallback: [],
        },
    )

    const broken = result.primary.find((o) => o.source === 'broken')
    t.truthy(broken)
    if (broken && broken.status !== 'unavailable') t.fail('expected unavailable')
    t.is(result.primary.length, 2)
})

test('runMusicSearch: hanging source is aborted by the per-source timeout', async (t) => {
    const result = await runMusicSearch(
        'x',
        testConfig({ music: { timeout: 200 } }),
        noSignal,
        {
            primary: [
                {
                    id: 'slow',
                    name: 'Slow',
                    search: async () => new Promise<MusicSourceOutcome>(() => { /* never settles */ }),
                },
            ],
            fallback: [],
        },
    )

    const slow = result.primary[0]
    t.is(slow.source, 'slow')
    t.is(slow.status, 'unavailable')
})

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

test('formatMusicSearch: mixed found/empty/unavailable output', (t) => {
    const out = formatMusicSearch(
        'daft punk',
        {
            primary: [
                { source: 'bandcamp', status: 'found', hits: [{ title: 'RAM', artist: 'Daft Punk', url: 'https://x' }] },
                { source: 'amazon', status: 'unavailable', reason: 'bot-detection' },
                { source: 'beatport', status: 'empty' },
            ],
            fallback: [],
            fallbackRan: false,
        },
        new Map([['bandcamp', 'Bandcamp'], ['amazon', 'Amazon Music'], ['beatport', 'Beatport']]),
    )

    const text = textOf(out)
    t.false(out.isError ?? false)
    t.true(text.includes('Music search: "daft punk"'))
    t.true(text.includes('Found 1 result(s) on 1 of 3 source(s): Bandcamp'))
    t.true(text.includes('## Bandcamp (1)'))
    t.true(text.includes('RAM — Daft Punk'))
    t.true(text.includes('Amazon Music: unavailable'))
    t.true(text.includes('Beatport: no results'))
})

test('formatMusicSearch: nothing found mentions fallbacks are unconfigured', (t) => {
    const out = formatMusicSearch(
        'nobody',
        {
            primary: [
                { source: 'bandcamp', status: 'empty' },
                { source: 'amazon', status: 'empty' },
            ],
            fallback: [],
            fallbackRan: false,
        },
        new Map([['bandcamp', 'Bandcamp'], ['amazon', 'Amazon Music']]),
    )

    const text = textOf(out)
    t.false(out.isError ?? false)
    t.true(text.includes('No results found on any source'))
    t.true(text.includes('No fallback sources are configured yet'))
})

test('formatMusicSearch: fallback ran and found something', (t) => {
    const out = formatMusicSearch(
        'nobody',
        {
            primary: [{ source: 'bandcamp', status: 'empty' }],
            fallback: [
                { source: 'discogs', status: 'found', hits: [{ title: 'Rare', url: 'https://d/1' }] },
            ],
            fallbackRan: true,
        },
        new Map([['bandcamp', 'Bandcamp'], ['discogs', 'Discogs']]),
    )

    const text = textOf(out)
    t.false(out.isError ?? false)
    t.true(text.includes('Found 1 result(s) on 1 of 2 source(s): Discogs'))
    t.true(text.includes('## Discogs (1)'))
})

// ---------------------------------------------------------------------------
// Format confirmation
// ---------------------------------------------------------------------------

test('formats: extractFormats recognises known formats in display order', (t) => {
    t.deepEqual(extractFormats('Download: MP3 320, FLAC and WAV'), ['FLAC', 'WAV', 'MP3'])
    t.deepEqual(extractFormats('no audio formats here'), [])
    t.false(hasLossless({ title: 'x', url: 'u', formats: ['MP3'] }))
    t.true(hasLossless({ title: 'x', url: 'u', formats: ['MP3', 'FLAC'] }))
    t.deepEqual(
        sortLosslessFirst([
            { title: 'mp3', url: '1', formats: ['MP3'] },
            { title: 'flac', url: '2', formats: ['FLAC'] },
        ]).map((h) => h.title),
        ['flac', 'mp3'],
    )
})

test('bandcamp: release page confirms formats and price from the buy panel', (t) => {
    t.deepEqual(parseBandcampReleasePage(fixtures('bandcamp-release.html')), {
        formats: ['FLAC', 'ALAC', 'WAV', 'MP3', 'OGG'],
        price: '$10.00',
    })
})

test('bandcamp: release page confirms currency-code prices', (t) => {
    t.deepEqual(
        parseBandcampReleasePage('<div class="buypanel">Download available in 16-bit/44.1kHz. Buy Digital Track 12 SEK or more</div>'),
        { price: '12 SEK' },
    )
})

test('bandcamp: release page without download info stays unconfirmed', (t) => {
    t.deepEqual(parseBandcampReleasePage(fixtures('empty.html')), {})
})

test('bandcamp: enrichment attaches confirmed formats, failures leave hits untouched', async (t) => {
    const hits = await enrichBandcampHits(
        [
            { title: 'RAM', url: 'https://daftpunk.bandcamp.com/album/random-access-memories' },
            { title: 'Broken', url: 'https://x.bandcamp.com/album/broken' },
        ],
        testConfig(),
        noSignal,
        async (url) => {
            if (url.includes('broken')) throw new Error('boom')
            return fixtures('bandcamp-release.html')
        },
    )
    t.deepEqual(hits[0].formats, ['FLAC', 'ALAC', 'WAV', 'MP3', 'OGG'])
    t.is(hits[0].price, '$10.00')
    t.is(hits[1].formats, undefined)
})

test('beatport: release page confirms formats from __NEXT_DATA__', (t) => {
    t.deepEqual(parseBeatportFormats(fixtures('beatport-release.html')), ['WAV', 'AIFF', 'MP3'])
    t.is(parseBeatportFormats(fixtures('empty.html')), undefined)
})

test('beatport: enrichment attaches confirmed formats', async (t) => {
    const hits = await enrichBeatportHits(
        [{ title: 'Some Release', url: 'https://www.beatport.com/release/some-release/123456' }],
        testConfig(),
        noSignal,
        async () => fixtures('beatport-release.html'),
    )
    t.deepEqual(hits[0].formats, ['WAV', 'AIFF', 'MP3'])
})

test('amazon: digital-music hits are MP3 only', (t) => {
    const hits = parseAmazonResults(fixtures('amazon-results.html'), 'https://www.amazon.com', 10)
    t.true(hits.length > 0)
    t.true(hits.every((h) => h.formats?.join(',') === 'MP3'))
})

test('formatMusicSearch: shows formats, lossless first, unconfirmed marked', (t) => {
    const out = formatMusicSearch(
        'x',
        {
            primary: [
                {
                    source: 'bandcamp', status: 'found', hits: [
                        { title: 'Lossy', url: 'https://b/1', formats: ['MP3'] },
                        { title: 'Lossless', url: 'https://b/2', formats: ['FLAC', 'MP3'] },
                        { title: 'Unknown', url: 'https://b/3' },
                    ],
                },
            ],
            fallback: [],
            fallbackRan: false,
        },
        new Map([['bandcamp', 'Bandcamp']]),
    )
    const text = textOf(out)
    t.true(text.indexOf('Lossless') < text.indexOf('Lossy'), 'lossless hit listed first')
    t.true(text.includes('Lossless [FLAC, MP3]'))
    t.true(text.includes('Unknown [format not confirmed]'))
})

// ---------------------------------------------------------------------------
// SearXNG fallback
// ---------------------------------------------------------------------------

const searxngFixtureResults = [
    { url: 'https://dramab.bandcamp.com/track/shaolin-style-prod-flipmode', title: 'Shaolin Style (Prod. FlipMode) | Drama B' },
    { url: 'https://www.beatport.com/track/heavenbound/31249685', title: 'Tritonal, RYVM - Heavenbound' },
    { url: 'https://www.beatport.com/release/heavenbound/7440353', title: 'Heavenbound [Enhanced Recordings]' },
    { url: 'https://www.amazon.com/dp/B000145704', title: 'Random Access Memories' },
    // Non-purchasable / non-store results must be dropped:
    { url: 'https://www.beatport.com/artist/tritonal/75268', title: 'Tritonal on Beatport' },
    { url: 'https://www.beatport.com/search?q=tritonal', title: 'tritonal - Beatport' },
    { url: 'https://dramab.bandcamp.com/', title: 'Drama B' },
    { url: 'https://www.youtube.com/watch?v=x', title: 'Video' },
    { url: 'https://dramab.bandcamp.com/track/shaolin-style-prod-flipmode?from=search', title: 'Duplicate' },
    { url: 'not a url', title: 'Broken' },
    { title: 'No URL' },
]

test('searxng: maps only store release/track/product URLs, dedupes, derives kind', (t) => {
    const hits = mapSearXNGResults(searxngFixtureResults, 10)
    t.is(hits.length, 4)
    t.is(hits[0].title, 'Shaolin Style (Prod. FlipMode) | Drama B')
    t.is(hits[0].artist, 'Dramab')
    t.is(hits[0].kind, 'track')
    t.is(hits[1].kind, 'track')
    t.is(hits[2].kind, 'release')
    t.deepEqual(hits[3].formats, ['MP3'])
})

test('registry: SearXNG is the first primary source, no fallbacks configured', (t) => {
    t.deepEqual(getPrimarySources().map((s) => s.id), ['searxng', 'amazon'])
    t.deepEqual(getFallbackSources(), [])
})

test('searxng: accepts Amazon locale hosts', (t) => {
    const hits = mapSearXNGResults([
        { url: 'https://www.amazon.co.uk/dp/B000145704', title: 'RAM' },
        { url: 'https://www.amazon.com/dp/short', title: 'Bad ASIN' },
    ], 10)
    t.is(hits.length, 1)
    t.deepEqual(hits[0].formats, ['MP3'])
})

test('searxng: respects maxResults', (t) => {
    t.is(mapSearXNGResults(searxngFixtureResults, 2).length, 2)
})

const searxngConfig = (): AetheriumConfig => ({
    ...testConfig(),
    search: { ...testConfig().search, host: 'https://search.example.invalid' },
})

test('searxng: unconfigured host is unavailable, not empty', async (t) => {
    const cfg = { ...searxngConfig(), search: { ...searxngConfig().search, host: '' } }
    const out = await searchSearXNG('x', cfg, noSignal)
    t.is(out.status, 'unavailable')
})

test('searxng: fetch failure is unavailable, zero results is empty', async (t) => {
    const cfg = searxngConfig()
    const failed = await searchSearXNG('x', cfg, noSignal, async () => { throw new Error('boom') })
    t.is(failed.status, 'unavailable')
    const empty = await searchSearXNG('x', cfg, noSignal, async () => ({ results: [] }))
    t.is(empty.status, 'empty')
    const noArray = await searchSearXNG('x', cfg, noSignal, async () => ({}))
    t.is(noArray.status, 'unavailable')
})

test('searxng: search sends only q and format (no engines/categories)', async (t) => {
    let seenUrl = ''
    const out = await searchSearXNG('tritonal', searxngConfig(), noSignal, async (url) => {
        seenUrl = url
        return { results: [] }
    })
    t.is(out.status, 'empty')
    const params = new URL(seenUrl).searchParams
    t.is(params.get('q'), 'tritonal')
    t.is(params.get('format'), 'json')
    t.false(params.has('engines'))
    t.false(params.has('categories'))
})

test('formatMusicSearch: all sources unavailable is an error', (t) => {
    const out = formatMusicSearch(
        'x',
        {
            primary: [
                { source: 'bandcamp', status: 'unavailable', reason: 'challenge' },
                { source: 'amazon', status: 'unavailable', reason: 'blocked' },
            ],
            fallback: [],
            fallbackRan: false,
        },
        new Map([['bandcamp', 'Bandcamp'], ['amazon', 'Amazon Music']]),
    )

    t.true(out.isError ?? false)
    t.true(textOf(out).includes('unavailable'))
})
