import { createHash } from 'node:crypto'
import { prepareDeviceControl } from './dashboard-control.mjs'
import { sensitiveSwitchPattern } from './control-options.mjs'
import { isSensitiveMemory } from './memory-extractor.mjs'
import { suggest } from './proactive-rules.mjs'

const hour = 3600_000
const day = 24 * hour
const offset = 8 * hour
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const frequencies = new Set(['normal', 'less', 'off'])
const allowed = {
    light: ['turn_on', 'turn_off'],
    humidifier: ['set_humidity', 'turn_off', 'turn_on'],
    climate: ['set_temperature', 'set_hvac_mode', 'turn_off', 'turn_on'],
    fan: ['turn_on', 'turn_off', 'set_percentage'],
    vacuum: ['start'],
    household_philips_water: ['set_preset'],
}

function fail(message, status = 400) {
    throw Object.assign(new Error(message), { status })
}

function stale() {
    fail('这条建议已变化或失效，请刷新后再检查。', 409)
}

export const confirmationText = label => '请确认是否执行 ' + label

// Validate both at proposal time and at the time of the actual decision.
// Schedules carry only the approved dashboard action, never a personal memory.
export function reviewControl(snapshot, input, scheduled = false) {
    const { request, entity, control } = prepareDeviceControl(snapshot, input)
    if (!allowed[request.domain]?.includes(request.service) || control.confirm ||
        entity.state === 'unknown' || (scheduled && request.domain === 'household_philips_water')) {
        fail('这项操作不支持通过建议发起。', 403)
    }
    const target = [request.room, request.deviceName].filter(Boolean).join(' · ')
    const original = snapshot.devices.find(device => device.id === request.deviceId)?.originalName
    if (!target || isSensitiveMemory(target) || (original && isSensitiveMemory(original)) ||
        sensitiveSwitchPattern.test([target, original, entity.name, entity.id].join(' '))) {
        fail('请在设备页核对这台设备。', 403)
    }
    const value = input.params[control.field]
    const detail = control.field
        ? control.options?.find(option => option.value === value)?.label ?? String(value) + (control.unit || '')
        : ''
    const label = [target, control.label, detail].filter(Boolean).join(' · ')
    if (!control.label || label.length > 100 || isSensitiveMemory(label)) fail('请在设备页核对具体操作。', 403)
    return { request, label }
}

function scheduleExpression({ days, time }) {
    if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ||
        !Array.isArray(days) || !days.length || days.length > 7 || new Set(days).size !== days.length ||
        days.some(value => !Number.isInteger(value) || value < 0 || value > 6)) {
        fail('请选择有效的北京时间和星期。')
    }
    const [hours, minutes] = time.split(':').map(Number)
    return [minutes, hours, '*', '*', [...days].sort().join(',')].join(' ')
}

const commandKey = item => digest([item.entityId, item.service, item.data || {}])

export function createProactiveButler(db, { now = () => new Date() } = {}) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS proactive_settings (
            owner TEXT PRIMARY KEY, frequency TEXT NOT NULL DEFAULT 'normal', last_sent INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS proactive_feedback (
            owner TEXT NOT NULL, subject TEXT NOT NULL,
            memory_id TEXT REFERENCES household_memory(id) ON DELETE CASCADE,
            score INTEGER NOT NULL DEFAULT 0, hidden_until INTEGER NOT NULL DEFAULT 0,
            notified_at INTEGER NOT NULL DEFAULT 0, changed_at INTEGER NOT NULL,
            PRIMARY KEY(owner,subject)
        );
        CREATE INDEX IF NOT EXISTS proactive_memory ON proactive_feedback(memory_id);
    `)
    const prefs = db.prepare('SELECT * FROM proactive_settings WHERE owner=?')
    const setFrequency = db.prepare(`INSERT INTO proactive_settings(owner,frequency) VALUES (?,?)
        ON CONFLICT(owner) DO UPDATE SET frequency=excluded.frequency`)
    const sent = db.prepare(`INSERT INTO proactive_settings(owner,last_sent) VALUES (?,?)
        ON CONFLICT(owner) DO UPDATE SET last_sent=excluded.last_sent`)
    const read = db.prepare('SELECT * FROM proactive_feedback WHERE owner=? AND subject=?')
    const save = db.prepare(`INSERT OR REPLACE INTO proactive_feedback
        (owner,subject,memory_id,score,hidden_until,notified_at,changed_at) VALUES (?,?,?,?,?,?,?)`)
    const prune = db.prepare('DELETE FROM proactive_feedback WHERE changed_at < ?')
    const scheduled = db.prepare("SELECT id FROM scheduled_tasks WHERE task_type='action_confirm' AND enabled=1")

    function activeCommands(scope, store) {
        const keys = new Set()
        for (const row of scheduled.all()) {
            try {
                const task = store.getSchedule(row.id)
                // A retired rule or another member's private confirmation
                // must not hide the original member's opportunity to rebind.
                if (store.commands.scheduleState(scope, task) !== 'own') continue
                for (const item of task.payload.actions) keys.add(commandKey(item))
            } catch { /* An incomplete legacy task does not represent an active command. */ }
        }
        return keys
    }

    function candidates({ session, store, memory, snapshot, owner = session.owner, commandScope }, date) {
        if (!snapshot) return []
        const memories = memory.forSuggestions()
        const sources = new Map(memories.map(row => [row.id, row]))
        const existing = activeCommands(commandScope ?? [session.owner, session.site?.origin], store)
        const proposals = suggest({
            snapshot, memories, now: date,
            audits: store.listActionAudit(100), events: store.listPatrolEvents({ limit: 100 }),
        })
        const results = new Map()
        for (const item of proposals) {
            const { kind, key, control, schedule, memoryId = null } = item
            const source = sources.get(memoryId)
            if ((memoryId && !source) || (control && !source)) continue
            if (kind === 'automation' && (!control || !schedule || source?.source !== 'habit' || !source.evidenceCount)) continue
            if (kind !== 'automation' && schedule) continue
            let review
            if (control) {
                try { review = reviewControl(snapshot, control, Boolean(schedule)) }
                catch { continue }
                if (schedule && existing.has(commandKey(review.request))) continue
            }
            const subject = digest([kind, key, memoryId])
            const prior = read.get(owner, subject)
            if (prior?.hidden_until > date.getTime()) continue
            // Even a shared suggestion belongs to one account and login. The
            // client never selects an entity, service or setpoint in its POST.
            const id = digest([session.sessionStamp, owner, subject, source?.updatedAt, source?.value,
                control, review?.label, schedule])
            if (!results.has(id)) results.set(id, {
                id, kind, subject, memoryId, prior, control, review,
                card: { id, kind, title: item.title, detail: item.detail, applyLabel: review?.label, schedule, notify: false },
            })
        }
        return [...results.values()].sort((a, b) => Number(b.kind === 'fault') - Number(a.kind === 'fault') ||
            (b.prior?.score ?? 0) - (a.prior?.score ?? 0) || (a.prior?.notified_at ?? 0) - (b.prior?.notified_at ?? 0))
    }

    function write(owner, entry, time, { score = entry.prior?.score ?? 0, hide = 0, notify = false } = {}) {
        save.run(owner, entry.subject, entry.memoryId, score, hide, notify ? time : entry.prior?.notified_at ?? 0, time)
    }

    function list(context) {
        const { session, snapshot, store, owner = session.owner } = context
        const date = now()
        const time = date.getTime()
        const localHour = new Date(time + offset).getUTCHours()
        const { frequency = 'normal', last_sent = 0 } = prefs.get(owner) || {}
        const entries = frequency === 'off' ? [] : candidates(context, date).slice(0, 10)
        const spacing = frequency === 'less' ? 3 : 1
        if (localHour >= 8 && localHour < 22 && time - last_sent >= spacing * hour) {
            const selected = entries.find(({ kind, prior }) => {
                const interval = (kind === 'automation' ? 7 : 1) * day * spacing * 2 ** -(prior?.score || 0)
                return !prior?.notified_at || time - prior.notified_at >= interval
            })
            if (selected) {
                prune.run(time - 90 * day)
                write(owner, selected, time, { notify: true })
                sent.run(owner, time)
                selected.card.notify = true
            }
        }
        session.suggestions = new Map(entries.map(entry => [entry.id, time + 10 * 60_000]))
        return {
            frequency, suggestions: entries.map(entry => entry.card),
            snapshotAvailable: Boolean(snapshot), reports: store.reports.tick(snapshot), sessionStamp: session.sessionStamp,
        }
    }

    async function respond(context, input) {
        const { session, scheduler, getSnapshot, apply, owner = session.owner } = context
        const { sessionStamp } = session
        if (input.sessionStamp !== undefined && input.sessionStamp !== sessionStamp) stale()
        const { action, id } = input
        const fields = action === 'settings' ? ['frequency'] : action === 'schedule' ? ['id', 'days', 'time'] : ['id']
        if (Object.keys(input).some(k => !['sessionStamp', 'action', ...fields].includes(k))) fail('建议请求包含无效参数。')
        const current = () => sessionStamp === session.sessionStamp && owner === (context.owner ?? session.owner)
        const done = message => {
            if (!current()) stale()
            return { ok: true, message, sessionStamp }
        }
        if (action === 'settings') {
            if (!frequencies.has(input.frequency)) fail('无效的提醒频率。')
            setFrequency.run(owner, input.frequency)
            session.suggestions?.clear()
            return done('已更新个人建议设置。')
        }
        if (!['dismiss', 'less', 'helpful', 'apply', 'schedule'].includes(action)) fail('该建议操作不受支持。')
        const available = () => current() && session.suggestions?.get(id) > now().getTime() && prefs.get(owner)?.frequency !== 'off'
        if (!available()) stale()
        const snapshot = await getSnapshot()
        const date = now()
        const time = date.getTime()
        if (session.ended || session.mustEndAt <= time) fail('登录已过期，请重新连接。', 401)
        if (!available()) stale()
        const entry = candidates({ ...context, snapshot }, date).find(item => item.id === id)
        if (!entry) stale()
        const tomorrow = (Math.floor((time + offset) / day) + 1) * day - offset
        const score = entry.prior?.score || 0
        if (action === 'schedule') {
            if (!entry.card.schedule || !entry.review) stale()
            const expr = scheduleExpression(input)
            const label = entry.review.label
            scheduler.createSchedule({
                title: '定时确认 · ' + label, taskType: 'action_confirm',
                scheduleKind: 'cron', scheduleExpr: expr, timezone: 'Asia/Shanghai',
                payload: { summary: confirmationText(label), actions: [{ ...entry.review.request, via: 'dashboard' }] },
            }, date)
            session.suggestions.delete(id)
            return done('已建立家庭定时规则。到点后仍需在待确认操作中批准。')
        }
        if (action === 'apply') {
            if (!entry.control || entry.card.schedule) stale()
            session.suggestions.delete(id)
            // Claim before the first device await. A timeout or parallel tab
            // must not automatically send the same physical command twice.
            write(owner, entry, time, { hide: tomorrow })
            const result = await apply(snapshot, entry.control)
            return done(result.message)
        }
        session.suggestions.delete(id)
        if (action === 'less') {
            const days = 7 * 2 ** Math.min(2, Math.max(0, -score))
            write(owner, entry, time, { score: Math.max(-3, Math.min(0, score) - 1), hide: time + days * day })
            return done('这条建议将暂停 ' + days + ' 天，之后会降低提醒频率。')
        }
        write(owner, entry, time, { score: action === 'helpful' ? Math.min(1, score + 1) : score, hide: tomorrow })
        return done(action === 'helpful' ? '已采纳反馈。以后会优先提醒这类情况。' : '今天不再显示这条建议。')
    }
    return { list, respond }
}
