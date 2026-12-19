import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { erasePrivateAccountData } from './account-erasure.mjs'
import { createAssistantAccounts } from './auth/assistant-accounts.mjs'
import { memberKey } from './habit-events.mjs'
import { transaction } from './memory-manager.mjs'
import { createMemoryStore } from './memory-store.mjs'

const primary = memberKey('shared-login')
const secondary = 'member:assistant_12345678-1234-1234-1234-123456789abc'

function seed(store, db, owner) {
    const member = store.manager.forMember(owner)
    member.manage({ action: 'settings', voiceMemory: true, autoRemember: true })
    member.manage({ action: 'create', memory: { key: '饮品', value: '喜欢桂花茶' } })
    member.manage({ action: 'create', memory: { key: '最近通话话题', value: '茶点', category: 'summary' } })
    const rows = member.list({ scope: 'personal' }).memories
    const fact = rows.find(row => row.key === '饮品').id
    const summary = rows.find(row => row.category === 'summary').id
    store.appendExchange(owner, ['开灯'], '开灯了', [{ entityId: 'light.desk' }])
    member.appendVoice('茶点', '桂花茶', [fact], [])
    db.prepare('INSERT INTO memory_summary_facts VALUES (?,?)').run(fact, summary)
    db.prepare('INSERT INTO habit_evidence VALUES (?,?,?,?)').run(fact, '饮品', 3, new Date().toISOString())
    db.prepare("INSERT INTO chat_context_summaries VALUES (?,'0.0',1,'[]')").run(owner)
    db.prepare("INSERT INTO assistant_preferences VALUES (?,1,1,'Sunny')").run(owner)
    const seen = Math.floor(Date.now() / 60_000)
    db.prepare("INSERT INTO habit_feedback VALUES (?,'lamp','dismiss',?,NULL)").run(owner, seen)
    db.prepare(`INSERT INTO habit_observations(owner,seen,source,device,label,topic,detail)
        VALUES (?,?,'dashboard','dummy','灯','light','on')`).run(owner, seen)
    db.prepare("INSERT INTO proactive_settings(owner,frequency) VALUES (?,'off')").run(owner)
    db.prepare("INSERT INTO proactive_feedback(owner,subject,changed_at) VALUES (?,'lamp',1)").run(owner)
}

for (const [removed, survivor] of [[primary, secondary], [secondary, primary]]) {
    test(`erasing a ${removed === primary ? 'primary' : 'secondary'} account clears only its private rows and indexes`, t => {
        const folder = mkdtempSync(join(tmpdir(), 'butler-erase-'))
        const path = join(folder, 'test.sqlite')
        const store = createMemoryStore(path)
        // Simulate Windows administration through a separate SQLite connection.
        const db = new DatabaseSync(path)
        t.after(() => {
            db.close()
            store.close()
            rmSync(folder, { recursive: true, force: true })
        })
        store.manager.forMember(primary, true).manage({ action: 'settings', householdLearning: true })
        store.setMemory('家庭共享', { value: '周六打扫' })
        db.prepare("INSERT INTO catalog_grants VALUES ('route',?,'binding','origin',1,1234)").run(primary)
        seed(store, db, primary)
        seed(store, db, secondary)
        store.indexDeviceHistory()
        const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n
        const indexes = ['memory_origins', 'memory_summary_facts', 'habit_evidence', 'catalog_history_refs']
        const before = Object.fromEntries(indexes.map(table => [table, count(table)]))
        assert.ok(Object.values(before).every(n => n > 0))
        assert.throws(() => transaction(db, () => {
            erasePrivateAccountData(db, removed)
            throw new Error('account deletion interrupted')
        }), /interrupted/)
        assert.equal(store.historyPage(removed).turns.length, 4)
        assert.equal(count('memory_fts_v1'), 5)

        transaction(db, () => erasePrivateAccountData(db, removed))
        assert.deepEqual(store.historyPage(removed).turns, [])
        assert.deepEqual(store.historyPage(survivor).turns.map(turn => turn.source), ['text', 'text', 'voice', 'voice'])
        assert.equal(db.prepare('SELECT session_key FROM chat_context_summaries').get().session_key, survivor)
        assert.equal(count('chat_context_summaries'), 1)
        for (const table of ['assistant_preferences', 'proactive_settings', 'proactive_feedback', 'learning_settings',
            'habit_observations', 'habit_feedback', 'memory_settings', 'household_memory']) {
            const owners = db.prepare(`SELECT DISTINCT owner FROM ${table} WHERE owner!='household'`).all()
            assert.deepEqual(owners.map(row => row.owner), [survivor], table)
        }
        for (const table of indexes) assert.equal(count(table), before[table] / 2, table)
        assert.equal(count('memory_fts_v1'), 3)
        assert.equal(db.prepare('SELECT member FROM catalog_grants').get().member, primary)
        assert.equal(store.manager.householdLearning(), true)
        assert.equal(store.listMemories()[0].value, '周六打扫')
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    })
}

test('account erasure works before the first chat and refuses shared or malformed owners', () => {
    const db = new DatabaseSync(':memory:')
    try {
        createAssistantAccounts(db)
        db.prepare("INSERT INTO assistant_preferences VALUES (?,0,0,'')").run(primary)
        for (const owner of ['household', '', null, 'member:', 'member:demo%']) {
            assert.throws(() => erasePrivateAccountData(db, owner), /无效/)
        }
        db.exec('PRAGMA foreign_keys=OFF')
        assert.throws(() => erasePrivateAccountData(db, primary), /关联记忆/)
        assert.equal(db.prepare('SELECT owner FROM assistant_preferences').get().owner, primary)
        db.exec('PRAGMA foreign_keys=ON')
        transaction(db, () => erasePrivateAccountData(db, primary))
        assert.equal(db.prepare('SELECT owner FROM assistant_preferences').get(), undefined)
    } finally {
        db.close()
    }
})
