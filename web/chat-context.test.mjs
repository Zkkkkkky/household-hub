import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chatContextChars } from './chat-context.mjs'
import { createMemoryStore } from './memory-store.mjs'

const alice = 'member:alice'
const bob = 'member:bob'

function database(t) {
    const dir = mkdtempSync(join(tmpdir(), 'household-chat-'))
    const path = join(dir, 'butler.sqlite')
    const reader = new DatabaseSync(path)
    let store
    t.after(() => {
        store?.close()
        reader.close()
        rmSync(dir, { recursive: true, force: true })
    })
    return {
        open() {
            store?.close()
            store = createMemoryStore(path)
            return store
        },
        cache(owner) {
            return reader.prepare('SELECT * FROM chat_context_summaries WHERE session_key=?').get(owner)
        },
    }
}

test('context budget defaults to 16000 and rejects invalid values, decimals and exponential notation', () => {
    for (const value of [undefined, '', '3999', '64001', '4e3', '4000.0', 'xyz']) {
        assert.equal(chatContextChars({ HOUSEHOLD_CHAT_CONTEXT_CHARS: value }), 16000)
    }
    for (const value of ['4000', ' 18000 ', '64000']) {
        assert.equal(chatContextChars({ HOUSEHOLD_CHAT_CONTEXT_CHARS: value }), Number(value))
    }
})

test('a complete exchange is atomic, with uncut answers and stable archive pages across restarts', t => {
    const db = database(t)
    const store = db.open()
    const answer = '详细步骤。'.repeat(1100) + '原文末尾'
    const ids = store.appendExchange(alice, ['怎么装书架？', '用橡木。'], answer, ['read_home_device'])
    assert.throws(() => store.appendExchange(alice, ['回滚这句'], '密码不应保存'))
    assert.equal(store.historyPage(alice).turns.length, 3)
    assert.equal(store.conversationContext(alice).turns.at(-1).content, answer)
    for (let i = 0; i < 75; i++) {
        ids.push(...store.appendExchange(alice, ['步骤 ' + i], '答复 ' + i))
        store.appendExchange(bob, ['其他成员的问题'], '不应出现')
    }
    const restored = db.open()
    const all = []
    for (;;) {
        const page = restored.historyPage(alice, all[0]?.id)
        all.unshift(...page.turns)
        if (!page.hasMore) break
        assert.equal(page.turns.length, 50)
        assert.ok(all.length < ids.length)
    }
    assert.deepEqual(all.map(turn => turn.id), ids)
    assert.equal(all[2].content, answer)
    assert.deepEqual(all[2].tools, ['read_home_device'])
    assert.equal(restored.conversationContext(alice, { maxChars: 16000 }).turns.length, 153)
    assert.equal(db.cache(alice), undefined)
})

test('rolling extractive summaries are bounded, incremental, account-specific and independent of learned cards', t => {
    const db = database(t)
    const store = db.open()
    const member = store.manager.forMember(alice)
    member.manage({ action: 'settings', autoRemember: false })
    const options = { ...member.contextState(), maxChars: 4000, incomingChars: 500 }
    const oldAnswer = '背景说明。'.repeat(1000) + '下一步用蓝纸剪出船帆。'
    store.appendExchange(alice, ['我们决定周六做帆船。', '预算是八十元。'], oldAnswer)
    store.appendExchange(alice, ['别记这件事，紫色的裙子。'], '隐私回复。')
    store.appendExchange(alice, ['继续昨天的折纸练习。'], '先折船身。')
    store.appendExchange(bob, ['别人的计划'], '只属于另一位成员')
    const first = store.conversationContext(alice, options)
    assert.match(first.summary, /周六做帆船.*预算是八十元.*下一步用蓝纸/)
    assert.equal(first.turns.length, 4)
    const cached = db.cache(alice)
    assert.deepEqual(store.conversationContext(alice, options), first)
    assert.deepEqual(db.cache(alice), cached)
    for (let i = 0; i < 80; i++) {
        store.appendExchange(alice, ['第 ' + i + ' 处细节？'], '短边对折。'.repeat(25))
        const { turns, summary } = store.conversationContext(alice, options)
        assert.ok(summary.length + turns.reduce((n, turn) => n + turn.content.length + 16, 0) <= 3500)
        assert.equal(turns[0].role, 'user')
        assert.equal(turns.at(-1).role, 'assistant')
        assert.equal(turns.at(-2).content, '第 ' + i + ' 处细节？')
        assert.doesNotMatch(summary, /紫色|隐私回复|别人的计划/)
    }
    assert.ok(db.cache(alice).through_id > cached.through_id)
    assert.doesNotMatch(db.cache(alice).notes_json, /紫色|隐私回复|别人的计划/)
    assert.equal(member.list().memories.length, 0)
    const last = store.conversationContext(alice, options)
    assert.match(last.summary, /周六做帆船/)
    const reopened = db.open()
    assert.deepEqual(reopened.conversationContext(alice, options), last)
    assert.equal(reopened.stats(alice).turnsCount, 167)
    assert.equal(reopened.conversationContext(bob).summary, '')
    assert.doesNotMatch(JSON.stringify(reopened.conversationContext(bob)), /帆船/)
})

test('forgetting and shared edits erase cached summaries and exclude older text from future compression', t => {
    const db = database(t)
    const store = db.open()
    const member = store.manager.forMember(alice, true)
    const other = store.manager.forMember(bob)
    const message = '我平时喜欢喝45度的水。'
    const ids = store.appendExchange(alice, [message], '知道了。')
    member.afterTurn([message], '知道了。', [], ids, store.recentTurns(alice))
    for (const [owner, user] of [[alice, member], [bob, other]]) {
        store.appendExchange(owner, ['准备去海边。'], '携带物品。'.repeat(900))
        store.conversationContext(owner, { ...user.contextState(), maxChars: 4000 })
    }
    assert.match(db.cache(alice).notes_json, /45度/)
    assert.equal(member.forget('忘掉我的饮水偏好').historyChanged, true)
    assert.equal(db.cache(alice), undefined)
    assert.ok(db.cache(bob))
    assert.doesNotMatch(JSON.stringify(store.historyPage(alice)), /45度/)
    assert.match(JSON.stringify(store.historyPage(alice)), /去海边/)
    store.appendExchange(alice, ['新的话题是种花。'], '花盆选购。'.repeat(900))
    const fresh = store.conversationContext(alice, { ...member.contextState(), maxChars: 4000 })
    assert.match(fresh.summary, /种花/)
    assert.doesNotMatch(fresh.summary, /45度|海边/)
    store.setMemory('共享安排', { category: 'schedule', value: '周五出发' })
    store.deleteMemory('共享安排')
    assert.equal(db.cache(alice), undefined)
    assert.equal(db.cache(bob), undefined)
    assert.deepEqual(store.conversationContext(bob, other.contextState()), { turns: [], summary: '' })
})
