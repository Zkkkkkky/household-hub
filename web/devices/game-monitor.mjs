import { measureConsole } from './lan-probes.mjs'

const interval = 30_000
const hour = 3_600_000
const iso = at => new Date(at).toISOString()
function midnight(now) {
    return new Date(now).setHours(0, 0, 0, 0)
}

// Keep numeric observations separate from chat, device history and patrol.
// Never persist a PSN title, network address or hardware identifier here.
export function gameSamples(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS ps5_samples (
        at INTEGER PRIMARY KEY, binding TEXT NOT NULL, state TEXT NOT NULL,
        latency REAL, loss INTEGER
    )`)
    const trim = db.prepare('DELETE FROM ps5_samples WHERE binding <> ? OR at < ? OR at > ?')
    const insert = db.prepare('INSERT OR REPLACE INTO ps5_samples VALUES (?,?,?,?,?)')
    const read = db.prepare('SELECT at, state, latency AS latencyMs, loss AS lossPct FROM ps5_samples WHERE binding = ? AND at BETWEEN ? AND ? ORDER BY at')
    function cutoff(at) { return Math.min(midnight(at) - 2 * interval, at - hour) }
    return {
        clear: () => db.exec('DELETE FROM ps5_samples'),
        append(at, version, { state, latencyMs, lossPct }) {
            trim.run(version, cutoff(at), at)
            insert.run(at, version, state, Number.isFinite(latencyMs) ? latencyMs : null,
                [0, 50, 100].includes(lossPct) ? lossPct : null)
        },
        read: (version, at) => read.all(version, cutoff(at), at),
    }
}

export function createGameMonitor({ enabled, samples, ps5, now = Date.now, probe = measureConsole }) {
    let timer, stopped = false, running = false
    async function sample() {
        if (stopped || running || !enabled) return
        running = true
        try {
            const target = await ps5.refresh()
            if (stopped) return
            if (!target) return samples.clear()
            const point = await probe(target).catch(() => ({ state: 'unknown' }))
            if (!stopped && ps5.current() === target) samples.append(now(), target.revision, point)
        } finally { running = false }
    }

    function snapshot(target) {
        const at = now()
        const today = midnight(at)
        const points = enabled && target ? samples.read(target.revision, at) : []
        // Only count intervals bracketed by known, consecutive readings. A
        // suspended PC or a gap in discovery must never create hours of play.
        let uptime = 0, coverage = 0
        for (let i = 1; i < points.length; i++) {
            const a = points[i - 1], b = points[i]
            if (b.at <= today || b.at - a.at > 1.5 * interval ||
                a.state === 'unknown' || b.state === 'unknown') continue
            const span = b.at - Math.max(today, a.at)
            coverage += span
            if (a.state === 'on' && b.state === 'on') uptime += span
        }
        const history = points.filter(p => p.at >= at - hour).map(p => ({ ...p, at: iso(p.at) }))
        const pings = history.filter(p => p.lossPct != null)
        const replies = pings.filter(p => p.latencyMs != null)
        return {
            enabled, paired: Boolean(target), checkedAt: points.length ? iso(points.at(-1).at) : null,
            uptimeMinutes: coverage ? Math.floor(uptime / 60_000) : null,
            coverageMinutes: Math.floor(coverage / 60_000), history,
            lastHour: {
                samples: pings.length, unknown: history.filter(p => p.state === 'unknown').length,
                lossPct: pings.length ? Math.round(10 * pings.reduce((s, p) => s + p.lossPct, 0) / pings.length) / 10 : null,
                peakMs: replies.length ? Math.max(...replies.map(p => p.latencyMs)) : null,
            },
        }
    }

    function start() {
        if (timer || stopped) return
        if (!enabled) return samples.clear()
        const tick = () => sample().catch(() => {}) // Monitoring cannot stop dashboard service.
        timer = setInterval(tick, interval)
        timer.unref()
        tick()
    }
    return { start, snapshot, sample, stop() { stopped = true; clearInterval(timer) } }
}
