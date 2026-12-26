import { fetch as undiciFetch } from 'undici'

import type { AetheriumConfig } from '../../types.ts'
import { getScrapeDispatcher } from '../webscraper/dispatcher.ts'
import { assertFetchableUrl } from '../webscraper/ssrf.ts'
import { BROWSER_HEADERS } from './http.ts'
import { cleanText, errorMessage, parseDocument } from './dom.ts'
import logger from '../logger.ts'

/**
 * Resolve a YouTube or Spotify URL into an artist/title search query.
 * Plain free text passes through unchanged. Resolution is best-effort:
 * any failure returns the original query, so the stores still run.
 */

export type MediaKind = 'youtube' | 'spotify'

export function detectMediaUrl(query: string): { kind: MediaKind; url: string } | null {
    let url: URL
    try {
        url = new URL(query.trim())
    } catch {
        return null
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

    const host = url.hostname.toLowerCase()
    if (host === 'youtu.be') {
        return url.pathname.split('/').filter(Boolean).length >= 1 ? { kind: 'youtube', url: url.toString() } : null
    }
    if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
        return /^\/(watch|shorts|embed|live|v)\b/.test(url.pathname) ? { kind: 'youtube', url: url.toString() } : null
    }
    if (host === 'open.spotify.com') {
        return /^\/(track|album|playlist|episode|show)\b/.test(url.pathname) ? { kind: 'spotify', url: url.toString() } : null
    }
    return null
}

/** Drop upload noise from a video/page title: '(Official Music Video)', '[Lyrics]', ' (HD)', ... */
export function cleanMediaTitle(title: string): string {
    return cleanText(
        title
            .replace(/\s*[\[(](?:official|lyric|audio|visualizer|hd|4k|explicit)[^)\]]*[)\]]/gi, '')
            .replace(/\s*[-–|]\s*(official|lyric|audio|visualizer).*/i, ''),
    )
}

type JsonFetcher = (url: string, signal: AbortSignal) => Promise<unknown>
type PageFetcher = (url: string, signal: AbortSignal) => Promise<string>

async function defaultFetchJson(url: string, signal: AbortSignal): Promise<unknown> {
    assertFetchableUrl(url)
    const resp = await undiciFetch(url, {
        signal,
        headers: { ...BROWSER_HEADERS, Accept: 'application/json' },
        dispatcher: getScrapeDispatcher(url),
    })
    if (!resp.ok) throw new Error(`oEmbed returned HTTP ${resp.status}`)
    return JSON.parse(await resp.text()) as unknown
}

async function defaultFetchPage(url: string, signal: AbortSignal): Promise<string> {
    assertFetchableUrl(url)
    const resp = await undiciFetch(url, {
        signal,
        headers: BROWSER_HEADERS,
        dispatcher: getScrapeDispatcher(url),
    })
    if (!resp.ok) throw new Error(`Page returned HTTP ${resp.status}`)
    return resp.text()
}

export type ResolveFetchers = { fetchJson?: JsonFetcher; fetchPage?: PageFetcher }

function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function stringField(record: Record<string, unknown> | null, field: string): string | undefined {
    const v = record?.[field]
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

async function resolveYouTube(url: string, signal: AbortSignal, fetchJson: JsonFetcher): Promise<string | undefined> {
    const oembed = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`
    const data = asRecord(await fetchJson(oembed, signal))
    const title = cleanMediaTitle(stringField(data, 'title') ?? '')
    if (!title) return undefined
    if (title.includes(' - ') || title.includes(' – ')) return title
    const author = stringField(data, 'author_name')?.replace(/\s*-\s*Topic$/i, '').trim()
    return author ? `${author} ${title}` : title
}

async function resolveSpotify(url: string, signal: AbortSignal, fetchers: Required<ResolveFetchers>): Promise<string | undefined> {
    // oEmbed first: it returns a title plus author without a page render.
    try {
        const data = asRecord(await fetchers.fetchJson(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}&format=json`, signal))
        const title = cleanMediaTitle(stringField(data, 'title') ?? '')
        const author = stringField(data, 'author_name')
        if (title) return author && !/\bby\b/i.test(title) ? `${author} ${title}` : title
    } catch {
        // Fall through to the page's meta tags.
    }

    const doc = parseDocument(await fetchers.fetchPage(url, signal))
    const ogTitle = cleanMediaTitle(
        doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? '',
    )
    const description = cleanText(doc.querySelector('meta[name="description"]')?.getAttribute('content'))
    // Spotify descriptions read "Artist · Song · Year"; the first segment
    // is the artist when the og:title alone is just the song.
    const artist = /^(.+?)\s·\s/.exec(description)?.[1]?.trim()
    if (ogTitle) return artist ? `${artist} ${ogTitle}` : ogTitle
    return undefined
}

export async function resolveMediaQuery(
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    fetchers: ResolveFetchers = {},
): Promise<string> {
    const detected = detectMediaUrl(query)
    if (!detected) return query

    const fetchJson = fetchers.fetchJson ?? defaultFetchJson
    const fetchPage = fetchers.fetchPage ?? defaultFetchPage
    const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(config.music.timeout)])
    try {
        const resolved =
            detected.kind === 'youtube'
                ? await resolveYouTube(detected.url, timeoutSignal, fetchJson)
                : await resolveSpotify(detected.url, timeoutSignal, { fetchJson, fetchPage })
        if (resolved) return resolved
    } catch (err) {
        logger.warn({ query, reason: errorMessage(err) }, '[MusicSearch] Media URL resolution failed, searching as free text')
    }
    return query
}
