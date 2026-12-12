import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const defaultDbPath = fileURLToPath(new URL('../runtime/butler.sqlite', import.meta.url))
const allowedMemoryCategories = new Set(['preference', 'device_note', 'schedule', 'incident', 'summary'])
const allowedSeverities = new Set(['info', 'warning', 'error'])

function sanitizeText(value, maxLength) {
    return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, maxLength)
}

export function createMemoryStore(dbPath = process.env.HOUSEHOLD_STATE_DB?.trim() || defaultDbPath) {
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
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_turns_session ON conversation_turns (session_key, id);

        CREATE TABLE IF NOT EXISTS household_memory (
            key TEXT PRIMARY KEY,
            category TEXT NOT NULL,
            value TEXT NOT NULL,
            source TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS patrol_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source TEXT NOT NULL,
            severity TEXT NOT NULL,
            title TEXT NOT NULL,
            summary TEXT NOT NULL,
            evidence_json TEXT,
            acknowledged INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_patrol_created ON patrol_events (id DESC);
    `)

    const insertTurn = db.prepare(`
        INSERT INTO conversation_turns (session_key, role, content, tools_json, created_at)
        VALUES (?, ?, ?, ?, ?)
    `)
    const selectRecentTurns = db.prepare(`
        SELECT id, role, content, tools_json, created_at
        FROM conversation_turns
        WHERE session_key = ?
        ORDER BY id DESC
        LIMIT ?
    `)
    const deleteOldTurns = db.prepare(`
        DELETE FROM conversation_turns
        WHERE session_key = ?
          AND id NOT IN (
              SELECT id FROM conversation_turns
              WHERE session_key = ?
              ORDER BY id DESC
              LIMIT ?
          )
    `)
    const upsertMemory = db.prepare(`
        INSERT INTO household_memory (key, category, value, source, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
            category = excluded.category,
            value = excluded.value,
            source = excluded.source,
            updated_at = excluded.updated_at
    `)
    const removeMemory = db.prepare('DELETE FROM household_memory WHERE key = ?')
    const selectMemories = db.prepare(`
        SELECT key, category, value, source, updated_at
        FROM household_memory
        ORDER BY updated_at DESC
        LIMIT ?
    `)
    const insertPatrol = db.prepare(`
        INSERT INTO patrol_events (source, severity, title, summary, evidence_json, acknowledged, created_at)
        VALUES (?, ?, ?, ?, ?, 0, ?)
    `)
    const selectPatrols = db.prepare(`
        SELECT id, source, severity, title, summary, evidence_json, acknowledged, created_at
        FROM patrol_events
        ORDER BY id DESC
        LIMIT ?
    `)
    const selectUnackedPatrols = db.prepare(`
        SELECT id, source, severity, title, summary, evidence_json, acknowledged, created_at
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

    function parseJson(raw, fallback = null) {
        if (!raw) return fallback
        try {
            return JSON.parse(raw)
        } catch {
            return fallback
        }
    }

    return {
        dbPath,
        appendTurn(sessionKey, { role, content, tools = [] }) {
            if (role !== 'user' && role !== 'assistant') return
            const text = sanitizeText(content, 4000)
            if (!text) return
            const now = new Date().toISOString()
            const serializedTools = Array.isArray(tools) && tools.length ? JSON.stringify(tools.slice(0, 12)) : null
            insertTurn.run(String(sessionKey || 'household'), role, text, serializedTools, now)
        },
        recentTurns(sessionKey = 'household', limit = 12) {
            const safeLimit = Math.max(1, Math.min(50, Number(limit) || 12))
            return selectRecentTurns.all(String(sessionKey || 'household'), safeLimit)
                .reverse()
                .map((row) => ({
                    id: row.id,
                    role: row.role,
                    content: row.content,
                    tools: parseJson(row.tools_json, []),
                    createdAt: row.created_at,
                }))
        },
        compactTurns(sessionKey = 'household', keep = 24) {
            const key = String(sessionKey || 'household')
            const safeKeep = Math.max(4, Math.min(100, Number(keep) || 24))
            deleteOldTurns.run(key, key, safeKeep)
        },
        setMemory(key, { category = 'preference', value, source = 'user' }) {
            const cleanKey = sanitizeText(key, 64)
            const cleanValue = sanitizeText(value, 240)
            if (!cleanKey || !cleanValue) throw new Error('记忆键与内容不能为空。')
            const safeCategory = allowedMemoryCategories.has(category) ? category : 'preference'
            const safeSource = sanitizeText(source, 32) || 'user'
            const now = new Date().toISOString()
            upsertMemory.run(cleanKey, safeCategory, cleanValue, safeSource, now)
            return { key: cleanKey, category: safeCategory, value: cleanValue, source: safeSource, updatedAt: now }
        },
        deleteMemory(key) {
            const result = removeMemory.run(sanitizeText(key, 64))
            return result.changes > 0
        },
        listMemories(limit = 30) {
            const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30))
            return selectMemories.all(safeLimit).map((row) => ({
                key: row.key,
                category: row.category,
                value: row.value,
                source: row.source,
                updatedAt: row.updated_at,
            }))
        },
        recordPatrolEvent({ source, severity = 'info', title, summary, evidence = null }) {
            const cleanSource = sanitizeText(source, 64) || 'daemon'
            const safeSeverity = allowedSeverities.has(severity) ? severity : 'info'
            const cleanTitle = sanitizeText(title, 120) || '家庭巡检提醒'
            const cleanSummary = sanitizeText(summary, 1000) || cleanTitle
            const now = new Date().toISOString()
            const info = insertPatrol.run(
                cleanSource,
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
        close() {
            db.close()
        },
    }
}
