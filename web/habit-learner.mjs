import { createHash } from 'node:crypto'
import { sensitiveSwitchPattern } from './control-options.mjs'
import { isSensitiveMemory } from './memory-extractor.mjs'

const day = 24 * 60
const minDays = 3
const horizon = 90 * day
const stale = 30 * day
const pairWindow = 15
const sources = new Set(['dashboard', 'chat', 'chat_tier1', 'omni', 'dashboard_approved', 'chat_approved', 'omni_approved', 'ha_manual'])
const deviceTypes = new Map([
    ['light', '灯'], ['fan', '风扇'], ['humidifier', '湿度调节器'], ['climate', '空调'],
    ['switch', '开关'], ['cover', '窗帘'], ['vacuum', '扫地机器人'], ['media_player', '播放器'],
    ['household_philips_water', '饮水机'],
])
const power = new Set(['light', 'fan', 'humidifier', 'climate', 'switch', 'media_player'])
const modes = new Map([['heat', '制热'], ['cool', '制冷'], ['dry', '除湿'], ['fan_only', '送风'], ['auto', '自动']])
const hash = text => createHash('sha256').update(text).digest('hex')
const validOwner = owner => typeof owner === 'string' && /^(?:household|member:[a-z0-9_-]{1,128})$/i.test(owner)
const minute = date => Math.floor(new Date(date).getTime() / 60_000)

// Keep a short, closed vocabulary. Device labels and state attributes from HA may
// contain personal names, credentials or instructions and never go directly into a memory.
function identify(event) {
    const { domain, entityId = '', deviceName = '', room = '' } = event
    if (!deviceTypes.has(domain) || event.controlBlocked || event.sensitive || event.automated) return
    const raw = [deviceName, room, entityId].join(' ').normalize('NFKC')
    if (sensitiveSwitchPattern.test(raw) || /门禁|安防|门锁|警报|门铃|燃气|车库|烟雾|窗锁|garage|gate|door|alarm|security|lock|onvif/i.test(raw)) return
    if (isSensitiveMemory([deviceName, room].join(' '))) return
    if (domain === 'cover' && !/窗帘|窗纱|卷帘|curtain|blinds?/i.test(raw)) return
    if (domain === 'switch' && !/灯|风扇|净化器|加湿器|除湿机|light|fan|purifier|humidifier/i.test(raw)) return
    const name = String(deviceName || '').normalize('NFKC')
    const place = [room, name].join(' ').match(/主卧|次卧|客卧|卧室|客厅|餐厅|书房|厨房|玄关|阳台|卫生间|浴室|儿童房|宝宝房|储藏室|茶水间/)?.[0] || ''
    const type = name.match(/扫地机器人|扫拖机器人|台灯|吊灯|吸顶灯|夜灯|灯带|壁灯|筒灯|落地灯|除湿机|抽湿机|加湿器|净化器|风扇|音箱|电视/)?.[0] || deviceTypes.get(domain)
    const label = place + type
    // Water presets can be reported through a device ID or different sensor entities.
    const identifier = domain === 'household_philips_water' ? label : entityId || label
    if (!entityId && !place && !name) return
    return { label, device: hash(domain + ':' + identifier) }
}

// Each observation holds only a supported action and a validated display value.
function parameters({ domain, service, params }) {
    const p = params || {}
    const result = []
    function measure(topic, value, min, max, unit) {
        if (Number.isFinite(value) && value >= min && value <= max) {
            result.push([topic, Number(value.toFixed(1)) + unit])
        }
    }
    if (service === 'turn_on' && domain === 'light') {
        measure('亮度', p.brightness_pct, 1, 100, '%')
        measure('色温', p.color_temp_kelvin ?? p.kelvin, 1000, 10000, ' K')
    }
    if (power.has(domain) && service === 'turn_off') result.push(['关闭', ''])
    if (power.has(domain) && service === 'turn_on' && !Object.keys(p).length) result.push(['开启', ''])
    if (domain === 'humidifier' && service === 'set_humidity') measure('湿度', p.humidity, 0, 100, '%')
    if (domain === 'climate' && service === 'set_temperature') measure('温度', p.temperature, 10, 35, '℃')
    if (domain === 'climate' && service === 'set_hvac_mode' && modes.has(p.hvac_mode)) result.push(['模式', modes.get(p.hvac_mode)])
    if (domain === 'fan' && ['turn_on', 'set_percentage'].includes(service)) measure('风速', p.percentage, 0, 100, '%')
    if (domain === 'cover' && service === 'open_cover') result.push(['打开', ''])
    if (domain === 'cover' && service === 'close_cover') result.push(['关闭', ''])
    if (domain === 'cover' && service === 'set_cover_position') measure('打开比例', p.position, 0, 100, '%')
    if (domain === 'vacuum' && service === 'start') result.push(['启动', ''])
    if (domain === 'household_philips_water' && service === 'set_preset') {
        if (p.temperatureMode === 'ambient' || p.temperatureMode === 'ice') {
            result.push(['水温', p.temperatureMode === 'ambient' ? '常温' : '冰水'])
        } else measure('水温', p.temperatureC, 0, 100, '℃')
        measure('水量', p.volumeMl, 1, 9999, ' 毫升')
    }
    return result
}

function describe(row) {
    return row.detail ? `将${row.label}${row.topic}设为${row.detail}` : row.topic + row.label
}

function period(time) {
    // Asia/Shanghai uses UTC+8. Date boundaries are independent of host timezone.
    const local = time + 8 * 60
    const date = Math.floor(local / day)
    const start = Math.floor(local % day / 120) * 2
    const weekend = (date + 3) % 7 >= 5
    return { date, slot: `${weekend ? '周末' : '工作日'} ${start}–${start + 2} 时` }
}

function groupEvents(rows) {
    const groups = new Map()
    function add(first, second = null) {
        const { date, slot } = period(first.seen)
        const next = second ? ' → ' + second.label + second.topic : ''
        const key = `${slot} · ${first.label}${first.topic}${next}`
        if (!groups.has(key)) groups.set(key, { slot, samples: [], ids: new Set() })
        const group = groups.get(key)
        group.ids.add(first.id)
        if (second) group.ids.add(second.id)
        const signature = hash([first.device, first.detail, second?.device, second?.detail].join(':'))
        group.samples.push({ first, second, date, signature, seen: second?.seen ?? first.seen })
    }
    let previous
    for (const row of rows) {
        add(row)
        if (previous && previous.device !== row.device && previous.label !== row.label && row.seen - previous.seen <= pairWindow) {
            add(previous, row)
        }
        previous = row
    }
    return groups
}

function candidate(key, group, groups, feedback, current) {
    if (feedback?.choice === 'dismiss' && current - feedback.seen < stale) return
    const since = feedback?.seen ?? -Infinity
    // Give each date one vote. Repeated adjustment on a single evening is
    // represented by the final preference and cannot establish a routine.
    const byDate = new Map()
    for (const sample of group.samples) if (sample.first.seen > since) byDate.set(sample.date, sample)
    if (byDate.size < minDays) return
    const variants = new Map()
    for (const sample of byDate.values()) {
        const count = (variants.get(sample.signature)?.count ?? 0) + 1
        variants.set(sample.signature, { ...sample, count })
    }
    const best = [...variants.values()].sort((a, b) => b.count - a.count)[0]
    if (best.count < minDays || best.signature === feedback?.signature) return
    // Count days when the first action was not followed by the second as well.
    const total = best.second
        ? new Set(groups.get(key.split(' → ')[0]).samples.filter(sample => sample.seen > since).map(sample => sample.date)).size
        : byDate.size
    const ratio = best.count / total
    const age = current - best.seen
    if (ratio < 2 / 3 || age >= stale) return
    const confidence = Math.min(0.95, 0.6 + 0.05 * best.count) * ratio * 2 ** (-age / stale)
    const activity = best.second
        ? '先' + describe(best.first) + '，再于 15 分钟内' + describe(best.second)
        : describe(best.first)
    return {
        key, value: `${group.slot}，最近 ${total} 个操作日中有 ${best.count} 天会${activity}。`,
        importance: best.count >= 6 ? 3 : 2, confidence: Number(confidence.toFixed(3)), evidenceCount: best.count,
        lastSeenAt: new Date(Math.floor(best.seen / 60) * 3600_000).toISOString(),
        signature: best.signature,
    }
}

export function createHabitLearner(db, { now = () => new Date() } = {}) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS habit_observations (
            id INTEGER PRIMARY KEY, owner TEXT NOT NULL, seen INTEGER NOT NULL, source TEXT NOT NULL,
            device TEXT NOT NULL, label TEXT NOT NULL, topic TEXT NOT NULL, detail TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS habit_recent ON habit_observations(owner, seen);
        CREATE INDEX IF NOT EXISTS habit_expiry ON habit_observations(seen);
        CREATE TABLE IF NOT EXISTS habit_feedback (
            owner TEXT NOT NULL, subject TEXT NOT NULL, choice TEXT NOT NULL, seen INTEGER NOT NULL, signature TEXT,
            PRIMARY KEY (owner, subject)
        );
    `)
    const expire = db.prepare('DELETE FROM habit_observations WHERE seen < ?')
    const expireDismissed = db.prepare("DELETE FROM habit_feedback WHERE choice='dismiss' AND seen < ?")
    const trim = db.prepare(`DELETE FROM habit_observations WHERE id IN (
        SELECT id FROM habit_observations WHERE owner=? ORDER BY seen DESC, id DESC LIMIT -1 OFFSET 2000)`)
    const latest = db.prepare(`SELECT * FROM habit_observations WHERE owner=? AND device=? AND topic=?
        AND seen BETWEEN ? AND ? ORDER BY seen DESC,id DESC LIMIT 1`)
    const insert = db.prepare('INSERT INTO habit_observations(owner,seen,source,device,label,topic,detail) VALUES (?,?,?,?,?,?,?)')
    const enrich = db.prepare('UPDATE habit_observations SET source=?,label=? WHERE id=?')
    const history = db.prepare('SELECT * FROM habit_observations WHERE owner=? ORDER BY seen,id')
    const choices = db.prepare('SELECT * FROM habit_feedback WHERE owner=?')
    const choose = db.prepare('INSERT OR REPLACE INTO habit_feedback(owner,subject,choice,seen,signature) VALUES (?,?,?,?,?)')
    const removeSample = db.prepare('DELETE FROM habit_observations WHERE owner=? AND id=?')
    const removeChoice = db.prepare('DELETE FROM habit_feedback WHERE owner=? AND subject=?')

    function prune(current) {
        expire.run(current - horizon)
        expireDismissed.run(current - horizon)
    }

    function observe(owner, event) {
        if (!validOwner(owner) || !sources.has(event?.source)) return false
        if (event.outcomeStatus !== undefined && event.outcomeStatus !== 'updated') return false
        const device = identify(event)
        if (!device) return false
        const current = minute(now())
        const time = event.createdAt === undefined ? current : minute(event.createdAt)
        if (!Number.isFinite(time) || time < current - horizon || time > current) return false
        prune(current)
        let added = false
        for (const [topic, detail] of parameters(event)) {
            const old = latest.get(owner, device.device, topic, time - 1, time + 1)
            // 55 → 60 → 55 in one minute is a correction, not a duplicate.
            if (old?.detail === detail) {
                if (old.source === 'ha_manual' && event.source !== 'ha_manual') enrich.run(event.source, device.label, old.id)
                continue
            }
            insert.run(owner, time, event.source, device.device, device.label, topic, detail)
            added = true
        }
        if (added) trim.run(owner)
        return added
    }

    function derive(owner) {
        if (!validOwner(owner)) return []
        const current = minute(now())
        prune(current)
        const groups = groupEvents(history.all(owner))
        const feedback = new Map(choices.all(owner).map(item => [item.subject, item]))
        const results = []
        for (const [key, group] of groups) {
            const item = candidate(key, group, groups, feedback.get(hash(key)), current)
            if (item) results.push(item)
        }
        return results.sort((a, b) => b.confidence - a.confidence || b.lastSeenAt.localeCompare(a.lastSeenAt))
    }

    return {
        observe,
        suggestions(owner) {
            return derive(owner).map(({ signature, ...item }) => item)
        },
        accept(owner, key) {
            const item = derive(owner).find(candidate => candidate.key === key)
            if (!item) return false
            choose.run(owner, hash(key), 'accept', minute(now()), item.signature)
            return true
        },
        dismiss(owner, key) {
            if (!validOwner(owner) || typeof key !== 'string' || !key) return false
            choose.run(owner, hash(key), 'dismiss', minute(now()), null)
            return true
        },
        erase(owner, key) {
            if (!validOwner(owner) || typeof key !== 'string' || !key) return false
            const group = groupEvents(history.all(owner)).get(key)
            for (const id of group?.ids || []) removeSample.run(owner, id)
            return Boolean(removeChoice.run(owner, hash(key)).changes || group)
        },
        clear(owner) {
            if (!validOwner(owner)) return
            db.prepare('DELETE FROM habit_observations WHERE owner=?').run(owner)
            db.prepare('DELETE FROM habit_feedback WHERE owner=?').run(owner)
        },
    }
}
