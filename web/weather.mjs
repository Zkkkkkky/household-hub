export const weatherTool = {
    name: 'get_weather',
    label: '天气查询',
    description: '直接通过 Open-Meteo 查询天气实况、逐日预报、降水概率、风速和日出日落。只报告有数据的日期和指标。',
    parameters: {
        type: 'object',
        properties: {
            city: { type: 'string', description: '仅填写本句明确提到的城市原名，例如上海。不指定城市时省略，查默认城市。' },
            region: { type: 'string', description: '同名城市可补充本句中的省份或国家名。' },
            days: { type: 'integer', minimum: 1, maximum: 7, description: '从当地今天起的天数，默认 3，明天至少 2，后天至少 3，一周填 7。' },
        },
        additionalProperties: false,
    },
}

// WMO weather codes used by Open-Meteo. Unknown codes must not turn into clear skies.
const wmo = {
    0: '晴', 1: '大部晴朗', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
    51: '轻微毛毛雨', 53: '毛毛雨', 55: '较强毛毛雨', 56: '轻微冻毛毛雨', 57: '较强冻毛毛雨',
    61: '小雨', 63: '中雨', 65: '大雨', 66: '小冻雨', 67: '强冻雨',
    71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒', 80: '小阵雨', 81: '中等阵雨', 82: '强阵雨',
    85: '小阵雪', 86: '强阵雪', 95: '雷暴', 96: '雷暴伴小冰雹', 97: '强雷暴', 99: '雷暴伴大冰雹',
}

const number = value => Number.isFinite(value) ? value : undefined
const percent = value => value >= 0 && value <= 100 ? number(value) : undefined
const unavailable = { status: 'unavailable', message: '暂时无法获取天气，请稍后再试。' }

function forecastWindow(rows, today, days) {
    const end = Date.parse(today) + days * 86400000
    return rows.filter(row => typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date) &&
            row.date >= today && Date.parse(row.date) < end &&
            Object.entries(row).some(([key, value]) => key !== 'date' && value !== undefined))
        .slice(0, days).map(row => ({
            ...row, weekday: '星期' + '日一二三四五六'[new Date(row.date).getUTCDay()],
        }))
}

async function requestJson(endpoint, params, signal) {
    const url = new URL(endpoint)
    url.search = new URLSearchParams(params)
    const response = await fetch(url, { signal, redirect: 'error' })
    if (!response.ok) throw new Error('Weather service unavailable')
    return response.json()
}

// The geocoder indexes some cities under a different script or the full municipal name.
const aliases = new Map([['东京', 'Tokyo'], ['纽约', 'New York'], ['伦敦', 'London']])
const trimCity = name => name.replace(/市$/u, '').toLowerCase()
const trimRegion = name => name?.replace(/省$/u, '').toLowerCase()
const countries = new Map([['英国', 'GB'], ['加拿大', 'CA'], ['美国', 'US'], ['日本', 'JP'], ['中国', 'CN']])

async function findCity(city, region, signal) {
    const base = trimCity(city)
    const names = aliases.has(base) ? [aliases.get(base)] : /^\p{Script=Han}+$/u.test(base) ? [base, base + '市'] : [city]
    const qualifier = trimRegion(countries.get(region) ?? region)
    for (const name of names) {
        const { results = [] } = await requestJson('https://geocoding-api.open-meteo.com/v1/search', {
            name, language: /\p{Script=Han}/u.test(name) ? 'zh' : 'en', count: 10,
        }, signal)
        // Avoid sending a forecast for a village or a similarly named airport in another province.
        const matches = results.filter(place => typeof place?.name === 'string' &&
            trimCity(place.name) === trimCity(name) && /^PPL/.test(place.feature_code) &&
            (!region || [place.admin1, place.country, place.country_code].some(part => trimRegion(part) === qualifier)) &&
            (/^PPL(?:C|A[23]?)$/.test(place.feature_code) || place.population >= 100000) &&
            Number.isFinite(place.latitude) && Math.abs(place.latitude) <= 90 &&
            Number.isFinite(place.longitude) && Math.abs(place.longitude) <= 180)
        if (matches.length === 1) return matches[0]
        if (matches.length > 1) return { status: 'ambiguous', message: '有多个同名城市，请同时说出城市和省份或国家。' }
    }
    return { status: 'not_found', message: '没查到这座城市，请核对城市名或换用拼音、英文名。' }
}

async function cityReport(city, region, days, signal) {
    const place = await findCity(city, region, signal)
    if (place.status) return place
    const data = await requestJson('https://api.open-meteo.com/v1/forecast', {
        latitude: place.latitude, longitude: place.longitude, timezone: 'auto', forecast_days: days,
        current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m',
        daily: 'weather_code,temperature_2m_min,temperature_2m_max,precipitation_probability_max,precipitation_sum,sunrise,sunset',
    }, signal)
    const { current = {}, daily = {} } = data
    if (typeof data.timezone !== 'string') return unavailable
    const calendar = new Intl.DateTimeFormat('sv-SE', {
        timeZone: data.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    })
    const timezone = calendar.resolvedOptions().timeZone
    const now = calendar.format(Date.now()).replace(' ', 'T')
    const today = now.slice(0, 10)
    const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? value : undefined
    const rows = (daily.time ?? []).map((date, i) => ({
        date, condition: wmo[number(daily.weather_code?.[i])],
        high: number(daily.temperature_2m_max?.[i]), low: number(daily.temperature_2m_min?.[i]),
        maxPrecipitationProbabilityPct: percent(daily.precipitation_probability_max?.[i]),
        precipitation: number(daily.precipitation_sum?.[i]),
        sunrise: timestamp(daily.sunrise?.[i]), sunset: timestamp(daily.sunset?.[i]),
    }))
    const forecast = forecastWindow(rows, today, days)
    // Both timestamps are local wall times in the queried city, independent of the dashboard's time zone.
    const time = timestamp(current.time)
    const age = Date.parse(now + 'Z') - Date.parse(time + 'Z')
    const recent = age >= -3600000 && age < 2 * 3600000
    const observation = recent && (number(current.temperature_2m) !== undefined || wmo[number(current.weather_code)])
    if (!observation && !forecast.length) return unavailable
    const location = [...new Set([place.country, place.admin1, place.name])]
        .filter(part => typeof part === 'string' && /^[\p{L}\p{M} .'-]{1,48}$/u.test(part)).join(' ')
    return {
        status: 'ok', source: 'Open-Meteo', location, timezone, today,
        units: { temperature: '°C', windSpeed: 'km/h', precipitation: 'mm' },
        current: observation ? {
            time, condition: wmo[number(current.weather_code)], temperature: number(current.temperature_2m),
            feelsLike: number(current.apparent_temperature), humidityPct: percent(current.relative_humidity_2m),
            windSpeed: number(current.wind_speed_10m),
        } : undefined,
        daily: forecast,
    }
}

function validPlace(value) {
    return /^(?:\p{Script=Han}{2,12}|[a-zA-Z][a-zA-Z .'-]{1,39})$/u.test(value) &&
        !/天气|温度|下雨|小区|街道|地址|密码|密钥/u.test(value)
}

export async function getWeather({ city = '', region = '', days = 3 } = {}, { signal, message = '' } = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 7 || typeof city !== 'string' || typeof region !== 'string') {
        return { status: 'invalid_params', message: '请查询从今天起一至七天的天气。' }
    }
    city = city.trim()
    region = region.trim()
    const defaultCity = process.env.HOUSEHOLD_WEATHER_CITY?.trim()
    if (!city && !region) city = defaultCity || ''
    if (!city) return { status: 'missing_city', message: '请告诉我想查哪个城市的天气。' }
    const mentioned = name => message.toLowerCase().includes(name.toLowerCase())
    if (!validPlace(city) || (city !== defaultCity && !mentioned(city)) || (region && (!validPlace(region) || !mentioned(region)))) {
        return { status: 'not_requested', message: '请在本句中说出要查询的城市名。' }
    }
    try {
        signal?.throwIfAborted()
        const timeout = AbortSignal.timeout(8000)
        return await cityReport(city, region, days, signal ? AbortSignal.any([signal, timeout]) : timeout)
    } catch {
        signal?.throwIfAborted()
        return unavailable
    }
}
