import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os, { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { parseEnv } from 'node:util'
import { activitySettings } from './activity-settings.mjs'
import { resolveAgentConfig } from './agent.mjs'
import { realtimeConnection } from './aliyun-omni.mjs'
import { androidFingerprint } from './auth/android-app.mjs'
import { cameraOptions } from './camera-options.mjs'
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
    assert.deepEqual(cameraOptions({}), { layout: 'tabs', tplinkAutoplay: true, ptz: true, kudoudingPtz: true, agentCamera: 'ptz', visionMinutes: 5 })
    assert.equal(values.cameraLayout, 'tabs')
    assert.equal(values.tplinkAutoplay, '1')
    assert.equal(values.tplinkPtz, '1')
    assert.equal(values.kudoudingPtz, '1')
    assert.equal(values.agentCamera, 'ptz')
    assert.ok(!Object.hasOwn(values, 'homePresence'))
    assert.equal(values.visionMinutes, '5')
    assert.match(rest.visionStatus, /需配置对话模型.*需在「语音服务」配置百炼/)
    assert.match(rest.cameraStatus, /需切换至混合模式.*需配置 TP-LINK 双摄/)
    assert.deepEqual(activitySettings({}), { mode: 'ask-auto', minutes: 5 })
    assert.equal(values.activityMode, 'ask-auto')
    assert.equal(values.activityMinutes, '5')
    assert.match(rest.activityStatus, /需切换至混合模式.*需配置 TP-LINK 双摄.*需在「语音服务」配置百炼/)
    assert.equal(panel.save({ ...values }).saved, false)
    assert.equal(existsSync(panel.file), false)
})

test('phone LAN stays off by default and validates the actual local interface and TLS setup before saving', t => {
    const lanIp = '192.168.50.42'
    const adapter = t.mock.method(os, 'networkInterfaces', () => ({
        LAN: [{ family: 'IPv4', internal: false, address: lanIp, cidr: lanIp + '/24' }],
    }))
    syncBuiltinESMExports()
    t.after(() => { adapter.mock.restore(); syncBuiltinESMExports() })
    const panel = fixture(t)
    const initial = panel.read()
    assert.deepEqual(initial.phone, { lan: '未启用', remote: '未配置', fingerprint: '未配置' })
    assert.equal(initial.values.lanIp, '')
    assert.equal(initial.values.lanTlsDir, '')
    for (const invalid of ['192.168.50.41', '127.0.0.1', '0.0.0.0', 'https://192.168.50.42', '203.0.113.1']) {
        assert.throws(() => panel.save({ lanIp: invalid }), /IPv4/)
    }
    const lanTlsDir = join(dirname(panel.file), 'missing-certs')
    assert.throws(() => panel.save({ lanTlsDir }), /IPv4/)
    assert.throws(() => panel.save({ lanIp, lanTlsDir }), /HTTPS 证书/)
    assert.throws(() => panel.save({ lanIp, lanTlsDir: '\\\\example.invalid\\share' }), /绝对路径/)
    assert.equal(panel.raw(), userFile)
    const enabled = panel.save({ lanIp })
    publicResult(enabled)
    assert.equal(enabled.phone.lan, 'http://192.168.50.42:8765')
    assert.equal(panel.config().HOUSEHOLD_LAN_IPV4, lanIp)
    assert.equal(panel.read().values.lanIp, lanIp)
    assert.equal(panel.save({ lanIp: '' }).phone.lan, '未启用')
    assert.equal(panel.raw(), userFile)
    const conflict = fixture(t, userFile, { HOUSEHOLD_PAGE_PORT: '8766' })
    assert.throws(() => conflict.save({ lanIp, lanTlsDir }), /8766/)
    assert.throws(() => conflict.save({ lanIp }), /8766/)
    const external = fixture(t, userFile, { HOUSEHOLD_LAN_IPV4: lanIp, HOUSEHOLD_LAN_TLS_DIR: lanTlsDir })
    assert.match(external.read().phone.lan, /HTTPS 证书/)
    assert.equal(external.read().values.lanTlsDir, lanTlsDir)
    for (const field of ['lanIp', 'lanTlsDir']) {
        assert.ok(external.read().external.includes(field))
        assert.throws(() => external.save({ [field]: '' }), /环境变量/)
    }
    assert.equal(external.save({ city: '北京' }).saved, true)
})

test('only the validated public origin is displayed, including with a separate gateway file', t => {
    const source = userFile + 'HOUSEHOLD_REMOTE_CONFIG=gateway\n'
    const panel = fixture(t, source)
    const directory = join(dirname(panel.file), 'gateway')
    mkdirSync(directory)
    const file = join(directory, 'remote.env')
    const secret = 'af'.repeat(32)
    const origin = 'https://hub.example.com:8443'
    const payload = 'HOUSEHOLD_REMOTE_ORIGIN=' + origin + '\nHOUSEHOLD_REMOTE_SECRET=' + secret + '\n'
    assert.match(panel.read().phone.remote, /gateway\/remote.env/)
    writeFileSync(file, payload)
    const result = panel.read()
    publicResult(result, secret)
    assert.equal(result.phone.remote, origin)
    assert.throws(() => panel.reveal('HOUSEHOLD_REMOTE_SECRET'))
    assert.throws(() => panel.save({ remote: origin }))
    assert.equal(readFileSync(file, 'utf8'), payload)
    writeFileSync(file, payload.replace(origin, 'https://user:mockpass@hub.example.com'))
    const invalid = panel.read()
    publicResult(invalid, secret, 'mockpass')
    assert.match(invalid.phone.remote, /gateway\/remote.env/)
    assert.equal(panel.raw(), source)
})

test('Android association requires an explicit valid public APK fingerprint and can be disabled', t => {
    const panel = fixture(t)
    const field = 'HOUSEHOLD_ANDROID_CERT_SHA256'
    assert.equal(panel.read().values.androidCert, '')
    for (const bad of ['11:22', 'A'.repeat(63), 'G'.repeat(64), '00:'.repeat(31) + '12:', 'gg'.repeat(32)]) {
        assert.throws(() => panel.save({ androidCert: bad }), /SHA-256/)
        assert.equal(panel.raw(), userFile)
    }
    const hex = 'ab'.repeat(32)
    const formatted = Array(32).fill('A1').join(':')
    for (const androidCert of [hex, formatted]) {
        const saved = panel.save({ androidCert })
        assert.match(saved.phone.fingerprint, /等待配置公网/)
        assert.equal(panel.read().values.androidCert, androidCert)
        assert.equal(androidFingerprint(panel.config()[field]), androidFingerprint(androidCert))
        assert.equal(panel.config().HOUSEHOLD_REMOTE_CONFIG, undefined)
    }
    assert.equal(panel.save({ androidCert: '' }).phone.fingerprint, '未配置')
    assert.equal(panel.raw(), userFile)
    const external = fixture(t, userFile, { [field]: hex })
    assert.ok(external.read().external.includes('androidCert'))
    assert.throws(() => external.save({ androidCert: '' }), /环境变量/)
})

test('ONVIF preview explains both playback modes and the smart idle setting follows the runtime', t => {
    const markup = readFileSync(new URL('windows-settings.xaml', import.meta.url), 'utf8')
    assert.match(markup, /同一画面[^"]*「流畅」[^"]*「原画」/)
    assert.match(markup, /「智能」[^"]*「流畅」[^"]*0 至 60 秒/)
    const panel = fixture(t)
    assert.equal(panel.read().values.cameraIdle, '0')
    for (const cameraIdle of ['1', '60', '0']) {
        panel.save({ cameraIdle })
        assert.equal(panel.read().values.cameraIdle, cameraIdle)
        assert.equal(cameraIdleSeconds(panel.config()), Number(cameraIdle))
        assert.deepEqual(cameraOptions(panel.config()), cameraOptions({}))
    }
})

test('dual camera layout, autoplay and PTZ controls round-trip through the service parser without reading credentials', t => {
    const panel = fixture(t)
    const fakeVault = 'dummy-local-camera'
    writeFileSync(join(dirname(panel.file), 'tplink-camera.dpapi'), fakeVault)
    for (const [cameraLayout, tplinkAutoplay, tplinkPtz] of [
        ['all', '0', '0'], ['all', '1', '1'], ['tabs', '0', '1'], ['tabs', '1', '0'],
    ]) {
        const saved = panel.save({ mode: 'hybrid', cameraLayout, tplinkAutoplay, tplinkPtz })
        publicResult(saved, fakeVault)
        assert.equal(saved.saved, true)
        assert.match(saved.cameraStatus, /混合模式.*TP-LINK 双摄已配置/)
        assert.doesNotMatch(saved.cameraStatus, /百炼/)
        assert.equal(saved.values.cameraLayout, cameraLayout)
        assert.equal(saved.values.tplinkAutoplay, tplinkAutoplay)
        assert.equal(saved.values.tplinkPtz, tplinkPtz)
        assert.deepEqual(cameraOptions(panel.config()), {
            layout: cameraLayout, tplinkAutoplay: tplinkAutoplay === '1', ptz: tplinkPtz === '1', kudoudingPtz: true,
            agentCamera: 'ptz', visionMinutes: 5,
        })
        assert.deepEqual(panel.read().values, saved.values)
        assert.equal(panel.config().HOUSEHOLD_HA_DAEMON_TOKEN, token)
        assert.equal(panel.config().DASHSCOPE_API_KEY, voiceKey)
        assert.equal(readFileSync(join(dirname(panel.file), 'tplink-camera.dpapi'), 'utf8'), fakeVault)
    }
})

test('Kudouding and TP-LINK PTZ switches persist independently of each other, credentials and tool grants', t => {
    const panel = fixture(t, userFile + 'HOUSEHOLD_AGENT_CAMERA=read\nHOUSEHOLD_TPLINK_PTZ=0\n')
    const storage = join(dirname(panel.file), 'kudouding.dpapi')
    writeFileSync(storage, 'dummy-direct-video-key')
    assert.equal(panel.read().values.kudoudingPtz, '1')
    for (const kudoudingPtz of ['0', '1']) {
        const saved = panel.save({ mode: 'hybrid', kudoudingPtz })
        publicResult(saved, 'dummy-direct-video-key')
        assert.equal(saved.values.kudoudingPtz, kudoudingPtz)
        assert.equal(panel.read().values.kudoudingPtz, kudoudingPtz)
        assert.equal(panel.config().HOUSEHOLD_KUDOUDING_PTZ, kudoudingPtz)
        const options = cameraOptions(panel.config())
        assert.equal(options.kudoudingPtz, kudoudingPtz === '1')
        assert.equal(options.ptz, false)
        assert.equal(options.agentCamera, 'read')
        assert.equal(readFileSync(storage, 'utf8'), 'dummy-direct-video-key')
    }
})

test('legacy opt-out keeps camera tools off until the user chooses a new permission', t => {
    const original = userFile + 'HOUSEHOLD_HOME_PRESENCE=0\n'
    const panel = fixture(t, original)
    assert.equal(panel.read().values.agentCamera, 'off')
    assert.equal(panel.raw(), original)
    assert.equal(cameraOptions({ HOUSEHOLD_HOME_PRESENCE: '1' }).agentCamera, 'ptz')
    assert.equal(cameraOptions({ HOUSEHOLD_HOME_PRESENCE: 'invalid' }).agentCamera, 'off')
    assert.equal(cameraOptions({ HOUSEHOLD_HOME_PRESENCE: '1', HOUSEHOLD_AGENT_CAMERA: 'off' }).agentCamera, 'off')
    assert.equal(cameraOptions({ HOUSEHOLD_HOME_PRESENCE: '1', HOUSEHOLD_AGENT_CAMERA: '' }).agentCamera, 'off')
    panel.save({ activityMode: 'off', tplinkPtz: '0', cameraLayout: 'all' })
    assert.equal(panel.config().HOUSEHOLD_AGENT_CAMERA, undefined)
    assert.equal(panel.read().values.agentCamera, 'off')
    for (const agentCamera of ['read', 'ptz', 'off']) {
        const saved = panel.save({ agentCamera })
        publicResult(saved)
        assert.equal(saved.saved, true)
        assert.equal(panel.read().values.agentCamera, agentCamera)
        const env = panel.config()
        assert.equal(env.HOUSEHOLD_AGENT_CAMERA, agentCamera)
        assert.equal(env.HOUSEHOLD_HOME_PRESENCE, '0')
        assert.deepEqual(cameraOptions(env), { layout: 'all', tplinkAutoplay: true, ptz: false, kudoudingPtz: true, agentCamera, visionMinutes: 5 })
        assert.equal(activitySettings(env).mode, 'off')
    }
    const before = panel.raw()
    assert.throws(() => panel.save({ homePresence: '1' }), /不支持/)
    for (const value of ['', 'yes', '2', 'PTZ']) assert.throws(() => panel.save({ agentCamera: value }), /摄像头工具权限/)
    assert.equal(panel.raw(), before)
})

test('unknown settings disable camera tools, autoplay and PTZ, system overrides remain read-only', t => {
    for (const invalid of ['', 'true', 'yes', '2', 'constructor']) {
        const env = {
            HOUSEHOLD_CAMERA_LAYOUT: invalid, HOUSEHOLD_TPLINK_AUTOPLAY: invalid,
            HOUSEHOLD_TPLINK_PTZ: invalid, HOUSEHOLD_KUDOUDING_PTZ: invalid, HOUSEHOLD_AGENT_CAMERA: invalid,
        }
        const panel = fixture(t, userFile, env)
        assert.deepEqual(cameraOptions(env), { layout: 'tabs', tplinkAutoplay: false, ptz: false, kudoudingPtz: false, agentCamera: 'off', visionMinutes: 5 })
        const { external, values } = panel.read()
        assert.equal(values.cameraLayout, 'tabs')
        assert.equal(values.tplinkAutoplay, '0')
        assert.equal(values.tplinkPtz, '0')
        assert.equal(values.kudoudingPtz, '0')
        assert.equal(values.agentCamera, 'off')
        assert.ok(external.includes('cameraLayout'))
        assert.ok(external.includes('tplinkAutoplay'))
        assert.ok(external.includes('tplinkPtz'))
        assert.ok(external.includes('kudoudingPtz'))
        assert.ok(external.includes('agentCamera'))
        assert.throws(() => panel.save({ cameraLayout: 'all' }), /系统环境变量/)
        assert.throws(() => panel.save({ tplinkAutoplay: '1' }), /系统环境变量/)
        assert.throws(() => panel.save({ tplinkPtz: '1' }), /系统环境变量/)
        assert.throws(() => panel.save({ kudoudingPtz: '1' }), /系统环境变量/)
        assert.throws(() => panel.save({ agentCamera: 'read' }), /系统环境变量/)
        assert.equal(panel.raw(), userFile)
    }
})

test('vision follow-up minutes round-trip without changing reminders or camera access', t => {
    const panel = fixture(t, userFile + 'HOUSEHOLD_AGENT_CAMERA=read\nHOUSEHOLD_CHILD_ACTIVITY_MINUTES=17\n')
    for (const minutes of [0, 1, 30, 5]) {
        const saved = panel.save({ visionMinutes: String(minutes) })
        publicResult(saved)
        assert.match(saved.visionStatus, /对话模型已配置.*百炼已配置/)
        assert.equal(panel.read().values.visionMinutes, String(minutes))
        const env = panel.config()
        assert.equal(env.HOUSEHOLD_VISION_CONTEXT_MINUTES, String(minutes))
        assert.equal(cameraOptions(env).visionMinutes, minutes)
        assert.equal(cameraOptions(env).agentCamera, 'read')
        assert.deepEqual(activitySettings(env), { mode: 'ask-auto', minutes: 17 })
        assert.equal(env.HOUSEHOLD_HA_DAEMON_TOKEN, token)
    }
    assert.match(panel.save({ agentKey: '' }).visionStatus, /需配置对话模型.*百炼已配置/)
    assert.match(panel.save({ voiceKey: '' }).visionStatus, /需配置对话模型.*需在「语音服务」配置百炼/)
    const invalidModel = fixture(t, userFile, { HOUSEHOLD_AGENT_API: 'invalid-api' }).read()
    assert.match(invalidModel.visionStatus, /请检查对话模型设置/)
    publicResult(invalidModel)
})

test('invalid vision minutes disable cross-turn summaries and system overrides are read-only', t => {
    const panel = fixture(t)
    for (const value of ['', '-1', '1.5', '31', '05', 'true', '5e0']) {
        assert.throws(() => panel.save({ visionMinutes: value }), /看图摘要保留时间/)
        const env = { HOUSEHOLD_VISION_CONTEXT_MINUTES: value }
        const external = fixture(t, userFile, env)
        assert.equal(cameraOptions(env).visionMinutes, 0)
        assert.equal(cameraOptions(env).agentCamera, 'ptz')
        assert.equal(external.read().values.visionMinutes, '0')
        assert.ok(external.read().external.includes('visionMinutes'))
        assert.throws(() => external.save({ visionMinutes: '15' }), /系统环境变量/)
    }
    assert.equal(panel.raw(), userFile)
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
        { cameraLayout: 'other' }, { cameraLayout: '' }, { tplinkPtz: 'enable' }, { tplinkPtz: '' },
        { kudoudingPtz: 'enable' }, { kudoudingPtz: '' },
        { tplinkAutoplay: 'enable' }, { tplinkAutoplay: '' },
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
