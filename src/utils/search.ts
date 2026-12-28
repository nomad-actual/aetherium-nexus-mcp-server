import { fetch as undiciFetch } from 'undici'

import type { AetheriumConfig } from '../types.ts'
import { getApiDispatcher, wrapBodyWithSizeLimit } from './webscraper/dispatcher.ts'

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
): Promise<unknown> {
    const base = config.search.host.replace(/\/+$/, '')
    const url = new URL(`${base}/search`)
    url.searchParams.set('q', query)
    url.searchParams.set('format', 'json')
    const resp = await undiciFetch(url.toString(), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(config.search.timeout)]),
        headers: { Accept: 'application/json' },
        dispatcher: getApiDispatcher(),
    })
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
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}
