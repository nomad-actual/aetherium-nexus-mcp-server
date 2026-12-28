import type { AetheriumConfig } from '../../types.ts'
import { fetchSearchPage } from './http.ts'
import { extractFormats } from './formats.ts'
import { parseDocument } from './dom.ts'
import type { MusicHit } from './types.ts'

/**
 * Release-page enrichment for hits discovered by other means (today:
 * the SearXNG source). The direct Bandcamp/Beatport search sources were
 * removed — their /search pages block datacenter IPs — but the release
 * pages themselves still confirm price and download formats, so those
 * parsers live here. All enrichment is best-effort: a failed fetch
 * leaves the hit untouched, so formats stay unconfirmed, never guessed.
 */

type ReleasePageFetcher = (url: string, signal: AbortSignal) => Promise<string>

// ---------------------------------------------------------------------------
// Bandcamp
// ---------------------------------------------------------------------------

const defaultBandcampReleasePageFetcher =
    (config: AetheriumConfig): ReleasePageFetcher =>
    async (url, signal) => {
        const fetched = await fetchSearchPage(url, config, signal)
        if (fetched.status >= 400) throw new Error(`Bandcamp returned HTTP ${fetched.status}`)
        return fetched.html
    }

/**
 * Confirm download formats (and price, when the search path lacked it) by
 * opening each release page. Hits are fetched in parallel under the
 * caller's signal.
 */
export async function enrichBandcampHits(
    hits: MusicHit[],
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchPage: ReleasePageFetcher = defaultBandcampReleasePageFetcher(config),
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
 * first price shown in the buy/download area. Returns only what the page
 * actually shows: no formats found means unconfirmed, not MP3.
 */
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

const defaultBeatportReleasePageFetcher =
    (config: AetheriumConfig): ReleasePageFetcher =>
    async (url, signal) => {
        const fetched = await fetchSearchPage(url, config, signal)
        if (fetched.status >= 400) throw new Error(`Beatport returned HTTP ${fetched.status}`)
        return fetched.html
    }

/**
 * Confirm download formats by opening each release/track page. Hits are
 * fetched in parallel under the caller's signal.
 */
export async function enrichBeatportHits(
    hits: MusicHit[],
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchPage: ReleasePageFetcher = defaultBeatportReleasePageFetcher(config),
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
