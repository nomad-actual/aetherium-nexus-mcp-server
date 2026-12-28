import { amazon } from './sources/amazon.ts'
import { searxng } from './sources/searxng.ts'
import type { IMusicSource } from './types.ts'

// Primary sources, run in parallel; order is display weight. SearXNG
// first (the stores' own /search pages block datacenter IPs), then
// Amazon's direct search. Bandcamp/Beatport hits come via SearXNG.
export function getPrimarySources(): IMusicSource[] {
    return [searxng, amazon]
}

// Fallback sources: run only when no primary returns hits. None yet;
// add an IMusicSource here (it must never throw).
export function getFallbackSources(): IMusicSource[] {
    return []
}
