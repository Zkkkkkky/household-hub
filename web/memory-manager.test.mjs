import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createMemoryStore } from './memory-store.mjs'

function fixture(t) {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const owner = 'member:alpha'
    const admin = store.manager.forMember(owner, true)
    const member = store.manager.forMember('member:beta')
    const chat = (...messages) => {
        const ids = messages.map(content => store.appendTurn(owner, { role: 'user', content }))
        ids.push(store.appendTurn(owner, { role: 'assistant', content: '好的' }))
        admin.afterTurn(messages, '好的', [], ids, store.recentTurns(owner, 24))
        store.compactTurns(owner)
    }
    return { store, admin, member, chat, owner }
}

const water = { key: '饮水温度', value: '平时喝 45 度温水', category: 'preference' }

test('legacy household facts migrate once and anonymous chat is never assigned to a member', t => {
    const dir = mkdtempSync(join(tmpdir(), 'household-memory-'))
    const file = join(dir, 'butler.sqlite')
    let db = new DatabaseSync(file)
    t.after(() => {
        db?.close()
        rmSync(dir, { recursive: true, force: true })
    })
    db.exec(`
        CREATE TABLE household_memory (key TEXT PRIMARY KEY, category TEXT NOT NULL, value TEXT NOT NULL, source TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO household_memory VALUES ('水温','preference','喝温水','user','2026-04-12T01:00:00.000Z');
        CREATE TABLE conversation_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, tools_json TEXT, created_at TEXT NOT NULL);
        INSERT INTO conversation_turns VALUES (1,'household','user','旧对话',NULL,'2026-04-12T01:00:00.000Z');
    `)
    db.close()
    db = createMemoryStore(file)
    const first = db.manager.forMember('member:alpha')
    const [legacy] = first.list().memories
    assert.equal(legacy.source, 'legacy')
    assert.equal(legacy.scope, 'household')
    assert.equal(legacy.editable, false)
    assert.equal(legacy.updatedAt, '2026-04-12T01:00:00.000Z')
    first.manage({ action: 'create', memory: water })
    first.manage({ action: 'settings', autoRemember: false })
    db.close()
    db = createMemoryStore(file)
    const second = db.manager.forMember('member:alpha')
    assert.equal(second.list().memories.length, 2)
    assert.match(second.context('我喜欢喝几度的水'), /45/)
    assert.equal(second.list().autoRemember, false)
    assert.equal(db.recentTurns('member:alpha').length, 0)
    assert.equal(db.recentTurns('household')[0].content, '旧对话')
    assert.equal(db.listMemories().length, 1)
})

test('only an administrator edits the shared scope and even admins cannot read other personal facts', t => {
    const { admin, member, store } = fixture(t)
    const shared = { ...water, scope: 'household' }
    admin.manage({ action: 'create', memory: shared })
    const [family] = member.list().memories
    for (const action of ['delete', 'update', 'pin']) {
        assert.throws(() => member.manage({ action, id: family.id, memory: water, pinned: true }), { status: 403 })
    }
    assert.throws(() => member.manage({ action: 'create', memory: shared }), { status: 403 })
    member.manage({ action: 'create', memory: { ...water, value: '只喝70度的水', owner: 'member:alpha' } })
    const [secret] = member.list({ scope: 'personal' }).memories
    assert.throws(() => admin.manage({ action: 'delete', id: secret.id }), { status: 404 })
    assert.doesNotMatch(admin.context('水温'), /70/)
    assert.equal(member.recall({ query: '水温', owner: 'member:alpha' }).length, 2)
    assert.equal(store.listMemories().length, 1)
    assert.equal(store.stats('member:alpha').memoriesCount, 1)
    assert.equal(store.stats('member:beta').memoriesCount, 2)
    assert.doesNotMatch(JSON.stringify(member.list()), /member:/)
    assert.throws(() => store.manager.forMember('household'), { status: 403 })
})

test('auto learning reconciles repeated and corrected facts including steering, skips commands and respects opt-out', t => {
    const { admin, chat, store, owner } = fixture(t)
    chat('我平时喜欢喝45度的水')
    chat('我平时喜欢喝45度的水')
    chat('今天给我调到60度')
    assert.equal(admin.list().memories.length, 1)
    chat('我以后改喝50度的水了', '我以后改喝55度的水了')
    assert.equal(admin.list().memories.length, 1)
    assert.match(admin.context('水温'), /55度/)
    assert.doesNotMatch(admin.context('水温'), /45度|50度|60度/)
    assert.doesNotMatch(JSON.stringify(store.recentTurns(owner)), /45度/)
    admin.manage({ action: 'settings', autoRemember: false })
    chat('我以后改喝80度的水了')
    assert.match(admin.context('水温'), /55度/)
    assert.throws(() => admin.remember('我平时喜欢喝30度的水', water))
    assert.throws(() => admin.remember('请记住我的密码是123', water))
    assert.equal(admin.remember('请记住我的女儿叫小月', { key: '女儿', value: '小月' }).category, 'family')
    assert.equal(admin.list().memories.length, 2)
})

test('tentative statements and conflicts with curated records do not create review items', t => {
    const { admin, chat } = fixture(t)
    chat('我可能更喜欢喝温水')
    assert.deepEqual(admin.list().memories, [])
    admin.manage({ action: 'create', memory: water })
    admin.manage({ action: 'import', memories: [{ key: '主卧湿度', value: '主卧湿度保持60%' }] })
    chat('我以后改喝50度的水了', '我喜欢把主卧湿度调到55%', '我喜欢客厅灯光亮一些')
    const { memories } = admin.list()
    assert.equal(memories.length, 3)
    assert.ok(memories.every(item => item.status === 'confirmed'))
    assert.match(admin.context('饮水温度'), /45/)
    assert.match(admin.context('主卧湿度'), /60%/)
    assert.match(admin.context('客厅灯光'), /亮一些/)
    assert.throws(() => admin.remember('请记住，我以后改喝60度的水了', water), /保留原有记忆/)
})

test('old review items can still be ignored or confirmed, and deletion cleans sources, context and summaries', t => {
    const { admin, chat, store, owner } = fixture(t)
    admin.manage({ action: 'import', memories: [
        { ...water, pinned: true },
        { ...water, value: '我以后改喝60度的水了', status: 'pending' },
        { key: '饮水量', value: '每次喝200毫升的水', status: 'pending' },
    ] })
    const candidate = admin.list().memories.find(item => item.key === '饮水量')
    assert.doesNotMatch(admin.context('喝水'), /60度|200毫升/)
    admin.manage({ action: 'ignore', id: candidate.id })
    chat('我以后改喝50度的水了')
    assert.equal(admin.list().memories.length, 2)
    assert.match(admin.context('喝水'), /45/)
    const replacement = admin.list().memories.find(item => item.status === 'pending')
    admin.manage({ action: 'confirm', id: replacement.id })
    assert.equal(admin.list().memories.length, 1)
    assert.equal(admin.list().memories[0].pinned, true)
    assert.match(admin.context('喝水'), /60度/)
    chat('我以后改喝60度的水了')
    for (let i = 0; i < 6; i++) chat('饮水机有多少水？')
    assert.equal(admin.list({ category: 'summary' }).memories.length, 1)
    assert.equal(admin.forget('请忘记所有记忆'), null)
    assert.equal(admin.forget('忘掉我的饮水偏好').historyChanged, true)
    assert.equal(admin.context('水温'), '')
    assert.equal(admin.list().memories.length, 0)
    assert.doesNotMatch(JSON.stringify(store.recentTurns(owner, 24)), /60度/)
    assert.ok(store.recentTurns(owner, 24).length > 0)
    assert.equal(store.recentTurns(owner, 24).filter(turn => turn.id > admin.contextState().floor).length, 0)
})

test('editing invalidates previous values, expired facts are purged and invalid input cannot overwrite memory', t => {
    const { admin, chat, store, owner } = fixture(t)
    chat('我喜欢喝45度的水')
    const { id } = admin.list().memories[0]
    const change = memory => admin.manage({ action: 'update', id, memory })
    for (const invalid of [{ value: '密码123' }, { importance: 7 }, { category: 'temporary' }, { expiresAt: '2020-01-01' }, { key: '   ' }]) {
        assert.throws(() => change(invalid), { status: 400 })
    }
    change({ value: '改喝温水', scope: 'household', owner: 'member:beta', expiresAt: new Date(Date.now() + 60_000).toISOString() })
    assert.equal(admin.list().memories[0].scope, 'personal')
    assert.equal(store.recentTurns(owner).length, 0)
    assert.equal(admin.recall({ query: '45' }).length, 0)
    const future = Date.now() + 120_000
    t.mock.timers.enable({ apis: ['Date'], now: future })
    assert.equal(admin.list().memories.length, 0)
    assert.equal(store.stats().memoriesCount, 0)
})

test('backup restore is transactional, preserves conflicts and skips duplicates without accepting foreign ownership', t => {
    const { admin, member } = fixture(t)
    const pending = { ...water, value: '可能喜欢喝温水', status: 'pending' }
    const backup = [pending, water, { ...water, scope: 'household' }]
    assert.throws(() => admin.manage({ action: 'import', memories: [...backup, { ...water, value: 'token=abc' }] }))
    assert.equal(admin.list().memories.length, 0)
    assert.deepEqual(admin.manage({ action: 'import', memories: backup }), { ok: true, imported: 3, skipped: 0 })
    assert.deepEqual(admin.manage({ action: 'import', memories: backup }), { ok: true, imported: 0, skipped: 3 })
    assert.deepEqual(member.manage({ action: 'import', memories: backup }), { ok: true, imported: 2, skipped: 1 })
    assert.equal(member.recall().length, 2)
    assert.equal(member.list().memories.length, 3)
})
