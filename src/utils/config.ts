import { find } from 'geo-tz'
import type { AetheriumConfig, UnitStyle } from '../types.ts';
import logger from './logger.ts';

// Some env loaders (notably Docker Compose `env_file`) keep the whole
// `KEY=value  # note` line as the value, while Node's --env-file and
// dotenv strip the comment. Strip a ` #...` suffix (and trim) from
// values that cannot legitimately contain it, so both loaders agree.
export function stripEnvComment(value: string | undefined): string {
    if (!value) return ''
    const hashIndex = value.indexOf(' #')
    return (hashIndex === -1 ? value : value.slice(0, hashIndex)).trim()
}

function isHttpUrl(value: string): boolean {
    try {
        const url = new URL(value)
        return url.protocol === 'http:' || url.protocol === 'https:'
    } catch {
        return false
    }
}

function parseMonthStyle(monthStyle: string): UnitStyle {
    switch (monthStyle.toLowerCase()) {
        case 'long':
            return 'long';
        case 'narrow':
            return 'narrow';
        default:
            return 'short';
    }
}

let config: AetheriumConfig | null = null;

export function getConfig(): AetheriumConfig {
    if (config) {
        return config
    }

    const mcpServerPort = parseInt(process.env.MCP_SERVER_PORT || '', 10) || 3000;
    const mcpServerHost = stripEnvComment(process.env.MCP_SERVER_HOST) || 'localhost';
    const mcpServerCorsCorsAllowedOrigins = stripEnvComment(process.env.MCP_SERVER_CORS_ALLOWED_ORIGINS) ? stripEnvComment(process.env.MCP_SERVER_CORS_ALLOWED_ORIGINS).split('|') : [];
    const mcpServerCorsCorsAllowedHosts = stripEnvComment(process.env.MCP_SERVER_CORS_ALLOWED_HOSTS) ? stripEnvComment(process.env.MCP_SERVER_CORS_ALLOWED_HOSTS).split('|') : [];
    const mcpServerAuthToken = process.env.MCP_SERVER_AUTH_TOKEN || '';
    const mcpServerTitle = process.env.MCP_SERVER_TITLE || 'Default MCP server';
    const mcpServerVersion = process.env.MCP_SERVER_VERSION || 'dev';
    const toolCallTimeout = parseInt(process.env.TOOL_CALL_TIMEOUT || '', 10) || 30_000;

    const lat = parseFloat(process.env.DEFAULT_LOCATION_LAT || '') || 34.052235;
    const lon = parseFloat(process.env.DEFAULT_LOCATION_LON || '') || -118.243683;
    const timezone = find(lat, lon)[0] || 'America/Los_Angeles';
    
    const timeserverHost = stripEnvComment(process.env.TIMESERVER_HOST) || 'time.nist.gov';
    const timeserverPort = parseInt(process.env.TIMESERVER_PORT || '', 10) || 123;
    const timeserverTimeout = parseInt(process.env.TIMESERVER_TIMEOUT || '', 10) || 200;

    const localeRegion = stripEnvComment(process.env.LOCALE_REGION) || 'en-US';
    const localeUnits = stripEnvComment(process.env.LOCALE_UNITS) === 'imperial' ? 'imperial' : 'metric';
    const localeMonth = parseMonthStyle(stripEnvComment(process.env.LOCALE_MONTH) || 'short');
    const showWeekday = stripEnvComment(process.env.LOCALE_SHOWWEEKDAY) === 'true';
    const is24HourTime = stripEnvComment(process.env.IS_24_HOUR_TIME) === 'true';

    const searchHost = stripEnvComment(process.env.SEARCH_HOST)
    const searchTimeout = parseInt(process.env.SEARCH_TIMEOUT || '', 10) || 5_000
    const maxResults = parseInt(process.env.SEARCH_MAX_RESULTS || '', 10) || 5

    const musicMaxResults = Math.max(1, parseInt(process.env.MUSIC_MAX_RESULTS || '', 10) || 10)
    const musicAmazonHost = stripEnvComment(process.env.MUSIC_AMAZON_HOST) || 'https://www.amazon.com'
    const musicTimeout = parseInt(process.env.MUSIC_SEARCH_TIMEOUT || '', 10) || 15_000
    const musicBandcampCookie = process.env.MUSIC_BANDCAMP_COOKIE || ''

    // An unparseable CRW host would fail every scrape attempt; blank it
    // so the local fallback runs instead (same as unset).
    const crwHost = stripEnvComment(process.env.SCRAPER_CRW_HOST)
    const validCrwHost = crwHost !== '' && isHttpUrl(crwHost) ? crwHost : ''
    if (crwHost !== '' && validCrwHost === '') {
        logger.warn(`Ignoring invalid SCRAPER_CRW_HOST: ${crwHost}`)
    }
    const crwRenderJs = stripEnvComment(process.env.SCRAPER_CRW_RENDER_JS)

    config = {
        mcpServer: {
            port: mcpServerPort,
            host: mcpServerHost,
            corsAllowedHosts: mcpServerCorsCorsAllowedHosts,
            corsAllowedOrigins: mcpServerCorsCorsAllowedOrigins,
            authToken: mcpServerAuthToken,
            title: mcpServerTitle,
            version: mcpServerVersion,
            toolCallRequestTimeout: toolCallTimeout,
        },
        defaultLocation: {
            lat: lat,
            lon: lon,
            timezone
        },
        timeserver: {
            host: timeserverHost,
            port: timeserverPort,
            timeout: timeserverTimeout
        },
        search: {
            host: searchHost,
            timeout: searchTimeout,
            maxResults: maxResults,
        },
        music: {
            maxResults: musicMaxResults,
            amazonHost: musicAmazonHost,
            timeout: musicTimeout,
            bandcampCookie: musicBandcampCookie,
        },
        scraper: {
            contentLimit: parseInt(process.env.SCRAPER_CONTENT_LIMIT || '', 10) || 100_000,
            timeout: parseInt(process.env.SCRAPER_REQUEST_TIMEOUT || '', 10) || 15_000,
            // Clamped to 1 minimum: undici accepts 0 (no bound) and rejects negatives.
            connectTimeout: Math.max(1, parseInt(process.env.SCRAPER_CONNECT_TIMEOUT || '', 10) || 2_000),
            // A limit below 1 would deadlock: every scrape would wait forever.
            maxConcurrent: Math.max(1, parseInt(process.env.SCRAPER_MAX_CONCURRENT || '', 10) || 10),
            // Max response body size in bytes before aborting (prevents OOM).
            maxBytes: parseInt(process.env.SCRAPER_MAX_BYTES || '', 10) || 50_000_000,
            crw: {
                host: validCrwHost,
                apiKey: stripEnvComment(process.env.SCRAPER_CRW_API_KEY),
                renderJs: crwRenderJs === 'true' ? true : crwRenderJs === 'false' ? false : null,
                onlyMainContent: stripEnvComment(process.env.SCRAPER_CRW_ONLY_MAIN_CONTENT) !== 'false',
            },
            basicHtmlReader: {
                minReadableLength: parseInt(process.env.SCRAPER_BASIC_MIN_LENGTH || '', 10) || 140,
            }
        },
        locale: {
            region: localeRegion,
            units: localeUnits,
            monthStyle: localeMonth,
            showWeekday: showWeekday,
            is24HourTime,
        },
        weather: {
            forecastDays: parseInt(process.env.WEATHER_FORECAST_DAYS || '', 10) || 7,
        },
        tracking: {
            // Clamped to 1 minimum: a cap of 0 would reject every call.
            maxPackages: Math.max(1, parseInt(process.env.TRACK_MAX_PACKAGES || '', 10) || 20),
        }
    }

    return config
}

