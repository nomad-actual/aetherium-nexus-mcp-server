import { fetch as undiciFetch } from 'undici'

import type { AetheriumConfig } from '../../types.ts'
import { getApiDispatcher, wrapBodyWithSizeLimit } from '../webscraper/dispatcher.ts'
import { assertFetchableUrl } from '../webscraper/ssrf.ts'
import { stripUrlUserinfo } from '../url.ts'
import { errorMessage } from './dom.ts'
import type { FetchedHtml } from './http.ts'
import logger from '../logger.ts'

/**
 * Music-specific CRW (Firecrawl-compatible) scraper.
 *
 * Renders a store's search page in CRW's browser and returns the RAW HTML —
 * the music sources parse the DOM directly, so the markdown/readability
 * transformation the website-scraper's CrwScraper applies would destroy the
 * result markup (script tags, price spans, result anchors).
 *
 * CRW fetches from its own network, which is why it often succeeds where a
 * direct fetch from this host is challenged (datacenter IPs). It is the
 * escalation path in fetchSearchPage (http.ts), not the primary one: the
 * direct fetch is free and keeps the query off a third-party service.
 */

/** True when a CRW host is configured (SCRAPER_CRW_HOST). */
export function crwConfigured(config: AetheriumConfig): boolean {
    return config.scraper.crw.host !== ''
}

type CrewScrapeResponse = {
    success: boolean
    data?: {
        markdown?: string | null
        html?: string | null
        rawHtml?: string | null
        metadata?: {
            title?: string
            statusCode?: number
        }
        warnings?: string[]
    }
    error?: string
    error_code?: string
}

/**
 * Best-effort read of at most `limit` bytes of a response body, for logging.
 * Never throws: an error body must not break the fetch.
 */
async function readErrorBodySnippet(
    body: ReadableStream<Uint8Array>,
    limit: number,
): Promise<string> {
    const chunks: Uint8Array[] = []
    let received = 0
    try {
        const reader = body.getReader()
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value)
            received += value.byteLength
            if (received >= limit) {
                await reader.cancel()
                break
            }
        }
    } catch {
        // Keep whatever was read so far.
    }
    return Buffer.concat(chunks).toString('utf8').slice(0, limit)
}

/**
 * Fetch the raw HTML of `url` rendered by CRW.
 *
 * Throws Error (human-readable reason) on any failure — not configured, SSRF
 * refusal, network error, CRW error, or an empty payload. Callers map
 * failures to an 'unavailable' outcome.
 */
export async function fetchHtmlViaCrew(
    url: string,
    config: AetheriumConfig,
    signal: AbortSignal,
): Promise<FetchedHtml> {
    const { host, apiKey, renderJs } = config.scraper.crw
    if (!host) {
        throw new Error('CRW is not configured (SCRAPER_CRW_HOST is empty)')
    }

    // Validate server-side before forwarding: CRW fetches from its own
    // network, so MCP-level SSRF checks do not apply there (F2).
    assertFetchableUrl(url)

    // Strip credentials before forwarding (F5).
    const safeUrl = stripUrlUserinfo(url)

    const endpoint = `${host.replace(/\/+$/, '')}/v1/scrape`
    logger.debug({ url }, `[MusicCrew] Scrape request via ${endpoint}`)

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`

    const body: Record<string, unknown> = {
        url: safeUrl,
        // Raw HTML, not markdown: the music parsers need the full DOM.
        // rawHtml is the page as served; html (cleaned) is what some
        // Firecrawl-compatible servers expose instead.
        formats: ['rawHtml', 'html'],
        // Force the full document: config.scraper.crw.onlyMainContent is for
        // the website-scraper tool and would strip the result markup we need.
        onlyMainContent: false,
        deadlineMs: config.music.timeout,
    }
    if (renderJs !== null) body.renderJs = renderJs

    let resp: Awaited<ReturnType<typeof undiciFetch>>
    try {
        resp = await undiciFetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal,
            // The endpoint is operator config (may be localhost), so this uses
            // the plain api dispatcher, not the SSRF-safe one (as CrwScraper).
            dispatcher: getApiDispatcher(),
        })
    } catch (err) {
        throw new Error(`CRW request failed: ${errorMessage(err)}`)
    }

    if (!resp.ok) {
        // Error bodies exist only for logging: cap at a few KB and never let
        // parsing break the fetch.
        const snippet = await readErrorBodySnippet(resp.body as ReadableStream<Uint8Array>, 8192)
        let errMsg = `Status ${resp.status}`
        try {
            const parsed: unknown = JSON.parse(snippet)
            if (parsed !== null && typeof parsed === 'object') {
                const obj = parsed as Record<string, unknown>
                errMsg =
                    (typeof obj.error === 'string' && obj.error !== '' ? obj.error : undefined) ??
                    (typeof obj.error_code === 'string' && obj.error_code !== '' ? obj.error_code : undefined) ??
                    errMsg
            }
        } catch {
            const raw = snippet.trim()
            if (raw !== '') errMsg = `Status ${resp.status}: ${raw.slice(0, 200)}`
        }
        throw new Error(`CRW returned ${errMsg}`)
    }

    // Cap the response body to prevent OOM from a slow-drip response: the
    // endpoint is user-configured and could be replaced by a malicious server.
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

    let json: CrewScrapeResponse
    try {
        json = JSON.parse(Buffer.concat(chunks).toString()) as CrewScrapeResponse
    } catch {
        throw new Error('CRW returned a non-JSON response')
    }

    if (!json.success || !json.data) {
        const code = json.error_code ? ` (${json.error_code})` : ''
        throw new Error(`CRW scrape failed: ${json.error || 'unknown error'}${code}`)
    }

    if (json.data.warnings?.length) {
        logger.warn({ url }, `[MusicCrew] Warnings from CRW: ${json.data.warnings.join('; ')}`)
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
