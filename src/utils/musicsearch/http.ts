import { fetch as undiciFetch } from 'undici'

import type { AetheriumConfig } from '../../types.ts'
import { getScrapeDispatcher } from '../webscraper/dispatcher.ts'
import { assertFetchableUrl, getSsrfRefusalReason } from '../webscraper/ssrf.ts'
import { crwConfigured, fetchHtmlViaCrew } from './crew.ts'
import { errorMessage } from './dom.ts'
import logger from '../logger.ts'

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

/**
 * Fetch a single HTML document from a public store.
 *
 * Uses the shared SSRF-safe scrape dispatcher: the validated address is
 * pinned at connect time (no DNS rebinding), the response body is capped at
 * config.scraper.maxBytes at the dispatcher level (no slow-drip OOM), and
 * socket timeouts come from the scraper config.
 *
 * The body is always read — even for 4xx/5xx — because bot-detection
 * responses (Cloudflare challenges, Amazon "sorry" pages) arrive as
 * perfectly valid HTML bodies that the sources must inspect.
 *
 * Throws on network failure, SSRF refusal, timeout/abort, or an oversized
 * body. Sources catch these and report 'unavailable'.
 */
export async function fetchHtml(url: string, signal: AbortSignal, headers?: Record<string, string>): Promise<FetchedHtml> {
    assertFetchableUrl(url)

    const u = new URL(url)
    logger.debug({ url }, '[MusicSearch] Fetching')

    const resp = await undiciFetch(u.toString(), {
        signal,
        redirect: 'follow',
        headers: { ...BROWSER_HEADERS, ...headers },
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
    via: 'direct' | 'crew'
    /** Set when a CRW fallback was attempted but failed (the direct result is returned instead). */
    crewError?: string
}

export type SearchPageFetchers = {
    direct?: (url: string, signal: AbortSignal, headers?: Record<string, string>) => Promise<FetchedHtml>
    crew?: (url: string, config: AetheriumConfig, signal: AbortSignal) => Promise<FetchedHtml>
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
export function crewNote(crewError: string | undefined): string {
    return crewError ? ` The CRW fallback was also attempted and failed: ${crewError}.` : ''
}

/**
 * Fetch a store's search page: direct fetch first; when the direct attempt is
 * a network failure or looks like a bot-block, escalate to the music CRW
 * scraper (rendered from CRW's own network). A genuine results page — even
 * one with zero matches — is never re-fetched through CRW, and the returned
 * document is always the one the sources' own challenge detection will judge.
 *
 * `fetchers` is injectable for tests.
 */
export async function fetchSearchPage(
    url: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    headers?: Record<string, string>,
    fetchers: SearchPageFetchers = {},
): Promise<SearchPageFetch> {
    const direct = fetchers.direct ?? fetchHtml
    const crew = fetchers.crew ?? fetchHtmlViaCrew

    let directResult: FetchedHtml | null = null
    let directError: string | null = null
    try {
        directResult = await direct(url, signal, headers)
    } catch (err) {
        directError = getSsrfRefusalReason(err) ?? errorMessage(err)
    }

    if (directResult && !looksBlocked(directResult.status, directResult.html)) {
        return { ...directResult, via: 'direct' }
    }

    if (crwConfigured(config)) {
        try {
            const crewResult = await crew(url, config, signal)
            logger.info({ url }, '[MusicSearch] Search page fetched via CRW after a blocked/failed direct fetch')
            return { ...crewResult, via: 'crew' }
        } catch (err) {
            const reason = getSsrfRefusalReason(err) ?? errorMessage(err)
            logger.warn({ url, reason }, '[MusicSearch] CRW fallback failed')
            if (directResult) {
                return { ...directResult, via: 'direct', crewError: reason }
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
