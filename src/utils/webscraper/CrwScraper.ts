import type { AetheriumConfig, McpToolContent, ReadableWebpageContent } from '../../types.ts'
import { type IScraper } from './IScraper.ts'
import { capitalizeFirstLetter } from '../formatter.ts'
import logger from '../logger.ts'
import { normalizeWhitespace } from './normalizeWhitespace.ts'
import { crwScrape } from './crwClient.ts'
import { stripUrlUserinfo } from '../url.ts'

export default class CrwScraper implements IScraper {
    shouldAttempt(url: string): boolean {
        const lower = url.toLowerCase()
        if (!lower.match(/^https?:\/\//)) return false
        if (lower.match(/\.(pdf|zip|exe|mp3|mp4|webp|svg|jpg|jpeg|png)$/)) return false
        return true
    }

    async scrape(url: string, config: AetheriumConfig, signal: AbortSignal): Promise<any | null> {
        if (!config.scraper.crw.host) return null
        const startTime = Date.now()
        let json: import('./crwClient.ts').CrwScrapeResponse
        try {
            json = await crwScrape(url, config, signal, {
                formats: ['markdown'],
                onlyMainContent: config.scraper.crw.onlyMainContent,
                deadlineMs: config.scraper.timeout,
            })
        } catch (err) {
            logger.error({ url }, `[CrwScraper] Scrape failed: ${err instanceof Error ? err.message : String(err)}`)
            return null
        }

        if (!json.data) return null
        const markdown = (json.data.markdown || '').trim()
        if (!markdown) {
            logger.error({ url }, 'No content from CRW')
            return null
        }
        const metadata = json.data.metadata || {}
        const totalDuration = ((Date.now() - startTime) / 1000).toFixed(2)
        logger.debug({ url }, `[CrwScraper] CRW complete (${totalDuration}s)`)

        let content = normalizeWhitespace(markdown)

        const maxContentLength = config.scraper.contentLimit
        if (content.length > maxContentLength) {
            logger.debug(
                `Truncating content to paragraph closest to ${maxContentLength} characters`
            )

            const nextPos = content.indexOf('\n\n', maxContentLength)
            const truncIdx = nextPos === -1 ? maxContentLength : nextPos

            content = content.substring(0, truncIdx)
        }

        const altSiteName = capitalizeFirstLetter(new URL(url).hostname)

        return [{
            url: stripUrlUserinfo(url),
            title: metadata.title || '',
            lang: metadata.language || '',
            content,
            siteName: altSiteName,
            publishedTime: metadata.publishedTime || 'Published Date not found',
            scrapeDuration: totalDuration,
            meta: {
                description: metadata.description || '',
                sourceURL: metadata.sourceURL || stripUrlUserinfo(url),
                statusCode: metadata.statusCode,
                elapsedMs: metadata.elapsedMs,
            },
        }]
    }

    async buildResult(contents: ReadableWebpageContent[]): Promise<McpToolContent[]> {
        const [page] = contents

        const meta = page.meta || {}
        const metadata =
        `Content for: ${
            page.url
        } Language: ${
            page.lang || '(Not found)'
        } Date Published: ${
            page.publishedTime
        } Site Name: ${
            page.siteName
        } Title: ${
            page.title
        } Scrape Duration (sec): ${
            page.scrapeDuration || 'Unknown'
        } CRW Status: ${
            meta.statusCode ?? 'Unknown'
        }`

        return [
            { type: 'text', text: metadata },
            { type: 'text', text: page.content },
        ]
    }
}
