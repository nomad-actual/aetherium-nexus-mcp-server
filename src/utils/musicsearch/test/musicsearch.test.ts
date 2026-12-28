import test from 'ava'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.d.ts'
import { getConfig } from '../../config.ts'
import type { AetheriumConfig } from '../../../types.ts'
import { enrichBandcampHits, enrichBeatportHits, parseBandcampReleasePage, parseBeatportFormats } from '../../musicsearch.ts'
import { amazonBlockReason, parseAmazonResults } from '../../musicsearch.ts'
import { mapSearXNGResults, searchSearXNG } from '../../musicsearch.ts'
import { getFallbackSources, getPrimarySources } from '../../musicsearch.ts'
import { extractFormats, hasLossless, sortLosslessFirst } from '../../musicsearch.ts'
import { runMusicSearch, formatMusicSearch } from '../../../tools/musicsearch.ts'
import type { IMusicSource, MusicSourceOutcome } from '../../musicsearch.ts'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { fetchHtmlViaCrw } from '../../musicsearch.ts'
import { crwConfigured } from '../../webscraper/crwClient.ts'
import { crwNote, fetchSearchPage, looksBlocked } from '../../musicsearch.ts'
import { cleanMediaTitle, detectMediaUrl, resolveMediaQuery } from '../../musicsearch.ts'


// Only the music section matters for the orchestration tests.
function testConfig(overrides: { music?: Partial<AetheriumConfig['music']> } = {}): AetheriumConfig {
    const base = getConfig()
    return { ...base, music: { ...base.music, ...overrides.music } }
}

const AMAZON_RESULTS_HTML = '<!DOCTYPE html>\n<html>\n<head><title>amazon.com : daft punk : digital music</title></head>\n<body>\n  <div class="s-main-slot s-result-list">\n    <div data-asin="B000145704" class="s-result-item">\n      <a class="a-link-normal" href="/dp/B000145704?ref=sr_1_1">\n        <img alt="Random Access Memories (Daft Punk)">\n      </a>\n      <h2><a class="a-link-normal" href="/dp/B000145704?ref=sr_1_1"><span>Random Access Memories</span></a></h2>\n      <div class="a-row a-size-base a-color-secondary"><span>by</span> <span>Daft Punk</span></div>\n      <span class="a-price"><span class="a-offscreen">$12.99</span></span>\n    </div>\n    <div data-asin="B00000W5J0" class="s-result-item">\n      <h2><a class="a-link-normal" href="/dp/B00000W5J0?ref=sr_1_2"><span>Homework</span></a></h2>\n      <span class="a-price"><span class="a-offscreen">$9.99</span></span>\n    </div>\n    <!-- duplicate asin block (same product path, different ref param), must be deduped -->\n    <div data-asin="B00000W5J0" class="s-result-item">\n      <h2><a class="a-link-normal" href="/dp/B00000W5J0?ref=sr_1_2_dupe"><span>Homework</span></a></h2>\n    </div>\n    <div data-asin="B000XYZ999" class="s-result-item">\n      <!-- newer link format: ref/dib tracking in the path -->\n      <h2><a class="a-link-normal" href="/dp/B000XYZ999/ref=sr_1_3?dib=abc123"><span>Get Lucky (Single)</span></a></h2>\n      <span class="a-price aokn-aocx"><span class="a-offscreen">$1.29</span></span>\n    </div>\n    <!-- noise: widget with data-asin but no product link -->\n    <div data-asin="B0NOISE111"><span>no product link here</span></div>\n  </div>\n</body>\n</html>\n'
const BANDCAMP_RELEASE_HTML = '<!DOCTYPE html>\n<html>\n<head><title>Random Access Memories, by Daft Punk</title></head>\n<body>\n  <div id="buyPanel">\n    <div class="padded">\n      <div class="title">Digital Album</div>\n      <div class="price">$10.00</div>\n      <div id="download_options">\n        <span>Download in:</span>\n        <ul>\n          <li>MP3 320</li>\n          <li>FLAC</li>\n          <li>ALAC</li>\n          <li>WAV</li>\n          <li>OGG Vorbis</li>\n        </ul>\n      </div>\n    </div>\n  </div>\n  <div class="bio">A description mentioning MP3 in prose should not count alone.</div>\n</body>\n</html>\n'
const BEATPORT_RELEASE_HTML = '<!DOCTYPE html>\n<html>\n<head><title>Release - Beatport</title></head>\n<body>\n  <script id="__NEXT_DATA__" type="application/json">\n  {\n    "props": {\n      "pageProps": {\n        "release": {\n          "id": 123456,\n          "name": "Some Release",\n          "downloadFormats": [\n            { "id": 1, "name": "WAV" },\n            { "id": 2, "name": "AIFF" },\n            { "id": 3, "name": "MP3" }\n          ]\n        }\n      }\n    }\n  }\n  </script>\n</body>\n</html>\n'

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
    const reason = amazonBlockReason(200, '<title>Sorry! Something went wrong!</title>')
    t.truthy(reason)
    t.true(/bot-detection/i.test(reason!))
})

test('amazon: Akamai interstitial PoW challenge is detected (not a false empty)', (t) => {
    const reason = amazonBlockReason(200, '<script>triggerInterstitialChallenge()</script>')
    t.truthy(reason)
    t.true(/interstitial/i.test(reason ?? ''))
})

test('amazon: captcha page is detected', (t) => {
    const reason = amazonBlockReason(200, '<title>Captcha</title><p>contact api-services-support@amazon.com</p>')
    t.truthy(reason)
    t.true(/CAPTCHA/i.test(reason!))
})

test('amazon: 403/503 are detected', (t) => {
    t.truthy(amazonBlockReason(403, '<html>ok</html>'))
    t.truthy(amazonBlockReason(503, '<html>ok</html>'))
    t.is(amazonBlockReason(200, '<html>ok</html>'), null)
})

test('amazon: parses items with price, dedupes and skips linkless widgets', (t) => {
    const hits = parseAmazonResults(AMAZON_RESULTS_HTML, 'https://www.amazon.com', 10)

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
    const hits = parseAmazonResults(AMAZON_RESULTS_HTML, 'https://www.amazon.com', 1)
    t.is(hits.length, 1)
})

test('amazon: empty page yields no hits', (t) => {
    t.is(parseAmazonResults('<html><body></body></html>', 'https://www.amazon.com', 10).length, 0)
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
    t.deepEqual(parseBandcampReleasePage(BANDCAMP_RELEASE_HTML), {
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
    t.deepEqual(parseBandcampReleasePage('<html><body></body></html>'), {})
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
            return BANDCAMP_RELEASE_HTML
        },
    )
    t.deepEqual(hits[0].formats, ['FLAC', 'ALAC', 'WAV', 'MP3', 'OGG'])
    t.is(hits[0].price, '$10.00')
    t.is(hits[1].formats, undefined)
})

test('beatport: release page confirms formats from __NEXT_DATA__', (t) => {
    t.deepEqual(parseBeatportFormats(BEATPORT_RELEASE_HTML), ['WAV', 'AIFF', 'MP3'])
    t.is(parseBeatportFormats('<html><body></body></html>'), undefined)
})

test('beatport: enrichment attaches confirmed formats', async (t) => {
    const hits = await enrichBeatportHits(
        [{ title: 'Some Release', url: 'https://www.beatport.com/release/some-release/123456' }],
        testConfig(),
        noSignal,
        async () => BEATPORT_RELEASE_HTML,
    )
    t.deepEqual(hits[0].formats, ['WAV', 'AIFF', 'MP3'])
})

test('amazon: digital-music hits are MP3 only', (t) => {
    const hits = parseAmazonResults(AMAZON_RESULTS_HTML, 'https://www.amazon.com', 10)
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
    { url: 'https://dramab.bandcamp.com/track/shaolin-style-prod-flipmode', title: 'Shaolin Style (Prod. FlipMode) | Drama B', content: '' },
    { url: 'https://www.beatport.com/track/heavenbound/31249685', title: 'Tritonal, RYVM - Heavenbound', content: '' },
    { url: 'https://www.beatport.com/release/heavenbound/7440353', title: 'Heavenbound [Enhanced Recordings]', content: '' },
    { url: 'https://www.amazon.com/dp/B000145704', title: 'Random Access Memories', content: '' },
    // Non-purchasable / non-store results must be dropped:
    { url: 'https://www.beatport.com/artist/tritonal/75268', title: 'Tritonal on Beatport', content: '' },
    { url: 'https://www.beatport.com/search?q=tritonal', title: 'tritonal - Beatport', content: '' },
    { url: 'https://dramab.bandcamp.com/', title: 'Drama B', content: '' },
    { url: 'https://www.youtube.com/watch?v=x', title: 'Video', content: '' },
    { url: 'https://dramab.bandcamp.com/track/shaolin-style-prod-flipmode?from=search', title: 'Duplicate', content: '' },
    { url: 'not a url', title: 'Broken', content: '' },
    { url: '', title: 'No URL', content: '' },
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
        { url: 'https://www.amazon.co.uk/dp/B000145704', title: 'RAM', content: '' },
        { url: 'https://www.amazon.com/dp/short', title: 'Bad ASIN', content: '' },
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
    const empty = await searchSearXNG('x', cfg, noSignal, async () => ({ query: 'x', results: [] }))
    t.is(empty.status, 'empty')
    const noArray = await searchSearXNG('x', cfg, noSignal, async () => ({ query: 'x' }) as never)
    t.is(noArray.status, 'unavailable')
})

test('searxng: search passes the query through to the shared SearXNG fetch', async (t) => {
    let seenQuery = ''
    const out = await searchSearXNG('tritonal', searxngConfig(), noSignal, async (query) => {
        seenQuery = query
        return { query, results: [] }
    })
    t.is(out.status, 'empty')
    t.is(seenQuery, 'tritonal')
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





const REAL_HTML = '<html><div data-asin="B000145704">real results</div></html>'
const CHALLENGE_HTML = '<html><title>Just a moment...</title></html>'
const CREW_HTML = '<html><div data-asin="B000145704">rendered results</div></html>'

function crwConfig(
    overrides: {
        scraper?: { crw?: Partial<AetheriumConfig['scraper']['crw']> }
        music?: Partial<AetheriumConfig['music']>
    } = {},
): AetheriumConfig {
    const base = getConfig()
    return {
        ...base,
        scraper: {
            ...base.scraper,
            crw: { ...base.scraper.crw, ...(overrides.scraper?.crw ?? {}) },
        },
        music: { ...base.music, ...(overrides.music ?? {}) },
    }
}

// ---------------------------------------------------------------------------
// looksBlocked
// ---------------------------------------------------------------------------

test('looksBlocked: 403/503 are blocked regardless of body', (t) => {
    t.true(looksBlocked(403, '<html>anything</html>'))
    t.true(looksBlocked(503, '<html>anything</html>'))
    t.false(looksBlocked(200, '<html>anything</html>'))
    t.false(looksBlocked(404, '<html>not found</html>'))
})

test('looksBlocked: challenge markers are detected', (t) => {
    t.true(looksBlocked(200, '<html>Just a moment...</html>'))
    t.true(looksBlocked(200, '<html>Client Challenge</html>'))
    t.true(looksBlocked(200, '<html>var _fs-ch-1T1wmsGaOgGaSxcX</html>'))
    t.true(looksBlocked(200, '<html>Attention Required</html>'))
    t.true(looksBlocked(200, '<html>cf-browser-verification</html>'))
    t.true(looksBlocked(200, '<html>Sorry! Something went wrong!</html>'))
    t.true(looksBlocked(200, '<html><meta http-equiv="refresh" content="5; URL=/s?bm-verify=AAQ"></html>'))
    t.true(looksBlocked(200, '<html><script>triggerInterstitialChallenge()</script></html>'))
})

test('looksBlocked: a real results page is not blocked', (t) => {
    t.false(looksBlocked(200, REAL_HTML))
    t.false(looksBlocked(200, '<html><li class="searchresult">Cross by Justice</li></html>'))
})

// ---------------------------------------------------------------------------
// fetchSearchPage (injected fetchers, no network)
// ---------------------------------------------------------------------------

test('fetchSearchPage: real page returns via direct, crw not called', async (t) => {
    let crwCalled = false
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        crwConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: REAL_HTML }),
            crw: async () => {
                crwCalled = true
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.false(crwCalled)
    t.is(out.via, 'direct')
    t.is(out.html, REAL_HTML)
    t.is(out.crwError, undefined)
})

test('fetchSearchPage: empty results page is NOT escalated to crw', async (t) => {
    let crwCalled = false
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        crwConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: '<html><body>no results</body></html>' }),
            crw: async () => {
                crwCalled = true
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.false(crwCalled, 'a genuine empty page must not spend a CRW call')
    t.is(out.via, 'direct')
})

test('fetchSearchPage: challenge page escalates to crw', async (t) => {
    const out = await fetchSearchPage(
        'https://www.beatport.com/search',
        crwConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crw: async () => ({ status: 200, html: CREW_HTML }),
        },
    )
    t.is(out.via, 'crw')
    t.is(out.html, CREW_HTML)
    t.is(out.crwError, undefined)
})

test('fetchSearchPage: unconfigured crw keeps the challenge for source detection', async (t) => {
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        crwConfig({ scraper: { crw: { host: '' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crw: async () => {
                t.fail('crw must not be called when unconfigured')
                return { status: 200, html: CREW_HTML }
            },
        },
    )
    t.is(out.via, 'direct')
    t.is(out.html, CHALLENGE_HTML)
    t.is(out.crwError, undefined)
})

test('fetchSearchPage: crw failure keeps the direct result and records the error', async (t) => {
    const out = await fetchSearchPage(
        'https://bandcamp.com/search',
        crwConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => ({ status: 200, html: CHALLENGE_HTML }),
            crw: async () => {
                throw new Error('boom')
            },
        },
    )
    t.is(out.via, 'direct')
    t.is(out.html, CHALLENGE_HTML)
    t.is(out.crwError, 'boom')
})

test('fetchSearchPage: direct network failure escalates to crw', async (t) => {
    const out = await fetchSearchPage(
        'https://www.amazon.com/s',
        crwConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
        noSignal,
        {
            direct: async () => {
                throw new Error('connect ECONNREFUSED')
            },
            crw: async () => ({ status: 200, html: CREW_HTML }),
        },
    )
    t.is(out.via, 'crw')
    t.is(out.html, CREW_HTML)
})

test('fetchSearchPage: both paths failing throws a combined reason', async (t) => {
    await t.throwsAsync(
        fetchSearchPage(
            'https://www.amazon.com/s',
            crwConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } }),
            noSignal,
            {
                direct: async () => {
                    throw new Error('connect ECONNREFUSED')
                },
                crw: async () => {
                    throw new Error('boom')
                },
            },
        ),
        { message: /connect ECONNREFUSED.*boom/s },
    )
})

test('fetchSearchPage: direct failure without crw configured rethrows the direct error', async (t) => {
    await t.throwsAsync(
        fetchSearchPage(
            'https://www.amazon.com/s',
            crwConfig({ scraper: { crw: { host: '' } } }),
            noSignal,
            {
                direct: async () => {
                    throw new Error('connect ECONNREFUSED')
                },
                crw: async () => {
                    t.fail('crw must not be called when unconfigured')
                    return { status: 200, html: CREW_HTML }
                },
            },
        ),
        { message: /connect ECONNREFUSED/ },
    )
})

test('crwNote: empty without a failure, suffixed with one', (t) => {
    t.is(crwNote(undefined), '')
    t.is(crwNote('boom'), ' The CRW fallback was also attempted and failed: boom.')
})

// ---------------------------------------------------------------------------
// fetchHtmlViaCrw (local mock CRW server)
// ---------------------------------------------------------------------------

type CrwRequest = { path: string; auth: string | null; body: Record<string, unknown> }

function startCrwMock(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: CrwRequest[]; close: () => Promise<void> }> {
    const requests: CrwRequest[] = []
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (c) => chunks.push(c))
            req.on('end', () => {
                requests.push({
                    path: req.url ?? '',
                    auth: (req.headers.authorization as string | undefined) ?? null,
                    body: JSON.parse(Buffer.concat(chunks).toString() || '{}'),
                })
                handler(req, res)
            })
        })
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as AddressInfo
            resolve({
                url: `http://127.0.0.1:${address.port}`,
                requests,
                close: () => new Promise<void>((r) => server.close(() => r())),
            })
        })
    })
}

test('fetchHtmlViaCrw: requests rawHtml and returns the rendered document', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(
            JSON.stringify({
                success: true,
                data: {
                    rawHtml: CREW_HTML,
                    metadata: { title: 'Search', statusCode: 200 },
                },
            }),
        )
    })
    t.teardown(mock.close)

    const config = crwConfig({ scraper: { crw: { host: mock.url, apiKey: 'test-key' } } })
    const out = await fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal)

    t.is(out.status, 200)
    t.is(out.html, CREW_HTML)

    t.is(mock.requests.length, 1)
    t.is(mock.requests[0].path, '/v1/scrape')
    t.is(mock.requests[0].auth, 'Bearer test-key')
    t.deepEqual(mock.requests[0].body.formats, ['rawHtml', 'html'])
    t.is(mock.requests[0].body.onlyMainContent, false)
    t.is(mock.requests[0].body.url, 'https://www.amazon.com/s?k=test')
    t.true(typeof mock.requests[0].body.deadlineMs === 'number')
})

test('fetchHtmlViaCrw: falls back to the html format when rawHtml is absent', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.end(
            JSON.stringify({
                success: true,
                data: { html: CREW_HTML, metadata: { statusCode: 200 } },
            }),
        )
    })
    t.teardown(mock.close)

    const config = crwConfig({ scraper: { crw: { host: mock.url } } })
    const out = await fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal)
    t.is(out.html, CREW_HTML)
})

test('fetchHtmlViaCrw: CRW error response throws with the reason', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.end(JSON.stringify({ success: false, error: 'scrape timeout', error_code: 'TIMEOUT' }))
    })
    t.teardown(mock.close)

    const config = crwConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /scrape timeout \(TIMEOUT\)/ },
    )
})

test('fetchHtmlViaCrw: HTTP error throws with the status and error body', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.statusCode = 500
        res.end(JSON.stringify({ error: 'internal error' }))
    })
    t.teardown(mock.close)

    const config = crwConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /CRW returned internal error/ },
    )
})

test('fetchHtmlViaCrw: empty payload throws', async (t) => {
    const mock = await startCrwMock((_req, res) => {
        res.end(JSON.stringify({ success: true, data: { markdown: '# nothing', metadata: {} } }))
    })
    t.teardown(mock.close)

    const config = crwConfig({ scraper: { crw: { host: mock.url } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /no HTML/ },
    )
})

test('fetchHtmlViaCrw: unconfigured throws', async (t) => {
    const config = crwConfig({ scraper: { crw: { host: '' } } })
    await t.throwsAsync(
        fetchHtmlViaCrw('https://www.amazon.com/s?k=test', config, noSignal),
        { message: /not configured/ },
    )
})

test('crwConfigured: reflects the host setting', (t) => {
    t.true(crwConfigured(crwConfig({ scraper: { crw: { host: 'http://127.0.0.1:1' } } })))
    t.false(crwConfigured(crwConfig({ scraper: { crw: { host: '' } } })))
})




const config = getConfig()

test('detectMediaUrl: YouTube watch/shorts and youtu.be', (t) => {
    t.deepEqual(detectMediaUrl('https://www.youtube.com/watch?v=abc'), { kind: 'youtube', url: 'https://www.youtube.com/watch?v=abc' })
    t.is(detectMediaUrl('https://youtu.be/abc123')?.kind, 'youtube')
    t.is(detectMediaUrl('https://www.youtube.com/shorts/abc123')?.kind, 'youtube')
    t.is(detectMediaUrl('https://www.youtube.com/feed/subscriptions'), null)
})

test('detectMediaUrl: Spotify track/album, other URLs and free text rejected', (t) => {
    t.is(detectMediaUrl('https://open.spotify.com/track/abc?si=1')?.kind, 'spotify')
    t.is(detectMediaUrl('https://open.spotify.com/artist/abc'), null)
    t.is(detectMediaUrl('https://example.com/track/abc'), null)
    t.is(detectMediaUrl('daft punk random access memories'), null)
})

test('cleanMediaTitle: strips upload noise', (t) => {
    t.is(cleanMediaTitle('Daft Punk - Get Lucky (Official Music Video)'), 'Daft Punk - Get Lucky')
    t.is(cleanMediaTitle('Song [Lyrics]'), 'Song')
    t.is(cleanMediaTitle('Song (HD)'), 'Song')
    t.is(cleanMediaTitle('Artist - Song (Remix)'), 'Artist - Song (Remix)')
})

test('resolveMediaQuery: plain text passes through', async (t) => {
    t.is(await resolveMediaQuery('daft punk', config, noSignal), 'daft punk')
})

test('resolveMediaQuery: YouTube oEmbed title with separator is used as-is', async (t) => {
    const resolved = await resolveMediaQuery('https://www.youtube.com/watch?v=abc', config, noSignal, {
        fetchJson: async () => ({ title: 'Daft Punk - Get Lucky (Official Music Video)', author_name: 'Daft Punk' }),
    })
    t.is(resolved, 'Daft Punk - Get Lucky')
})

test('resolveMediaQuery: YouTube bare title gets the channel name', async (t) => {
    const resolved = await resolveMediaQuery('https://youtu.be/abc', config, noSignal, {
        fetchJson: async () => ({ title: 'Get Lucky', author_name: 'Daft Punk - Topic' }),
    })
    t.is(resolved, 'Daft Punk Get Lucky')
})

test('resolveMediaQuery: Spotify oEmbed combines author and title', async (t) => {
    const resolved = await resolveMediaQuery('https://open.spotify.com/track/abc', config, noSignal, {
        fetchJson: async () => ({ title: 'Get Lucky', author_name: 'Daft Punk' }),
    })
    t.is(resolved, 'Daft Punk Get Lucky')
})

test('resolveMediaQuery: Spotify falls back to page meta tags', async (t) => {
    const resolved = await resolveMediaQuery('https://open.spotify.com/track/abc', config, noSignal, {
        fetchJson: async () => {
            throw new Error('oEmbed unavailable')
        },
        fetchPage: async () =>
            '<html><head><meta property="og:title" content="Get Lucky">' +
            '<meta name="description" content="Daft Punk · Get Lucky · Random Access Memories · 2013"></head></html>',
    })
    t.is(resolved, 'Daft Punk Get Lucky')
})

test('resolveMediaQuery: resolution failure returns the original query', async (t) => {
    const resolved = await resolveMediaQuery('https://www.youtube.com/watch?v=abc', config, noSignal, {
        fetchJson: async () => {
            throw new Error('network down')
        },
    })
    t.is(resolved, 'https://www.youtube.com/watch?v=abc')
})