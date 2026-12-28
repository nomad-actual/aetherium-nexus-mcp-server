import type { CallToolResult } from '@modelcontextprotocol/sdk/types.d.ts'
import z from 'zod'

import type { AetheriumConfig, ToolsDef } from '../types.ts'
import { getConfig } from '../utils/config.ts'
import { abort } from '../utils/promises.ts'
import logger from '../utils/logger.ts'
import { getFallbackSources, getPrimarySources } from '../utils/musicsearch/index.ts'
import { sortLosslessFirst } from '../utils/musicsearch/formats.ts'
import { resolveMediaQuery } from '../utils/musicsearch/resolve.ts'
import { errorMessage } from '../utils/musicsearch/dom.ts'
import type { IMusicSource, MusicSourceOutcome } from '../utils/musicsearch/types.ts'

type SourceSet = {
    primary: IMusicSource[]
    fallback: IMusicSource[]
}

type FoundOutcome = Extract<MusicSourceOutcome, { status: 'found' }>

/** Type guard so filter() narrows the outcome union (non-empty 'found'). */
function isFound(o: MusicSourceOutcome): o is FoundOutcome {
    return o.status === 'found' && o.hits.length > 0
}

/**
 * Run one source with its own timeout budget layered on top of the caller's
 * abort signal (client disconnect / global tool timeout). A source that
 * throws or times out becomes an 'unavailable' outcome, never a rejection —
 * one broken store must not sink the whole search. The timeout is enforced
 * here (not just passed down) so even a source that ignores its signal
 * cannot hang the whole search.
 */
async function runSource(
    source: IMusicSource,
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
): Promise<MusicSourceOutcome> {
    // Ref'd setTimeout (NOT AbortSignal.timeout — its timer is unref'd and the
    // deadline silently never fires when nothing else keeps the event loop
    // alive). Aborting the controller both enforces the budget and cancels the
    // source's in-flight fetch; cleared in finally so a fast source does not
    // hold the process open until the deadline.
    const controller = new AbortController()
    const timer = setTimeout(
        () => controller.abort(new Error(`${source.id} search timed out after ${config.music.timeout}ms`)),
        config.music.timeout,
    )
    const sourceSignal = AbortSignal.any([signal, controller.signal])
    try {
        return await abort(
            source.search(query, config, sourceSignal),
            sourceSignal,
            `${source.id} search timed out after ${config.music.timeout}ms`,
        )
    } catch (err) {
        logger.warn({ source: source.id, query }, `[MusicSearch] ${source.id} threw: ${errorMessage(err)}`)
        return { source: source.id, status: 'unavailable', reason: errorMessage(err) }
    } finally {
        clearTimeout(timer)
    }
}

async function runSources(
    sources: IMusicSource[],
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
): Promise<MusicSourceOutcome[]> {
    const settled = await Promise.allSettled(
        sources.map((s) => runSource(s, query, config, signal)),
    )
    return settled.map((r, i) =>
        r.status === 'fulfilled'
            ? r.value
            : { source: sources[i].id, status: 'unavailable', reason: errorMessage(r.reason) },
    )
}

/**
 * Full search: all primary sources in parallel; if not one of them finds
 * anything, the fallback sources are consulted.
 *
 * `sources` is injectable for tests; it defaults to the configured
 * registries.
 */
export async function runMusicSearch(
    query: string,
    config: AetheriumConfig,
    signal: AbortSignal,
    sources: SourceSet = { primary: getPrimarySources(), fallback: getFallbackSources() },
): Promise<{ primary: MusicSourceOutcome[]; fallback: MusicSourceOutcome[]; fallbackRan: boolean }> {
    const primary = await runSources(sources.primary, query, config, signal)

    const anyFound = primary.some((o) => o.status === 'found' && o.hits.length > 0)

    if (anyFound || sources.fallback.length === 0) {
        return { primary, fallback: [], fallbackRan: false }
    }

    // Nothing found on the primary stores: try the fallback sources
    // (other sites / other means of acquisition).
    logger.info({ query }, '[MusicSearch] No primary results, running fallback sources')
    const fallback = await runSources(sources.fallback, query, config, signal)
    return { primary, fallback, fallbackRan: true }
}

/** Render the per-source status lines, e.g. `- Amazon Music: unavailable (reason)`. */
function formatOutcomeLine(o: MusicSourceOutcome, nameById: Map<string, string>): string {
    const name = nameById.get(o.source) ?? o.source
    switch (o.status) {
        case 'found':
            return `- ${name}: ${o.hits.length} result(s)`
        case 'empty':
            return `- ${name}: no results`
        case 'unavailable':
            return `- ${name}: unavailable — ${o.reason}`
    }
}

function formatHits(o: FoundOutcome, nameById: Map<string, string>): string {
    const name = nameById.get(o.source) ?? o.source
    // Lossless hits first within a source (strong preference, not a filter).
    const hits = sortLosslessFirst(o.hits)
    const lines: string[] = [`## ${name} (${hits.length})`]
    hits.forEach((h, i) => {
        const who = h.artist ? ` — ${h.artist}` : ''
        const price = h.price ? ` [${h.price}]` : ''
        const kind = h.kind ? ` <${h.kind}>` : ''
        const formats = h.formats ? ` [${h.formats.join(', ')}]` : ' [format not confirmed]'
        lines.push(`${i + 1}. ${h.title}${who}${kind}${price}${formats}`)
        lines.push(`   ${h.url}`)
    })
    return lines.join('\n')
}

/**
 * Format the final tool output. Pure function of the outcomes so it can be
 * unit-tested without any network.
 */
export function formatMusicSearch(
    query: string,
    result: { primary: MusicSourceOutcome[]; fallback: MusicSourceOutcome[]; fallbackRan: boolean },
    nameById: Map<string, string>,
): CallToolResult {
    const allOutcomes = [...result.primary, ...result.fallback]
    const found = allOutcomes.filter(isFound)
    const totalHits = found.reduce((n, o) => n + o.hits.length, 0)

    const parts: string[] = []
    parts.push(`Music search: "${query}"`)
    parts.push('')

    if (found.length > 0) {
        const foundNames = found.map((o) => nameById.get(o.source) ?? o.source).join(', ')
        parts.push(`Found ${totalHits} result(s) on ${found.length} of ${allOutcomes.length} source(s): ${foundNames}.`)
        parts.push('')
        for (const o of found) {
            parts.push(formatHits(o, nameById))
            parts.push('')
        }

        const notFound = allOutcomes.filter((o) => !isFound(o))
        if (notFound.length > 0) {
            parts.push('Other sources:')
            for (const o of notFound) parts.push(formatOutcomeLine(o, nameById))
        }
    } else {
        parts.push(`No results found on any source for "${query}".`)
        parts.push('')
        parts.push('Source status:')
        for (const o of allOutcomes) parts.push(formatOutcomeLine(o, nameById))
        parts.push('')
        if (result.fallbackRan) {
            parts.push('Fallback sources were consulted and also found nothing.')
        } else if (result.fallback.length === 0) {
            parts.push(
                'No fallback sources are configured yet. Add more stores in ' +
                'src/utils/musicsearch/index.ts (getFallbackSources) to widen the search.',
            )
        }
    }

    // Operational failure: nothing was even checkable.
    const allUnavailable =
        allOutcomes.length > 0 && allOutcomes.every((o) => o.status === 'unavailable')

    return {
        content: [{ type: 'text', text: parts.join('\n') }],
        ...(allUnavailable ? { isError: true } : {}),
    }
}

export async function musicSearch(
    args: Record<string, unknown>,
    config: AetheriumConfig,
    signal: AbortSignal,
): Promise<CallToolResult> {
    const query = (args.query as string).trim()
    if (!query) {
        return {
            content: [{ type: 'text', text: 'Query must not be empty.' }],
            isError: true,
        }
    }

    // A YouTube/Spotify URL resolves to an artist/title query first;
    // plain free text passes through unchanged.
    const resolvedQuery = await resolveMediaQuery(query, config, signal)
    if (resolvedQuery !== query) {
        logger.info({ from: query, to: resolvedQuery }, '[MusicSearch] Resolved media URL to a search query')
    }
    const start = Date.now()
    const result = await runMusicSearch(resolvedQuery, config, signal)
    const duration = ((Date.now() - start) / 1000).toFixed(2)

    const nameById = new Map<string, string>()
    for (const s of [...getPrimarySources(), ...getFallbackSources()]) {
        nameById.set(s.id, s.name)
    }

    logger.info(
        { query, duration, sources: result.primary.length + result.fallback.length },
        '[MusicSearch] Complete',
    )

    const out = formatMusicSearch(resolvedQuery, result, nameById)
    return {
        ...out,
        content: [
            { type: 'text', text: `Completed in ${duration}s.` },
            ...out.content,
        ],
    }
}

export function buildMusicSearchTool(): ToolsDef {
    return {
        name: 'music-search',
        config: {
            title: 'Music Search',
            description:
                'Searches music via the SearXNG web index first (Bandcamp and Beatport hits are discovered there, ' +
                'since their own search pages block datacenter IPs), then Amazon Music directly, and returns purchase ' +
                'links with confirmed download formats where available. Lossless formats are ' +
                'preferred but lossy results still show. Accepts free text or a YouTube/Spotify URL, which is resolved to ' +
                'an artist/title query first. If the primary stores find nothing, configured fallback sources are consulted ' +
                'as a second pass.',
            inputSchema: {
                query: z
                    .string()
                    .describe('Artist, track or free-text query, or a YouTube/Spotify URL to resolve first')
                    .trim()
                    .nonempty(),
            },
            annotations: {
                readOnlyHint: true,
                openWorldHint: true,
            },
        },
        handler: async (args: Record<string, unknown>, signal: AbortSignal) => {
            const config = getConfig()
            return musicSearch(args, config, signal)
        },
    }
}
