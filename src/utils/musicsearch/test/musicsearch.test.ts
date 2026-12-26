import test from 'ava'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.d.ts'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { getConfig } from '../../config.ts'
import type { AetheriumConfig } from '../../../types.ts'
import { enrichBandcampHits, mapLibraryHits, parseBandcampReleasePage, parseBandcampResults } from '../sources/bandcamp.ts'
import { amazonBlockReason, parseAmazonResults } from '../sources/amazon.ts'
import { enrichBeatportHits, parseBeatportFormats, parseBeatportResults } from '../sources/beatport.ts'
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
// Bandcamp
// ---------------------------------------------------------------------------

test('bandcamp: parses release links, dedupes and derives artist', (t) => {
    const hits = parseBandcampResults(fixtures('bandcamp-results.html'), 10)

    t.is(hits.length, 3)
    t.is(hits[0].title, 'Cross')
    t.is(hits[0].artist, 'Justice')
    t.is(hits[0].kind, 'album')
    t.is(hits[0].url, 'https://justice.bandcamp.com/album/cross')
    t.is(hits[1].title, 'Blue Jeans')
    t.is(hits[1].artist, 'Synapson')
    t.is(hits[2].title, 'd.A.N.C.E.')
    t.is(hits[2].kind, 'track')
    t.is(hits[2].url, 'https://justice.bandcamp.com/track/d.A.N.C.E.')
})

test('bandcamp: ignores nav, tags, homepages and non-release URLs', (t) => {
    const html = fixtures('bandcamp-results.html')
    const hits = parseBandcampResults(html, 10)
    t.true(hits.length > 0)
    for (const h of hits) {
        t.false(h.url.includes('bandcamp.com/discover'), 'no nav links')
        t.false(h.url.includes('bandcamp.com/tag/'), 'no tag links')
        t.false(h.url === 'https://justice.bandcamp.com/', 'no artist homepages')
        t.false(h.url.endsWith('/album'), 'no bare kind paths')
    }
})

test('bandcamp: respects maxResults', (t) => {
    const hits = parseBandcampResults(fixtures('bandcamp-results.html'), 2)
    t.is(hits.length, 2)
})

test('bandcamp: challenge page yields no hits', (t) => {
    const hits = parseBandcampResults(fixtures('bandcamp-challenge.html'), 10)
    t.is(hits.length, 0)
})

test('bandcamp: empty page yields no hits', (t) => {
    t.is(parseBandcampResults(fixtures('empty.html'), 10).length, 0)
})

test('bandcamp: maps bandcamp-fetch results (albums+tracks only, deduped)', (t) => {
    const hits = mapLibraryHits({
        items: [
            {
                type: 'album',
                name: 'Random Access Memories',
                url: 'https://daftpunk.bandcamp.com/album/random-access-memories',
                artist: 'Daft Punk',
            },
            { type: 'artist', name: 'Daft Punk', url: 'https://daftpunk.bandcamp.com' },
            { type: 'label', name: 'Columbia', url: 'https://columbia.bandcamp.com' },
            {
                type: 'track',
                name: 'Get Lucky',
                url: 'https://daftpunk.bandcamp.com/track/get-lucky',
                artist: 'Daft Punk',
                album: 'Random Access Memories',
            },
            // duplicate of the first album (e.g. repeated across pages)
            {
                type: 'album',
                name: 'Random Access Memories',
                url: 'https://daftpunk.bandcamp.com/album/random-access-memories',
                artist: 'Daft Punk',
            },
        ],
        totalPages: 1,
    }, 10)

    t.is(hits.length, 2)
    t.is(hits[0].title, 'Random Access Memories')
    t.is(hits[0].artist, 'Daft Punk')
    t.is(hits[0].kind, 'album')
    t.is(hits[0].url, 'https://daftpunk.bandcamp.com/album/random-access-memories')
    t.is(hits[1].title, 'Get Lucky')
    t.is(hits[1].kind, 'track')
})

test('bandcamp: library mapping respects maxResults and skips url-less items', (t) => {
    const hits = mapLibraryHits({
        items: [
            { type: 'album', name: 'A', url: 'https://a.bandcamp.com/album/a' },
            { type: 'album', name: 'B', url: 'https://b.bandcamp.com/album/b' },
            { type: 'track', name: 'NoUrl', url: '   ' },
        ],
        totalPages: 1,
    }, 1)

    t.is(hits.length, 1)
    t.is(hits[0].title, 'A')
})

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
// Beatport
// ---------------------------------------------------------------------------

test('beatport: parses __NEXT_DATA__ results with relative URLs and prices', (t) => {
    const hits = parseBeatportResults(fixtures('beatport-nextdata.html'), 10)

    t.is(hits.length, 3)
    t.is(hits[0].title, 'Random Access Memories')
    t.is(hits[0].artist, 'Daft Punk')
    t.is(hits[0].price, '$12.99')
    t.is(hits[0].kind, 'release')
    t.is(hits[0].url, 'https://www.beatport.com/release/daft-punk/random-access-memories/123456')
    t.is(hits[1].price, '$1.29')
    t.is(hits[1].kind, 'track')
    t.is(hits[2].price, undefined)
})

test('beatport: parses dehydrated-state results (releases, tracks, artists; reconstructed URLs)', (t) => {
    const hits = parseBeatportResults(fixtures('beatport-dehydrated.html'), 10)

    t.is(hits.length, 4)
    t.is(hits[0].title, 'Discovery')
    t.is(hits[0].artist, 'Daft Punk')
    t.is(hits[0].price, '$1.49')
    t.is(hits[0].kind, 'release')
    t.is(hits[0].url, 'https://www.beatport.com/release/discovery/1835582')
    t.is(hits[1].price, '$12.99')
    t.is(hits[1].url, 'https://www.beatport.com/release/discovery-20th-anniversary-edition/1100001')
    t.is(hits[2].title, 'One More Time')
    t.is(hits[2].kind, 'track')
    t.is(hits[2].price, '$1.29')
    t.is(hits[2].url, 'https://www.beatport.com/track/one-more-time/6014288')
    t.is(hits[3].title, 'Daft Punk')
    t.is(hits[3].kind, 'artist')
    t.is(hits[3].url, 'https://www.beatport.com/artist/daft-punk/3547')
})

test('beatport: empty dehydrated sections fall through to anchor harvest', (t) => {
    const html = `<html><body>
      <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"dehydratedState":{"queries":[{"state":{"data":{"releases":{"data":[]},"tracks":{"data":[]}}}}]}}}</script>
      <a href="/release/daft-punk/random-access-memories/999">Random Access Memories</a>
    </body></html>`
    const hits = parseBeatportResults(html, 10)

    t.is(hits.length, 1)
    t.is(hits[0].title, 'Random Access Memories')
    t.is(hits[0].kind, 'release')
})

test('beatport: falls back to anchor harvest without __NEXT_DATA__', (t) => {
    const hits = parseBeatportResults(fixtures('beatport-anchors.html'), 10)

    t.is(hits.length, 4)
    t.is(hits[0].title, 'Random Access Memories')
    t.is(hits[0].kind, 'release')
    t.is(hits[1].title, 'Get Lucky')
    t.is(hits[2].title, 'Daft Punk')
    t.is(hits[2].kind, 'artist')
    t.is(hits[2].artist, 'Daft Punk')
    t.true(hits[3].url.startsWith('https://www.beatport.com/en/release/'), 'locale-prefixed URL kept')
})

test('beatport: empty page yields no hits', (t) => {
    t.is(parseBeatportResults(fixtures('empty.html'), 10).length, 0)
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
        '',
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
