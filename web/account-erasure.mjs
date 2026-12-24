import { createHash } from 'node:crypto'

// These keys identify private assistant records only. The first account reuses
// its HA member key, which can also identify trusted devices and HA permissions.
const personal = [
    'assistant_device_access',
    'assistant_preferences', 'proactive_settings', 'proactive_feedback',
    'learning_settings', 'habit_observations', 'habit_feedback',
    'memory_settings', 'household_memory',
    'task_results', 'task_subscriptions', 'task_run_budget',
    'transfer_files',
]

// Called within the same transaction as removal of the login. A new control
// database may not yet have the dashboard's chat and learning tables.
export function erasePrivateAccountData(db, owner) {
    if (typeof owner !== 'string' || !/^member:[a-z0-9_-]+$/i.test(owner)) {
        throw new Error('无效的管家账号。')
    }
    if (!db.prepare('PRAGMA foreign_keys').get().foreign_keys) {
        throw new Error('无法清理关联记忆，请检查数据库设置。')
    }
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
    if (db.prepare('PRAGMA table_info(scheduled_tasks)').all().some(col => col.name === 'owner')) {
        db.prepare('DELETE FROM scheduled_tasks WHERE owner=?').run(owner)
    }
    // Memory sources, summary links and habit evidence cascade from their
    // parent rows. The memory_index_delete trigger also removes FTS entries.
    for (const table of personal) {
        if (tables.has(table)) db.prepare(`DELETE FROM ${table} WHERE owner=?`).run(owner)
    }
    for (const table of ['conversation_turns', 'chat_context_summaries']) {
        if (tables.has(table)) db.prepare(`DELETE FROM ${table} WHERE session_key=?`).run(owner)
    }
    if (tables.has('catalog_history_refs')) {
        const hash = createHash('sha256').update(owner).digest('hex')
        db.prepare(`DELETE FROM catalog_history_refs WHERE owner_hash=?
            AND source IN ('conversation_turns','habit_observations','scheduled_tasks')`).run(hash)
    }
}
