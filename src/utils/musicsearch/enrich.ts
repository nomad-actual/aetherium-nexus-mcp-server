import type { AetheriumConfig } from '../../types.ts'
import { fetchSearchPage } from './http.ts'
import { extractFormats } from './formats.ts'
import { parseDocument } from './dom.ts'
import type { MusicHit } from './types.ts'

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
