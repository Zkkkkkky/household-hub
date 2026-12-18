import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { parseEnv } from 'node:util'
import { activitySettings } from './activity-settings.mjs'
import { resolveAgentConfig } from './agent.mjs'
import { realtimeConnection } from './aliyun-omni.mjs'
import { cameraIdleSeconds } from './camera-playback.mjs'
import { chatContextChars } from './chat-context.mjs'
import { asrModel } from './voice-asr.mjs'
import { ttsModel } from './voice-tts.mjs'
import { panelSettings } from './windows-settings.mjs'

// Every invocation supplies an isolated file. Never run the desktop CLI on the user's dashboard.env.
const agentKey = 'local-test-dialog-key-1111'
const voiceKey = 'local-test-speech-key-2222'
const token = 'local-test-unrelated-token'
const userFile = [
    '# Preserve unrelated settings',
    'HOUSEHOLD_HA_DAEMON_TOKEN=' + token,
    'HOUSEHOLD_AGENT_API_KEY=' + agentKey,
    'DASHSCOPE_API_KEY=' + voiceKey,
    'DASHSCOPE_WORKSPACE_ID=sample-project',
    'HOUSEHOLD_DEVICE_SYNC=poll',
    '',
].join('\r\n')

function fixture(t, source = userFile, env = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'household settings-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const file = join(directory, 'dashboard.env')
    if (source !== null) writeFileSync(file, source)
    const run = request => panelSettings(file, request, env)
    const read = () => run({ op: 'read' })
    const raw = () => readFileSync(file, 'utf8')
    return {
        file, read, raw, config: () => parseEnv(raw()),
        save: (changes, revision = read().revision) => run({ op: 'save', revision, changes }),
        reveal: (field, revision = read().revision) => run({ op: 'reveal', revision, field }).value,
    }
}

function publicResult(data, ...extraSecrets) {
    const text = JSON.stringify(data)
    for (const secret of [agentKey, voiceKey, token, ...extraSecrets]) {
        assert.equal(text.includes(secret), false, 'Panel response or error exposed credentials')
    }
}

test('new desktop settings reflect the runtime presets without creating a file', t => {
    const panel = fixture(t, null)
    const { values, providers, voices, ...rest } = panel.read()
    assert.equal(values.provider, 'deepseek')
    assert.equal(values.contextChars, '16000')
    assert.equal(values.model, resolveAgentConfig({ HOUSEHOLD_AGENT_API_KEY: agentKey }).model)
    for (const { id, model, api, baseUrl } of providers) {
        const expected = resolveAgentConfig({ HOUSEHOLD_AGENT_PROVIDER: id, HOUSEHOLD_AGENT_API_KEY: agentKey })
        assert.deepEqual({ api, model, baseUrl }, { api: expected.api, model: expected.model, baseUrl: expected.baseUrl })
    }
    assert.ok(voices.some(v => v.id === values.voice))
    assert.equal(rest.asrModel, asrModel)
    assert.equal(rest.ttsModel, ttsModel)
    assert.equal(rest.agentKey, '未配置')
    assert.equal(rest.voiceKey, '未配置')
    assert.deepEqual(activitySettings({}), { mode: 'ask-auto', minutes: 5 })
    assert.equal(values.activityMode, 'ask-auto')
    assert.equal(values.activityMinutes, '5')
    assert.match(rest.activityStatus, /需切换至混合模式.*需配置 TP-LINK 双摄.*需在「语音服务」配置百炼/)
    assert.equal(panel.save({ ...values }).saved, false)
    assert.equal(existsSync(panel.file), false)
})

test('activity permissions and interval use the service defaults and never expose camera or cloud credentials', t => {
    const panel = fixture(t)
    const fakeVault = 'isolated-test-camera-vault'
    writeFileSync(join(dirname(panel.file), 'tplink-camera.dpapi'), fakeVault)
    for (const [mode, minutes] of [['manual', 1], ['off', 60], ['ask-auto', 10]]) {
        const saved = panel.save({ mode: 'hybrid', activityMode: mode, activityMinutes: String(minutes) })
        publicResult(saved, fakeVault)
        assert.equal(saved.saved, true)
        assert.match(saved.activityStatus, /混合模式.*TP-LINK 双摄已配置.*百炼已配置/)
        assert.deepEqual(activitySettings(panel.config()), { mode, minutes })
        assert.deepEqual(panel.read().values, saved.values)
        assert.equal(panel.config().HOUSEHOLD_HA_DAEMON_TOKEN, token)
        assert.equal(panel.config().DASHSCOPE_API_KEY, voiceKey)
    }
    assert.match(panel.save({ voiceKey: '' }).activityStatus, /需在「语音服务」配置百炼/)
    assert.throws(() => panel.reveal('activityMode'))
})

test('invalid activity configuration fails closed and desktop overrides stay read-only', t => {
    for (const mode of ['on', 'auto', '', 'constructor']) {
        const env = { HOUSEHOLD_CHILD_ACTIVITY_MODE: mode, HOUSEHOLD_CHILD_ACTIVITY_MINUTES: '999' }
        const panel = fixture(t, userFile, env)
        const settings = panel.read()
        assert.deepEqual(activitySettings(env), { mode: 'off', minutes: 5 })
        assert.equal(settings.values.activityMode, 'off')
        assert.equal(settings.values.activityMinutes, '5')
        assert.ok(settings.external.includes('activityMode'))
        assert.ok(settings.external.includes('activityMinutes'))
        assert.throws(() => panel.save({ activityMode: 'ask-auto' }))
        assert.throws(() => panel.save({ activityMinutes: '1' }))
        assert.equal(panel.raw(), userFile)
    }
})

test('chat context threshold matches the runtime on load, save and reset', t => {
    const panel = fixture(t)
    for (const limit of [4000, 64000, 12000]) {
        const data = panel.save({ contextChars: String(limit) })
        assert.equal(data.saved, true)
        assert.equal(panel.read().values.contextChars, String(limit))
        assert.equal(chatContextChars(panel.config()), limit)
    }
    const saved = panel.raw()
    for (const contextChars of ['3999', '64001', '+5000', '1e4', '8000.5', 'invalid']) {
        assert.throws(() => panel.save({ contextChars, city: '北京' }), /上下文压缩阈值/)
        assert.equal(panel.raw(), saved)
    }
    assert.equal(panel.save({ contextChars: '' }).values.contextChars, '16000')
    assert.equal(panel.config().HOUSEHOLD_CHAT_CONTEXT_CHARS, undefined)
    assert.equal(chatContextChars(panel.config()), 16000)
    assert.equal(panel.raw(), userFile)
})

test('the chat context field shows the runtime fallback and respects external overrides', t => {
    const source = userFile + 'HOUSEHOLD_CHAT_CONTEXT_CHARS=99999\r\n'
    assert.equal(fixture(t, source).read().values.contextChars, '16000')
    const panel = fixture(t, source, { HOUSEHOLD_CHAT_CONTEXT_CHARS: '20000' })
    assert.equal(panel.read().values.contextChars, '20000')
    assert.ok(panel.read().external.includes('contextChars'))
    assert.throws(() => panel.save({ contextChars: '' }), /系统环境变量/)
    assert.equal(panel.raw(), source)
})

test('only an explicit request for one of the two keys can reveal it', t => {
    const panel = fixture(t)
    const data = panel.read()
    publicResult(data)
    assert.match(data.agentKey, /1111$/)
    assert.match(data.voiceKey, /2222$/)
    assert.equal(panel.reveal('agentKey'), agentKey)
    assert.equal(panel.reveal('voiceKey'), voiceKey)
    for (const field of ['HOUSEHOLD_HA_DAEMON_TOKEN', 'city', 'constructor', '__proto__']) {
        assert.throws(() => panel.reveal(field))
    }
    assert.equal(panel.raw(), userFile)
})

test('model, speech and basic settings round-trip through the actual runtime parsers', t => {
    const panel = fixture(t, null)
    const key = 'fake-speech-key#with=punctuation'
    const data = panel.save({
        provider: 'openai-responses', api: 'openai-responses', model: 'test-model',
        baseUrl: 'https://example.invalid/v1', agentKey,
        voiceKey: key, workspace: 'example-workspace', region: 'ap-southeast-1', voice: 'Sunny',
        city: '杭州', sync: 'events', mode: 'hybrid', cameraIdle: '60', trustedDays: '365',
    })
    publicResult(data, key)
    assert.equal(data.saved, true)
    assert.deepEqual(panel.read().values, data.values)
    const stored = panel.config()
    assert.deepEqual(resolveAgentConfig(stored), {
        provider: 'openai-responses', api: 'openai-responses', model: 'test-model',
        baseUrl: 'https://example.invalid/v1', apiKey: agentKey,
    })
    for (const model of [asrModel, ttsModel]) {
        const connection = realtimeConnection(stored, model)
        assert.equal(connection.configured, true)
        assert.equal(connection.key, key)
        assert.match(connection.url, /^wss:\/\/example-workspace\.ap-southeast-1\./)
    }
    assert.equal(stored.HOUSEHOLD_OMNI_VOICE, 'Sunny')
    assert.equal(stored.HOUSEHOLD_WEATHER_CITY, '杭州')
    assert.equal(stored.HOUSEHOLD_DEVICE_SYNC, 'events')
    assert.equal(stored.HOUSEHOLD_RUNTIME_MODE, 'hybrid')
    assert.equal(stored.HOUSEHOLD_TRUSTED_DEVICE_DAYS, '365')
    assert.equal(cameraIdleSeconds(stored), 60)
})

test('editing one model retains both credentials, comments and unrelated settings, and auto removes the sync override', t => {
    const panel = fixture(t)
    const saved = panel.save({ model: 'sample-2', sync: 'auto' })
    publicResult(saved)
    assert.ok(panel.raw().startsWith('# Preserve unrelated settings\r\n'))
    assert.equal(panel.config().HOUSEHOLD_HA_DAEMON_TOKEN, token)
    assert.equal(panel.config().HOUSEHOLD_DEVICE_SYNC, undefined)
    assert.equal(resolveAgentConfig(panel.config()).model, 'sample-2')
    assert.equal(panel.reveal('agentKey'), agentKey)
    assert.equal(panel.reveal('voiceKey'), voiceKey)
})

test('switching provider keeps explicitly selected values even when they match the old implicit defaults', t => {
    const panel = fixture(t)
    const { model, api, baseUrl } = panel.read().values
    const replacement = 'sample-replacement-key'
    const settings = { provider: 'anthropic', model, api, baseUrl }
    const saved = panel.save({ ...settings, agentKey: replacement })
    publicResult(saved, replacement)
    for (const [field, value] of Object.entries(settings)) assert.equal(saved.values[field], value)
    assert.deepEqual(resolveAgentConfig(panel.config()), { ...settings, apiKey: replacement })
})

test('a new service or URL cannot silently receive an existing key, and either key can be cleared separately', t => {
    const panel = fixture(t)
    for (const change of [
        { provider: 'openai' }, { baseUrl: 'https://other.invalid/v1' },
        { region: 'ap-southeast-1' }, { workspace: 'other-project' },
    ]) {
        assert.throws(() => panel.save(change), /API Key/)
        assert.equal(panel.raw(), userFile)
    }
    const local = panel.save({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', agentKey: '' })
    publicResult(local)
    assert.equal(resolveAgentConfig(panel.config()), null)
    assert.equal(panel.reveal('voiceKey'), voiceKey)
    const replacement = 'fake-model-replacement'
    publicResult(panel.save({ voiceKey: '', agentKey: replacement }), replacement)
    assert.equal(realtimeConnection(panel.config(), asrModel).configured, false)
    assert.equal(resolveAgentConfig(panel.config()).apiKey, replacement)
})

test('external settings cannot be overwritten or revealed, and a stale editor cannot clobber later edits', t => {
    const external = 'sample-external-key'
    const panel = fixture(t, userFile, { HOUSEHOLD_AGENT_API_KEY: external, HOUSEHOLD_AGENT_MODEL: 'external' })
    const data = panel.read()
    publicResult(data, external)
    assert.equal(data.values.model, 'external')
    assert.ok(data.external.includes('agentKey'))
    assert.throws(() => panel.reveal('agentKey'))
    assert.throws(() => panel.save({ model: 'mine' }))
    assert.throws(() => panel.save({ agentKey: '' }))
    assert.equal(panel.raw(), userFile)
    const modified = userFile + 'OTHER=external-change\r\n'
    writeFileSync(panel.file, modified)
    assert.throws(() => panel.save({ city: '上海' }, data.revision))
    assert.throws(() => panel.reveal('voiceKey', data.revision))
    assert.equal(panel.raw(), modified)
})

test('invalid and off-limits inputs never change the file or echo the values', t => {
    const panel = fixture(t)
    const injected = 'sample-injected-test-value'
    for (const bad of [
        { agentKey: '   ' }, { voiceKey: '   ' }, { agentKey: injected + '\nOTHER=oops' },
        { model: 'two words' }, { api: 'constructor' }, { provider: injected },
        { baseUrl: 'http://other.invalid', agentKey: injected },
        { baseUrl: 'https://user:' + injected + '@example.invalid', agentKey: injected },
        { region: 'unknown' }, { workspace: 'other.invalid', voiceKey: injected },
        { workspace: '', voiceKey: injected }, { voice: 'unknown' }, { city: '城'.repeat(65) },
        { cameraIdle: '61' }, { trustedDays: '366' }, { trustedDays: '-1' },
        { activityMode: 'on' }, { activityMode: '' }, { activityMinutes: '61' },
        { activityMinutes: '0' }, { activityMinutes: '' }, { activityMinutes: '1.5' },
        { sync: 'unsupported' }, { mode: 'unsupported' }, { HOUSEHOLD_HA_DAEMON_TOKEN: injected },
    ]) {
        assert.throws(() => panel.save({ city: '杭州', ...bad }), error => {
            publicResult(error.message, injected)
            return true
        })
        assert.equal(panel.raw(), userFile)
    }
})

test('a legacy URL containing credentials is hidden until corrected, and short keys are fully masked', t => {
    for (const url of ['https://user:mockpass@example.invalid', 'https://example.invalid/?key=mockpass',
        'https://example.invalid/#mockpass', 'not-a-url-mockpass']) {
        const panel = fixture(t, 'HOUSEHOLD_AGENT_BASE_URL=' + JSON.stringify(url) + '\nHOUSEHOLD_AGENT_API_KEY=shortXYZ\n')
        const data = panel.read()
        publicResult(data, 'mockpass', 'shortXYZ')
        assert.equal(data.values.baseUrl, '')
    }
})
