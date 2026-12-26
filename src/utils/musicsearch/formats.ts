import type { MusicHit } from './types.ts'

/**
 * Audio formats we recognise, in display order (lossless first).
 * A hit's `formats` list is always normalised to this order, deduped.
 */
export const KNOWN_FORMATS = ['FLAC', 'ALAC', 'WAV', 'AIFF', 'MP3', 'OGG', 'AAC'] as const

export type AudioFormat = (typeof KNOWN_FORMATS)[number]

/** Lossless formats: no audio data is discarded during encoding. */
export const LOSSLESS_FORMATS: ReadonlySet<string> = new Set(['FLAC', 'ALAC', 'WAV', 'AIFF'])

/** True when a format is lossless. */
export function isLosslessFormat(format: string): boolean {
    return LOSSLESS_FORMATS.has(format.toUpperCase())
}

/** True when the hit confirms at least one lossless format. */
export function hasLossless(hit: MusicHit): boolean {
    return (hit.formats ?? []).some(isLosslessFormat)
}

/**
 * Extract known audio formats from free text (buy-panel copy, JSON blobs).
 * Matches whole words only, so 'MP3 320' yields MP3 and 'FLAC' never
 * matches inside a longer word. Returns formats in KNOWN_FORMATS order.
 */
export function extractFormats(text: string): AudioFormat[] {
    const found = new Set<AudioFormat>()
    for (const format of KNOWN_FORMATS) {
        if (new RegExp(`\\b${format}\\b`, 'i').test(text)) found.add(format)
    }
    return KNOWN_FORMATS.filter((f) => found.has(f))
}

/**
 * Stable sort: hits with a confirmed lossless format first, the rest keep
 * their source order. Lossless is a strong preference, never a filter.
 */
export function sortLosslessFirst<T extends MusicHit>(hits: T[]): T[] {
    return [...hits].sort((a, b) => Number(hasLossless(b)) - Number(hasLossless(a)))
}
