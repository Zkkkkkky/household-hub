import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMemoryStore } from './memory-store.mjs'
import {
    createSelfInspectTools,
    listAllowedProjectFiles,
    readAllowedProjectFile,
    readSanitizedRuntimeLogs,
    redactSensitiveText,
} from './self-inspect.mjs'

test('redactSensitiveText masks bearer tokens, api keys, LAN IPs, MACs, and phones', () => {
    const sample = [
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload',
        'api_key=sk-abc1234567890xyz',
        'camera 192.168.1.65 mac 7C:AA:DE:A5:62:C7 local 127.0.0.1 phone 13800138000',
    ].join('\n')
    const out = redactSensitiveText(sample)
    assert.ok(!out.includes('secretpayload'))
    assert.ok(!out.includes('sk-abc1234567890xyz'))
    assert.ok(!out.includes('192.168.1.65'))
    assert.ok(!out.includes('7C:AA:DE:A5:62:C7'))
    assert.ok(!out.includes('13800138000'))
    assert.ok(out.includes('127.0.0.1'))
})

test('project file allowlist permits safe source files and blocks secrets and escapes', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'household-inspect-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    mkdirSync(join(dir, 'web'), { recursive: true })
    mkdirSync(join(dir, 'runtime'), { recursive: true })
    mkdirSync(join(dir, 'migration'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), '# Household\nline2\n')
    writeFileSync(join(dir, 'web', 'agent.mjs'), 'export const demo = 1\n// api_key=sk-secret999999\n')
    writeFileSync(join(dir, 'runtime', 'dashboard.env'), 'HOUSEHOLD_AGENT_API_KEY=sk-topsecret12345\n')
    writeFileSync(join(dir, 'runtime', 'dashboard-windows-error.log'), 'err Bearer token_xyz_123456 at 192.168.1.88\n')
    writeFileSync(join(dir, 'migration', 'home-assistant-config.tar.gz.gpg'), 'encrypted')

    const listed = listAllowedProjectFiles({ projectRoot: dir })
    assert.ok(listed.files.includes('README.md'))
    assert.ok(listed.files.includes('web/agent.mjs'))
    assert.ok(!listed.files.some((f) => f.includes('dashboard.env') || f.includes('.gpg')))

    const file = readAllowedProjectFile('web/agent.mjs', { projectRoot: dir })
    assert.equal(file.path, 'web/agent.mjs')
    assert.ok(file.content.includes('export const demo = 1'))
    assert.ok(!file.content.includes('sk-secret999999'))

    assert.throws(() => readAllowedProjectFile('runtime/dashboard.env', { projectRoot: dir }), /安全策略拒绝/)
    assert.throws(() => readAllowedProjectFile('../outside.txt', { projectRoot: dir }), /安全策略拒绝/)
    assert.throws(() => readAllowedProjectFile('migration/home-assistant-config.tar.gz.gpg', { projectRoot: dir }), /安全策略拒绝/)

    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const logs = readSanitizedRuntimeLogs({ projectRoot: dir, memoryStore: store })
    assert.equal(logs.logs.dashboard_stderr.totalLines, 1)
    assert.ok(!logs.logs.dashboard_stderr.tail[0].includes('token_xyz_123456'))
    assert.ok(!logs.logs.dashboard_stderr.tail[0].includes('192.168.1.88'))
})

test('project inspection lists and reads only Markdown under docs outside restricted directories', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'household-inspect-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    mkdirSync(join(dir, 'docs', 'design'), { recursive: true })
    mkdirSync(join(dir, 'docs', 'runtime'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'design', '方案.md'), '# 方案')
    const blocked = ['docs/design/notes.txt', 'docs/design/private.env', 'docs/runtime/private.md']
    for (const path of blocked) writeFileSync(join(dir, path), 'private')

    const listed = listAllowedProjectFiles({ projectRoot: dir, subdir: 'docs' })
    assert.deepEqual(listed.files, ['docs/design/方案.md'])
    assert.equal(readAllowedProjectFile('docs/design/方案.md', { projectRoot: dir }).content, '# 方案')
    for (const path of blocked) {
        assert.throws(() => readAllowedProjectFile(path, { projectRoot: dir }), /安全策略拒绝/)
    }
})

test('inspect_butler_runtime tool returns runtime metadata without secrets', async () => {
    const called = []
    const tools = createSelfInspectTools({
        getRuntimeSummary: async () => ({
            agent: { configured: true, runtime: 'pi', provider: 'deepseek', model: 'deepseek-flash' },
            activeTools: ['inspect_butler_runtime', 'list_home_overview'],
        }),
        recordTool: (name) => called.push(name),
    })
    const inspect = tools.find((item) => item.name === 'inspect_butler_runtime')
    const result = await inspect.execute('call-1', {})
    const parsed = JSON.parse(result.content[0].text)
    assert.equal(parsed.status, 'ok')
    assert.equal(parsed.runtime.agent.model, 'deepseek-flash')
    assert.deepEqual(called, ['inspect_butler_runtime'])
})
