import { amazon } from './sources/amazon.ts'
import { searxng } from './sources/searxng.ts'
import type { IMusicSource } from './types.ts'

/**
 * Primary sources. All are queried in parallel on every music-search
 * call. The array order is the display weight: SearXNG first (web-index
 * discovery, which survives the bot challenges that block the stores'
 * own /search pages), then Amazon Music's direct search.
 *
 * The direct Bandcamp and Beatport search sources were removed: their
 * /search pages serve bot challenges from datacenter IPs, while their
 * release pages still confirm price and format — so Bandcamp/Beatport
 * hits are discovered through SearXNG and enriched in ./enrich.ts.
 */
export function getPrimarySources(): IMusicSource[] {
    return [searxng, amazon]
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
    return []
}
