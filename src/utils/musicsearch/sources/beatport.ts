import type { AetheriumConfig } from '../../../types.ts'
import { crewNote, fetchSearchPage } from '../http.ts'
import { extractFormats } from '../formats.ts'
import { cleanText, dedupeBy, errorMessage, parseDocument, prettifySlug } from '../dom.ts'
import { getSsrfRefusalReason } from '../../webscraper/ssrf.ts'
import logger from '../../logger.ts'
import type { IMusicSource, MusicHit, MusicSourceOutcome } from '../types.ts'

const SITE_BASE = 'https://www.beatport.com'

/**
 * Beatport's /search page is a Next.js SSR page, so when Cloudflare lets the
 * request through the initial HTML carries the results in the
 * `__NEXT_DATA__` JSON (the client then re-fetches them from
 * api.beatport.com/search/v1 with a session token — the API itself is
 * auth-gated, which is why we parse the SSR payload instead).
 *
 * Three parse strategies:
 *   1. __NEXT_DATA__ dehydrated state — the current search page ships the
 *      results in the React Query cache: pageProps.dehydratedState.queries[]
 *      → state.data = { releases: { data: [...] }, tracks: { data: [...] },
 *      artists: { data: [...] } }. Items carry ids, names, artists and
 *      prices but no URLs; we reconstruct them as /release|track|artist/
 *      <slug>/<id> — the numeric id dominates resolution, so the slugified
 *      name is cosmetic (verified live: a wrong slug + right id still 200s).
 *   2. __NEXT_DATA__ legacy shape — walk pageProps for the first array of
 *      result-shaped objects (string `url` + `name`), map to hits.
 *   3. Anchor fallback — harvest /release/, /track/ and /artist/ links.
 *
 * From datacenter IPs Cloudflare answers with a "Just a moment..." JS
 * challenge; we detect it and report 'unavailable'.
 */
export const beatport: IMusicSource = {
    id: 'beatport',
    name: 'Beatport',
    async search(query: string, config: AetheriumConfig, signal: AbortSignal): Promise<MusicSourceOutcome> {
        const url = new URL(`${SITE_BASE}/search`)
        url.searchParams.set('q', query)

        let status: number
        let html: string
        let crewError: string | undefined
        try {
            const fetched = await fetchSearchPage(url.toString(), config, signal)
            status = fetched.status
            html = fetched.html
            crewError = fetched.crewError
        } catch (err) {
            const refusal = getSsrfRefusalReason(err)
            const reason = refusal ?? errorMessage(err)
            logger.warn({ query, reason }, '[Beatport] Search failed')
            return { source: this.id, status: 'unavailable', reason }
        }

        if (html.includes('Just a moment') || /challenges\.cloudflare\.com/i.test(html)) {
            return {
                source: this.id,
                status: 'unavailable',
                reason:
                    'Beatport served a Cloudflare JavaScript challenge. ' +
                    'Typical for datacenter IPs — try from a residential connection' +
                    (crewError ? '.' : ', or configure CRW (SCRAPER_CRW_HOST) to render the page server-side.') +
                    crewNote(crewError),
            }
        }

        if (status >= 400) {
            return { source: this.id, status: 'unavailable', reason: `Beatport returned HTTP ${status}` + crewNote(crewError) }
        }

        const hits = parseBeatportResults(html, config.music.maxResults)
        if (hits.length === 0) {
            return { source: this.id, status: 'empty' }
        }
        return { source: this.id, status: 'found', hits: await enrichBeatportHits(hits, config, signal) }
    },
}

/** Fetches a release/track page and returns its HTML; throws on HTTP/network failure. */
type ReleasePageFetcher = (url: string, signal: AbortSignal) => Promise<string>

const defaultReleasePageFetcher =
    (config: AetheriumConfig): ReleasePageFetcher =>
    async (url, signal) => {
        const fetched = await fetchSearchPage(url, config, signal)
        if (fetched.status >= 400) throw new Error(`Beatport returned HTTP ${fetched.status}`)
        return fetched.html
    }

/**
 * Confirm download formats by opening each release/track page.
 * Best-effort: a failed fetch leaves the hit untouched, so formats stay
 * unconfirmed rather than guessed. Hits are fetched in parallel under
 * the caller's signal.
 */
export async function enrichBeatportHits(
    hits: MusicHit[],
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchPage: ReleasePageFetcher = defaultReleasePageFetcher(config),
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

/**
 * Parse a Beatport release/track page for the download formats it offers.
 * Looks first in the __NEXT_DATA__ payload (downloadFormats / formats
 * arrays), then in download/format DOM areas. Returns undefined when the
 * page shows no formats — never guessed.
 */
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

export function parseBeatportResults(html: string, maxResults: number): MusicHit[] {
    // Strategy 1: the SSR __NEXT_DATA__ payload.
    const m = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)
    if (m) {
        try {
            const data: unknown = JSON.parse(m[1])
            const pageProps: unknown =
                (data as { props?: { pageProps?: unknown } })?.props?.pageProps ?? data

            // 1a: current search page — React Query dehydrated state.
            const dehydrated = findDehydratedSearchResults(pageProps)
            if (dehydrated && dehydrated.length > 0) {
                return dedupeBy(dehydrated, (h) => h.url).slice(0, maxResults)
            }

            // 1b: legacy shape — first array of {url, name} objects.
            const hits = findSearchResults(pageProps)
            if (hits && hits.length > 0) {
                return dedupeBy(hits, (h) => h.url).slice(0, maxResults)
            }
        } catch (err) {
            logger.warn(`[Beatport] __NEXT_DATA__ parse failed: ${errorMessage(err)}`)
        }
    }

    // Strategy 2: anchor harvest of release/track/artist pages.
    return parseBeatportAnchors(html, maxResults)
}

// ---------------------------------------------------------------------------
// Strategy 1a: React Query dehydrated state (current search page)
// ---------------------------------------------------------------------------

/**
 * Find the search results in the dehydrated React Query cache. The query key
 * may change, so instead of matching 'search-all' we look for any query whose
 * state.data carries the { releases/tracks/artists: { data: [...] } } shape.
 */
function findDehydratedSearchResults(pageProps: unknown): MusicHit[] | null {
    const ds = (pageProps as { dehydratedState?: unknown })?.dehydratedState
    const queries = (ds as { queries?: unknown })?.queries
    if (!Array.isArray(queries)) return null
    for (const q of queries) {
        const payload = (q as { state?: { data?: unknown } })?.state?.data
        const hits = mapDehydratedSearchPayload(payload)
        if (hits && hits.length > 0) return hits
    }
    return null
}

function mapDehydratedSearchPayload(payload: unknown): MusicHit[] | null {
    if (!isPlainObject(payload)) return null

    const hits: MusicHit[] = []
    let sawSection = false

    const section = (key: 'releases' | 'tracks' | 'artists'): unknown[] | null => {
        const s = payload[key]
        const arr = s && isPlainObject(s) ? s.data : undefined
        if (!Array.isArray(arr)) return null
        sawSection = true
        return arr
    }

    // Releases, then tracks, then artists (artists are context, not purchases).
    for (const r of section('releases') ?? []) {
        if (!isPlainObject(r)) continue
        const id = r.release_id
        const name = r.release_name
        if (typeof id !== 'number' || typeof name !== 'string' || !name) continue
        hits.push({
            title: name,
            artist: beatportArtistNames(r.artists),
            price: beatportPrice(r.price),
            kind: 'release',
            url: `https://www.beatport.com/release/${slugify(name)}/${id}`,
        })
    }
    for (const tr of section('tracks') ?? []) {
        if (!isPlainObject(tr)) continue
        const id = tr.track_id
        const name = tr.track_name
        if (typeof id !== 'number' || typeof name !== 'string' || !name) continue
        hits.push({
            title: name,
            artist: beatportArtistNames(tr.artists),
            price: beatportPrice(tr.price),
            kind: 'track',
            url: `https://www.beatport.com/track/${slugify(name)}/${id}`,
        })
    }
    for (const a of section('artists') ?? []) {
        if (!isPlainObject(a)) continue
        const id = a.artist_id
        const name = a.artist_name
        if (typeof id !== 'number' || typeof name !== 'string' || !name) continue
        hits.push({
            title: name,
            kind: 'artist',
            artist: name,
            url: `https://www.beatport.com/artist/${slugify(name)}/${id}`,
        })
    }

    return sawSection ? hits : null
}

function beatportArtistNames(a: unknown): string | undefined {
    if (!Array.isArray(a)) return undefined
    const names = a
        .filter((x): x is { artist_name: string } =>
            !!x && typeof x === 'object' && typeof (x as Record<string, unknown>).artist_name === 'string')
        .map((x) => x.artist_name)
    return names.length > 0 ? names.join(', ') : undefined
}

function beatportPrice(p: unknown): string | undefined {
    if (!p || typeof p !== 'object') return undefined
    const o = p as Record<string, unknown>
    if (typeof o.display === 'string' && o.display) return o.display
    if (typeof o.value === 'number' && Number.isFinite(o.value)) {
        const sym = typeof o.symbol === 'string' && o.symbol ? o.symbol : '$'
        return `${sym}${o.value.toFixed(2)}`
    }
    return undefined
}

/** 'Discovery' → 'discovery'. The slug is cosmetic — the numeric id dominates URL resolution. */
function slugify(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function parseBeatportAnchors(html: string, maxResults: number): MusicHit[] {
    const doc = parseDocument(html)
    const anchors = Array.from(doc.querySelectorAll('a[href]'))

    const candidates: MusicHit[] = []
    for (const a of anchors) {
        const rawHref = a.getAttribute('href')
        if (!rawHref) continue

        let url: URL
        try {
            url = new URL(rawHref, SITE_BASE)
        } catch {
            continue
        }
        if (url.hostname !== 'www.beatport.com' && !url.hostname.endsWith('.beatport.com')) continue

        const segments = url.pathname.split('/').filter(Boolean)
        // Accept /release|track|artist/... and locale-prefixed /en/release/...
        let kind: string | undefined
        let restStart = 1
        if (['release', 'track', 'artist'].includes(segments[0])) {
            kind = segments[0]
        } else if (
            segments.length > 1 &&
            /^[a-z]{2}(-[a-z]{2})?$/.test(segments[0]) &&
            ['release', 'track', 'artist'].includes(segments[1])
        ) {
            kind = segments[1]
            restStart = 2
        }
        if (!kind || segments.length < restStart + 1) continue

        const title = cleanText(a.getAttribute('title')) || cleanText(a.textContent)
        if (!title) continue

        candidates.push({
            title,
            kind,
            artist: kind === 'artist' ? prettifySlug(segments[restStart]) : undefined,
            url: url.toString(),
        })
    }

    return dedupeBy(candidates, (h) => h.url).slice(0, maxResults)
}

/**
 * Depth-bounded search for the first array of result-shaped objects in the
 * __NEXT_DATA__ payload. Beatport's pageProps nesting may change; the
 * "array of {url, name} objects" shape is the stable part.
 */
function findSearchResults(node: unknown, depth = 0): MusicHit[] | null {
    if (depth > 8 || node === null || node === undefined) return null

    if (Array.isArray(node)) {
        if (node.length === 0 || node.length > 200) return null
        const objs = node.filter(isPlainObject)
        if (objs.length < Math.max(1, Math.floor(node.length / 2))) return null
        const shaped = objs.filter(
            (o) => typeof o.url === 'string' && (typeof o.name === 'string' || typeof o.title === 'string'),
        )
        if (shaped.length < Math.max(1, Math.floor(objs.length / 2))) return null

        const hits: MusicHit[] = []
        for (const o of shaped) {
            const rawUrl = o.url as string
            let url: URL
            try {
                url = new URL(rawUrl, SITE_BASE)
            } catch {
                continue
            }
            hits.push({
                title: (typeof o.name === 'string' ? o.name : (o.title as string)).trim(),
                artist: pickArtist(o),
                price: pickPrice(o),
                kind: typeof o.type === 'string' ? o.type : undefined,
                url: url.toString(),
            })
        }
        return hits.length > 0 ? hits : null
    }

    if (isPlainObject(node)) {
        for (const value of Object.values(node)) {
            const found = findSearchResults(value, depth + 1)
            if (found) return found
        }
    }
    return null
}

function pickArtist(o: Record<string, unknown>): string | undefined {
    const a = o.artist
    if (typeof a === 'string' && a) return a
    if (a && typeof a === 'object' && typeof (a as Record<string, unknown>).name === 'string') {
        return ((a as Record<string, unknown>).name as string)
    }
    return undefined
}

function pickPrice(o: Record<string, unknown>): string | undefined {
    const p = o.price
    if (typeof p === 'string' && p) return p
    if (typeof p === 'number' && Number.isFinite(p)) return `$${p.toFixed(2)}`
    if (p && typeof p === 'object') {
        const d = (p as Record<string, unknown>).display
        if (typeof d === 'string' && d) return d
    }
    return undefined
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
}
