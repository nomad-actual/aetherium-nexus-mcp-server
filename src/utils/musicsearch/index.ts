import { bandcamp } from './sources/bandcamp.ts'
import { amazon } from './sources/amazon.ts'
import { beatport } from './sources/beatport.ts'
import type { IMusicSource } from './types.ts'

/**
 * Primary sources — the stores the operator buys music from. All are
 * queried in parallel on every music-search call. The array order is the
 * display weight: Bandcamp first (lossless, artist-friendly), Beatport
 * second (lossless), then the rest.
 */
export function getPrimarySources(): IMusicSource[] {
    return [bandcamp, beatport, amazon]
}

/**
 * Fallback sources — consulted when NO primary source returns results.
 * A blocked/unavailable primary also triggers the fallback pass: that
 * maximizes the chance of locating the release, and the tool output still
 * reports exactly which primaries could not be checked.
 *
 * This is the extension point for acquiring music by other means — e.g.
 * Discogs, Apple Music, SoundCloud, a label's store, or a P2P/alternative
 * marketplace. To add one:
 *
 *   1. Implement IMusicSource (see ./types.ts) in ./sources/<name>.ts.
 *      It must never throw — map every failure to an 'unavailable' outcome.
 *   2. Append the instance to the array below.
 *
 * No fallbacks are configured yet.
 */
export function getFallbackSources(): IMusicSource[] {
    return [
        // Example (once implemented):
        // discogs,
    ]
}
