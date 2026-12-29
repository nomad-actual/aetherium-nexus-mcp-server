import type { AetheriumConfig } from '../../types.ts'
import logger from '../logger.ts'
import { fetch as undiciFetch } from 'undici'
import { getApiDispatcher, wrapBodyWithSizeLimit } from './dispatcher.ts'
import { assertFetchableUrl } from './ssrf.ts'
import { stripUrlUserinfo } from '../url.ts'

/**
 * Best-effort read of at most `limit` bytes of a response body, for logging.
 * Never throws: an error body must not break the scrape, and a slow-drip body
 * is bounded by the api dispatcher's bodyTimeout.
 */
export async function readErrorBodySnippet(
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

export type CrwScrapeResponse = {
    success: boolean
    data?: {
        markdown?: string | null
        html?: string | null
        rawHtml?: string | null
        metadata?: {
            title?: string
            description?: string
            sourceURL?: string
            language?: string
            publishedTime?: string
            statusCode?: number
            renderedWith?: string
            elapsedMs?: number
        }
        warnings?: string[]
    }
    error?: string
    error_code?: string
}

/** True when a CRW host is configured (SCRAPER_CRW_HOST). */
export function crwConfigured(config: AetheriumConfig): boolean {
    return config.scraper.crw.host !== ''
}

export type CrwScrapeOptions = {
    formats: string[]
    onlyMainContent: boolean
    deadlineMs: number
}

/**
 * One POST to the CRW (Firecrawl-compatible) /v1/scrape endpoint.
 * Throws on network failure, SSRF refusal, HTTP error, non-JSON, or a
 * failed scrape. The endpoint is operator config (may be localhost), so
 * the plain API dispatcher is used, not the SSRF-safe one.
 */
export async function crwScrape(
    url: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    options: CrwScrapeOptions,
): Promise<CrwScrapeResponse> {
    const { host, apiKey, renderJs } = config.scraper.crw
    if (!host) throw new Error('CRW is not configured (SCRAPER_CRW_HOST is empty)')
    assertFetchableUrl(url)
    const safeUrl = stripUrlUserinfo(url)
    const endpoint = `${host.replace(/\/+$/, '')}/v1/scrape`
    logger.debug({ url }, `[CrwClient] Scrape request via ${endpoint}`)

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const body: Record<string, unknown> = { url: safeUrl, ...options }
    if (renderJs !== null) body.renderJs = renderJs

    let resp: Awaited<ReturnType<typeof undiciFetch>>
    try {
        resp = await undiciFetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal,
            dispatcher: getApiDispatcher(),
        })
    } catch (err) {
        throw new Error(`CRW request failed: ${err instanceof Error ? err.message : String(err)}`)
    }

    if (!resp.ok) {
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

    let json: CrwScrapeResponse
    try {
        json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as CrwScrapeResponse
    } catch {
        throw new Error('CRW returned a non-JSON response')
    }
    if (!json.success || !json.data) {
        const code = json.error_code ? ` (${json.error_code})` : ''
        throw new Error(`CRW scrape failed: ${json.error || 'unknown error'}${code}`)
    }
    if (json.data.warnings?.length) {
        logger.warn({ url }, `[CrwClient] Warnings from CRW: ${json.data.warnings.join('; ')}`)
    }
    return json
}
