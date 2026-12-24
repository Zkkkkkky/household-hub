import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { profileEdits } from './model-profiles.mjs'
import { panelBalances } from './windows-balances.mjs'
import { panelSettings } from './windows-settings.mjs'

const deepseek = 'test-deepseek-key-abcd'
const openai = 'test-openai-key-1122'
const speech = 'test-voice-key-3344'
const search = 'test-search-key-5566'
const demo = {
    HOUSEHOLD_AGENT_PROVIDER: 'openai', HOUSEHOLD_AGENT_API_KEY: openai,
    ...profileEdits('deepseek', {
        api: 'openai-completions', baseUrl: 'https://api.deepseek.com/v1/', model: 'deepseek-flash', apiKey: deepseek,
    }),
    DASHSCOPE_API_KEY: speech, HOUSEHOLD_TASK_SEARCH_KEY: search, HOUSEHOLD_HA_DAEMON_TOKEN: 'test-local-ha-token',
}
const row = {
    currency: 'CNY', total_balance: '12.345600', granted_balance: '2.345600', topped_up_balance: '10.00',
}
const data = { is_available: true, balance_infos: [row] }
function fixture(t, env = demo) {
    const directory = mkdtempSync(join(tmpdir(), 'panel-balances-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const file = join(directory, 'dashboard.env')
    const source = Object.entries(env).map(([key, value]) => key + '=' + value).join('\n')
    writeFileSync(file, source)
    const { revision } = panelSettings(file, { op: 'read' })
    return { file, revision, source }
}

test('desktop query uses effective saved keys only, including inactive profiles, without changing settings', async t => {
    const requests = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push({ url, ...options })
        return Response.json(data)
    })
    const { file, revision, source } = fixture(t)
    assert.equal(requests.length, 0)
    assert.throws(() => panelSettings(file, { op: 'balances', revision: 'stale' }), /配置已被修改/)
    assert.equal(requests.length, 0)
    const override = 'test-environment-key-9012'
    const { items } = await panelSettings(file, {
        op: 'balances', revision, changes: { agentKey: 'untrusted', baseUrl: 'https://invalid.example' },
    }, { HOUSEHOLD_LLM_DEEPSEEK_API_KEY: override })
    assert.equal(requests.length, 1)
    const request = requests[0]
    assert.equal(request.url, 'https://api.deepseek.com/user/balance')
    assert.equal(request.method, 'GET')
    assert.deepEqual(request.headers, { Authorization: 'Bearer ' + override })
    assert.ok(request.signal instanceof AbortSignal)
    assert.equal(request.redirect, 'error')
    assert.deepEqual(items.map(i => i.id), ['openai', 'deepseek', 'voice', 'search'])
    const [primary, backup, voice, brave] = items
    assert.equal(primary.scope, '组织共享')
    assert.match(primary.detail, /Credit grants/)
    assert.equal(primary.usage, '默认对话')
    assert.equal(backup.usage, '备用对话')
    assert.equal(backup.status, 'ok')
    assert.equal(backup.mask, '••••9012')
    assert.equal(backup.amount, 'CNY 12.345600')
    assert.match(backup.detail, /充值 CNY 10.00 · 赠金 CNY 2.345600/)
    assert.match(backup.checkedAt, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
    for (const item of [primary, voice, brave]) {
        assert.equal(item.status, 'unsupported')
        assert.equal(item.amount, '')
        assert.equal(item.checkedAt, '')
        assert.ok(item.billingUrl.startsWith('https://'))
    }
    for (const key of [deepseek, openai, speech, search, demo.HOUSEHOLD_HA_DAEMON_TOKEN, override]) {
        assert.ok(!JSON.stringify(items).includes(key))
    }
    assert.equal(readFileSync(file, 'utf8'), source)
})

test('balance refresh on changed settings discards a response for the old key', async t => {
    const { file, revision } = fixture(t)
    t.mock.method(globalThis, 'fetch', async () => {
        writeFileSync(file, 'HOUSEHOLD_AGENT_API_KEY=other')
        return Response.json(data)
    })
    await assert.rejects(panelSettings(file, { op: 'balances', revision }), /配置已被修改/)
})

test('both OpenAI profiles keep their own keys and only official endpoints link to organization billing', async () => {
    const secondary = 'second-openai-key-8899'
    const env = {
        HOUSEHOLD_AGENT_PROVIDER: 'openai-responses', HOUSEHOLD_AGENT_API_KEY: secondary,
        ...profileEdits('openai', { api: 'openai-completions', baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-6.3-astra', apiKey: openai }),
    }
    const { items } = await panelBalances(env, 'openai-responses')
    assert.deepEqual(items.map(i => i.mask), ['••••8899', '••••1122'])
    assert.ok(items.every(i => i.billingUrl === 'https://platform.openai.com/settings/organization/billing/overview'))
    assert.ok(items.every(i => i.canRecord && i.status === 'unsupported' && i.amount === ''))
    const { items: [proxy] } = await panelBalances({ ...env,
        HOUSEHOLD_AGENT_BASE_URL: 'https://api.openai.com.proxy.example/v1' }, 'openai-responses')
    assert.equal(proxy.billingUrl, '')
    assert.equal(proxy.scope, '自定义接口')
})

test('local records preserve exact values, survive refresh, and are isolated from draft, key and endpoint changes', async t => {
    const { file, revision, source } = fixture(t, {
        HOUSEHOLD_AGENT_PROVIDER: 'openai', HOUSEHOLD_AGENT_API_KEY: openai, DASHSCOPE_API_KEY: speech,
    })
    const refresh = async env => (await panelSettings(file, { op: 'balances', revision }, env)).items
    const [initial, voice] = await refresh()
    assert.ok(initial.canRecord)
    assert.equal(initial.currency, 'USD')
    assert.equal(voice.currency, 'CNY')
    const dir = join(dirname(file), 'api-balances')
    assert.ok(!existsSync(dir))
    const record = (item, value, env) => panelSettings(file, { op: 'recordBalance', revision,
        id: item.id, currency: item.currency, recordRevision: item.recordRevision, value }, env).item
    const saved = record(initial, '0.00000001')
    assert.equal(saved.status, 'manual')
    assert.equal(saved.amount, 'USD 0.00000001')
    assert.ok(saved.checkedAt)
    assert.deepEqual(await refresh(), [saved, voice])
    assert.throws(() => record(initial, '1'), /变更/)
    assert.throws(() => record(saved, '1', { HOUSEHOLD_AGENT_API_KEY: 'replacement-1122' }), /变更/)
    for (const override of [
        { HOUSEHOLD_AGENT_API_KEY: 'replacement-1122' }, { HOUSEHOLD_AGENT_BASE_URL: 'https://proxy.example/v1' },
    ]) {
        const [item] = await refresh(override)
        assert.equal(item.amount, '')
        assert.equal(item.status, 'unsupported')
        assert.equal(item.mask, saved.mask)
    }
    const second = record(voice, '0.00')
    assert.equal(second.amount, 'CNY 0.00')
    assert.deepEqual(await refresh(), [saved, second])
    assert.equal(readFileSync(file, 'utf8'), source)
    assert.ok(!readFileSync(join(dir, 'openai.env'), 'utf8').includes(openai))
    assert.ok(!readFileSync(join(dir, 'voice.env'), 'utf8').includes(speech))
    const cleared = record(saved, '')
    assert.equal(cleared.status, 'unsupported')
    assert.equal(cleared.amount, '')
    assert.equal(cleared.checkedAt, '')
    assert.deepEqual(await refresh(), [cleared, second])
    assert.equal(readFileSync(file, 'utf8'), source)
    assert.doesNotMatch(JSON.stringify(panelSettings(file, { op: 'read' })), /recordRevision|0\.00000001/)
})

test('record writes reject forged ids, unsupported currencies, stale requests and invalid amounts', async t => {
    t.mock.method(globalThis, 'fetch', async () => Response.json(data))
    const { file, revision } = fixture(t)
    const { items: [primary, backup] } = await panelSettings(file, { op: 'balances', revision })
    assert.equal(backup.canRecord, false)
    const attempt = changes => panelSettings(file, {
        op: 'recordBalance', revision, id: primary.id, currency: 'USD', value: '1.23', recordRevision: primary.recordRevision,
        ...changes,
    })
    for (const id of ['../dashboard', 'deepseek', 'daemonKey', 'constructor', 'missing']) {
        assert.throws(() => attempt({ id }), /不支持/)
    }
    assert.throws(() => attempt({ revision: 'stale' }), /配置已被修改/)
    assert.throws(() => attempt({ currency: 'bad' }), /金额/)
    for (const value of ['1e4', ' ', '1.\n', '1.00\nBAD=1', null, 55, '1234567890123', '0.000000001']) {
        assert.throws(() => attempt({ value }), /金额/)
    }
    assert.ok(!existsSync(join(dirname(file), 'api-balances')))
})

test('zero and unavailable balances are explicit and amounts are never combined across currencies', async () => {
    const dollars = { currency: 'USD', total_balance: '0.00', topped_up_balance: '0.00', granted_balance: '0.00' }
    const { items: [item] } = await panelBalances({ HOUSEHOLD_AGENT_API_KEY: deepseek }, 'deepseek', {
        fetchImpl: async () => Response.json({ is_available: false, balance_infos: [dollars, { ...row, total_balance: '-0.123' }] }),
    })
    assert.equal(item.status, 'ok')
    assert.equal(item.amount, 'USD 0.00\nCNY -0.123')
    assert.match(item.detail, /不可用于/)
})

test('untrusted endpoints, incomplete profiles and local tokens cannot initiate billing requests', async () => {
    let calls = 0
    const offline = { fetchImpl: async () => { calls++; throw new Error() } }
    assert.deepEqual(await panelBalances({}, 'deepseek', offline), { items: [] })
    for (const url of [
        'https://api.deepseek.com.proxy.example', 'https://api.deepseek.com:8080', 'https://api.deepseek.com/forward',
        'https://proxy.invalid@api.deepseek.com', 'http://api.deepseek.com', 'https://api.deepseek.com/?key=private',
    ]) {
        const { items: [item] } = await panelBalances({
            HOUSEHOLD_AGENT_API_KEY: 'tiny', HOUSEHOLD_AGENT_BASE_URL: url,
        }, 'deepseek', offline)
        assert.equal(item.status, 'unsupported')
        assert.equal(item.billingUrl, '')
        assert.equal(item.mask, '••••')
        assert.doesNotMatch(JSON.stringify(item), /tiny|private|proxy/)
    }
    const { items } = await panelBalances({
        HOUSEHOLD_AGENT_PROVIDER: 'custom', HOUSEHOLD_AGENT_API_KEY: deepseek,
        HOUSEHOLD_LLM_DEEPSEEK_API_KEY: deepseek, HOUSEHOLD_HA_DAEMON_TOKEN: 'internal',
    }, 'custom', offline)
    assert.equal(items.length, 2)
    assert.ok(items.every(item => !item.billingUrl && item.status === 'unsupported'))
    assert.equal(calls, 0)
})

test('network, authorization, rate limit and malformed responses neither expose secrets nor fabricate balances', async () => {
    for (const [reply, pattern] of [
        [() => { throw new Error(deepseek) }, /网络/],
        [() => new Response(deepseek, { status: 403 }), /权限/],
        [() => new Response(deepseek, { status: 429 }), /频繁/],
        [() => new Response(deepseek, { status: 503 }), /服务/],
        [() => new Response('not-json'), /未能核实/],
        [() => Response.json({ ...data, balance_infos: [] }), /未能核实/],
        [() => Response.json({ ...data, balance_infos: [row, row] }), /未能核实/],
        [() => Response.json({ ...data, balance_infos: [{ ...row, currency: deepseek }] }), /未能核实/],
        [() => Response.json({ ...data, balance_infos: [{ ...row, total_balance: deepseek }] }), /未能核实/],
    ]) {
        const { items } = await panelBalances(demo, 'openai', { fetchImpl: reply })
        const failed = items.find(item => item.id === 'deepseek')
        assert.equal(failed.status, 'error')
        assert.equal(failed.amount, '')
        assert.match(failed.detail, pattern)
        assert.equal(JSON.stringify(items).includes(deepseek), false)
        assert.equal(items.filter(item => item.status === 'unsupported').length, 3)
    }
})
