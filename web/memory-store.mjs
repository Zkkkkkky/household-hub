import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createCommands } from './devices/commands.mjs'
import { gameSamples } from './devices/game-monitor.mjs'
import { createCatalog } from './devices/catalog.mjs'
import { indexHistory } from './devices/history.mjs'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createMemoryManager, transaction } from './memory-manager.mjs'
import { createChatContext } from './chat-context.mjs'
import { createAssistantAccounts } from './auth/assistant-accounts.mjs'
import { createDeviceAccess } from './auth/device-access.mjs'
import { createRemoteComputers } from './auth/remote-computers.mjs'
import { createTrustedPhones } from './auth/trusted-phones.mjs'
import { createAppGrant } from './auth/app-grant.mjs'
import { createTaskStore } from './tasks/store.mjs'
import { createTransferStore } from './transfers/store.mjs'
import { createHouseholdReports } from './household-reports.mjs'
import { createProactiveButler } from './proactive-butler.mjs'
import { isSensitiveMemory } from './memory-extractor.mjs'

const defaultDbPath = fileURLToPath(new URL('../runtime/butler.sqlite', import.meta.url))
const allowedSeverities = new Set(['info', 'warning', 'error'])
const allowedEventKinds = new Set(['patrol', 'reminder', 'action'])
const allowedTaskTypes = new Set(['reminder', 'patrol', 'action_confirm', 'agent'])
const allowedScheduleKinds = new Set(['once', 'cron'])
const allowedActionStatuses = new Set(['pending', 'executed', 'rejected', 'expired', 'failed'])

function sanitizeText(value, maxLength) {
    return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, maxLength)
}

export function createMemoryStore(dbPath = process.env.HOUSEHOLD_STATE_DB?.trim() || defaultDbPath, { habitClock } = {}) {
    if (dbPath !== ':memory:') {
        mkdirSync(dirname(dbPath), { recursive: true })
    }
    const db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
        db.exec('PRAGMA journal_mode = WAL;')
    }
    db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS conversation_turns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_key TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            tools_json TEXT,
            created_at TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'text'
        );
        CREATE INDEX IF NOT EXISTS idx_turns_session ON conversation_turns (session_key, id);

        CREATE TABLE IF NOT EXISTS patrol_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'patrol',
            severity TEXT NOT NULL,
            title TEXT NOT NULL,
            summary TEXT NOT NULL,
            evidence_json TEXT,
            acknowledged INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_patrol_created ON patrol_events (id DESC);

        CREATE TABLE IF NOT EXISTS scheduled_tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            task_type TEXT NOT NULL,
            schedule_kind TEXT NOT NULL,
            schedule_expr TEXT NOT NULL,
            timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
            payload_json TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            next_run_at TEXT,
            last_run_at TEXT,
            last_status TEXT,
            last_error TEXT,
            run_count INTEGER NOT NULL DEFAULT 0,
            max_runs INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_tasks (enabled, next_run_at);

        CREATE TABLE IF NOT EXISTS pending_actions (
            id TEXT PRIMARY KEY,
            source TEXT NOT NULL,
            risk_level TEXT NOT NULL,
            summary TEXT NOT NULL,
            actions_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            result_json TEXT,
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            decided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_actions (status, expires_at);

        CREATE TABLE IF NOT EXISTS action_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source TEXT NOT NULL,
            device_name TEXT,
            room TEXT,
            entity_id TEXT NOT NULL,
            domain TEXT NOT NULL,
            service TEXT NOT NULL,
            params_json TEXT,
            outcome_status TEXT NOT NULL,
            observed_json TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_created ON action_audit_log (id DESC);
    `)

    // Backward-compatible migration for existing patrol_events tables created before `kind`.
    const patrolCols = db.prepare('PRAGMA table_info(patrol_events)').all()
    if (!patrolCols.some((col) => col.name === 'kind')) {
        db.exec("ALTER TABLE patrol_events ADD COLUMN kind TEXT NOT NULL DEFAULT 'patrol';")
    }

    if (!db.prepare('PRAGMA table_info(conversation_turns)').all().some(col => col.name === 'source')) {
        db.exec("ALTER TABLE conversation_turns ADD COLUMN source TEXT NOT NULL DEFAULT 'text'")
    }
    const tasks = createTaskStore(db)
    const insertTurn = db.prepare(`
        INSERT INTO conversation_turns (session_key, role, content, tools_json, created_at, source)
        VALUES (?, ?, ?, ?, ?, ?)
    `)
    function appendTurn(sessionKey, { role, content, tools = [], source = 'text' }) {
        if (role !== 'user' && role !== 'assistant') return
        if (isSensitiveMemory(content)) return
        const text = sanitizeText(content)
        if (!text) return
        const now = new Date().toISOString()
        const serializedTools = Array.isArray(tools) && tools.length ? JSON.stringify(tools.slice(0, 12)) : null
        return insertTurn.run(String(sessionKey || 'household'), role, text, serializedTools, now, source).lastInsertRowid
    }
    function insertExchange(sessionKey, messages, answer, tools, source = 'text') {
        const ids = messages.map(content => appendTurn(sessionKey, { role: 'user', content, source }))
        ids.push(appendTurn(sessionKey, { role: 'assistant', content: answer, tools, source }))
        if (!ids.every(Number.isSafeInteger)) throw new Error('未能完整保存本轮对话。')
        return ids
    }
    const selectRecentTurns = db.prepare(`
        SELECT id, role, content, tools_json, created_at, source
        FROM conversation_turns
        WHERE session_key = ? AND id < ?
        ORDER BY id DESC
        LIMIT ?
    `)
    function presentTurn(row) {
        return {
            id: row.id, role: row.role, content: row.content, source: row.source,
            tools: parseJson(row.tools_json, []), createdAt: row.created_at,
        }
    }
    function recentTurns(sessionKey = 'household', limit = 12) {
        const safeLimit = Math.max(1, Math.min(50, Number(limit) || 12))
        return selectRecentTurns.all(String(sessionKey || 'household'), Number.MAX_SAFE_INTEGER, safeLimit)
            .reverse().map(presentTurn)
    }
    const conversationContext = createChatContext(db)
    const manager = createMemoryManager(db, { habitClock, recentTurns, insertExchange, conversationContext })
    const reports = createHouseholdReports(db)
    const proactive = createProactiveButler(db)
    const insertPatrol = db.prepare(`
        INSERT INTO patrol_events (source, kind, severity, title, summary, evidence_json, acknowledged, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    `)
    const selectPatrols = db.prepare(`
        SELECT id, source, kind, severity, title, summary, evidence_json, acknowledged, created_at
        FROM patrol_events
        ORDER BY id DESC
        LIMIT ?
    `)
    const selectUnackedPatrols = db.prepare(`
        SELECT id, source, kind, severity, title, summary, evidence_json, acknowledged, created_at
        FROM patrol_events
        WHERE acknowledged = 0
        ORDER BY id DESC
        LIMIT ?
    `)
    const ackPatrol = db.prepare('UPDATE patrol_events SET acknowledged = 1 WHERE id = ?')
    const trimPatrols = db.prepare(`
        DELETE FROM patrol_events
        WHERE id NOT IN (SELECT id FROM patrol_events ORDER BY id DESC LIMIT 200)
    `)

    const insertSchedule = db.prepare(`
        INSERT INTO scheduled_tasks (
            title, task_type, schedule_kind, schedule_expr, timezone, payload_json,
            enabled, next_run_at, max_runs, created_at, updated_at, owner, task_grant
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const selectScheduleById = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?')
    const selectSchedules = db.prepare('SELECT * FROM scheduled_tasks ORDER BY enabled DESC, id DESC LIMIT ?')
    const memberSchedules = db.prepare(`SELECT * FROM scheduled_tasks WHERE owner IS NULL OR owner=?
        ORDER BY enabled DESC, id DESC LIMIT ?`)
    const selectDueSchedules = db.prepare(`
        SELECT * FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC
        LIMIT 20
    `)
    const deleteScheduleStmt = db.prepare('DELETE FROM scheduled_tasks WHERE id = ?')

    const insertPendingAction = db.prepare(`
        INSERT INTO pending_actions (
            id, source, risk_level, summary, actions_json, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `)
    const selectPendingActionById = db.prepare('SELECT * FROM pending_actions WHERE id = ?')
    const selectPendingActionsOpen = db.prepare(`
        SELECT * FROM pending_actions
        WHERE status = 'pending'
        ORDER BY created_at DESC
        LIMIT ?
    `)
    const selectPendingActionsAll = db.prepare(`
        SELECT * FROM pending_actions
        ORDER BY created_at DESC
        LIMIT ?
    `)
    const expirePendingStmt = db.prepare(`
        UPDATE pending_actions
        SET status = 'expired', decided_at = ?
        WHERE status = 'pending' AND expires_at <= ?
    `)
    const decidePendingStmt = db.prepare(`
        UPDATE pending_actions
        SET status = ?, result_json = ?, decided_at = ?
        WHERE id = ?
    `)
    const trimPendingStmt = db.prepare(`
        DELETE FROM pending_actions
        WHERE id NOT IN (SELECT id FROM pending_actions ORDER BY created_at DESC LIMIT 200)
    `)

    const insertAudit = db.prepare(`
        INSERT INTO action_audit_log (
            source, device_name, room, entity_id, domain, service,
            params_json, outcome_status, observed_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const selectAudit = db.prepare(`
        SELECT id, source, device_name, room, entity_id, domain, service,
               params_json, outcome_status, observed_json, created_at
        FROM action_audit_log
        ORDER BY id DESC
        LIMIT ?
    `)
    const trimAudit = db.prepare(`
        DELETE FROM action_audit_log
        WHERE id NOT IN (SELECT id FROM action_audit_log ORDER BY id DESC LIMIT 500)
    `)

    function parseJson(raw, fallback = null) {
        if (!raw) return fallback
        try {
            return JSON.parse(raw)
        } catch {
            return fallback
        }
    }

    function mapScheduleRow(row) {
        if (!row) return null
        return {
            id: row.id,
            title: row.title,
            taskType: row.task_type,
            scheduleKind: row.schedule_kind,
            scheduleExpr: row.schedule_expr,
            timezone: row.timezone,
            payload: parseJson(row.payload_json, {}),
            enabled: row.enabled === 1,
            nextRunAt: row.next_run_at,
            lastRunAt: row.last_run_at,
            lastStatus: row.last_status,
            lastError: row.last_error,
            runCount: row.run_count,
            maxRuns: row.max_runs,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
        }
    }

    function mapPendingRow(row) {
        if (!row) return null
        return {
            id: row.id,
            source: row.source,
            riskLevel: row.risk_level,
            summary: row.summary,
            actions: parseJson(row.actions_json, []),
            status: row.status,
            result: parseJson(row.result_json, null),
            expiresAt: row.expires_at,
            createdAt: row.created_at,
            decidedAt: row.decided_at,
        }
    }

    const catalog = createCatalog(db)
    return {
        dbPath,
        tasks,
        transfers: createTransferStore(db),
        gameSamples: gameSamples(db),
        accounts: createAssistantAccounts(db),
        deviceAccess: createDeviceAccess(db),
        remoteComputers: createRemoteComputers(db),
        appGrant: createAppGrant(db),
        trustedPhones: createTrustedPhones(db),
        catalog,
        indexDeviceHistory: () => indexHistory(db, catalog.links()),
        commands: createCommands(db, catalog.routeTag),
        manager,
        reports,
        proactive,
        appendTurn,
        appendExchange(sessionKey, messages, answer, tools) {
            return transaction(db, () => insertExchange(sessionKey, messages, answer, tools))
        },
        recentTurns,
        conversationContext,
        historyPage(sessionKey, before = Number.MAX_SAFE_INTEGER) {
            const pageSize = 50
            const rows = selectRecentTurns.all(sessionKey, before, pageSize + 1)
            return { turns: rows.slice(0, pageSize).reverse().map(presentTurn), hasMore: rows.length > pageSize }
        },
        // Compatibility for household-only callers (plugins and background patrol).
        setMemory: manager.setShared,
        deleteMemory: manager.deleteShared,
        listMemories: manager.listShared,
        recordPatrolEvent({ source, kind = 'patrol', severity = 'info', title, summary, evidence = null }) {
            const cleanSource = sanitizeText(source, 64) || 'daemon'
            const safeKind = allowedEventKinds.has(kind) ? kind : 'patrol'
            const safeSeverity = allowedSeverities.has(severity) ? severity : 'info'
            const cleanTitle = sanitizeText(title, 120) || '家庭巡检提醒'
            const cleanSummary = sanitizeText(summary, 1000) || cleanTitle
            const now = new Date().toISOString()
            const info = insertPatrol.run(
                cleanSource,
                safeKind,
                safeSeverity,
                cleanTitle,
                cleanSummary,
                evidence ? JSON.stringify(evidence).slice(0, 4000) : null,
                now,
            )
            trimPatrols.run()
            return {
                id: Number(info.lastInsertRowid),
                source: cleanSource,
                kind: safeKind,
                severity: safeSeverity,
                title: cleanTitle,
                summary: cleanSummary,
                evidence,
                acknowledged: false,
                createdAt: now,
            }
        },
        listPatrolEvents({ limit = 30, unacknowledgedOnly = false } = {}) {
            const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30))
            const rows = unacknowledgedOnly ? selectUnackedPatrols.all(safeLimit) : selectPatrols.all(safeLimit)
            return rows.map((row) => ({
                id: row.id,
                source: row.source,
                kind: row.kind || 'patrol',
                severity: row.severity,
                title: row.title,
                summary: row.summary,
                evidence: parseJson(row.evidence_json, null),
                acknowledged: row.acknowledged === 1,
                createdAt: row.created_at,
            }))
        },
        acknowledgePatrolEvent(id) {
            const numericId = Number(id)
            if (!Number.isInteger(numericId) || numericId <= 0) return false
            return ackPatrol.run(numericId).changes > 0
        },

        createSchedule({
            title,
            taskType = 'reminder',
            grant,
            scheduleKind,
            scheduleExpr,
            timezone = 'Asia/Shanghai',
            payload = {},
            nextRunAt,
            maxRuns = null,
            enabled = true,
        }) {
            const cleanTitle = sanitizeText(title, 120)
            if (!cleanTitle) throw new Error('定时任务标题不能为空。')
            if (!allowedTaskTypes.has(taskType)) throw new Error('不支持的定时任务类型。')
            if (taskType === 'agent' && !grant?.owner) throw new Error('自主任务需要已确认的管家账号。')
            if (JSON.stringify(payload ?? {}).length > 4000) throw new Error('任务内容过长，请缩短后重试。')
            if (!allowedScheduleKinds.has(scheduleKind)) throw new Error('不支持的定时调度类型。')
            const cleanExpr = sanitizeText(scheduleExpr, 120)
            if (!cleanExpr) throw new Error('定时表达式不能为空。')
            const cleanTz = sanitizeText(timezone, 64) || 'Asia/Shanghai'
            const now = new Date().toISOString()
            const safeMaxRuns = maxRuns === null || maxRuns === undefined
                ? (scheduleKind === 'once' ? 1 : null)
                : Math.max(1, Number(maxRuns) || 1)
            const info = insertSchedule.run(
                cleanTitle,
                taskType,
                scheduleKind,
                cleanExpr,
                cleanTz,
                JSON.stringify(payload ?? {}).slice(0, 4000),
                enabled ? 1 : 0,
                nextRunAt ?? null,
                safeMaxRuns,
                now,
                now,
                grant?.owner ?? null,
                grant ? JSON.stringify(grant) : null,
            )
            return mapScheduleRow(selectScheduleById.get(Number(info.lastInsertRowid)))
        },
        getSchedule(id) {
            const numericId = Number(id)
            if (!Number.isInteger(numericId) || numericId <= 0) return null
            return mapScheduleRow(selectScheduleById.get(numericId))
        },
        listSchedules(limit = 50, owner = undefined) {
            const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50))
            return (owner === undefined ? selectSchedules.all(safeLimit) : memberSchedules.all(owner, safeLimit)).map(mapScheduleRow)
        },
        listDueSchedules(nowIso = new Date().toISOString()) {
            return selectDueSchedules.all(nowIso).map(mapScheduleRow)
        },
        updateSchedule(id, patch = {}) {
            const existing = this.getSchedule(id)
            if (!existing) return null
            const title = patch.title !== undefined ? sanitizeText(patch.title, 120) : existing.title
            const scheduleKind = patch.scheduleKind !== undefined && allowedScheduleKinds.has(patch.scheduleKind)
                ? patch.scheduleKind : existing.scheduleKind
            const scheduleExpr = patch.scheduleExpr !== undefined ? sanitizeText(patch.scheduleExpr, 120) : existing.scheduleExpr
            const timezone = patch.timezone !== undefined ? (sanitizeText(patch.timezone, 64) || existing.timezone) : existing.timezone
            const payload = patch.payload !== undefined ? patch.payload : existing.payload
            if (JSON.stringify(payload ?? {}).length > 4000) throw new Error('任务内容过长，请缩短后重试。')
            const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled
            const nextRunAt = patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt
            const lastRunAt = patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt
            const lastStatus = patch.lastStatus !== undefined ? sanitizeText(patch.lastStatus, 32) : existing.lastStatus
            const lastError = patch.lastError !== undefined ? (patch.lastError ? sanitizeText(patch.lastError, 400) : null) : existing.lastError
            const runCount = patch.incrementRunCount ? existing.runCount + 1 : (patch.runCount ?? existing.runCount)
            const now = new Date().toISOString()
            db.prepare(`
                UPDATE scheduled_tasks
                SET title = ?, schedule_kind = ?, schedule_expr = ?, timezone = ?, payload_json = ?,
                    enabled = ?, next_run_at = ?, last_run_at = ?, last_status = ?, last_error = ?,
                    run_count = ?, updated_at = ?
                WHERE id = ?
            `).run(
                title || existing.title,
                scheduleKind,
                scheduleExpr || existing.scheduleExpr,
                timezone,
                JSON.stringify(payload ?? {}).slice(0, 4000),
                enabled ? 1 : 0,
                nextRunAt ?? null,
                lastRunAt ?? null,
                lastStatus ?? null,
                lastError ?? null,
                runCount,
                now,
                existing.id,
            )
            return this.getSchedule(existing.id)
        },
        deleteSchedule(id) {
            const numericId = Number(id)
            if (!Number.isInteger(numericId) || numericId <= 0) return false
            return deleteScheduleStmt.run(numericId).changes > 0
        },

        createPendingAction({ id, source = 'chat', riskLevel = 'sensitive', summary, actions = [], expiresAt }) {
            const cleanId = sanitizeText(id, 64)
            const cleanSummary = sanitizeText(summary, 240)
            if (!cleanId || !cleanSummary || !Array.isArray(actions) || !actions.length) {
                throw new Error('待确认操作缺少必要字段。')
            }
            const now = new Date().toISOString()
            insertPendingAction.run(
                cleanId,
                sanitizeText(source, 32) || 'chat',
                sanitizeText(riskLevel, 32) || 'sensitive',
                cleanSummary,
                JSON.stringify(actions).slice(0, 8000),
                expiresAt || new Date(Date.now() + 5 * 60 * 1000).toISOString(),
                now,
            )
            trimPendingStmt.run()
            return mapPendingRow(selectPendingActionById.get(cleanId))
        },
        getPendingAction(id) {
            const cleanId = sanitizeText(id, 64)
            if (!cleanId) return null
            return mapPendingRow(selectPendingActionById.get(cleanId))
        },
        expirePendingActions(nowIso = new Date().toISOString()) {
            return expirePendingStmt.run(nowIso, nowIso).changes
        },
        listPendingActions({ includeDecided = false, limit = 30 } = {}) {
            this.expirePendingActions()
            const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30))
            const rows = includeDecided ? selectPendingActionsAll.all(safeLimit) : selectPendingActionsOpen.all(safeLimit)
            return rows.map(mapPendingRow)
        },
        decidePendingAction(id, { status, result = null }) {
            const cleanId = sanitizeText(id, 64)
            if (!cleanId || !allowedActionStatuses.has(status)) return null
            const now = new Date().toISOString()
            const info = decidePendingStmt.run(
                status,
                result ? JSON.stringify(result).slice(0, 4000) : null,
                now,
                cleanId,
            )
            if (info.changes === 0) return null
            return this.getPendingAction(cleanId)
        },

        recordActionAudit({ source, deviceName = null, room = null, entityId, domain, service, params = null, outcomeStatus, observed = null }) {
            const now = new Date().toISOString()
            const info = insertAudit.run(
                sanitizeText(source, 32) || 'chat',
                deviceName ? sanitizeText(deviceName, 100) : null,
                room ? sanitizeText(room, 64) : null,
                sanitizeText(entityId, 120),
                sanitizeText(domain, 40),
                sanitizeText(service, 64),
                params ? JSON.stringify(params).slice(0, 2000) : null,
                sanitizeText(outcomeStatus, 32) || 'submitted',
                observed ? JSON.stringify(observed).slice(0, 2000) : null,
                now,
            )
            trimAudit.run()
            return {
                id: Number(info.lastInsertRowid),
                source,
                deviceName,
                room,
                entityId,
                domain,
                service,
                params,
                outcomeStatus,
                observed,
                createdAt: now,
            }
        },
        listActionAudit(limit = 30) {
            const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30))
            return selectAudit.all(safeLimit).map((row) => ({
                id: row.id,
                source: row.source,
                deviceName: row.device_name,
                room: row.room,
                entityId: row.entity_id,
                domain: row.domain,
                service: row.service,
                params: parseJson(row.params_json, null),
                outcomeStatus: row.outcome_status,
                observed: parseJson(row.observed_json, null),
                createdAt: row.created_at,
            }))
        },
        controlInventory() {
            return {
                ...db.prepare(`SELECT COUNT(*) AS schedules,
                    COUNT(CASE WHEN task_type = 'action_confirm' THEN 1 END) AS confirmations,
                    COUNT(CASE WHEN task_type = 'action_confirm' AND schedule_owners.owner IS NULL THEN 1 END) AS unbound
                    FROM scheduled_tasks LEFT JOIN schedule_owners ON schedule = id WHERE enabled = 1`).get(),
                ...db.prepare(`SELECT COUNT(*) AS audits, COUNT(DISTINCT entity_id) AS used
                    FROM action_audit_log`).get(),
            }
        },
        stats(owner) {
            this.expirePendingActions()
            const count = (sql, ...args) => Number(db.prepare(sql).get(...args)?.n ?? 0)
            return {
                turnsCount: owner ? count('SELECT COUNT(*) AS n FROM conversation_turns WHERE session_key=?', owner)
                    : count('SELECT COUNT(*) AS n FROM conversation_turns'),
                memoriesCount: owner ? count(`SELECT COUNT(*) AS n FROM household_memory
                    WHERE (owner=? OR (owner='household' AND status='confirmed')) AND (expires_at IS NULL OR expires_at>?)`,
                    owner, new Date().toISOString()) : count('SELECT COUNT(*) AS n FROM household_memory'),
                unackedEventsCount: count('SELECT COUNT(*) AS n FROM patrol_events WHERE acknowledged = 0'),
                activeSchedulesCount: count('SELECT COUNT(*) AS n FROM scheduled_tasks WHERE enabled = 1 AND (owner IS NULL OR owner=?)', owner ?? null),
                pendingActionsCount: count("SELECT COUNT(*) AS n FROM pending_actions WHERE status = 'pending'"),
                auditCount: count('SELECT COUNT(*) AS n FROM action_audit_log'),
            }
        },
        close() {
            db.close()
        },
    }
}
