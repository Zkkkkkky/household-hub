import { createHabitLearner } from './habit-learner.mjs'
import { isSensitiveMemory } from './memory-extractor.mjs'

const shared = 'household'

// Learner output is only ever installed as a pending suggestion. Explicit
// confirmation, editing and deletion remain in the regular memory workflow.
export function createLearningStore(db, { saveCandidate, topicOf, now }) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS learning_settings (
            owner TEXT PRIMARY KEY, voice_enabled INTEGER NOT NULL DEFAULT 0,
            habits_enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE IF NOT EXISTS habit_evidence (
            memory_id TEXT PRIMARY KEY REFERENCES household_memory(id) ON DELETE CASCADE,
            original_key TEXT NOT NULL, evidence_count INTEGER NOT NULL, last_seen_at TEXT NOT NULL
        );
    `)
    const learner = createHabitLearner(db, { now })
    const get = db.prepare('SELECT * FROM learning_settings WHERE owner=?')
    const save = db.prepare(`INSERT INTO learning_settings(owner,voice_enabled,habits_enabled)
        VALUES (?,?,?) ON CONFLICT(owner) DO UPDATE SET voice_enabled=excluded.voice_enabled,
        habits_enabled=excluded.habits_enabled`)
    const evidence = db.prepare('SELECT * FROM habit_evidence WHERE memory_id=?')
    const record = db.prepare(`INSERT INTO habit_evidence VALUES (?,?,?,?)
        ON CONFLICT(memory_id) DO UPDATE SET evidence_count=excluded.evidence_count,last_seen_at=excluded.last_seen_at`)
    const pending = db.prepare(`SELECT * FROM household_memory WHERE owner=? AND status='pending' AND source='habit'`)
    const existing = db.prepare("SELECT * FROM household_memory WHERE owner=? AND topic=? AND status='pending'")
    const drop = db.prepare("DELETE FROM household_memory WHERE id=? AND status='pending' AND source='habit'")
    const clearPending = db.prepare("DELETE FROM household_memory WHERE owner=? AND status='pending' AND source='habit'")
    const enabled = owner => Boolean(get.get(owner)?.habits_enabled ?? (owner !== shared))

    function settings(owner, isAdmin) {
        return {
            voiceMemory: get.get(owner)?.voice_enabled === 1,
            habitLearning: enabled(owner),
            ...(isAdmin ? { householdLearning: enabled(shared) } : {}),
        }
    }

    function update(owner, input) {
        const current = settings(owner, false)
        const active = input.habitLearning ?? current.habitLearning
        save.run(owner, Number(input.voiceMemory ?? current.voiceMemory), Number(active))
        if (input.householdLearning !== undefined) save.run(shared, 0, Number(input.householdLearning))
        for (const target of [owner, shared]) {
            if ((target === shared ? input.householdLearning : input.habitLearning) !== false) continue
            learner.clear(target)
            clearPending.run(target)
        }
    }

    function sync(owner) {
        if (!enabled(owner)) return
        const remaining = new Set(pending.all(owner).map(row => row.id))
        for (const item of learner.suggestions(owner)) {
            if (isSensitiveMemory(item.key + ' ' + item.value)) continue
            const previous = existing.get(owner, topicOf(item.key))
            if (previous && previous.source !== 'habit') continue
            let row = previous
            if (previous && previous.value !== item.value) {
                // A rendered confirmation must never apply to a different setpoint.
                drop.run(previous.id)
                row = undefined
            }
            if (!row || previous.confidence !== item.confidence) {
                row = saveCandidate(owner, { ...item, category: 'habit', pinned: Boolean(previous?.pinned) },
                    { previous: row, source: 'habit', status: 'pending', confidence: item.confidence })
            }
            remaining.delete(row.id)
            record.run(row.id, item.key, item.evidenceCount, item.lastSeenAt)
        }
        // Stale or no longer dominant patterns must disappear, even if the
        // user has not performed another action since the last observation.
        for (const id of remaining) drop.run(id)
    }

    function feedback(row, action) {
        const metadata = evidence.get(row.id)
        if (!metadata) return
        const key = metadata.original_key
        if (action === 'confirm') {
            const current = learner.suggestions(row.owner).find(item => item.key === key)
            if (!current || current.value !== row.value || !learner.accept(row.owner, key)) {
                throw Object.assign(new Error('习惯已变化或过期，请刷新后再确认。'), { status: 409 })
            }
        } else if (action === 'ignore') learner.dismiss(row.owner, key)
        else if (action === 'delete' || action === 'update') {
            learner.erase(row.owner, key)
            if (action === 'update') db.prepare('DELETE FROM habit_evidence WHERE memory_id=?').run(row.id)
        }
    }

    function describe(row) {
        if (row.source !== 'habit') return {}
        const meta = evidence.get(row.id)
        return meta ? { evidenceCount: meta.evidence_count, lastSeenAt: meta.last_seen_at } : {}
    }

    return {
        settings, update, sync, feedback, describe, enabled,
        observe(owner, event) {
            if (!enabled(owner) || event?.outcomeStatus !== 'updated') return
            learner.observe(owner, event)
        },
    }
}
