// openmeteo is CommonJS. We access fetchWeatherApi through the module object
// at call time instead of via a static named import: ESM named-import
// bindings are frozen at link time, so a test that monkey-patches
// require('openmeteo').fetchWeatherApi would never be picked up otherwise
// (and the test would silently hit the real API).
import { createRequire } from 'node:module'
import type { fetchWeatherApi as FetchWeatherApi } from 'openmeteo'

const require = createRequire(import.meta.url)
const openmeteo = require('openmeteo') as { fetchWeatherApi: typeof FetchWeatherApi }
import { closestMatch, findNearestCity, makeLocationString, searchLocation } from '../utils/location.ts'
import z from 'zod'
import { formatDate, formatTemperature } from '../utils/formatter.ts'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.d.ts'
import { WeatherApiResponse } from '@openmeteo/sdk/weather-api-response.js'
import type { VariablesWithTime } from '@openmeteo/sdk/variables-with-time.js'
import { getConfig } from '../utils/config.ts'
import type {
    AetheriumConfig,
    CurrentWeather,
    ForecastDay,
    ForecastHour,
    LocationResult,
    ToolsDef,
    WeatherData,
    WeatherQuery,
} from '../types.ts'
import logger from '../utils/logger.ts'
import { getTime } from './time.ts'

const currentVars = ['temperature_2m', 'precipitation', 'rain', 'weather_code']
const dailyVars = [
    'weather_code', 'temperature_2m_max', 
    'temperature_2m_min', 'precipitation_sum', 
    'precipitation_hours'
]



function buildCurrent(currentResponse: VariablesWithTime, todayForecast: ForecastDay): CurrentWeather {
    // would like to map vars array to values but this is fine for now
    const currentTemp = currentResponse.variables(0)!.value()
    const precipitation = currentResponse.variables(1)!.value()
    const rain = currentResponse.variables(2)!.value()
    const weatherDesc = weatherCodeToType(String(currentResponse.variables(3)!.value()))

    const current: CurrentWeather = {
        temperature: currentTemp,
        maxTemp: todayForecast.maxTemp,
        minTemp: todayForecast.minTemp,
        description: weatherDesc,
        precipitation,
        rain,
    }

    return current
}

// WMO Weather interpretation codes (WW) from Open-Meteo docs:
const weatherCodeMap: Record<string, string> = {
    '0': 'Clear sky',
    '1': 'Mainly clear',
    '2': 'Partly cloudy',
    '3': 'Overcast',
    '45': 'Fog',
    '48': 'Depositing rime fog',
    '51': 'Drizzle: Light intensity',
    '53': 'Drizzle: Moderate intensity',
    '55': 'Drizzle: Dense intensity',
    '56': 'Freezing Drizzle: Light intensity',
    '57': 'Freezing Drizzle: Dense intensity',
    '61': 'Rain: Slight intensity',
    '63': 'Rain: Moderate intensity',
    '65': 'Rain: Heavy intensity',
    '66': 'Freezing Rain: Light intensity',
    '67': 'Freezing Rain: Heavy intensity',
    '71': 'Snow fall: Slight intensity',
    '73': 'Snow fall: Moderate intensity',
    '75': 'Snow fall: Heavy intensity',
    '77': 'Snow grains',
    '80': 'Rain showers: Slight intensity',
    '81': 'Rain showers: Moderate intensity',
    '82': 'Rain showers: Violent intensity',
    '85': 'Snow showers: Slight intensity',
    '86': 'Snow showers: Heavy intensity',
    '95': 'Thunderstorm: Slight or moderate',
    '96': 'Thunderstorm with slight hail',
    '99': 'Thunderstorm with heavy hail',
}

function weatherCodeToType(code: string): string {
    return weatherCodeMap[code] || 'Unknown'
}

// Helper function to form time ranges
function range(start: number, stop: number, step: number) {
    return Array.from(
        { length: (stop - start) / step },
        (_, i) => start + i * step
    )
}

function createTimeRanges(times: VariablesWithTime, utcOffsetSeconds: number): Date[] {
    const ranges = range(
        Number(times.time()),
        Number(times.timeEnd()),
        times.interval()
    )
    return ranges.map((t) => new Date((t + utcOffsetSeconds) * 1000))
}

function buildHourly(hourly: VariablesWithTime | null, utcOffsetSeconds: number): ForecastHour[] {
    if (!hourly) return []

    const weatherData = {
        time: createTimeRanges(hourly, utcOffsetSeconds),
		temperature2m: hourly.variables(0)!.valuesArray()!,
		apparentTemperature: hourly.variables(1)!.valuesArray()!,
		precipitationProbability: hourly.variables(2)!.valuesArray()!,
		precipitation: hourly.variables(3)!.valuesArray()!,
		weatherCode: hourly.variables(4)!.valuesArray()!,
    }

    const hours: ForecastHour[] = []
    const len = weatherData.time.length

    for (let i = 0; i < len; i++) {
        hours.push({
            time: weatherData.time[i],
            description: weatherCodeToType(String(weatherData.weatherCode[i]!)),
            temperature: weatherData.temperature2m[i]!,
            feelsLike: weatherData.apparentTemperature[i]!,
            precipitationProbability: weatherData.precipitationProbability[i]!,
            precipitation: weatherData.precipitation[i]!,
        })
    }

    return hours
}

function buildDaily(daily: VariablesWithTime | null, utcOffsetSeconds: number): ForecastDay[] {
    if (!daily) return []

    const weatherData = {
        time: createTimeRanges(daily, utcOffsetSeconds),
        weatherCode: daily.variables(0)!.valuesArray()!,
        temperatureMax2m: daily.variables(1)!.valuesArray()!,
        temperatureMin2m: daily.variables(2)!.valuesArray()!,
        precipitationSum: daily.variables(3)!.valuesArray()!,
        precipitationHours: daily.variables(4)!.valuesArray()!
    }

    const days: ForecastDay[] = []

    const numDays = weatherData.time.length
    for (let i = 0; i < numDays; i++) {
        days.push({
            time: weatherData.time[i],
            description: weatherCodeToType(String(weatherData.weatherCode[i])),
            maxTemp: weatherData.temperatureMax2m[i],
            minTemp: weatherData.temperatureMin2m[i],
            precipitationSum: weatherData.precipitationSum[i],
            precipitationHours: weatherData.precipitationHours[i],
        })
    }

    return days
}

async function fetchWeather(weatherQuery: WeatherQuery, signal: AbortSignal): Promise<WeatherApiResponse>{
    const url = 'https://api.open-meteo.com/v1/forecast'

    const speedUnit = weatherQuery.units === 'metric' ? 'kmh' : 'mph'
    const precipitationUnit = weatherQuery.units === 'metric' ? 'mm' : 'inch'
    const temperatureUnit = weatherQuery.units === 'metric' ? 'celsius' : 'fahrenheit'

    const params: Record<string, unknown> = {
        latitude: [weatherQuery.lat],
        longitude: [weatherQuery.lon],
        temperature_unit: temperatureUnit,
        wind_speed_unit: speedUnit,
        precipitation_unit: precipitationUnit,
        forecast_days: weatherQuery.forecastDays || 3,
        timezone: weatherQuery.timezone,
    }

    if (weatherQuery.currentWeatherVars.length > 0) {
        params.current = weatherQuery.currentWeatherVars.join(',')
    }
    if (weatherQuery.hourlyWeatherVars.length > 0) {
        params.hourly = weatherQuery.hourlyWeatherVars.join(',')
    }
    if (weatherQuery.dailyWeatherVars.length > 0) {
        params.daily = weatherQuery.dailyWeatherVars.join(',')
    }

    // undefined are defaulted
    const responses: WeatherApiResponse[] = await openmeteo.fetchWeatherApi(
        url,
        params, 
        undefined, // num retries
        undefined, // backoff factor
        undefined, // maximum backoff
        { signal }
    )
    const [response] = responses

    if (!response) {
        throw new Error('No weather data available')
    }

    return response
}

function buildWeatherData(response: WeatherApiResponse): WeatherData {
    logger.info({ message: 'Building weather data days' })
    const days = buildDaily(response.daily(), response.utcOffsetSeconds())

    logger.info({ message: 'Building weather data hours' })
    const hours = buildHourly(response.hourly(), response.utcOffsetSeconds())
    const [today] = days
    if (!today) {
        logger.error({ message: 'Weather data incomplete' })
        throw new Error('Weather data incomplete')
    }

    const current = buildCurrent(response.current()!, today)

    const weather: WeatherData = {
        current,
        hours,
        days,
    }

    return weather
}

async function resolveLocationLookup(location: string | undefined, config: AetheriumConfig): Promise<string> {
    if (location) {
        return location
    }

    const city = findNearestCity(config.defaultLocation.lat, config.defaultLocation.lon)

    if (!city) {
        throw new Error('No location could be determined')
    }

    return `${city.name}, ${city.state || city.country}`
}

async function fetchLocation(locationArg: string, config: AetheriumConfig, signal: AbortSignal): Promise<LocationResult | null> {
    if (!locationArg) {
        return null
    }

    // not a huge fan of this assumption but it's fine for now
    const simpleQuery = locationArg.trim().split(',')
    const [city = '', state] = simpleQuery

    const locations = await searchLocation(city, { limit: 5 }, config.search.timeout, signal)

    if (locations.length === 0) {
        return null
    }

    return closestMatch(locations, city, state)
}

async function currentWeatherToolHandler(
    { location }: { location: string | undefined },
    config: AetheriumConfig,
    signal: AbortSignal
): Promise<CallToolResult> {
    const lookup = await resolveLocationLookup(location, config)

    const locationObj = await fetchLocation(lookup, config, signal)


    const weatherQuery: WeatherQuery = {
        lat: locationObj?.latitude || config.defaultLocation.lat,
        lon: locationObj?.longitude || config.defaultLocation.lon,
        timezone: locationObj?.timezone || config.defaultLocation.timezone,
        units: config.locale.units,
        currentWeatherVars: currentVars,
        dailyWeatherVars: dailyVars,
        hourlyWeatherVars: [],
        forecastDays: config.weather.forecastDays
    }

    logger.info({
        weatherQuery,
        defaultLocation: config.defaultLocation
    })

    const response = await fetchWeather(weatherQuery, signal)
    const weather = buildWeatherData(response)

    const { current } = weather
    const {
        temperature,
        maxTemp: maxTempRaw,
        description,
        precipitation,
        rain,
    } = current

    const currTemp = formatTemperature(temperature, config.locale)
    const maxTemp = formatTemperature(maxTempRaw, config.locale)

    const locationStr = makeLocationString(locationObj)

    const weatherSummary =
        `Current conditions for ${locationStr}: ${currTemp} ${description}. High of ${maxTemp}.`

    return {
        content: [
            { type: 'text', text: weatherSummary },
            // improve this by adding more details about the weather conditions (e.g., humidity, wind speed)
            // also units
            // what about snow or hail?
            { type: 'text', text: `Precipitation ${precipitation}, Rain ${rain}`},
            { type: 'text', text: locationStr }
        ]
    }
}

async function weatherForecastToolHandler(args: { location: string | undefined }, config: AetheriumConfig, signal: AbortSignal): Promise<CallToolResult> {
    const { location } = args
    const lookup = await resolveLocationLookup(location, config)
    const locationObj = await fetchLocation(lookup, config, signal)
    const time = await getTime(config.timeserver, signal)

    // note this does not track the user's timezone, just the location's requested
    const timezone = locationObj?.timezone || config.defaultLocation.timezone
    const day = formatDate(time, config.locale, timezone)

    const forecastDays = config.weather.forecastDays

    const weatherQuery: WeatherQuery = {
        lat: locationObj?.latitude || config.defaultLocation.lat,
        lon: locationObj?.longitude || config.defaultLocation.lon,
        timezone: locationObj?.timezone || config.defaultLocation.timezone,
        units: config.locale.units,
        currentWeatherVars: currentVars,
        dailyWeatherVars: dailyVars,
        hourlyWeatherVars: [],
        forecastDays,
    }

    logger.info({
        weatherQuery,
        defaultLocation: config.defaultLocation
    })

    const response = await fetchWeather(weatherQuery, signal)
    const weather = buildWeatherData(response)

    // todo: figure this part out XD
    const { current } = weather
    const {
        temperature,
        maxTemp: maxTempRaw,
        description,
        precipitation,
        rain,
    } = current

    const currTemp = formatTemperature(temperature, config.locale)
    const maxTemp = formatTemperature(maxTempRaw, config.locale)

    const locationStr = makeLocationString(locationObj)

    const weatherSummary =
        `Current conditions for ${locationStr}: ${currTemp} ${description}. High of ${maxTemp}.`

    logger.info(`Weather Summary: ${weatherSummary} Location: ${locationStr} `)

    // omit the hours including the one we're in
    // const hoursWeCareAbout = weather.hours.filter((hourlyData) => {
    //     if (hourlyData.time < new Date()) {
    //         return false;
    //     }
    //     return true;
    // })

    return {
        content: [
            { type: 'text', text: weatherSummary },
            { type: 'text', text: locationStr },
            { type: 'text', text: `Today is ${day}.` },
            { type: 'text', text: `Forecast for the next ${forecastDays} days ${JSON.stringify(weather.days)}`},
        ]
    }


}

// todo: separate this out but it's ok for now
export function buildCurrentWeatherTool(): ToolsDef {
    return {
        name: 'fetch-current-weather',
        config: {
            title: 'Current Weather Fetcher',
            description: 'Gets the current weather for a given location.',
            inputSchema: {
                location: z.optional(
                    z.string().describe('Location to search for current weather')
                )
            },
            annotations: {
                title: 'Current Weather Fetcher',
                readOnlyHint: true,
                openWorldHint: true,
            },
        },
        handler: async(args: { location: string | undefined }, signal: AbortSignal) => {
            const config = getConfig()
            return currentWeatherToolHandler(args, config, signal)
        }
    }
}

// todo: separate this out but it's ok for now
export function buildForecastTool(): ToolsDef {
    return {
        name: 'fetch-weather-forecast',
        config: {
            title: 'Weather Forecast Fetcher',
            description: 'Gets the weather forecast for a given location.',
            inputSchema: {
                location: z.optional(
                    z.string().describe('Location to search for weather forecast')
                )
            },
            annotations: {
                title: 'Weather Forecast Fetcher',
                readOnlyHint: true,
                openWorldHint: true,
            }
        },
        handler: async(args: { location: string | undefined }, signal: AbortSignal) => {
            try {
                const config = getConfig()
                return weatherForecastToolHandler(args, config, signal)
            } catch (error) {
                logger.error(error, 'Error fetching weather forecast',);
                throw error
            }
        }
    }
}
