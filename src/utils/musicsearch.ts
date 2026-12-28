import { fetch as undiciFetch } from 'undici'
import { JSDOM } from 'jsdom'

import type { AetheriumConfig } from '../types.ts'
import { getScrapeDispatcher } from './webscraper/dispatcher.ts'
import { assertFetchableUrl, getSsrfRefusalReason } from './webscraper/ssrf.ts'
import { crwConfigured, crwScrape } from './webscraper/crwClient.ts'
import { fetchSearXNGJson } from './search.ts'
import logger from './logger.ts'


/**
 * A single purchasable item found by a source (release, album, track, ...).
 * `artist` and `price` are best-effort: present when the source exposes them.
 */
export type MusicHit = {
    title: string
    artist?: string
    price?: string
    /** Optional item kind (e.g. 'release', 'track') when the source knows it. */
    kind?: string
    /**
     * Download formats confirmed on the release page (e.g. ['FLAC', 'MP3']).
     * Absent when the source could not confirm formats — never guessed.
     * Lossless formats (FLAC/ALAC/WAV/AIFF) are strongly preferred in
     * ranking, but lossy hits are still shown.
     */
    formats?: string[]
    url: string
}

/**
 * The outcome of querying one source.
 * - 'found': at least one hit (see `hits`)
 * - 'empty': the source answered successfully but had no matches
 * - 'unavailable': the source could not be queried (HTTP error, bot
 *   challenge, CAPTCHA, parse failure, network failure). The reason is
 *   surfaced to the operator/client so a block is never mistaken for a
 *   genuine "no results".
 */
export type MusicSourceOutcome =
    | { source: string; status: 'found'; hits: MusicHit[] }
    | { source: string; status: 'empty' }
    | { source: string; status: 'unavailable'; reason: string }

/**
 * A place the tool can search for music. Primary sources run in parallel
 * on every call; fallback sources are consulted only when no primary
 * source returns hits (see getFallbackSources in index.ts).
 *
 * Implementations must never throw — all failures map to an
 * 'unavailable' outcome so one broken source cannot sink the whole search.
 * Fallback sources run only when no primary source returns hits.
 */
export interface IMusicSource {
    /** Stable identifier used in logs and tool output (e.g. 'bandcamp'). */
    id: string
    /** Human-readable name for tool output (e.g. 'Bandcamp'). */
    name: string
    search(query: string, config: AetheriumConfig, signal: AbortSignal): Promise<MusicSourceOutcome>
}


/**
 * Parse an HTML string into a Document. No resources are loaded (the HTML
 * was already fetched), so this is a pure DOM build.
 */
export function parseDocument(html: string): Document {
    return new JSDOM(html).window.document
}

/** Collapse whitespace and trim; null-safe. */
export function cleanText(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim()
}

export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err)
}

/** Keep first occurrence per key. */
export function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
    const seen = new Set<string>()
    const out: T[] = []
    for (const item of items) {
        const k = key(item)
        if (seen.has(k)) continue
        seen.add(k)
        out.push(item)
    }
    return out
}

/** Capitalize the first letter of each dash-separated word: 'daft-punk' → 'Daft Punk'. */
export function prettifySlug(slug: string): string {
    return slug
        .split('-')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ')
}


/**
 * Audio formats we recognise, in display order (lossless first).
 * A hit's `formats` list is always normalised to this order, deduped.
 */
export const KNOWN_FORMATS = ['FLAC', 'ALAC', 'WAV', 'AIFF', 'MP3', 'OGG', 'AAC'] as const

export type AudioFormat = (typeof KNOWN_FORMATS)[number]

/** Lossless formats: no audio data is discarded during encoding. */
export const LOSSLESS_FORMATS: ReadonlySet<string> = new Set(['FLAC', 'ALAC', 'WAV', 'AIFF'])

/** True when a format is lossless. */
export function isLosslessFormat(format: string): boolean {
    return LOSSLESS_FORMATS.has(format.toUpperCase())
}

/** True when the hit confirms at least one lossless format. */
export function hasLossless(hit: MusicHit): boolean {
    return (hit.formats ?? []).some(isLosslessFormat)
}

/**
 * Extract known audio formats from free text (buy-panel copy, JSON blobs).
 * Matches whole words only, so 'MP3 320' yields MP3 and 'FLAC' never
 * matches inside a longer word. Returns formats in KNOWN_FORMATS order.
 */
export function extractFormats(text: string): AudioFormat[] {
    const found = new Set<AudioFormat>()
    for (const format of KNOWN_FORMATS) {
        if (new RegExp(`\\b${format}\\b`, 'i').test(text)) found.add(format)
    }
    return KNOWN_FORMATS.filter((f) => found.has(f))
}

/**
 * Stable sort: hits with a confirmed lossless format first, the rest keep
 * their source order. Lossless is a strong preference, never a filter.
 */
export function sortLosslessFirst<T extends MusicHit>(hits: T[]): T[] {
    return [...hits].sort((a, b) => Number(hasLossless(b)) - Number(hasLossless(a)))
}


/**
 * Browser-like headers for direct store requests. These sites gate their
 * search pages behind lightweight bot detection (Fastly/Cloudflare
 * challenges, "sorry" error pages); a plain undici User-Agent is challenged
 * far more often than a real browser fingerprint.
 */
export const BROWSER_HEADERS: Record<string, string> = {
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
}

export type FetchedHtml = {
    status: number
    html: string
}

// Fetch one HTML document via the SSRF-safe dispatcher. The body is
// always read, even for 4xx/5xx: bot-detection pages are valid HTML
// that callers must inspect.
export async function fetchHtml(url: string, signal: AbortSignal): Promise<FetchedHtml> {
    assertFetchableUrl(url)

    const u = new URL(url)
    logger.debug({ url }, '[MusicSearch] Fetching')

    const resp = await undiciFetch(u.toString(), {
        signal,
        redirect: 'follow',
        headers: BROWSER_HEADERS,
        dispatcher: getScrapeDispatcher(u.toString()),
    })

    // resp.text() rejects if the body was aborted (size cap, timeout, or
    // the caller's signal) — let that propagate as a failure.
    const html = await resp.text()

    return { status: resp.status, html }
}

// ---------------------------------------------------------------------------
// fetchSearchPage: direct fetch with CRW escalation
// ---------------------------------------------------------------------------

export type SearchPageFetch = FetchedHtml & {
    /** Which path produced the document. */
    via: 'direct' | 'crw'
    /** Set when a CRW fallback was attempted but failed (the direct result is returned instead). */
    crwError?: string
}

export type SearchPageFetchers = {
    direct?: (url: string, signal: AbortSignal) => Promise<FetchedHtml>
    crw?: (url: string, config: AetheriumConfig, signal: AbortSignal) => Promise<FetchedHtml>
}

// Generic bot-block markers shared across the stores (Cloudflare, Fastly,
// Amazon). This is ONLY a gate for the CRW escalation — each source keeps its
// own authoritative site-specific detection on the returned document, so a
// marker miss here costs nothing and a false positive only spends one CRW
// call on a page that parses normally either way.
const BLOCK_MARKERS: RegExp[] = [
    /just a moment/i,                  // Cloudflare JS challenge
    /client challenge/i,               // Fastly (Bandcamp)
    /_fs-ch-/i,                        // Fastly challenge state
    /attention required/i,             // Cloudflare block page
    /cf-browser-verification/i,        // Cloudflare turnstile
    /sorry! something went wrong/i,    // Amazon bot-detection page
    /bm-verify/i,                      // Amazon Akamai interstitial PoW challenge
    /triggerInterstitialChallenge/i,   // Amazon Akamai interstitial PoW challenge
]

/** True when a response looks like a bot-detection page or block status. */
export function looksBlocked(status: number, html: string): boolean {
    if (status === 403 || status === 503) return true
    return BLOCK_MARKERS.some((re) => re.test(html))
}

/** Suffix for 'unavailable' reasons when the CRW fallback was also attempted. */
export function crwNote(crwError: string | undefined): string {
    return crwError ? ` The CRW fallback was also attempted and failed: ${crwError}.` : ''
}

// Direct fetch first; escalate to CRW only on failure or a bot-block.
export async function fetchSearchPage(
    url: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchers: SearchPageFetchers = {},
): Promise<SearchPageFetch> {
    const direct = fetchers.direct ?? fetchHtml
    const crw = fetchers.crw ?? fetchHtmlViaCrw

    let directResult: FetchedHtml | null = null
    let directError: string | null = null
    try {
        directResult = await direct(url, signal)
    } catch (err) {
        directError = getSsrfRefusalReason(err) ?? errorMessage(err)
    }

    if (directResult && !looksBlocked(directResult.status, directResult.html)) {
        return { ...directResult, via: 'direct' }
    }

    if (crwConfigured(config)) {
        try {
            const crwResult = await crw(url, config, signal)
            logger.info({ url }, '[MusicSearch] Search page fetched via CRW after a blocked/failed direct fetch')
            return { ...crwResult, via: 'crw' }
        } catch (err) {
            const reason = getSsrfRefusalReason(err) ?? errorMessage(err)
            logger.warn({ url, reason }, '[MusicSearch] CRW fallback failed')
            if (directResult) {
                return { ...directResult, via: 'direct', crwError: reason }
            }
            throw new Error(
                directError
                    ? `Direct fetch failed (${directError}); CRW fallback also failed (${reason})`
                    : reason,
            )
        }
    }

    if (directResult) return { ...directResult, via: 'direct' }
    throw new Error(directError ?? 'direct fetch failed')
}


export async function fetchHtmlViaCrw(
    url: string,
    config: AetheriumConfig,
    signal: AbortSignal,
): Promise<FetchedHtml> {
    // Raw HTML, not markdown: parsers need the full DOM (script tags,
    // price spans). onlyMainContent is forced off for the same reason.
    const json = await crwScrape(url, config, signal, {
        formats: ['rawHtml', 'html'],
        onlyMainContent: false,
        deadlineMs: config.music.timeout,
    })
    if (!json.data) throw new Error('CRW returned no data')
    if (json.data.warnings?.length) {
        logger.warn({ url }, `[MusicCrw] Warnings from CRW: ${json.data.warnings.join('; ')}`)
    }

    const html = (json.data.rawHtml || json.data.html || '').trim()
    if (!html) {
        throw new Error('CRW returned no HTML (server may not support the rawHtml/html formats)')
    }

    return {
        status: json.data.metadata?.statusCode ?? 200,
        html,
    }
}


// Release-page enrichment for SearXNG-discovered hits: confirms price
// and download formats. Best-effort; failures leave hits untouched.

type ReleasePageFetcher = (url: string, signal: AbortSignal) => Promise<string>

// ---------------------------------------------------------------------------
// Bandcamp
// ---------------------------------------------------------------------------

const defaultReleasePageFetcher =
    (store: string) =>
    (config: AetheriumConfig): ReleasePageFetcher =>
    async (url, signal) => {
        const fetched = await fetchSearchPage(url, config, signal)
        if (fetched.status >= 400) throw new Error(`${store} returned HTTP ${fetched.status}`)
        return fetched.html
    }

// Confirm formats and price by opening each release page, in parallel.
export async function enrichBandcampHits(
    hits: MusicHit[],
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchPage: ReleasePageFetcher = defaultReleasePageFetcher('Bandcamp')(config),
): Promise<MusicHit[]> {
    return Promise.all(
        hits.map(async (hit) => {
            try {
                const parsed = parseBandcampReleasePage(await fetchPage(hit.url, signal))
                return {
                    ...hit,
                    ...(parsed.formats ? { formats: parsed.formats } : {}),
                    ...(parsed.price && !hit.price ? { price: parsed.price } : {}),
                }
            } catch {
                return hit
            }
        }),
    )
}

// Formats and first price from a Bandcamp release page's buy/download area.
/** First price in the buy/download area: "$10.00" or "12 SEK" style. */
function priceFromText(text: string): string | undefined {
    const dollars = /\$\s?\d+(?:\.\d{1,2})?/.exec(text)
    if (dollars) return dollars[0].replace(/\s/, '')
    const code = /\b(\d+(?:\.\d{1,2})?)\s*(SEK|EUR|GBP|USD)\b/.exec(text)
    return code ? `${code[1]} ${code[2]}` : undefined
}

export function parseBandcampReleasePage(html: string): { formats?: string[]; price?: string } {
    const doc = parseDocument(html)
    const areaText = Array.from(doc.querySelectorAll('[id], [class]'))
        .filter((el) => {
            const marker = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`.toLowerCase()
            return marker.includes('download') || marker.includes('buypanel')
        })
        .map((el) => el.textContent ?? '')
        .join(' ')

    const formats = extractFormats(areaText)
    const price = priceFromText(areaText)
    if (formats.length > 0 || price) return { ...(formats.length ? { formats } : {}), ...(price ? { price } : {}) }

    // Fallback: download-format data embedded in page scripts.
    for (const script of Array.from(doc.querySelectorAll('script'))) {
        const text = script.textContent ?? ''
        if (!/download/i.test(text)) continue
        const scriptFormats = extractFormats(text)
        if (scriptFormats.length > 0) return { formats: scriptFormats }
    }
    return {}
}

// ---------------------------------------------------------------------------
// Beatport
// ---------------------------------------------------------------------------

// Confirm formats by opening each release/track page, in parallel.
export async function enrichBeatportHits(
    hits: MusicHit[],
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchPage: ReleasePageFetcher = defaultReleasePageFetcher('Beatport')(config),
): Promise<MusicHit[]> {
    return Promise.all(
        hits.map(async (hit) => {
            try {
                const formats = parseBeatportFormats(await fetchPage(hit.url, signal))
                return formats ? { ...hit, formats } : hit
            } catch {
                return hit
            }
        }),
    )
}

// Formats from a Beatport page's __NEXT_DATA__ payload, else DOM areas.
export function parseBeatportFormats(html: string): string[] | undefined {
    const m = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)
    if (m) {
        try {
            const fromJson = formatsFromJson(JSON.parse(m[1]) as unknown)
            if (fromJson) return fromJson
        } catch {
            // Malformed payload: fall through to the DOM scan.
        }
    }

    const doc = parseDocument(html)
    const areaText = Array.from(doc.querySelectorAll('[id], [class]'))
        .filter((el) => {
            const marker = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`.toLowerCase()
            return marker.includes('format') || marker.includes('download')
        })
        .map((el) => el.textContent ?? '')
        .join(' ')
    const formats = extractFormats(areaText)
    return formats.length > 0 ? formats : undefined
}

/** Walk a JSON tree for downloadFormats / formats arrays naming audio formats. */
function formatsFromJson(value: unknown, depth = 0): string[] | undefined {
    if (depth > 12 || value === null || typeof value !== 'object') return undefined
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = formatsFromJson(item, depth + 1)
            if (found) return found
        }
        return undefined
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if ((key === 'downloadFormats' || key === 'formats') && Array.isArray(child)) {
            const names = child.map((item) =>
                typeof item === 'string'
                    ? item
                    : typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string'
                        ? (item as { name: string }).name
                        : '',
            ).join(' ')
            const formats = extractFormats(names)
            if (formats.length > 0) return formats
        }
        const found = formatsFromJson(child, depth + 1)
        if (found) return found
    }
    return undefined
}


const DEFAULT_AMAZON_HOST = 'https://www.amazon.com'
// Amazon's digital-music department: albums, singles and tracks for purchase.
const DEPARTMENT = 'digital-music'

/**
 * Amazon search results are server-rendered: each item is a
 * div[data-asin] containing a /dp/<ASIN> product link, an h2 title and a
 * span.a-price price. Amazon's bot detection is aggressive — from
 * datacenter IPs it usually answers with a "Sorry! Something went wrong!"
 * page or a CAPTCHA. We detect both and report 'unavailable' with an
 * actionable reason instead of a false "no results".
 */
export const amazon: IMusicSource = {
    id: 'amazon',
    name: 'Amazon Music',
    async search(query: string, config: AetheriumConfig, signal: AbortSignal): Promise<MusicSourceOutcome> {
        const host = DEFAULT_AMAZON_HOST
        const url = new URL(`${host}/s`)
        url.searchParams.set('k', query)
        url.searchParams.set('i', DEPARTMENT)

        let status: number
        let html: string
        let crwError: string | undefined
        try {
            const fetched = await fetchSearchPage(url.toString(), config, signal)
            status = fetched.status
            html = fetched.html
            crwError = fetched.crwError
        } catch (err) {
            const refusal = getSsrfRefusalReason(err)
            const reason = refusal ?? errorMessage(err)
            logger.warn({ query, reason }, '[Amazon] Search failed')
            return { source: this.id, status: 'unavailable', reason }
        }

        const blockReason = amazonBlockReason(status, html)
        if (blockReason) {
            return { source: this.id, status: 'unavailable', reason: blockReason + crwNote(crwError) }
        }

        const hits = parseAmazonResults(html, host, config.music.maxResults)
        if (hits.length === 0) {
            return { source: this.id, status: 'empty' }
        }
        return { source: this.id, status: 'found', hits }
    },
}

/**
 * Reduce an Amazon product link to its canonical form, https://host/dp/<ASIN>.
 * ASINs are exactly 10 characters of A-Z0-9; anything after them (ref path
 * segments, tracking queries, anchors) is dropped. Non-ASIN paths are
 * returned unchanged.
 */
function canonicalAmazonUrl(u: URL): string {
    const m = /^\/dp\/([A-Z0-9]{10})(?:[/?#].*)?$/.exec(u.pathname)
    return m ? `${u.origin}/dp/${m[1]}` : u.origin + u.pathname
}

/**
 * Amazon renders the artist as a "by <Artist>" line under the title. The
 * wrapper classes vary by layout, so match on the text instead.
 */
function amazonArtist(item: Element): string | undefined {
    for (const el of item.querySelectorAll('div, span')) {
        const m = /^by\s+(.+)$/i.exec(cleanText(el.textContent) || '')
        if (m && (m[1] || '').length <= 120) return m[1].trim()
    }
    return undefined
}

/**
 * Returns a human-readable reason when Amazon answered with a
 * bot-detection / error page instead of results, else null.
 */
export function amazonBlockReason(status: number, html: string): string | null {
    if (/Sorry! Something went wrong/i.test(html) || /<title>\s*Sorry/i.test(html)) {
        return 'Amazon returned a bot-detection error page ("Sorry! Something went wrong!"). ' +
            'Typical for datacenter IPs — try from a residential connection.'
    }
    // Akamai interstitial challenge: a ~2KB shell page with a meta-refresh to
    // a ?bm-verify= URL and a proof-of-work script. No standard bot markers,
    // so without this check it would be misreported as an empty result set.
    if (/bm-verify/i.test(html) || /triggerInterstitialChallenge/i.test(html)) {
        return 'Amazon served an Akamai interstitial bot challenge (JavaScript proof-of-work page). ' +
            'Typical for datacenter IPs — try from a residential connection or configure SCRAPER_CRW_HOST ' +
            'so a real browser can complete the challenge.'
    }
    if (/captcha/i.test(html) && /api-services-support@amazon\.com/i.test(html)) {
        return 'Amazon served a CAPTCHA challenge.'
    }
    if (status === 403 || status === 503) {
        return `Amazon returned HTTP ${status} (likely bot detection).`
    }
    return null
}

export function parseAmazonResults(html: string, hostBase: string, maxResults: number): MusicHit[] {
    const doc = parseDocument(html)
    const items = Array.from(doc.querySelectorAll('[data-asin]'))

    const candidates: MusicHit[] = []
    for (const item of items) {
        const asin = item.getAttribute('data-asin')
        if (!asin) continue

        const link = item.querySelector('a.a-link-normal[href*="/dp/"]')
        const rawHref = link?.getAttribute('href')
        if (!rawHref) continue

        let url: URL
        try {
            url = new URL(rawHref, hostBase)
        } catch {
            continue
        }

        const title =
            cleanText(item.querySelector('h2')?.textContent) ||
            cleanText(item.querySelector('img[alt]')?.getAttribute('alt')) ||
            cleanText(item.querySelector('a[aria-label]')?.getAttribute('aria-label'))
        if (!title) continue

        const price = cleanText(item.querySelector('span.a-price span.a-offscreen')?.textContent)
        const artist = amazonArtist(item)

        candidates.push({
            title,
            // Canonical product URL: Amazon's links carry tracking junk in
            // several shapes (/dp/<ASIN>?ref=..., /dp/<ASIN>/ref=...?dib=...),
            // but the product is identified by the ASIN alone.
            url: canonicalAmazonUrl(url),
            // The digital-music department sells MP3 downloads only — a
            // store-level fact, so no release-page fetch is needed.
            formats: ['MP3'],
            ...(artist ? { artist } : {}),
            ...(price ? { price } : {}),
        })
    }

    // URLs are already canonical (query stripped), so dedupe on the URL itself.
    return dedupeBy(candidates, (h) => h.url).slice(0, maxResults)
}


// SearXNG primary source. Asks SearXNG (no engines/categories named;
// the instance config chooses) and keeps only store release/track URLs.
// Hits are enriched against the release page for price and formats.
export const searxng: IMusicSource = {
    id: 'searxng',
    name: 'Web Search (SearXNG)',
    async search(query: string, config: AetheriumConfig, signal: AbortSignal): Promise<MusicSourceOutcome> {
        return searchSearXNG(query, config, signal)
    },
}

type SearXNGResult = {
    url?: unknown
    title?: unknown
}

export async function searchSearXNG(
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchJson: (query: string, signal: AbortSignal) => Promise<unknown> = (q, s) => fetchSearXNGJson(q, config, s),
): Promise<MusicSourceOutcome> {
    if (!config.search.host) {
        return {
            source: 'searxng',
            status: 'unavailable',
            reason: 'SearXNG is not configured (SEARCH_HOST is empty)',
        }
    }

    let data: unknown
    try {
        data = await fetchJson(query, signal)
    } catch (err) {
        const reason = errorMessage(err)
        logger.warn({ query, reason }, '[SearXNG] Search failed')
        return { source: 'searxng', status: 'unavailable', reason }
    }

    const results = (data as { results?: unknown })?.results
    if (!Array.isArray(results)) {
        return { source: 'searxng', status: 'unavailable', reason: 'SearXNG returned no results array' }
    }

    const hits = mapSearXNGResults(results as SearXNGResult[], config.music.maxResults)
    if (hits.length === 0) {
        return { source: 'searxng', status: 'empty' }
    }
    return { source: 'searxng', status: 'found', hits: await enrichSearXNGHits(hits, config, signal) }
}

/** True for Bandcamp release/track URLs (artist subdomain or www mirror). */
function isBandcampReleaseUrl(url: URL): boolean {
    const host = url.hostname.toLowerCase()
    if (host !== 'bandcamp.com' && !host.endsWith('.bandcamp.com')) return false
    const slugOk = (s: string) => /^[a-z0-9][a-z0-9.-]*$/i.test(s)
    const segments = url.pathname.split('/').filter(Boolean)
    if (host !== 'bandcamp.com') {
        return segments.length === 2 && (segments[0] === 'album' || segments[0] === 'track') && slugOk(segments[1])
    }
    return segments.length === 3 && slugOk(segments[0]) && (segments[1] === 'album' || segments[1] === 'track') && slugOk(segments[2])
}

/** True for Beatport /release/ or /track/ URLs (optionally locale-prefixed). */
function isBeatportReleaseUrl(url: URL): boolean {
    const host = url.hostname.toLowerCase()
    if (host !== 'www.beatport.com' && !host.endsWith('.beatport.com')) return false
    const segments = url.pathname.split('/').filter(Boolean)
    if (segments.length < 2) return false
    if (segments[0] === 'release' || segments[0] === 'track') return true
    return segments.length > 2 && /^[a-z]{2}(-[a-z]{2})?$/.test(segments[0]) && (segments[1] === 'release' || segments[1] === 'track')
}

/** True for Amazon digital-music product URLs (/dp/<ASIN>) on any locale host. */
function isAmazonProductUrl(url: URL): boolean {
    if (!/^(?:[^.]+\.)?amazon(?:\.[a-z]{2,})+$/i.test(url.hostname)) return false
    return /^\/dp\/[A-Z0-9]{10}(?:[/?#].*)?$/.test(url.pathname)
}

function kindFromPath(url: URL): string | undefined {
    const segments = url.pathname.split('/').filter(Boolean)
    for (const s of segments) {
        if (s === 'album' || s === 'track' || s === 'release') return s
    }
    return undefined
}

/**
 * Map SearXNG results to purchasable MusicHits. Only Bandcamp, Beatport,
 * and Amazon release/track/product URLs survive; artist pages, search
 * pages, homepages, and non-store results are dropped. Pure function,
 * exported for tests.
 */
export function mapSearXNGResults(results: SearXNGResult[], maxResults: number): MusicHit[] {
    const candidates: MusicHit[] = []
    for (const result of results) {
        if (typeof result.url !== 'string' || typeof result.title !== 'string') continue
        const title = result.title.trim()
        if (!title) continue
        let url: URL
        try {
            url = new URL(result.url)
        } catch {
            continue
        }
        const isBandcamp = isBandcampReleaseUrl(url)
        const isBeatport = isBeatportReleaseUrl(url)
        const isAmazon = isAmazonProductUrl(url)
        if (!isBandcamp && !isBeatport && !isAmazon) continue

        // Canonicalize Amazon product URLs to /dp/<ASIN> so tracking
        // ref segments do not defeat dedupe.
        const hit: MusicHit = {
            title,
            url: isAmazon ? `${url.origin}${url.pathname.split('/').slice(0, 3).join('/')}` : url.toString(),
        }
        const kind = kindFromPath(url)
        if (kind) hit.kind = kind
        if (isBandcamp) {
            const host = url.hostname.toLowerCase()
            const artistSlug = host === 'bandcamp.com'
                ? url.pathname.split('/').filter(Boolean)[0]
                : host.slice(0, -'.bandcamp.com'.length)
            if (artistSlug) hit.artist = prettifySlug(artistSlug)
        }
        // Amazon's digital-music department sells MP3 downloads only — a
        // store-level fact, so no release-page fetch is needed.
        if (isAmazon) hit.formats = ['MP3']
        candidates.push(hit)
    }
    return dedupeBy(
        candidates,
        (h) => { const u = new URL(h.url); return u.origin + u.pathname },
    ).slice(0, maxResults)
}

function classifyStore(url: string): 'bandcamp' | 'beatport' | 'other' {
    try {
        const host = new URL(url).hostname.toLowerCase()
        if (host === 'bandcamp.com' || host.endsWith('.bandcamp.com')) return 'bandcamp'
        if (host === 'www.beatport.com' || host.endsWith('.beatport.com')) return 'beatport'
    } catch {
        // Unparseable URLs were already filtered out by mapSearXNGResults.
    }
    return 'other'
}

/**
 * Confirm price/formats by opening each release page, grouped by store so
 * each store's own parser runs. Best-effort: a failed fetch leaves the hit
 * untouched, so formats stay unconfirmed rather than guessed.
 */
async function enrichSearXNGHits(
    hits: MusicHit[],
    config: AetheriumConfig,
    signal: AbortSignal,
): Promise<MusicHit[]> {
    const byStore = { bandcamp: [] as MusicHit[], beatport: [] as MusicHit[], other: [] as MusicHit[] }
    for (const hit of hits) byStore[classifyStore(hit.url)].push(hit)

    const [bandcampEnriched, beatportEnriched] = await Promise.all([
        byStore.bandcamp.length > 0
            ? enrichBandcampHits(byStore.bandcamp, config, signal)
            : Promise.resolve(byStore.bandcamp),
        byStore.beatport.length > 0
            ? enrichBeatportHits(byStore.beatport, config, signal)
            : Promise.resolve(byStore.beatport),
    ])

    const enrichedByUrl = new Map<string, MusicHit>()
    for (const h of [...bandcampEnriched, ...beatportEnriched, ...byStore.other]) {
        enrichedByUrl.set(h.url, h)
    }
    return hits.map((h) => enrichedByUrl.get(h.url) ?? h)
}


/**
 * Resolve a YouTube or Spotify URL into an artist/title search query.
 * Plain free text passes through unchanged. Resolution is best-effort:
 * any failure returns the original query, so the stores still run.
 */

export type MediaKind = 'youtube' | 'spotify'

export function detectMediaUrl(query: string): { kind: MediaKind; url: string } | null {
    let url: URL
    try {
        url = new URL(query.trim())
    } catch {
        return null
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

    const host = url.hostname.toLowerCase()
    if (host === 'youtu.be') {
        return url.pathname.split('/').filter(Boolean).length >= 1 ? { kind: 'youtube', url: url.toString() } : null
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
        return /^\/(watch|shorts|embed|live|v)\b/.test(url.pathname) ? { kind: 'youtube', url: url.toString() } : null
    }
    if (host === 'open.spotify.com') {
        return /^\/(track|album|playlist|episode|show)\b/.test(url.pathname) ? { kind: 'spotify', url: url.toString() } : null
    }
    return null
}

/** Drop upload noise from a video/page title: '(Official Music Video)', '[Lyrics]', ' (HD)', ... */
export function cleanMediaTitle(title: string): string {
    return cleanText(
        title
            .replace(/\s*[\[(](?:official|lyric|audio|visualizer|hd|4k|explicit)[^)\]]*[)\]]/gi, '')
            .replace(/\s*[-–|]\s*(official|lyric|audio|visualizer).*/i, ''),
    )
}

type JsonFetcher = (url: string, signal: AbortSignal) => Promise<unknown>
type PageFetcher = (url: string, signal: AbortSignal) => Promise<string>

async function defaultFetchJson(url: string, signal: AbortSignal): Promise<unknown> {
    assertFetchableUrl(url)
    const resp = await undiciFetch(url, {
        signal,
        headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
        dispatcher: getScrapeDispatcher(url),
    })
    if (!resp.ok) throw new Error(`oEmbed returned HTTP ${resp.status}`)
    return JSON.parse(await resp.text()) as unknown
}

async function defaultFetchPage(url: string, signal: AbortSignal): Promise<string> {
    assertFetchableUrl(url)
    const resp = await undiciFetch(url, {
        signal,
        headers: BROWSER_HEADERS,
        dispatcher: getScrapeDispatcher(url),
    })
    if (!resp.ok) throw new Error(`Page returned HTTP ${resp.status}`)
    return resp.text()
}

export type ResolveFetchers = { fetchJson?: JsonFetcher; fetchPage?: PageFetcher }

function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function stringField(record: Record<string, unknown> | null, field: string): string | undefined {
    const v = record?.[field]
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

async function resolveYouTube(url: string, signal: AbortSignal, fetchJson: JsonFetcher): Promise<string | undefined> {
    const oembed = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`
    const data = asRecord(await fetchJson(oembed, signal))
    const title = cleanMediaTitle(stringField(data, 'title') ?? '')
    if (!title) return undefined
    if (title.includes(' - ') || title.includes(' – ')) return title
    const author = stringField(data, 'author_name')?.replace(/\s*-\s*Topic$/i, '').trim()
    return author ? `${author} ${title}` : title
}

async function resolveSpotify(url: string, signal: AbortSignal, fetchers: Required<ResolveFetchers>): Promise<string | undefined> {
    // oEmbed first: it returns a title plus author without a page render.
    try {
        const data = asRecord(await fetchers.fetchJson(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}&format=json`, signal))
        const title = cleanMediaTitle(stringField(data, 'title') ?? '')
        const author = stringField(data, 'author_name')
        if (title) return author && !/\bby\b/i.test(title) ? `${author} ${title}` : title
    } catch {
        // Fall through to the page's meta tags.
    }

    const doc = parseDocument(await fetchers.fetchPage(url, signal))
    const ogTitle = cleanMediaTitle(
        doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? '',
    )
    const description = cleanText(doc.querySelector('meta[name="description"]')?.getAttribute('content'))
    // Spotify descriptions read "Artist · Song · Year"; the first segment
    // is the artist when the og:title alone is just the song.
    const artist = /^(.+?)\s·\s/.exec(description)?.[1]?.trim()
    if (ogTitle) return artist ? `${artist} ${ogTitle}` : ogTitle
    return undefined
}

export async function resolveMediaQuery(
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchers: ResolveFetchers = {},
): Promise<string> {
    const detected = detectMediaUrl(query)
    if (!detected) return query

    const fetchJson = fetchers.fetchJson ?? defaultFetchJson
    const fetchPage = fetchers.fetchPage ?? defaultFetchPage
    const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(config.music.timeout)])
    try {
        const resolved =
            detected.kind === 'youtube'
                ? await resolveYouTube(detected.url, timeoutSignal, fetchJson)
                : await resolveSpotify(detected.url, timeoutSignal, { fetchJson, fetchPage })
        if (resolved) return resolved
    } catch (err) {
        logger.warn({ query, reason: errorMessage(err) }, '[MusicSearch] Media URL resolution failed, searching as free text')
    }
    return query
}


// Primary sources, run in parallel; order is display weight. SearXNG
// first (the stores' own /search pages block datacenter IPs), then
// Amazon's direct search. Bandcamp/Beatport hits come via SearXNG.
export function getPrimarySources(): IMusicSource[] {
    return [searxng, amazon]
}

// Fallback sources: run only when no primary returns hits. None yet;
// add an IMusicSource here (it must never throw).
export function getFallbackSources(): IMusicSource[] {
    return []
}
