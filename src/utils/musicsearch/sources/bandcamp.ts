// Named import: the default export is a pre-built INSTANCE, the named export
// is the class (constructable + usable as a type).
import { BandcampFetch } from 'bandcamp-fetch'
import type { ImageFormat, Logger, SearchResults, SearchResultAny } from 'bandcamp-fetch'

import type { AetheriumConfig } from '../../../types.ts'
import { crewNote, fetchSearchPage } from '../http.ts'
import { extractFormats } from '../formats.ts'
import { cleanText, dedupeBy, errorMessage, parseDocument, prettifySlug } from '../dom.ts'
import { getSsrfRefusalReason } from '../../webscraper/ssrf.ts'
import logger from '../../logger.ts'
import type { IMusicSource, MusicHit, MusicSourceOutcome } from '../types.ts'

const SEARCH_BASE = 'https://bandcamp.com/search'

/**
 * Bandcamp search, two paths:
 *
 * 1. bandcamp-fetch (npm, MIT) — the library's structured search API.
 *    It REQUIRES a session cookie (without one it demands puppeteer/Chromium,
 *    which we deliberately do not ship). When MUSIC_BANDCAMP_COOKIE is set we
 *    use this path first: it parses the new `?q=&item_type=` search endpoint
 *    and returns typed results (name, artist, url) for albums AND tracks.
 *
 * 2. Plain HTML harvest (the fallback): the search page is server-rendered;
 *    each result row links to the release page. Verified URL shapes (from
 *    live artist pages):
 *      https://<artist>.bandcamp.com/album/<release-slug>
 *      https://<artist>.bandcamp.com/track/<track-slug>
 *      https://bandcamp.com/<artist-slug>/album/<release-slug>   (www mirror)
 *    We harvest those links directly — robust to markup changes as long as
 *    results keep linking to release pages.
 *
 * Both paths detect Bandcamp's Fastly JS "Client Challenge" page (served to
 * datacenter IPs on /search without a valid cookie) and report
 * 'unavailable' with an actionable reason instead of returning false
 * negatives.
 */
export const bandcamp: IMusicSource = {
    id: 'bandcamp',
    name: 'Bandcamp',
    async search(query: string, config: AetheriumConfig, signal: AbortSignal): Promise<MusicSourceOutcome> {
        const cookie = config.music.bandcampCookie

        if (cookie) {
            try {
                const hits = await searchViaLibrary(query, cookie, config.music.maxResults)
                if (hits.length > 0) {
                    return { source: this.id, status: 'found', hits: await enrichBandcampHits(hits, config, signal, cookie) }
                }
                // The library reported no matches — re-confirm through the
                // HTML path so a stale cookie that hits a challenge page
                // surfaces as 'unavailable', never a false 'empty'.
                return await searchViaHtml(query, config, signal, cookie)
            } catch (err) {
                logger.warn(
                    { query, reason: errorMessage(err) },
                    '[Bandcamp] bandcamp-fetch failed, falling back to HTML parse',
                )
            }
        }

        return searchViaHtml(query, config, signal, cookie)
    },
}

// ---------------------------------------------------------------------------
// Path 1: bandcamp-fetch
// ---------------------------------------------------------------------------

// One shared instance: its page cache (5 min) and request limiter persist
// across searches. The cookie is (re)applied per call; setCookie() clears
// the cache when the value changes.
let bcInstance: BandcampFetch | null = null

function getBcFetch(cookie: string): BandcampFetch {
    if (!bcInstance) {
        bcInstance = new BandcampFetch({ logger: bandcampFetchLogger })
    }
    bcInstance.setCookie(cookie)
    return bcInstance
}

// The library logs through its own minimal Logger interface; forward to pino.
const bandcampFetchLogger: Logger = {
    info: (msg) => logger.info(`[Bandcamp] ${msg}`),
    warn: (msg) => logger.warn(`[Bandcamp] ${msg}`),
    debug: (msg) => logger.debug(`[Bandcamp] ${msg}`),
    error: (msg) => logger.error(`[Bandcamp] ${msg}`),
}

// Passing explicit image formats makes the library's getFormat() short-circuit
// instead of fetching bandcamp.com/daily for its image constants — we never
// use the image URLs, so skip that extra request.
const NO_IMAGE_FORMAT: ImageFormat = { id: 0, name: 'unused', width: 0, height: 0, fileFormat: '' }

async function searchViaLibrary(query: string, cookie: string, maxResults: number): Promise<MusicHit[]> {
    const bc = getBcFetch(cookie)
    const results = await bc.search.all({
        query,
        albumImageFormat: NO_IMAGE_FORMAT,
        artistImageFormat: NO_IMAGE_FORMAT,
    })
    return mapLibraryHits(results, maxResults)
}

/**
 * Map bandcamp-fetch search results to MusicHits. Only albums and tracks are
 * purchasable items — artists, labels and fans are skipped. Pure function,
 * exported for tests.
 */
export function mapLibraryHits(results: SearchResults<SearchResultAny>, maxResults: number): MusicHit[] {
    const candidates: MusicHit[] = []
    for (const item of results.items) {
        if (item.type !== 'album' && item.type !== 'track') continue
        const url = item.url.trim()
        if (!url) continue
        candidates.push({
            title: item.name.trim(),
            artist: item.artist,
            kind: item.type,
            url,
        })
    }
    return dedupeBy(candidates, (h) => h.url).slice(0, maxResults)
}

// ---------------------------------------------------------------------------
// Path 2: plain HTML harvest (fallback, and the only path without a cookie)
// ---------------------------------------------------------------------------

async function searchViaHtml(
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    cookie: string,
): Promise<MusicSourceOutcome> {
    const url = new URL(SEARCH_BASE)
    url.searchParams.set('bandcamp_search_type', 'releases')
    url.searchParams.set('query', query)

    let status: number
    let html: string
    let crewError: string | undefined
    try {
        const fetched = await fetchSearchPage(url.toString(), config, signal, cookie ? { Cookie: cookie } : undefined)
        status = fetched.status
        html = fetched.html
        crewError = fetched.crewError
    } catch (err) {
        const refusal = getSsrfRefusalReason(err)
        const reason = refusal ?? errorMessage(err)
        logger.warn({ query, reason }, '[Bandcamp] Search failed')
        return { source: 'bandcamp', status: 'unavailable', reason }
    }

    if (html.includes('Client Challenge') || /_fs-ch-/i.test(html)) {
        return {
            source: 'bandcamp',
            status: 'unavailable',
            reason:
                'Bandcamp served a JavaScript bot challenge for /search (typical for datacenter IPs). ' +
                'Run the server from a residential connection or set MUSIC_BANDCAMP_COOKIE to use the ' +
                'bandcamp-fetch API path instead.' + crewNote(crewError),
        }
    }

    if (status >= 400) {
        return { source: 'bandcamp', status: 'unavailable', reason: `Bandcamp returned HTTP ${status}` + crewNote(crewError) }
    }

    const hits = parseBandcampResults(html, config.music.maxResults)
    if (hits.length === 0) {
        return { source: 'bandcamp', status: 'empty' }
    }
    return { source: 'bandcamp', status: 'found', hits: await enrichBandcampHits(hits, config, signal, cookie) }
}

/** Fetches a release page and returns its HTML; throws on HTTP/network failure. */
type ReleasePageFetcher = (url: string, signal: AbortSignal) => Promise<string>

const defaultReleasePageFetcher =
    (config: AetheriumConfig, cookie: string): ReleasePageFetcher =>
    async (url, signal) => {
        const fetched = await fetchSearchPage(url, config, signal, cookie ? { Cookie: cookie } : undefined)
        if (fetched.status >= 400) throw new Error(`Bandcamp returned HTTP ${fetched.status}`)
        return fetched.html
    }

/**
 * Confirm download formats (and price, when the search path lacked it) by
 * opening each release page. Best-effort: a failed fetch leaves the hit
 * untouched, so formats stay unconfirmed rather than guessed. Hits are
 * fetched in parallel under the caller's signal.
 */
export async function enrichBandcampHits(
    hits: MusicHit[],
    config: AetheriumConfig,
    signal: AbortSignal,
    cookie = '',
    fetchPage: ReleasePageFetcher = defaultReleasePageFetcher(config, cookie),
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

/**
 * Parse a Bandcamp release page for the download formats it offers and the
 * first price shown in the buy/download area. The library exposes no
 * download-format API, so this is the confirmation path. Returns only what
 * the page actually shows: no formats found means unconfirmed, not MP3.
 */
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
    const price = /\$\s?\d+(?:\.\d{1,2})?/.exec(areaText)?.[0]?.replace(/\s/, '')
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

const BANDCAMP_RELEASE_KINDS = new Set(['album', 'track'])

/** True for Bandcamp release/track page URLs (not homepages, tags, /search, ...). */
function isBandcampReleaseUrl(url: URL): boolean {
    const host = url.hostname.toLowerCase()
    if (host !== 'bandcamp.com' && !host.endsWith('.bandcamp.com')) return false

    const slugOk = (s: string) => /^[a-z0-9][a-z0-9.-]*$/i.test(s)
    const segments = url.pathname.split('/').filter(Boolean)

    // Artist subdomain: <artist>.bandcamp.com/album/<release-slug>
    // or <artist>.bandcamp.com/track/<track-slug>
    if (host !== 'bandcamp.com') {
        return segments.length === 2
            && BANDCAMP_RELEASE_KINDS.has(segments[0])
            && slugOk(segments[1])
    }
    // www mirror: bandcamp.com/<artist-slug>/album/<release-slug>
    return segments.length === 3
        && slugOk(segments[0])
        && BANDCAMP_RELEASE_KINDS.has(segments[1])
        && slugOk(segments[2])
}

export function parseBandcampResults(html: string, maxResults: number): MusicHit[] {
    const doc = parseDocument(html)
    const anchors = Array.from(doc.querySelectorAll('a[href]'))

    const candidates: MusicHit[] = []
    for (const a of anchors) {
        const rawHref = a.getAttribute('href')
        if (!rawHref) continue

        let url: URL
        try {
            url = new URL(rawHref, 'https://bandcamp.com')
        } catch {
            continue
        }
        if (!isBandcampReleaseUrl(url)) continue

        const title = cleanText(a.getAttribute('title')) || cleanText(a.textContent)
        if (!title) continue

        const segments = url.pathname.split('/').filter(Boolean)
        const kind = url.hostname.toLowerCase() === 'bandcamp.com'
            ? segments[1]
            : segments[0]

        candidates.push({
            title,
            artist: artistFromReleaseUrl(url),
            kind,
            url: url.toString(),
        })
    }

    // Dedupe on origin+pathname: the release path identifies the item, while
    // tracking query params (?from=search) vary between duplicate cards.
    return dedupeBy(
        candidates,
        (h) => { const u = new URL(h.url); return u.origin + u.pathname },
    ).slice(0, maxResults)
}

function artistFromReleaseUrl(url: URL): string | undefined {
    const host = url.hostname.toLowerCase()
    if (host !== 'bandcamp.com' && host.endsWith('.bandcamp.com')) {
        const sub = host.slice(0, -'.bandcamp.com'.length)
        if (sub) return prettifySlug(sub)
    }
    const segments = url.pathname.split('/').filter(Boolean)
    // www mirror: first segment is the artist slug
    if (host === 'bandcamp.com' && segments.length >= 3) return prettifySlug(segments[0])
    return undefined
}
