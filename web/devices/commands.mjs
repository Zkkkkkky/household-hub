import { createHash, randomUUID } from 'node:crypto'
import { HomeAssistantError } from '../network/ha-client.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const conflict = message => new HomeAssistantError(message, 409)

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical)
    if (!value || typeof value !== 'object') return value
    return Object.keys(value).sort().map(key => [key, canonical(value[key])])
}

// The claim is committed before any device call. Never store tokens, payloads,
// camera data or a service's raw response. A crash leaves an uncertain result.
export function createCommands(db, routeFor = () => 'ha-v1') {
    db.exec(`
        CREATE TABLE IF NOT EXISTS command_receipts (
            operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, route TEXT NOT NULL,
            status TEXT NOT NULL, created INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS schedule_owners (
            schedule INTEGER PRIMARY KEY, owner TEXT NOT NULL, fingerprint TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS approval_owners (
            approval TEXT PRIMARY KEY, binding TEXT NOT NULL
        );
    `)
    const claim = db.prepare("INSERT OR IGNORE INTO command_receipts VALUES (?, ?, ?, 'started', ?)")
    const lookup = db.prepare('SELECT fingerprint, status FROM command_receipts WHERE operation=?')
    const update = db.prepare('UPDATE command_receipts SET status=? WHERE operation=?')
    const bind = db.prepare('INSERT INTO approval_owners VALUES (?,?)')
    const binding = db.prepare('SELECT binding FROM approval_owners WHERE approval=?')
    const schedule = db.prepare('SELECT owner, fingerprint FROM schedule_owners WHERE schedule=?')
    const pending = new Map()
    const busy = new Map()
    let stopping = false
    let uncertain = 0
    let duplicates = 0
    const previous = db.prepare("SELECT count(*) AS n FROM command_receipts WHERE status='started'").get().n

    async function once(id, scope, data, run, route = routeFor(data)) {
        if (stopping) throw new HomeAssistantError('服务正在停止。', 503)
        const key = digest(id)
        const fingerprint = digest([scope, canonical(data)])
        if (!claim.run(key, fingerprint, route, Date.now()).changes) {
            const row = lookup.get(key)
            if (row.fingerprint !== fingerprint) throw conflict('操作编号已使用，请重新核对成员和操作。')
            duplicates++
            if (pending.has(key)) return pending.get(key)
            if (row.status === 'pending_confirmation') {
                return { status: row.status, replayed: true, message: '此操作已进入审批流程，请检查待确认列表。' }
            }
            if (['already_set', 'updated', 'submitted', 'unconfirmed'].includes(row.status)) {
                return { status: row.status, replayed: true, message: '此操作已处理，未重复发送。请刷新核对。' }
            }
            throw conflict('此操作已受理，未重复发送。请检查待确认列表和设备状态。')
        }
        const task = Promise.resolve().then(run).then(result => {
            const status = ['updated', 'already_set', 'unconfirmed', 'submitted', 'pending_confirmation'].includes(result?.status)
                ? result.status : 'submitted'
            update.run(status, key)
            if (status === 'unconfirmed') uncertain++
            return result
        }, error => {
            const unknown = !error.status || error.status >= 500
            if (unknown) uncertain++
            update.run(unknown ? 'unconfirmed' : 'refused', key)
            throw error
        }).finally(() => pending.delete(key))
        pending.set(key, task)
        return task
    }

    // Serialise requests for the same actuator. A robot video session is
    // exclusive and must never leave a motion command queued behind it.
    async function serial(key, run, exclusive = false) {
        if (stopping) throw new HomeAssistantError('服务正在停止。', 503)
        const prior = busy.get(key)
        if (prior && (exclusive || prior.exclusive || prior.depth >= 4)) throw conflict('设备忙，请稍候再试。')
        const entry = prior ?? { exclusive, depth: 0 }
        entry.depth++
        const task = (prior?.task ?? Promise.resolve()).catch(() => {}).then(() => {
            if (stopping) throw new HomeAssistantError('服务正在停止。', 503)
            return run()
        })
        entry.task = task
        busy.set(key, entry)
        try { return await task }
        finally { if (--entry.depth === 0) busy.delete(key) }
    }

    function routes(actions) {
        const tags = Array.isArray(actions) ? actions.map(routeFor) : []
        return tags.every(tag => tag === 'ha-v1') ? 'ha-v1' : tags
    }
    function scheduleHash(item) {
        return digest([routes(item.payload?.actions), item.id, item.scheduleKind, item.scheduleExpr, item.timezone, canonical(item.payload)])
    }
    function rememberApproval(owner, record) {
        db.prepare('DELETE FROM approval_owners WHERE NOT EXISTS (SELECT 1 FROM pending_actions WHERE id=approval)').run()
        bind.run(record.id, approvalHash(owner, record))
    }
    function approvalHash(scope, item) {
        return digest([scope, routes(item.actions), item.source, item.summary, canonical(item.actions)])
    }
    return {
        serial,
        saveSchedule(scope, item) {
            db.prepare('INSERT INTO schedule_owners VALUES (?,?,?)').run(item.id, digest(scope), scheduleHash(item))
        },
        canIssueApproval(item) {
            return item?.taskType === 'action_confirm' && schedule.get(item.id)?.fingerprint === scheduleHash(item)
        },
        scheduleState(scope, item) {
            if (item?.taskType !== 'action_confirm') return 'shared'
            const row = schedule.get(item.id)
            if (!row || row.fingerprint !== scheduleHash(item)) return 'unbound'
            return row.owner === digest(scope) ? 'own' : 'other'
        },
        scheduledApproval(item, record) {
            const row = schedule.get(item.id)
            if (!row || row.fingerprint !== scheduleHash(item)) throw conflict('定时控制需要由创建人重新建立。')
            rememberApproval(row.owner, record)
        },
        saveApproval(scope, record) {
            rememberApproval(digest(scope), record)
        },
        ownsApproval(scope, record) {
            return Boolean(record && binding.get(record.id)?.binding === approvalHash(digest(scope), record))
        },
        submit(scope, input, id, run, route) {
            if (id !== undefined && (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,96}$/.test(id))) {
                throw new HomeAssistantError('操作编号无效。', 400)
            }
            return once(['client', id ?? randomUUID()], scope, input, run, route)
        },
        dispatch(scope, command, approval, run) {
            // An approval is a durable one-shot grant even if the process stops
            // between a successful POST and marking its batch as decided.
            const id = approval ? ['approval', approval, command.entityId ?? command.deviceId] : ['dispatch', randomUUID()]
            return once(id, scope, command, run)
        },
        status: () => ({ active: busy.size, duplicates, uncertain, unfinishedAtStartup: previous }),
        async stop() {
            stopping = true
            await Promise.allSettled([...pending.values(), ...[...busy.values()].map(item => item.task)])
        },
    }
}
