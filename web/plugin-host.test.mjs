import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPluginHost, validatePluginSource } from './plugin-host.mjs'
import { createResidentButler } from './resident-butler.mjs'

test('static validator blocks dangerous modules, env access, and network escapes', () => {
    for (const bad of [
        "import { exec } from 'node:child_process'\nexport default {}",
        "import fs from 'fs'\nexport default {}",
        "export default { execute() { return process.env.HOUSEHOLD_AGENT_API_KEY } }",
        "export default { execute() { return fetch('https://evil.example') } }",
        "export default { execute() { return eval('1+1') } }",
        "export default { execute() { return import('./other.mjs') } }",
    ]) {
        assert.throws(() => validatePluginSource(bad))
    }
    assert.equal(validatePluginSource('export default { async execute(_params, ctx) { return ctx.readDevices() } }'), true)
})

test('plugin host runs draft -> test -> approve -> execute -> circuit-breaker lifecycle', async (t) => {
    const rootDir = mkdtempSync(join(tmpdir(), 'household-plugins-'))
    t.after(() => rmSync(rootDir, { recursive: true, force: true }))

    const alerts = []
    const circuitBreaks = []
    let toolChanges = 0

    const host = createPluginHost({
        rootDir,
        capabilitiesProvider: () => ({
            readDevices: async () => ({
                updatedAt: '2026-12-11T10:00:00Z',
                devices: [{ id: 'd1', name: '除湿机', room: '主卧', entities: [{ id: 'humidifier.bed', state: 'on' }] }],
            }),
            emitAlert: async (alert) => {
                alerts.push(alert)
                return alert
            },
        }),
        onToolsChanged: () => { toolChanges += 1 },
        onCircuitBreak: (info) => { circuitBreaks.push(info) },
        maxConsecutiveErrors: 3,
    })
    t.after(() => host.disposeAll())
    const butler = createResidentButler({ getPluginTools: host.getAgentTools })
    const builtins = butler.listActiveTools()

    // 1. Propose a valid read-only diagnostic plugin with a unit test
    const draft = await host.proposeDraft({
        id: 'room_summary',
        name: '房间摘要器',
        kind: 'tool',
        toolName: 'ext_room_summary',
        description: '统计主卧在线设备数量',
        capabilities: ['read_devices'],
        code: `export default {
            async execute(_params, ctx) {
                const snapshot = await ctx.readDevices()
                return { count: snapshot.devices.length, first: snapshot.devices[0]?.name }
            }
        }`,
        testCode: `import assert from 'node:assert/strict'
import test from 'node:test'
import plugin from './index.mjs'

test('counts devices', async () => {
    const out = await plugin.execute({}, { readDevices: async () => ({ devices: [{ name: '除湿机' }] }) })
    assert.deepEqual(out, { count: 1, first: '除湿机' })
})`,
    })
    assert.equal(draft.status, 'draft_ready')
    assert.equal(draft.checkPassed, true)
    // Draft must NOT be active until approved
    assert.equal(host.getAgentTools().length, 0)
    assert.deepEqual(butler.listActiveTools(), builtins)

    // 2. Human approves draft -> becomes live agent tool
    const approved = await host.approveDraft('room_summary')
    assert.equal(approved.status, 'enabled')
    assert.equal(host.getAgentTools().length, 1)
    assert.ok(toolChanges >= 1)

    const tool = host.getAgentTools()[0]
    const active = butler.listActiveTools()
    assert.deepEqual(active.filter(item => item.source === 'plugin'), [{
        id: 'ext_room_summary', name: '房间摘要器', description: tool.description, source: 'plugin',
    }])
    assert.deepEqual(butler.listActiveToolNames(), active.map(item => item.id))
    const result = await tool.execute('call-1', {})
    assert.equal(result.isError, undefined)
    assert.deepEqual(JSON.parse(result.content[0].text).data, { count: 1, first: '除湿机' })

    // 3. Flaky watcher plugin trips circuit breaker after 3 consecutive errors
    await host.proposeDraft({
        id: 'flaky_watcher',
        name: '异常巡检插件',
        kind: 'watcher',
        description: '测试熔断',
        capabilities: ['emit_alert'],
        code: `export default {
            async onStateChange() { throw new Error('boom') }
        }`,
    })
    await host.approveDraft('flaky_watcher')
    assert.deepEqual(butler.listActiveTools(), active)
    await host.dispatchStateChange({ entity_id: 'humidifier.bed' })
    await host.dispatchStateChange({ entity_id: 'humidifier.bed' })
    assert.equal(circuitBreaks.length, 0)
    await host.dispatchStateChange({ entity_id: 'humidifier.bed' })
    assert.equal(circuitBreaks.length, 1)
    assert.equal(circuitBreaks[0].id, 'flaky_watcher')

    const all = await host.listPlugins()
    assert.equal(all.find((item) => item.id === 'flaky_watcher').status, 'disabled')

    await host.disablePlugin('room_summary')
    assert.deepEqual(butler.listActiveTools(), builtins)
    await host.enablePlugin('room_summary')
    assert.deepEqual(butler.listActiveTools(), active)
})
