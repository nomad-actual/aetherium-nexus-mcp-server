import type { AetheriumConfig } from '../../types.ts'

/**
 * A single purchasable item found by a source (release, album, track, ...).
 * `artist` and `price` are best-effort: present when the source exposes them.
 */
export type MusicHit = {
    title: string
    artist?: string
    price?: string
    /** Optional item kind (e.g. 'release', 'track') when the source knows it. */
    kind?: string
    /**
     * Download formats confirmed on the release page (e.g. ['FLAC', 'MP3']).
     * Absent when the source could not confirm formats — never guessed.
     * Lossless formats (FLAC/ALAC/WAV/AIFF) are strongly preferred in
     * ranking, but lossy hits are still shown.
     */
    formats?: string[]
    url: string
}

/**
 * The outcome of querying one source.
 * - 'found': at least one hit (see `hits`)
 * - 'empty': the source answered successfully but had no matches
 * - 'unavailable': the source could not be queried (HTTP error, bot
 *   challenge, CAPTCHA, parse failure, network failure). The reason is
 *   surfaced to the operator/client so a block is never mistaken for a
 *   genuine "no results".
 */
export type MusicSourceOutcome =
    | { source: string; status: 'found'; hits: MusicHit[] }
    | { source: string; status: 'empty' }
    | { source: string; status: 'unavailable'; reason: string }

/**
 * A place the tool can search for music. Primary sources are the stores the
 * operator buys from; fallback sources are consulted only when every primary
 * source comes back empty (see getFallbackSources in index.ts).
 *
 * Implementations must never throw — all failures map to an
 * 'unavailable' outcome so one broken source cannot sink the whole search.
 * Fallback sources run only when no primary source returns hits.
 */
export interface IMusicSource {
    /** Stable identifier used in logs and tool output (e.g. 'bandcamp'). */
    id: string
    /** Human-readable name for tool output (e.g. 'Bandcamp'). */
    name: string
    search(query: string, config: AetheriumConfig, signal: AbortSignal): Promise<MusicSourceOutcome>
}
