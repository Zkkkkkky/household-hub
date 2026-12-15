import assert from 'node:assert/strict'
import test from 'node:test'
import { createMemoryStore } from './memory-store.mjs'
import { createVoiceMemory } from './voice-memory.mjs'

const owner = 'member:alice'
const water = { key: '饮水温度', value: '我喜欢喝45度的水', category: 'preference' }
const spoken = '请记住，' + water.value + '。'
const preference = '我喜欢把主卧湿度调到55%。'

function fixture(t) {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const { manager } = store
    const member = manager.forMember(owner)
    const other = manager.forMember('member:bob', true)
    const configure = options => member.manage({ action: 'settings', ...options })
    const call = (options = {}) => createVoiceMemory({ manager, member, history: store.recentTurns(owner), ...options })
    return { store, member, manager, other, configure, call }
}

test('shared-only calls never inherit personal memory, pending facts, identity or chat history', t => {
    const { store, member, other, call } = fixture(t)
    store.setMemory('餐具', { value: '餐具在橱柜' })
    store.appendTurn(owner, { role: 'user', content: '主卧湿度是多少？' })
    member.manage({ action: 'create', memory: { ...water, pinned: true } })
    other.manage({ action: 'import', memories: [
        { key: '餐具候选', value: '餐具在餐厅', scope: 'household', status: 'pending', pinned: true },
    ] })
    assert.equal(member.preferences().voiceMemory, false)
    for (const bridge of [call(), call({ member: null })]) {
        assert.equal(bridge.remember, undefined)
        assert.equal(bridge.capture, undefined)
        assert.match(bridge.context, /餐具在橱柜/)
        assert.doesNotMatch(bridge.context, /主卧|湿度|45度|餐具在餐厅|member:/)
        const result = bridge.recall({ owner, includePending: true })
        assert.equal(result.status, 'ok')
        assert.deepEqual(result.memories, [{
            key: '餐具', value: '餐具在橱柜', category: 'preference', scope: 'household', expiresAt: null,
        }])
        assert.deepEqual(bridge.recall({ scope: 'personal' }).memories, [])
    }
})

test('an opted-in call gets only the member’s confirmed facts and recent topics, never full text or a prior deleted conversation', t => {
    const { member, other, store, configure, call } = fixture(t)
    store.setMemory('饮水机位置', { value: '饮水机在厨房' })
    member.manage({ action: 'create', memory: water })
    member.manage({ action: 'import', memories: [{ key: '温水', value: '候选水温88度', status: 'pending' }] })
    other.manage({ action: 'create', memory: { ...water, value: '我喜欢喝99度的水', pinned: true } })
    store.appendTurn(owner, { role: 'user', content: '书房空调要修理' })
    member.manage({ action: 'create', memory: { key: '临时备注', value: '旧纸条' } })
    const old = member.list().memories.find(row => row.key === '临时备注')
    member.manage({ action: 'delete', id: old.id })
    store.appendTurn(owner, { role: 'user', content: '我给杜鹃花浇水，饮水机水温是几度？' })
    store.appendTurn(owner, { role: 'assistant', content: '测试读数为66度。' })
    configure({ voiceMemory: true })
    const bridge = call()
    assert.match(bridge.context, /近期文字对话.*饮水/)
    assert.match(bridge.context, /45度/)
    assert.match(bridge.context, /厨房/)
    assert.doesNotMatch(bridge.context, /书房|空调|杜鹃花|66度|88度|99度|member:/)
    const facts = bridge.recall({ query: '水温', owner: 'member:bob', includePending: true }).memories
    assert.equal(facts.length, 2)
    assert.doesNotMatch(JSON.stringify(facts), /member:|88度|99度|"id"|"source"|"confidence"/)
    assert.deepEqual(bridge.recall({ scope: 'personal' }).memories.map(row => row.value), [water.value])
    assert.deepEqual(bridge.recall({ scope: 'household' }).memories.map(row => row.value), ['饮水机在厨房'])
})

test('explicit voice requests are saved once, corrected within a call and never shared with other accounts', t => {
    const { member, other, store, configure, call } = fixture(t)
    configure({ voiceMemory: true })
    const bridge = call()
    bridge.capture({ role: 'user', text: spoken })
    const first = bridge.remember(spoken, water)
    assert.equal(first.status, 'saved')
    assert.equal(first.memory.scope, 'personal')
    assert.equal(member.list().memories[0].source, 'voice')
    assert.equal(bridge.remember('请记住，我以后改喝50度的水了。', { ...water, value: '我以后改喝50度的水了' }).status, 'saved')
    bridge.capture({ role: 'user', text: '我以后改喝50度的水了。' })
    assert.match(bridge.recall({ query: '饮水' }).memories[0].value, /50度/)
    assert.doesNotMatch(bridge.context, /45度/)
    assert.match(bridge.context, /50度/)
    bridge.finish()
    bridge.finish()
    const facts = member.list({ category: 'preference' }).memories
    assert.equal(facts.length, 1)
    assert.equal(facts[0].status, 'confirmed')
    assert.match(member.context('我的饮水温度是多少？'), /50度/)
    assert.doesNotMatch(JSON.stringify(member.list()), /45度/)
    assert.deepEqual(other.list().memories, [])
    assert.deepEqual(store.listMemories(), [])
    assert.deepEqual(store.recentTurns(owner), [])
    assert.equal(bridge.valid(), false)
    assert.equal(bridge.remember(spoken, water).status, 'rejected')
    assert.deepEqual(bridge.recall().memories, [])
})

test('hangup saves a recallable preference and brief topics, with no transcript, device reading or assistant claim', t => {
    const { member, other, configure, call, store } = fixture(t)
    configure({ voiceMemory: true })
    const bridge = call()
    const text = preference + '今天的会议代号是蓝紫色。'
    for (let i = 0; i < 2; i++) bridge.capture({ role: 'user', text, id: 'duplicate' })
    bridge.capture({ role: 'assistant', text: '我喜欢喝90度的水。' })
    bridge.capture({ role: 'user', text: '客厅灯现在是不是开着？' })
    bridge.capture({ role: 'user', text: '我喜欢喝87度水，密码是虚构口令。' })
    assert.deepEqual(member.list().memories, [])
    bridge.finish()
    bridge.finish()
    const { memories } = member.list()
    assert.equal(memories.length, 2)
    assert.ok(memories.every(row => row.status === 'confirmed'))
    const saved = memories.find(row => row.category === 'preference')
    assert.equal(saved.source, 'voice')
    assert.match(saved.value, /55%/)
    assert.ok(saved.confidence <= 0.8)
    assert.deepEqual(other.list().memories, [])
    assert.deepEqual(store.listMemories(), [])
    assert.doesNotMatch(JSON.stringify(memories), /蓝紫色|90度|87度|口令|是不是开着/)
    assert.equal(store.stats().turnsCount, 0)
    const summary = memories.find(row => row.category === 'summary')
    assert.equal(summary.source, 'voice')
    assert.equal(summary.status, 'confirmed')
    assert.match(summary.value, /主卧湿度/)
    assert.match(summary.value, /客厅照明/)
    assert.ok(Date.parse(summary.expiresAt) - Date.parse(summary.createdAt) <= 86_400_000)
    const next = member.context('接着聊刚才的通话')
    assert.match(next, /主卧湿度/)
    assert.doesNotMatch(next, /蓝紫色/)
    assert.match(member.context('主卧的湿度偏好'), /55%/)
    const followup = call()
    assert.match(followup.recall({ query: '主卧湿度', category: 'preference' }).memories[0].value, /55%/)
    member.manage({ action: 'delete', id: saved.id })
    assert.equal(followup.valid(), false)
    assert.deepEqual(member.list().memories, [])
})

test('a clear voice correction replaces an automatic fact once and a guess never overwrites it or needs review', t => {
    const { member, configure, call } = fixture(t)
    configure({ voiceMemory: true })
    member.afterTurn([water.value], '好的', [], [], [])
    const [original] = member.list().memories
    const bridge = call()
    bridge.capture({ role: 'user', text: '我以后改喝48度的水了' })
    bridge.capture({ role: 'user', text: '我以后改喝50度的水了' })
    bridge.finish()
    const later = call()
    later.capture({ role: 'user', text: '我可能更喜欢喝冰水' })
    later.capture({ role: 'user', text: '我觉得卧室湿度55%比较舒服' })
    later.finish()
    const { memories } = member.list({ category: 'preference' })
    assert.equal(memories.length, 1)
    assert.equal(memories[0].id, original.id)
    assert.equal(memories[0].status, 'confirmed')
    assert.match(memories[0].value, /50度/)
    assert.doesNotMatch(member.context('饮水温度'), /冰水|45度|48度/)
})

test('automatic memory opt-out still allows deliberate personal saves and omits the call summary', t => {
    const { member, configure, call } = fixture(t)
    configure({ voiceMemory: true, autoRemember: false })
    const bridge = call()
    assert.equal(bridge.remember(spoken, water).status, 'saved')
    bridge.capture({ role: 'user', text: preference })
    bridge.finish()
    assert.deepEqual(member.list().memories.map(row => row.key), ['饮水温度'])
    configure({ autoRemember: true })
    const second = call()
    second.capture({ role: 'user', text: preference })
    configure({ autoRemember: false })
    second.finish()
    assert.deepEqual(member.list().memories.map(row => row.key), ['饮水温度'])
})

test('revocation, expiry and changed memory invalidate open calls before delayed writes or capture flush', t => {
    for (const reason of ['access', 'voice', 'delete', 'shared']) {
        const { member, configure, call, store } = fixture(t)
        configure({ voiceMemory: true })
        store.setMemory('共享标题', { value: '共享条目' })
        member.manage({ action: 'create', memory: water })
        let active = true
        const bridge = call({ active: () => active })
        bridge.capture({ role: 'user', text: preference })
        if (reason === 'access') active = false
        if (reason === 'voice') configure({ voiceMemory: false })
        if (reason === 'delete') member.forget('忘掉我的饮水偏好')
        if (reason === 'shared') store.deleteMemory('共享标题')
        assert.equal(bridge.valid(), false, reason)
        assert.equal(bridge.context, '', reason)
        active = true
        configure({ voiceMemory: true })
        assert.equal(bridge.valid(), false, reason)
        assert.deepEqual(bridge.recall().memories, [], reason)
        assert.equal(bridge.remember(spoken, water).status, 'rejected', reason)
        bridge.finish()
        assert.equal(member.list().memories.some(row => row.source === 'voice'), false, reason)
    }
})

test('an inactive call cannot preload personal or family context during the opening handshake', t => {
    const { member, call, configure, store } = fixture(t)
    store.setMemory('共享标题', { value: '共享条目' })
    member.manage({ action: 'create', memory: water })
    configure({ voiceMemory: true })
    for (const profile of [member, null]) {
        const bridge = call({ member: profile, active: () => false })
        assert.equal(bridge.valid(), false)
        assert.equal(bridge.context, '')
        assert.deepEqual(bridge.recall().memories, [])
        assert.equal(bridge.remember, undefined)
    }
})

test('spoken conflicts preserve pinned facts without queuing a review or claiming success', t => {
    const { member, call, configure } = fixture(t)
    configure({ voiceMemory: true })
    member.manage({ action: 'create', memory: { key: '主卧湿度', value: '主卧湿度保持60%', pinned: true } })
    const bridge = call()
    const response = bridge.remember('请记住，' + preference, { key: '主卧湿度', value: preference })
    assert.equal(response.status, 'rejected')
    assert.match(response.message, /保留原有记忆/)
    bridge.capture({ role: 'user', text: preference })
    bridge.finish()
    const { memories } = member.list()
    assert.ok(memories.every(row => row.status === 'confirmed'))
    assert.match(member.context('主卧湿度'), /60%/)
    assert.doesNotMatch(member.context('主卧湿度'), /55%/)
    assert.deepEqual(member.list({ category: 'preference' }).memories.map(row => row.value), ['主卧湿度保持60%'])
})

test('voice topics expire within a day while confirmed personal preferences survive', t => {
    const { member, call, configure } = fixture(t)
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    configure({ voiceMemory: true })
    const bridge = call()
    bridge.remember(spoken, water)
    bridge.capture({ role: 'user', text: '客厅空调的温度呢？' })
    bridge.finish()
    assert.match(member.context('刚才通话聊了什么？'), /客厅空调/)
    t.mock.timers.tick(86_400_001)
    assert.deepEqual(member.list().memories.map(row => row.key), ['饮水温度'])
    assert.doesNotMatch(member.context('接着聊刚才的通话'), /客厅空调/)
})

test('spoken privacy requests and dictated phone numbers leave no candidate or topic', t => {
    const { member, configure, call } = fixture(t)
    configure({ voiceMemory: true })
    const bridge = call()
    for (const text of [
        '我喜欢吹空调不要记这件事', '我喜欢暖色灯光别保存这句', '我喜欢喝凉水，不留记录',
        '我喜欢喝45度的水顺便请联系一三八零零零零零零零零', '我喜欢喝冰水，别帮我记录。',
    ]) bridge.capture({ role: 'user', text })
    assert.throws(() => bridge.remember(spoken + '别记这句', water), /不保存/)
    bridge.finish()
    assert.deepEqual(member.list().memories, [])
    const followup = call()
    followup.capture({ role: 'user', text: '我喜欢喝温水还是凉水' })
    followup.finish()
    assert.deepEqual(member.list().memories.map(row => row.category), ['summary'])
    assert.match(member.context('接着聊刚才的通话'), /饮水/)
})

test('the voice guard invalidates a call at the exact expiry even between periodic checks', t => {
    const { member, configure, call } = fixture(t)
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    configure({ voiceMemory: true })
    member.manage({ action: 'create', memory: { ...water, expiresAt: new Date(Date.now() + 200).toISOString() } })
    const bridge = call()
    assert.match(bridge.context, /45度/)
    t.mock.timers.tick(199)
    assert.equal(bridge.valid(), true)
    t.mock.timers.tick(1)
    assert.equal(bridge.valid(), false)
    assert.equal(bridge.context, '')
})
