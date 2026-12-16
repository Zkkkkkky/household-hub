import { randomUUID } from 'node:crypto'

const defaultTimezone = 'Asia/Shanghai'

function parseCronField(field, min, max, { normalizeDow = false } = {}) {
    const allowed = new Set()
    const parts = String(field ?? '').trim().split(',')
    if (!parts.length) throw new Error('Cron 字段不能为空。')

    for (const rawPart of parts) {
        const part = rawPart.trim()
        if (!part) throw new Error('Cron 字段包含空项。')
        const [rangePart, stepPart] = part.split('/')
        if (part.split('/').length > 2) throw new Error(`无效的 Cron 步进表达式：${part}`)
        const step = stepPart === undefined ? 1 : Number(stepPart)
        if (!Number.isInteger(step) || step <= 0) throw new Error(`无效的 Cron 步进值：${part}`)

        let start
        let end
        if (rangePart === '*') {
            start = min
            end = max
        } else if (rangePart.includes('-')) {
            const [a, b] = rangePart.split('-').map(Number)
            if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) {
                throw new Error(`无效的 Cron 范围：${part}`)
            }
            start = a
            end = b
        } else {
            const val = Number(rangePart)
            if (!Number.isInteger(val)) throw new Error(`无效的 Cron 数值：${part}`)
            start = val
            end = stepPart === undefined ? val : max
        }

        const upperBound = normalizeDow ? 7 : max
        if (start < min || end > upperBound) {
            throw new Error(`Cron 数值超出范围 (${min}-${max})：${part}`)
        }
        for (let v = start; v <= end; v += step) {
            allowed.add(normalizeDow && v === 7 ? 0 : v)
        }
    }
    return allowed
}

export function parseCronExpression(expr) {
    const parts = String(expr ?? '').trim().split(/\s+/)
    if (parts.length !== 5) {
        throw new Error('Cron 表达式必须是标准 5 段格式（分 时 日 月 周），例如 "0 22 * * *"。')
    }
    return {
        minutes: parseCronField(parts[0], 0, 59),
        hours: parseCronField(parts[1], 0, 23),
        daysOfMonth: parseCronField(parts[2], 1, 31),
        months: parseCronField(parts[3], 1, 12),
        daysOfWeek: parseCronField(parts[4], 0, 6, { normalizeDow: true }),
        domWildcard: parts[2].trim() === '*',
        dowWildcard: parts[4].trim() === '*',
    }
}

const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function getZonedParts(date, timezone) {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        weekday: 'short',
        hourCycle: 'h23',
    })
    const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]))
    return {
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour) % 24,
        minute: Number(parts.minute),
        dow: weekdayMap[parts.weekday] ?? 0,
    }
}

export function validateTimezone(timezone = defaultTimezone) {
    const tz = String(timezone || defaultTimezone).trim()
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date())
        return tz
    } catch {
        throw new Error(`无效的时区：${tz}`)
    }
}

export function computeNextCronRun(expr, { from = new Date(), timezone = defaultTimezone } = {}) {
    const parsed = parseCronExpression(expr)
    const tz = validateTimezone(timezone)
    const startMs = Math.floor(from.getTime() / 60_000) * 60_000 + 60_000
    const maxMinutes = 366 * 24 * 60

    let cursorMs = startMs
    const endMs = startMs + maxMinutes * 60_000
    while (cursorMs <= endMs) {
        const current = new Date(cursorMs)
        const parts = getZonedParts(current, tz)
        if (!parsed.months.has(parts.month)) {
            cursorMs += 24 * 60 * 60_000
            continue
        }
        const domMatch = parsed.daysOfMonth.has(parts.day)
        const dowMatch = parsed.daysOfWeek.has(parts.dow)
        const dayMatch = parsed.domWildcard && parsed.dowWildcard
            ? true
            : parsed.domWildcard
                ? dowMatch
                : parsed.dowWildcard
                    ? domMatch
                    : (domMatch || dowMatch)
        if (!dayMatch) {
            cursorMs += 60 * 60_000
            continue
        }
        if (!parsed.hours.has(parts.hour)) {
            cursorMs += (60 - parts.minute) * 60_000
            continue
        }
        if (!parsed.minutes.has(parts.minute)) {
            cursorMs += 60_000
            continue
        }
        return current.toISOString()
    }
    throw new Error('在未来一年内找不到符合该 Cron 表达式的执行时间。')
}

export function resolveScheduleSpec({ scheduleKind, scheduleExpr, delayMinutes, timezone = defaultTimezone, now = new Date() }) {
    const tz = validateTimezone(timezone)
    if (scheduleKind === 'once') {
        let targetDate
        if (delayMinutes !== undefined && delayMinutes !== null) {
            const mins = Number(delayMinutes)
            if (!Number.isFinite(mins) || mins <= 0 || mins > 365 * 24 * 60) {
                throw new Error('相对延迟分钟数必须在 1 到 525600 之间。')
            }
            targetDate = new Date(now.getTime() + mins * 60_000)
        } else {
            const parsedMs = Date.parse(String(scheduleExpr ?? '').trim())
            if (!Number.isFinite(parsedMs)) {
                throw new Error('一次性定时需要提供合法的 ISO 时间（例如 2026-12-12T22:00:00+08:00）或 delayMinutes。')
            }
            if (parsedMs <= now.getTime() - 5000) {
                throw new Error('一次性定时的触发时间不能早于当前时间。')
            }
            targetDate = new Date(parsedMs)
        }
        const iso = targetDate.toISOString()
        return { scheduleKind: 'once', scheduleExpr: iso, timezone: tz, nextRunAt: iso }
    }
    if (scheduleKind === 'cron') {
        const cleanExpr = String(scheduleExpr ?? '').trim()
        const nextRunAt = computeNextCronRun(cleanExpr, { from: now, timezone: tz })
        return { scheduleKind: 'cron', scheduleExpr: cleanExpr, timezone: tz, nextRunAt }
    }
    throw new Error('scheduleKind 仅支持 once（一次性）或 cron（周期性）。')
}

function jsonResult(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }
}

export function createScheduler({
    memoryStore,
    butler = null,
    daemon = null,
    onReminder = null,
    onPatrol = null,
    onPendingAction = null,
    mayScheduleAction = () => true,
    onScheduleChanged = null,
    pollIntervalMs = 15_000,
} = {}) {
    let timer = null
    let running = false
    const inFlight = new Set()

    async function executeTask(task, now = new Date()) {
        if (inFlight.has(task.id)) return { skipped: 'in_flight' }
        inFlight.add(task.id)
        try {
            const nowIso = now.toISOString()
            const nextCount = task.runCount + 1
            const reachedMax = task.maxRuns !== null && task.maxRuns !== undefined && nextCount >= task.maxRuns
            let nextRunAt = null
            let nextEnabled = task.enabled
            if (task.scheduleKind === 'once' || reachedMax) {
                nextEnabled = false
                nextRunAt = null
            } else {
                try {
                    nextRunAt = computeNextCronRun(task.scheduleExpr, { from: now, timezone: task.timezone })
                } catch {
                    nextEnabled = false
                    nextRunAt = null
                }
            }

            // Advance schedule state first so overlapping ticks or restarts never double-fire.
            memoryStore.updateSchedule(task.id, {
                enabled: nextEnabled,
                nextRunAt,
                lastRunAt: nowIso,
                lastStatus: 'running',
                lastError: null,
                incrementRunCount: true,
            })

            let status = 'ok'
            let errorMessage = null

            if (task.taskType === 'reminder') {
                const message = String(task.payload?.message || task.title).trim()
                const record = memoryStore.recordPatrolEvent({
                    source: `schedule:${task.id}`,
                    kind: 'reminder',
                    severity: task.payload?.severity || 'info',
                    title: task.title,
                    summary: message,
                    evidence: { scheduleId: task.id, taskType: 'reminder', firedAt: nowIso },
                })
                onReminder?.(record)
            } else if (task.taskType === 'patrol') {
                const promptText = String(task.payload?.prompt || task.payload?.message || `执行定时只读巡检：${task.title}`)
                let summary = promptText
                let evidence = { scheduleId: task.id, taskType: 'patrol', firedAt: nowIso }
                if (butler && daemon?.status().configured) {
                    const diagnosis = await butler.runBackgroundDiagnosis({
                        title: task.title,
                        contextText: promptText,
                        getDevices: (opts) => daemon.getSnapshot(opts),
                        getDiagnostics: (device, opts) => daemon.getDiagnostics(device, opts),
                    })
                    if (diagnosis?.status === 'ok' && diagnosis.summary) {
                        summary = diagnosis.summary
                        evidence.tools = diagnosis.tools
                    } else if (diagnosis?.skipped) {
                        status = 'skipped'
                        summary = `${task.title}（后台巡检跳过：${diagnosis.skipped}）`
                        evidence.skipped = diagnosis.skipped
                    }
                } else {
                    status = 'skipped'
                    summary = `${task.title}（未配置后台只读令牌 HOUSEHOLD_HA_DAEMON_TOKEN，已转为站内提醒）`
                }
                const record = memoryStore.recordPatrolEvent({
                    source: `schedule:${task.id}`,
                    kind: 'patrol',
                    severity: 'info',
                    title: task.title,
                    summary,
                    evidence,
                })
                onPatrol?.(record)
            } else if (task.taskType === 'action_confirm') {
                const actions = Array.isArray(task.payload?.actions) ? task.payload.actions : []
                if (!mayScheduleAction(task)) {
                    status = 'error'
                    errorMessage = '此定时控制尚未绑定成员，请通过管家重新创建。'
                } else if (!actions.length) {
                    status = 'error'
                    errorMessage = '定时确认任务未包含待执行动作。'
                } else {
                    const pending = memoryStore.createPendingAction({
                        id: randomUUID(),
                        source: 'schedule',
                        riskLevel: 'scheduled',
                        summary: String(task.payload?.summary || task.title),
                        actions,
                        expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
                    })
                    onPendingAction?.(pending, task)
                }
            }

            const updated = memoryStore.updateSchedule(task.id, {
                lastStatus: status,
                lastError: errorMessage,
            })
            onScheduleChanged?.(updated)
            return { status, task: updated }
        } catch (error) {
            const updated = memoryStore.updateSchedule(task.id, {
                lastStatus: 'error',
                lastError: error?.message || '定时任务执行失败',
            })
            onScheduleChanged?.(updated)
            return { status: 'error', error: error?.message }
        } finally {
            inFlight.delete(task.id)
        }
    }

    async function tick(now = new Date()) {
        if (!memoryStore) return []
        memoryStore.expirePendingActions(now.toISOString())
        const due = memoryStore.listDueSchedules(now.toISOString())
        const results = []
        for (const task of due) {
            results.push(await executeTask(task, now))
        }
        return results
    }

    function createScheduleRecord(input, now = new Date()) {
        const spec = resolveScheduleSpec({
            scheduleKind: input.scheduleKind,
            scheduleExpr: input.scheduleExpr,
            delayMinutes: input.delayMinutes,
            timezone: input.timezone,
            now,
        })
        const created = memoryStore.createSchedule({
            title: input.title,
            taskType: input.taskType || 'reminder',
            scheduleKind: spec.scheduleKind,
            scheduleExpr: spec.scheduleExpr,
            timezone: spec.timezone,
            payload: input.payload ?? (input.message ? { message: input.message } : {}),
            nextRunAt: spec.nextRunAt,
            maxRuns: input.maxRuns ?? null,
            enabled: input.enabled !== false,
        })
        onScheduleChanged?.(created)
        return created
    }

    function toggleSchedule(id, enabled, now = new Date()) {
        const existing = memoryStore.getSchedule(id)
        if (!existing) throw new Error('未找到对应的定时任务。')
        let nextRunAt = existing.nextRunAt
        if (enabled) {
            if (existing.scheduleKind === 'cron') {
                nextRunAt = computeNextCronRun(existing.scheduleExpr, { from: now, timezone: existing.timezone })
            } else if (!nextRunAt || Date.parse(nextRunAt) <= now.getTime()) {
                throw new Error('一次性定时任务已过期，请新建任务。')
            }
        }
        const updated = memoryStore.updateSchedule(id, { enabled, nextRunAt })
        onScheduleChanged?.(updated)
        return updated
    }

    function deleteScheduleRecord(id) {
        const ok = memoryStore.deleteSchedule(id)
        if (ok) onScheduleChanged?.({ id, deleted: true })
        return ok
    }

    async function runNow(id) {
        const existing = memoryStore.getSchedule(id)
        if (!existing) throw new Error('未找到对应的定时任务。')
        return executeTask(existing, new Date())
    }

    function start() {
        if (running) return
        running = true
        void tick().catch(() => {})
        if (pollIntervalMs > 0) {
            timer = setInterval(() => {
                void tick().catch(() => {})
            }, pollIntervalMs)
            timer.unref()
        }
    }

    function stop() {
        running = false
        if (timer) {
            clearInterval(timer)
            timer = null
        }
    }

    function createScheduleTools(recordTool = () => {}) {
        return [
            {
                name: 'create_schedule',
                label: '创建定时任务',
                description: '创建一个一次性（once）或周期性（cron，5段表达式，默认 Asia/Shanghai）的站内主动提醒（reminder）或定时只读巡检（patrol）。',
                parameters: {
                    type: 'object',
                    properties: {
                        title: { type: 'string', description: '任务标题，如「睡前检查门窗和除湿机」' },
                        taskType: { type: 'string', enum: ['reminder', 'patrol'], description: 'reminder 为站内主动提醒，patrol 为定时只读巡检' },
                        scheduleKind: { type: 'string', enum: ['once', 'cron'], description: 'once 为一次性，cron 为周期执行' },
                        scheduleExpr: { type: 'string', description: 'once 时为带时区的 ISO 时间（如 2026-12-12T22:00:00+08:00）；cron 时为 5 段表达式（如 0 22 * * *）' },
                        delayMinutes: { type: 'number', description: '仅 once 可用：多少分钟后触发（与 scheduleExpr 二选一）' },
                        message: { type: 'string', description: '到期展示的提醒内容或巡检指令' },
                        timezone: { type: 'string', description: '时区，默认 Asia/Shanghai' },
                    },
                    required: ['title', 'scheduleKind', 'message'],
                },
                executionMode: 'sequential',
                async execute(_id, params = {}) {
                    recordTool('create_schedule')
                    if (!['reminder', 'patrol'].includes(params.taskType || 'reminder')) return jsonResult({ status: 'rejected' })
                    try {
                        const task = createScheduleRecord({
                            title: params.title,
                            taskType: params.taskType || 'reminder',
                            scheduleKind: params.scheduleKind,
                            scheduleExpr: params.scheduleExpr,
                            delayMinutes: params.delayMinutes,
                            timezone: params.timezone || defaultTimezone,
                            payload: {
                                message: params.message,
                                prompt: params.message,
                            },
                        })
                        return jsonResult({ status: 'created', schedule: task })
                    } catch (error) {
                        return jsonResult({ status: 'rejected', message: error?.message || '创建定时任务失败。' })
                    }
                },
            },
            {
                name: 'list_schedules',
                label: '查看定时任务',
                description: '查看当前已创建的所有定时提醒与定时巡检任务。',
                parameters: { type: 'object', properties: {} },
                executionMode: 'sequential',
                async execute() {
                    recordTool('list_schedules')
                    return jsonResult({ status: 'ok', schedules: memoryStore.listSchedules(50).filter(item => item.taskType !== 'action_confirm') })
                },
            },
            {
                name: 'update_schedule',
                label: '更新定时任务',
                description: '启用或暂停指定 ID 的定时任务，或更新其标题与提醒内容。',
                parameters: {
                    type: 'object',
                    properties: {
                        id: { type: 'integer', description: '定时任务 ID' },
                        enabled: { type: 'boolean', description: 'true 启用，false 暂停' },
                        title: { type: 'string', description: '可选新标题' },
                        message: { type: 'string', description: '可选新提醒内容' },
                    },
                    required: ['id'],
                },
                executionMode: 'sequential',
                async execute(_id, { id, enabled, title, message } = {}) {
                    recordTool('update_schedule')
                    try {
                        let task = memoryStore.getSchedule(id)
                        if (!task || task.taskType === 'action_confirm') return jsonResult({ status: 'not_found' })
                        if (enabled !== undefined) {
                            task = toggleSchedule(id, Boolean(enabled))
                        }
                        if (title !== undefined || message !== undefined) {
                            task = memoryStore.updateSchedule(id, {
                                ...(title !== undefined ? { title } : {}),
                                ...(message !== undefined ? { payload: { ...task.payload, message, prompt: message } } : {}),
                            })
                            onScheduleChanged?.(task)
                        }
                        return jsonResult({ status: 'updated', schedule: task })
                    } catch (error) {
                        return jsonResult({ status: 'rejected', message: error?.message || '更新定时任务失败。' })
                    }
                },
            },
            {
                name: 'delete_schedule',
                label: '删除定时任务',
                description: '删除指定 ID 的定时任务。',
                parameters: {
                    type: 'object',
                    properties: {
                        id: { type: 'integer', description: '定时任务 ID' },
                    },
                    required: ['id'],
                },
                executionMode: 'sequential',
                async execute(_id, { id } = {}) {
                    recordTool('delete_schedule')
                    if (memoryStore.getSchedule(id)?.taskType === 'action_confirm') return jsonResult({ status: 'not_found' })
                    const deleted = deleteScheduleRecord(id)
                    return jsonResult({ status: deleted ? 'deleted' : 'not_found', id })
                },
            },
        ]
    }

    return {
        start,
        stop,
        tick,
        runNow,
        createSchedule: createScheduleRecord,
        toggleSchedule,
        deleteSchedule: deleteScheduleRecord,
        createScheduleTools,
        status() {
            const all = memoryStore ? memoryStore.listSchedules(100) : []
            return {
                running,
                totalCount: all.length,
                activeCount: all.filter((item) => item.enabled).length,
            }
        },
    }
}
