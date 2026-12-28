import { fetch as undiciFetch } from 'undici'

import type { AetheriumConfig } from '../../../types.ts'
import { getApiDispatcher, wrapBodyWithSizeLimit } from '../../webscraper/dispatcher.ts'
import logger from '../../logger.ts'
import { dedupeBy, errorMessage, prettifySlug } from '../dom.ts'
import type { IMusicSource, MusicHit, MusicSourceOutcome } from '../types.ts'
import { enrichBandcampHits, enrichBeatportHits } from '../enrich.ts'

/**
 * SearXNG primary source.
 *
 * The direct store search sources were removed: Bandcamp and Beatport
 * gate their /search pages behind bot challenges from datacenter IPs.
 * This source asks SearXNG (the same backend as the web-search tool)
 * instead, then keeps only results that link to a purchasable release
 * or track page on a store. It names no engines and sends no categories:
 * the SearXNG instance's own config chooses which engines answer, so a
 * single engine being CAPTCHA-blocked or disabled does not sink the search.
 *
 * The SearXNG `title`/`content` fields are the hit data here (unlike
 * web-search, which discards them before scraping): the title becomes the
 * hit title, and hits are then enriched against the release page to
 * confirm price and download formats — best-effort, never guessed.
 */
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

async function defaultFetchJson(url: string, config: AetheriumConfig, signal: AbortSignal): Promise<unknown> {
    // No SSRF pre-check here: SEARCH_HOST is operator config and may be a
    // localhost or LAN instance, which assertFetchableUrl would refuse.
    // The plain API dispatcher is used for the same reason.
    const resp = await undiciFetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(config.search.timeout)]),
        headers: { Accept: 'application/json' },
        // SEARCH_HOST is operator config (may be a private/LAN instance),
        // so this uses the plain API dispatcher, not the SSRF-safe one.
        dispatcher: getApiDispatcher(),
    })
    if (!resp.ok) throw new Error(`SearXNG search failed with status ${resp.status}`)

    // Cap the response body to prevent OOM from a slow-drip response.
    const sizeController = new AbortController()
    const limitedBody = wrapBodyWithSizeLimit(
        resp.body as ReadableStream<Uint8Array>,
        config.scraper.maxBytes,
        sizeController,
    )
    const chunks: Uint8Array[] = []
    const reader = limitedBody.getReader()
    while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

export async function searchSearXNG(
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchJson: (url: string, signal: AbortSignal) => Promise<unknown> = (url, s) => defaultFetchJson(url, config, s),
): Promise<MusicSourceOutcome> {
    if (!config.search.host) {
        return {
            source: 'searxng',
            status: 'unavailable',
            reason: 'SearXNG is not configured (SEARCH_HOST is empty)',
        }
    }

    const base = config.search.host.replace(/\/+$/, '')
    const url = new URL(`${base}/search`)
    // Deliberately only q + format: no engines, categories, or bangs.
    url.searchParams.set('q', query)
    url.searchParams.set('format', 'json')

    let data: unknown
    try {
        data = await fetchJson(url.toString(), signal)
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
