import assert from 'node:assert/strict'
import test from 'node:test'
import { createHouseholdTools } from './agent.mjs'
import { getWeather } from './weather.mjs'

const city = {
    name: '杭州', admin1: '浙江', country: '中国', country_code: 'CN', feature_code: 'PPLA',
    latitude: 30.25, longitude: 120.16, private: 'untrusted',
}
const forecast = {
    timezone: 'Asia/Shanghai', extra: 'untrusted',
    current: {
        time: '2026-12-13T00:15', temperature_2m: 0, apparent_temperature: -2.5,
        relative_humidity_2m: 80, wind_speed_10m: 3, weather_code: 0,
    },
    daily: {
        time: ['2026-12-13', '2026-12-14', '2026-12-15'],
        temperature_2m_min: [-1, 0, 1], temperature_2m_max: [2, 5, 6],
        weather_code: [3, 61, 71], precipitation_probability_max: [0, 80, 70],
        precipitation_sum: [0, 3.4, 2], sunrise: ['2026-12-13T06:40'], sunset: ['2026-12-13T17:05'],
    },
}

function setup(t, defaultCity = '杭州') {
    t.mock.property(process, 'env', { ...process.env, HOUSEHOLD_WEATHER_CITY: defaultCity })
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-12T16:16:00Z') })
    const mock = { locations: [city], data: forecast, requests: [] }
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        mock.requests.push({ url, options })
        if (mock.response) return mock.response()
        return Response.json(url.pathname === '/v1/search' ? { results: mock.locations } : mock.data)
    })
    return mock
}

test('default city uses only the public weather endpoints and returns local dates, units and zero readings', async t => {
    const mock = setup(t)
    const calls = []
    const tool = createHouseholdTools({
        currentMessage: () => '明天出门带伞吗？', recordTool: name => calls.push(name),
    }).find(tool => tool.name === 'get_weather')
    const output = await tool.execute('test', { days: 2 })
    assert.deepEqual(calls, ['get_weather'])
    assert.deepEqual(mock.requests.map(({ url }) => url.origin + url.pathname), [
        'https://geocoding-api.open-meteo.com/v1/search', 'https://api.open-meteo.com/v1/forecast',
    ])
    for (const { url, options } of mock.requests) {
        assert.equal(options.redirect, 'error')
        assert.equal(options.headers, undefined)
        assert.equal(options.body, undefined)
        assert.ok(options.signal instanceof AbortSignal)
        assert.doesNotMatch(decodeURIComponent(url.href), /带伞|untrusted/)
    }
    const [geo, weather] = mock.requests.map(({ url }) => url.searchParams)
    assert.equal(geo.get('name'), '杭州')
    assert.equal(weather.get('latitude'), '30.25')
    assert.equal(weather.get('longitude'), '120.16')
    assert.equal(weather.get('forecast_days'), '2')
    assert.equal(weather.get('timezone'), 'auto')
    assert.doesNotMatch(output.content[0].text, /30\.25|120\.16|untrusted/)
    const report = JSON.parse(output.content[0].text)
    assert.equal(report.location, '中国 浙江 杭州')
    assert.equal(report.source, 'Open-Meteo')
    assert.equal(report.today, '2026-12-13')
    assert.equal(report.units.temperature, '°C')
    assert.equal(report.current.temperature, 0)
    assert.equal(report.current.condition, '晴')
    assert.equal(report.current.feelsLike, -2.5)
    assert.equal(report.daily.length, 2)
    assert.equal(report.daily[0].sunrise, '2026-12-13T06:40')
    assert.equal(report.daily[0].maxPrecipitationProbabilityPct, 0)
    assert.equal(report.daily[1].weekday, '星期一')
    assert.equal(report.daily[1].condition, '小雨')
})

test('an explicit city overrides the default and a village is not substituted for a city', async t => {
    const mock = setup(t)
    mock.locations = [{ ...city, name: '青岛', feature_code: 'PPL' }]
    const options = { message: '青岛会下雨吗？' }
    assert.equal((await getWeather({ city: '青岛' }, options)).status, 'not_found')
    assert.deepEqual(mock.requests.map(r => r.url.searchParams.get('name')), ['青岛', '青岛市'])
    mock.locations = [{ ...city, name: '青岛市', admin1: '山东', feature_code: 'PPLA2' }]
    const result = await getWeather({ city: '青岛', days: 7 }, options)
    assert.equal(result.location, '中国 山东 青岛市')
    assert.equal(mock.requests.at(-1).url.searchParams.get('forecast_days'), '7')
})

test('same-name cities need a qualifier in the request, and missing locations never default to an arbitrary city', async t => {
    const mock = setup(t, '')
    assert.equal((await getWeather()).status, 'missing_city')
    assert.equal(mock.requests.length, 0)
    mock.locations = [city, { ...city, admin1: '其他省' }]
    const options = { message: '查浙江省杭州的天气' }
    assert.equal((await getWeather({ city: '杭州' }, options)).status, 'ambiguous')
    assert.equal(mock.requests.length, 1)
    assert.equal((await getWeather({ city: '杭州', region: '浙江省' }, options)).status, 'ok')
})

test('city and region cannot be sourced from model guesses, credentials or unrelated context', async t => {
    const mock = setup(t)
    for (const args of [
        { city: '广州' }, { city: '上海', region: '未知' }, { city: 'https://example.org' },
        { city: '密码' }, { city: '123456' }, { city: {} }, { days: 0 }, { days: 8 }, { days: 1.2 },
    ]) {
        const report = await getWeather(args, { message: '上海 https://example.org 密码123456' })
        assert.ok(['not_requested', 'invalid_params'].includes(report.status))
    }
    assert.equal(mock.requests.length, 0)
})

test('stale conditions, missing measurements and past forecasts do not become current observations', async t => {
    const mock = setup(t)
    mock.data = {
        timezone: forecast.timezone, current: { ...forecast.current, time: '2026-12-12T13:00' },
        daily: { time: ['2026-12-12', '2026-12-13'], weather_code: [0, null], temperature_2m_max: [8, 9] },
    }
    const report = await getWeather()
    assert.equal(report.current, undefined)
    assert.equal(report.daily.length, 1)
    assert.equal(report.daily[0].condition, undefined)
    assert.equal(report.daily[0].high, 9)
    mock.data.daily = { time: ['2026-12-13'] }
    assert.equal((await getWeather()).status, 'unavailable')
})

test('service failures yield a brief error and caller cancellation stops the lookup', async t => {
    const mock = setup(t)
    for (const response of [
        () => new Response('private', { status: 429 }),
        () => new Response('private'),
        () => { throw new Error('private') },
    ]) {
        mock.response = response
        const report = await getWeather()
        assert.equal(report.status, 'unavailable')
        assert.doesNotMatch(JSON.stringify(report), /private/)
    }
    const controller = new AbortController()
    mock.response = () => {
        controller.abort()
        mock.requests.at(-1).options.signal.throwIfAborted()
    }
    await assert.rejects(getWeather({}, { signal: controller.signal }), { name: 'AbortError' })
    assert.equal(mock.requests.length, 4)
})
