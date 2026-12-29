import { fetch as undiciFetch } from 'undici'

import type { AetheriumConfig } from '../types.ts'
import { getApiDispatcher, wrapBodyWithSizeLimit } from './webscraper/dispatcher.ts'

/** One result from a SearXNG JSON search (fields used by callers first). */
export type SearXNGSearchResult = {
    url: string
    title: string
    content: string
    engine?: string
    template?: string
    parsed_url?: string[]
    img_src?: string
    thumbnail?: string
    priority?: string
    engines?: string[]
    positions?: number[]
    score?: number
    category?: string
    publishedDate?: string | null
    iframe_src?: string | null
}

/** The SearXNG `/search?format=json` response shape. */
export type SearXNGResponse = {
    query: string
    results: SearXNGSearchResult[]
    answers?: unknown[]
    corrections?: string[]
    infoboxes?: unknown[]
    suggestions?: string[]
    unresponsive_engines?: [string, string][]
    number_of_results?: number
    [key: string]: unknown
}

/**
 * One SearXNG JSON search. Sends only `q` and `format=json` — no engines,
 * categories, or bangs; the instance config chooses the engines.
 * SEARCH_HOST is operator config (may be localhost/LAN), so the plain
 * API dispatcher is used and no SSRF pre-check applies.
 */
export async function fetchSearXNGJson(
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
): Promise<SearXNGResponse> {
    const base = config.search.host.replace(/\/+$/, '')
    const url = new URL(`${base}/search`)
    url.searchParams.set('q', query)
    url.searchParams.set('format', 'json')
    // Ref'd timer (not AbortSignal.timeout, whose timer is unref'd and
    // may never fire when nothing else keeps the loop alive).
    const controller = new AbortController()
    const timer = setTimeout(
        () => controller.abort(new Error(`SearXNG search timed out after ${config.search.timeout}ms`)),
        config.search.timeout,
    )
    let resp: Awaited<ReturnType<typeof undiciFetch>>
    try {
        resp = await undiciFetch(url.toString(), {
            signal: AbortSignal.any([signal, controller.signal]),
        headers: { Accept: 'application/json' },
            dispatcher: getApiDispatcher(),
        })
    } finally {
        clearTimeout(timer)
    }
    if (!resp.ok) throw new Error(`SearXNG search failed with status ${resp.status}`)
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
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object') {
        throw new Error('SearXNG returned a non-object response')
    }
    return parsed as SearXNGResponse
}
