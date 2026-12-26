import { JSDOM } from 'jsdom'

/**
 * Parse an HTML string into a Document. No resources are loaded (the HTML
 * was already fetched), so this is a pure DOM build.
 */
export function parseDocument(html: string): Document {
    return new JSDOM(html).window.document
}

/** Collapse whitespace and trim; null-safe. */
export function cleanText(s: string | null | undefined): string {
    return (s ?? '').replace(/\s+/g, ' ').trim()
}

export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err)
}

/** Keep first occurrence per key. */
export function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
    const seen = new Set<string>()
    const out: T[] = []
    for (const item of items) {
        const k = key(item)
        if (seen.has(k)) continue
        seen.add(k)
        out.push(item)
    }
    return out
}

/** Capitalize the first letter of each dash-separated word: 'daft-punk' → 'Daft Punk'. */
export function prettifySlug(slug: string): string {
    return slug
        .split('-')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ')
}
