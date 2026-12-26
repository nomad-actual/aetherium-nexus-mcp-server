import type { AetheriumConfig } from '../../../types.ts'
import { crewNote, fetchSearchPage } from '../http.ts'
import { cleanText, dedupeBy, errorMessage, parseDocument } from '../dom.ts'
import { getSsrfRefusalReason } from '../../webscraper/ssrf.ts'
import logger from '../../logger.ts'
import type { IMusicSource, MusicHit, MusicSourceOutcome } from '../types.ts'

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
        const host = (config.music.amazonHost || DEFAULT_AMAZON_HOST).replace(/\/+$/, '')
        const url = new URL(`${host}/s`)
        url.searchParams.set('k', query)
        url.searchParams.set('i', DEPARTMENT)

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
            logger.warn({ query, reason }, '[Amazon] Search failed')
            return { source: this.id, status: 'unavailable', reason }
        }

        const blockReason = amazonBlockReason(status, html)
        if (blockReason) {
            return { source: this.id, status: 'unavailable', reason: blockReason + crewNote(crewError) }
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
