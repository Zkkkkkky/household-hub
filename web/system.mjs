import { randomUUID } from 'node:crypto'
import { body, send } from './network/http.mjs'

const timings = new Set([
    'first_devices', 'camera_mjpeg_first', 'camera_mjpeg_warm', 'camera_hls_first',
    'camera_hls_playlist', 'camera_hls_segment', 'camera_hls_decode', 'omni_mic',
    'omni_auth', 'omni_socket', 'omni_ready', 'omni_redial',
])
const systemTimings = new Set([...timings, 'omni_provider', 'omni_duration', 'session', 'device_read', 'control', 'ha_fresh'])
const kinds = new Set(['ok', 'error', 'timeout'])

export function createMetrics() {
    const batch = randomUUID().slice(0, 8)
    const started = new Date().toISOString()
    const buckets = new Map()
    const budgets = new WeakMap()
    const events = []
    let cpu = process.cpuUsage()
    let tick = performance.now()

    function record(name, ms, outcome = 'ok') {
        if (!systemTimings.has(name) || !kinds.has(outcome) || !Number.isFinite(ms) || ms < 0 || ms > 3_600_000) return
        const values = buckets.get(name) ?? []
        values.push({ ms: Math.round(ms), outcome })
        if (values.length > 100) values.shift()
        buckets.set(name, values)
    }
    function track(request, response, site) {
        const name = { '/api/session': 'session', '/api/devices': 'device_read', '/api/devices/control': 'control' }[request.url?.split('?')[0]]
        if (!systemTimings.has(name) || !site) return
        const t = performance.now()
        const id = randomUUID().slice(0, 12)
        response.setHeader('X-Request-Id', id)
        response.once('finish', () => {
            const elapsed = Math.round(performance.now() - t)
            const status = response.statusCode
            record(name, elapsed, status === 504 ? 'timeout' : status >= 400 ? 'error' : 'ok')
            events.push({ id, name, elapsed, status, entry: site.remote ? 'remote' : site.secure ? 'private' : 'local' })
            if (events.length > 24) events.shift()
        })
    }
    function summary() {
        const now = performance.now()
        const next = process.cpuUsage()
        const cpuPercent = Math.round((next.user + next.system - cpu.user - cpu.system) / (Math.max(1, now - tick) * 10))
        cpu = next
        tick = now
        const timings = {}
        for (const [name, values] of buckets) {
            const sorted = values.filter(v => v.outcome === 'ok').map(v => v.ms).sort((a, b) => a - b)
            const quantile = fraction => sorted[Math.ceil(sorted.length * fraction) - 1] ?? null
            timings[name] = { samples: values.length, failed: values.length - sorted.length, timeouts: values.filter(v => v.outcome === 'timeout').length,
                p50: quantile(.5), p95: quantile(.95), last: values.at(-1).ms }
        }
        return { batch, started, cpuPercent, rssMiB: Math.round(process.memoryUsage().rss / 1048576), timings, events: events.slice(-8) }
    }
    async function receive(request, response, session) {
        const data = await body(request, 1024)
        if (data?.sessionStamp !== session.sessionStamp || !Array.isArray(data.samples) || data.samples.length > 12) {
            return send(response, 400, { error: '计时数据无效。' })
        }
        const now = Date.now()
        const budget = budgets.get(session)
        if (budget && budget.until > now && budget.count >= 30) return send(response, 429, { error: '请稍候。' })
        if (budget && budget.until > now) budget.count++
        else budgets.set(session, { count: 1, until: now + 60_000 })
        for (const item of data.samples) if (timings.has(item?.name)) record(item.name, item.ms, item.outcome)
        return send(response, 200, { ok: true })
    }
    return { record, track, summary, receive }
}
