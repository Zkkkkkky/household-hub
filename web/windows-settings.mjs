// Local Windows panel only. No web routes, shell arguments or logging of credentials.
import { statSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activityModes, activitySettings, validActivityMinutes } from './activity-settings.mjs'
import { providerDefaults, resolveAgentConfig } from './agent.mjs'
import { omniConnection } from './aliyun-omni.mjs'
import { androidFingerprint } from './auth/android-app.mjs'
import { agentCameraModes, cameraLayouts, cameraOptions, validVisionMinutes } from './camera-options.mjs'
import { chatContextChars, validChatContextChars } from './chat-context.mjs'
import { readDashboardEnv, updateDashboardEnv } from './dashboard-env.mjs'
import { lanSubnet, loadLanTls } from './lan-access.mjs'
import { lanDirectory, readLanSettings } from './lan-settings.mjs'
import { modelSuggestions, profileEdits, providerLabels as providers, savedProfile, validModelId } from './model-profiles.mjs'
import { remoteSettings } from './network/remote-settings.mjs'
import { localSites, remoteSite } from './network/sites.mjs'
import { knownVoice, omniVoices } from './omni-voices.mjs'
import { taskSearchRequested, taskSettings, validTaskLimit, validTaskTimeout } from './task-settings.mjs'
import { transferSettings, validTransferMaxFile, validTransferQuota, validTransferRetention } from './transfers/settings.mjs'
import { asrModel } from './voice-asr.mjs'
import { ttsModel } from './voice-tts.mjs'
import { BalanceError, panelBalances, recordPanelBalance } from './windows-balances.mjs'

const lanFields = {
    lanPs5: 'HOUSEHOLD_LAN_PS5', lanUuSsid: 'HOUSEHOLD_LAN_UU_SSID', lanGateways: 'HOUSEHOLD_LAN_GATEWAYS',
    gameMonitor: 'HOUSEHOLD_GAME_MONITOR', gamePsn: 'HOUSEHOLD_GAME_PSN',
}
const fields = {
    ...lanFields,
    provider: 'HOUSEHOLD_AGENT_PROVIDER', model: 'HOUSEHOLD_AGENT_MODEL',
    api: 'HOUSEHOLD_AGENT_API', baseUrl: 'HOUSEHOLD_AGENT_BASE_URL',
    contextChars: 'HOUSEHOLD_CHAT_CONTEXT_CHARS',
    region: 'DASHSCOPE_REGION', workspace: 'DASHSCOPE_WORKSPACE_ID', voice: 'HOUSEHOLD_OMNI_VOICE',
    city: 'HOUSEHOLD_WEATHER_CITY', sync: 'HOUSEHOLD_DEVICE_SYNC', mode: 'HOUSEHOLD_RUNTIME_MODE',
    cameraIdle: 'HOUSEHOLD_CAMERA_IDLE_SECONDS', trustedDays: 'HOUSEHOLD_TRUSTED_DEVICE_DAYS',
    lanIp: 'HOUSEHOLD_LAN_IPV4', lanTlsDir: 'HOUSEHOLD_LAN_TLS_DIR', androidCert: 'HOUSEHOLD_ANDROID_CERT_SHA256',
    androidBrowserLogin: 'HOUSEHOLD_ANDROID_BROWSER_LOGIN',
    cameraLayout: 'HOUSEHOLD_CAMERA_LAYOUT', tplinkAutoplay: 'HOUSEHOLD_TPLINK_AUTOPLAY', tplinkPtz: 'HOUSEHOLD_TPLINK_PTZ',
    kudoudingPtz: 'HOUSEHOLD_KUDOUDING_PTZ',
    agentCamera: 'HOUSEHOLD_AGENT_CAMERA',
    visionMinutes: 'HOUSEHOLD_VISION_CONTEXT_MINUTES',
    activityMode: 'HOUSEHOLD_CHILD_ACTIVITY_MODE', activityMinutes: 'HOUSEHOLD_CHILD_ACTIVITY_MINUTES',
    taskAgent: 'HOUSEHOLD_TASK_AGENT_ENABLED', taskPush: 'HOUSEHOLD_TASK_PUSH_ENABLED',
    taskLimit: 'HOUSEHOLD_TASK_HOURLY_LIMIT', taskTimeout: 'HOUSEHOLD_TASK_TIMEOUT_SECONDS',
    taskSearch: 'HOUSEHOLD_TASK_WEB_SEARCH_ENABLED',
    transferEnabled: 'HOUSEHOLD_TRANSFER_ENABLED', transferMaxFileMB: 'HOUSEHOLD_TRANSFER_MAX_FILE_MB',
    transferQuotaMB: 'HOUSEHOLD_TRANSFER_QUOTA_MB', transferRetentionHours: 'HOUSEHOLD_TRANSFER_RETENTION_HOURS',
}
const secrets = {
    agentKey: 'HOUSEHOLD_AGENT_API_KEY', voiceKey: 'DASHSCOPE_API_KEY',
    searchKey: 'HOUSEHOLD_TASK_SEARCH_KEY', daemonKey: 'HOUSEHOLD_HA_DAEMON_TOKEN',
}
const modelFields = ['model', 'api', 'baseUrl']

class SettingsError extends Error {}
function requireSetting(valid, message) {
    if (!valid) throw new SettingsError(message)
}

function displayAddress(value) {
    if (!URL.canParse(value)) return ''
    const url = new URL(value)
    return url.username || url.password || url.search || url.hash ? '' : value
}

function keyMask(key) {
    if (!key) return '未配置'
    return key.length > 8 ? '已配置 · ••••' + key.slice(-4) : '已配置'
}

function sameEndpoint(a, b) {
    return a.replace(/\/+$/, '') === b.replace(/\/+$/, '')
}

function newProviderModel(id) {
    return id === 'openai' || id === 'openai-responses' ? modelSuggestions(id)[0] : providerDefaults[id].model
}

// Keep the default in HOUSEHOLD_AGENT_* for existing startup scripts. Archive
// the old provider and promote the selected one in the same revisioned write.
function switchProvider(current, environment, description, values, edits, changed) {
    const previous = description.values
    const id = values.provider
    requireSetting(Object.hasOwn(providers, id), '请选择服务商。')
    requireSetting(Object.hasOwn(providers, previous.provider), '无法自动保留旧版服务商设置，请先核对原配置。')
    const old = profileEdits(previous.provider, { ...previous, apiKey: current[secrets.agentKey]?.trim() || '' })
    const remove = profileEdits(id, null)
    const external = ['provider', 'agentKey', ...modelFields].some(field => description.external.includes(field)) ||
        Object.keys({ ...old, ...remove }).some(key => environment[key] !== undefined)
    requireSetting(!external, '服务商配置由系统环境变量指定，无法通过窗口切换。')
    requireSetting(savedProfile(old, previous.provider), '无法保留原服务商的配置，请先检查原模型、接口地址及协议。')
    const incoming = savedProfile(current, id)
    if (!incoming && Object.keys(remove).some(key => Object.hasOwn(current, key))) {
        requireSetting(changed('agentKey'), '该服务商的配置不完整，请核对接口并重新填写 API Key，或勾选清除密钥。')
    }
    const defaults = incoming ?? { ...providerDefaults[id], model: newProviderModel(id) }
    for (const field of modelFields) {
        if (changed(field)) continue
        requireSetting(id !== 'custom' || incoming || field === 'api', '请填写自定义接口的模型 ID 和地址。')
        values[field] = edits[fields[field]] = defaults[field]
    }
    if (!changed('agentKey')) {
        requireSetting(incoming?.apiKey || !current[secrets.agentKey], '请填写所选服务商的 API Key，或勾选清除密钥。')
        requireSetting(!incoming?.apiKey || sameEndpoint(incoming.baseUrl, values.baseUrl),
            '已更换接口地址，请重新填写 API Key，或勾选清除密钥。')
        edits[secrets.agentKey] = incoming?.apiKey || null
    }
    return { ...old, ...remove }
}

function localDirectory(path) {
    return isAbsolute(path) && !/^[\\/]{2}|[\x00-\x1f\x7f]/.test(path)
}

// Derive only the recommended origin from the saved configuration. Do not open listeners.
function phoneLanOrigin(env) {
    const address = env.HOUSEHOLD_LAN_IPV4
    const directory = env.HOUSEHOLD_LAN_TLS_DIR
    if (!address) return '未启用'
    let subnet
    try { subnet = lanSubnet(address) } catch {}
    requireSetting(subnet, '请填写本机家庭网卡当前的私网 IPv4 地址。')
    let port
    try { port = localSites(env).port } catch {}
    requireSetting(port && port !== 8123, '请检查看板端口和 HTTPS 入口配置，8123 已用于家庭登录。')
    requireSetting(port !== 8766 && port !== 8124, '手机 App 为局域网 HTTPS 保留 8766 和 8124 两个端口，请调整 HTTP 端口。')
    if (!directory) return `http://${address}:${port}`
    requireSetting(localDirectory(directory), '请填写本机 HTTPS 证书目录的绝对路径。')
    try { loadLanTls(address, directory) }
    catch { throw new SettingsError('请检查 HTTPS 证书目录、证书有效期和签发时的 IPv4 地址。') }
    return `https://${address}:8766`
}

function phoneStatus(file, env) {
    let lan, remote
    try { lan = phoneLanOrigin(env) }
    catch (error) { lan = error instanceof SettingsError ? error.message : '请检查局域网配置。' }
    try {
        // Never pass the gateway settings or a parsing error to the WPF process.
        const source = join(dirname(file), 'gateway', 'remote.env')
        const config = remoteSettings(env, source)
        remote = remoteSite(config, localSites(env))?.origin ?? '未配置'
    } catch {
        remote = env.HOUSEHOLD_REMOTE_CONFIG === 'gateway'
            ? '请检查 runtime/gateway/remote.env 和网关配置。' : '请检查公网入口配置。'
    }
    let fingerprint = '未配置'
    try {
        if (androidFingerprint(env.HOUSEHOLD_ANDROID_CERT_SHA256)) {
            fingerprint = remote.startsWith('https://') ? '已配置，需验证域名关联' : '已填写，等待配置公网'
        }
    } catch { fingerprint = '指纹无效，请重新填写' }
    return { lan, remote, fingerprint }
}

function cameraStatus(file, env) {
    // The panel checks configuration only. Never decrypt or request a picture.
    let paired = false
    try { paired = statSync(join(dirname(file), 'tplink-camera.dpapi')).isFile() } catch {}
    return [
        env.HOUSEHOLD_RUNTIME_MODE === 'hybrid' ? '混合模式' : '需切换至混合模式',
        paired ? 'TP-LINK 双摄已配置' : '需配置 TP-LINK 双摄',
    ].join('  ·  ')
}

// Only an explicit check can perform network I/O. It uses the current form,
// without saving edits or sending the rest of the draft to the adapter.
async function checkLan(config) {
    if (!config.ps5 && !config.uuSsid && !config.gateways.length) {
        return { message: '尚未启用检测。请选择 PS5 或填写加速盒、网关信息。' }
    }
    try {
        const { probeLanDevices } = await import('./devices/lan-probes.mjs')
        const rows = await probeLanDevices(config)
        const directory = lanDirectory(config)
        const lines = rows.map(({ kind, index, status, detail }) => {
            const { name } = directory.find(item => item.kind === kind && item.index === index)
            return [name, status, detail].filter(Boolean).join(' · ')
        })
        return { message: lines.join('\n') || '没有返回检测结果，请重试。' }
    } catch {
        throw new SettingsError('无法完成检测，请检查本机网络后重试。')
    }
}

function describe(file, { values, revision }, environment) {
    const env = { ...values, ...environment }
    const activity = activitySettings(env)
    const camera = cameraOptions(env)
    const task = taskSettings(env)
    const transfers = transferSettings(env)
    const phone = phoneStatus(file, env)
    const status = cameraStatus(file, env)
    const cloudStatus = omniConnection(env).configured ? '百炼已配置' : '需在「语音服务」配置百炼'
    let modelStatus = '需配置对话模型'
    try {
        const model = resolveAgentConfig(env)
        if (model) modelStatus = '对话模型已配置（' + model.model + '）'
    } catch { modelStatus = '请检查对话模型设置' }
    const get = name => (environment[name] ?? values[name] ?? '').trim()
    const read = field => get(fields[field])
    let provider = read('provider').toLowerCase() || 'deepseek'
    if (provider === 'gemini') provider = 'google'
    const preset = Object.hasOwn(providerDefaults, provider) ? providerDefaults[provider] : providerDefaults.custom
    const active = {
        provider, api: read('api').toLowerCase() || preset.api,
        model: read('model') || preset.model, baseUrl: displayAddress(read('baseUrl') || preset.baseUrl),
    }
    const choices = Object.entries(providers).map(([id, name]) => {
        const saved = id === provider ? { ...active, apiKey: get(secrets.agentKey) } : savedProfile(values, id)
        const { model, api, baseUrl } = saved ?? providerDefaults[id]
        const first = saved ? model : id === 'custom' ? '' : newProviderModel(id)
        const models = [...new Set([first, ...modelSuggestions(id)].filter(Boolean))]
        return { id, name, model, models, api, baseUrl: displayAddress(baseUrl), saved: Boolean(saved), agentKey: keyMask(saved?.apiKey) }
    })
    if (!Object.hasOwn(providers, provider)) choices.push({
        id: provider, name: provider, ...active, models: [active.model], saved: true, agentKey: keyMask(get(secrets.agentKey)),
    })
    return {
        revision, providers: choices,
        voices: omniVoices.map(({ id, name, style }) => ({ id, name: name + ' · ' + style })),
        asrModel, ttsModel, cameraStatus: status, phone,
        taskStatus: [
            task.agentEnabled ? modelStatus : '自主执行已关闭',
            get(secrets.daemonKey) ? '巡检令牌已配置' : '设备巡检需配置令牌',
            !taskSearchRequested(env) ? '联网搜索已关闭' : task.webSearchEnabled ? '搜索已配置' : '搜索缺少密钥',
            !task.pushEnabled ? '手机通知已关闭' : phone.lan.startsWith('https://') ? '请在 App 开启通知' : '手机通知需家庭 HTTPS',
        ].join('  ·  '),
        activityStatus: status + '  ·  ' + cloudStatus,
        visionStatus: modelStatus + '  ·  ' + cloudStatus,
        values: {
            ...active,
            contextChars: String(chatContextChars(env)),
            region: read('region') || 'cn-beijing', workspace: read('workspace'),
            voice: read('voice') || 'Cherry', city: read('city'), sync: read('sync') || 'auto',
            mode: read('mode') || 'compat', cameraIdle: read('cameraIdle') || '0',
            cameraLayout: camera.layout, tplinkAutoplay: camera.tplinkAutoplay ? '1' : '0', tplinkPtz: camera.ptz ? '1' : '0',
            kudoudingPtz: camera.kudoudingPtz ? '1' : '0',
            agentCamera: camera.agentCamera,
            visionMinutes: String(camera.visionMinutes),
            trustedDays: read('trustedDays') || '0',
            lanPs5: read('lanPs5') || '0', lanUuSsid: read('lanUuSsid'), lanGateways: read('lanGateways'),
            gameMonitor: read('gameMonitor') || '0', gamePsn: read('gamePsn') || '0',
            lanIp: isIPv4(read('lanIp')) ? read('lanIp') : '',
            lanTlsDir: localDirectory(read('lanTlsDir')) ? read('lanTlsDir') : '',
            androidCert: /^[a-f\d:]+$/i.test(read('androidCert')) ? read('androidCert') : '',
            androidBrowserLogin: env.HOUSEHOLD_ANDROID_BROWSER_LOGIN === '1' ? '1' : '0',
            activityMode: activity.mode, activityMinutes: String(activity.minutes),
            taskAgent: task.agentEnabled ? '1' : '0', taskPush: task.pushEnabled ? '1' : '0',
            taskLimit: String(task.hourlyLimit), taskTimeout: String(task.timeoutSeconds),
            taskSearch: taskSearchRequested(env) ? '1' : '0',
            transferEnabled: transfers.enabled ? '1' : '0', transferMaxFileMB: String(transfers.maxFileMB),
            transferQuotaMB: String(transfers.quotaMB), transferRetentionHours: String(transfers.retentionHours),
        },
        agentKey: keyMask(get(secrets.agentKey)), voiceKey: keyMask(get(secrets.voiceKey)),
        searchKey: get(secrets.searchKey) ? '已配置' : '未配置',
        daemonKey: get(secrets.daemonKey) ? '已配置' : '未配置',
        external: Object.keys({ ...fields, ...secrets }).filter(field =>
            environment[fields[field] ?? secrets[field]] !== undefined),
    }
}

function validate(values, changed, previous, hasKey, edits) {
    if (['provider', 'model', 'baseUrl', 'api'].some(changed) || edits[secrets.agentKey]) {
        requireSetting(Object.hasOwn(providers, values.provider) || values.provider === previous.provider, '请选择服务商。')
        requireSetting(validModelId(values.model), '请填写有效的模型 ID，最多 160 个字符，不能包含空格。')
        requireSetting(values.baseUrl && values.api, '请填写接口地址并选择协议。')
        try {
            resolveAgentConfig({
                HOUSEHOLD_AGENT_PROVIDER: values.provider, HOUSEHOLD_AGENT_API_KEY: 'validation',
                HOUSEHOLD_AGENT_API: values.api, HOUSEHOLD_AGENT_BASE_URL: values.baseUrl,
            })
        } catch {
            throw new SettingsError('请检查协议与地址。仅支持 HTTPS 或本机回环 HTTP，不能含账号、查询参数或片段。')
        }
        const differentHost = !sameEndpoint(values.baseUrl, previous.baseUrl)
        if ((differentHost || changed('provider')) && hasKey('agentKey')) {
            requireSetting(changed('agentKey'), '已更换服务商或接口地址，请重新填写 API Key，或勾选清除旧密钥。')
        }
    }
    if (changed('contextChars') && values.contextChars) {
        requireSetting(validChatContextChars(values.contextChars), '上下文压缩阈值应为 4000 至 64000 的整数。')
    }
    if (changed('region') || changed('workspace') || edits[secrets.voiceKey]) {
        requireSetting(['cn-beijing', 'ap-southeast-1'].includes(values.region), '请选择支持的语音服务地域。')
        requireSetting(!values.workspace || /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(values.workspace),
            '业务空间 ID 仅可包含字母、数字和中间的短横线。')
        if ((changed('region') || changed('workspace')) && hasKey('voiceKey')) {
            requireSetting(changed('voiceKey'), '已更换地域或业务空间，请重新填写语音 API Key，或勾选清除旧密钥。')
        }
    }
    if (changed('voice')) requireSetting(knownVoice(values.voice), '请选择支持的音色。')
    if (changed('sync')) requireSetting(['auto', 'events', 'poll'].includes(values.sync), '请选择设备同步方式。')
    if (changed('mode')) requireSetting(['compat', 'hybrid'].includes(values.mode), '请选择运行模式。')
    if (changed('cameraLayout')) requireSetting(cameraLayouts.includes(values.cameraLayout), '请选择摄像头显示方式。')
    if (changed('tplinkAutoplay')) requireSetting(['0', '1'].includes(values.tplinkAutoplay), '请选择 TP-LINK 双摄播放方式。')
    if (changed('tplinkPtz')) requireSetting(['0', '1'].includes(values.tplinkPtz), '请选择是否开启 TP-LINK 云台总开关。')
    if (changed('kudoudingPtz')) requireSetting(['0', '1'].includes(values.kudoudingPtz), '请选择是否开启酷豆丁云台总开关。')
    if (changed('agentCamera')) requireSetting(agentCameraModes.includes(values.agentCamera), '请选择管家摄像头工具权限。')
    if (changed('visionMinutes')) requireSetting(validVisionMinutes(values.visionMinutes), '看图摘要保留时间应为 0 至 30 的整数。')
    if (changed('activityMode')) requireSetting(activityModes.includes(values.activityMode), '请选择小朋友行为识别方式。')
    if (changed('activityMinutes')) requireSetting(validActivityMinutes(values.activityMinutes), '自动查看间隔应为 1 至 60 的整数。')
    for (const field of ['taskAgent', 'taskPush', 'taskSearch']) {
        if (changed(field)) requireSetting(['0', '1'].includes(values[field]), '请选择定时任务功能的开启或关闭状态。')
    }
    if (changed('taskLimit')) requireSetting(validTaskLimit(values.taskLimit), '每小时自主执行次数应为 1 至 60 的整数。')
    if (changed('taskTimeout')) requireSetting(validTaskTimeout(values.taskTimeout), '单次任务超时应为 15 至 180 秒的整数。')
    if (changed('taskSearch') && values.taskSearch === '1') {
        requireSetting(changed('searchKey') ? edits[secrets.searchKey] : hasKey('searchKey'), '开启联网搜索需要填写 Brave Search 密钥。')
    }
    if (changed('transferEnabled')) requireSetting(['0', '1'].includes(values.transferEnabled), '请选择是否开启文件中转站。')
    if (changed('transferMaxFileMB') || changed('transferQuotaMB')) {
        requireSetting(validTransferMaxFile(values.transferMaxFileMB), '单个文件上限应为 1 至 1024 MB 的整数。')
        requireSetting(validTransferQuota(values.transferQuotaMB), '每个账号容量应为 1 至 10240 MB 的整数。')
        requireSetting(Number(values.transferQuotaMB) >= Number(values.transferMaxFileMB), '每个账号容量不能小于单个文件上限。')
    }
    if (changed('transferRetentionHours')) {
        requireSetting(validTransferRetention(values.transferRetentionHours), '文件保留时间应为 1 至 720 小时的整数。')
    }
    if (changed('city')) requireSetting(values.city.length <= 64, '城市名称不能超过 64 个字符。')
    if (changed('androidBrowserLogin')) {
        requireSetting(['0', '1'].includes(values.androidBrowserLogin), '请选择是否开启系统浏览器验证。')
    }
    for (const [key, max, label] of [['cameraIdle', 60, '摄像头空闲秒数'], ['trustedDays', 365, '可信设备天数']]) {
        if (changed(key)) requireSetting(/^(0|[1-9]\d*)$/.test(values[key]) && +values[key] <= max,
            label + '应为 0 至 ' + max + ' 的整数。')
    }
}

export function panelSettings(file, request, environment = {}) {
    const current = readDashboardEnv(file)
    const description = describe(file, current, environment)
    if (request.op === 'read') return description
    requireSetting(request.revision === current.revision, '配置已被修改，请取消并重新打开配置。')
    if (request.op === 'balances' || request.op === 'recordBalance') {
        const env = { ...current.values, ...environment }
        const { provider } = description.values
        if (request.op === 'recordBalance') return recordPanelBalance(dirname(file), env, provider, request)
        return panelBalances(env, provider, { directory: dirname(file) }).then(result => {
            requireSetting(readDashboardEnv(file).revision === current.revision, '配置已被修改，请取消并重新打开配置。')
            return result
        })
    }
    if (request.op === 'reveal') {
        requireSetting(['agentKey', 'voiceKey'].includes(request.field) && !description.external.includes(request.field),
            '只能查看配置文件中的模型或语音密钥。')
        if (request.field === 'agentKey' && request.provider !== undefined && request.provider !== description.values.provider) {
            requireSetting(typeof request.provider === 'string' && Object.hasOwn(providers, request.provider), '请选择服务商。')
            return { value: savedProfile(current.values, request.provider)?.apiKey ?? '' }
        }
        return { value: current.values[secrets[request.field]]?.trim() || '' }
    }
    const checkingLan = request.op === 'checkLan'
    requireSetting((request.op === 'save' || checkingLan) && request.changes && typeof request.changes === 'object', '配置请求无效。')
    requireSetting(request.profileOnly === undefined || typeof request.profileOnly === 'boolean', '请选择是否保留当前默认厂商。')
    const edits = {}
    const values = { ...description.values }
    const newProvider = Object.hasOwn(request.changes, 'provider') && request.changes.provider !== values.provider
    const changed = field => Object.hasOwn(edits, fields[field] ?? secrets[field])
    const hasKey = field => Boolean((environment[secrets[field]] ?? current.values[secrets[field]])?.trim())
    for (const [field, raw] of Object.entries(request.changes)) {
        if (checkingLan) requireSetting(Object.hasOwn(lanFields, field), '只能检测游戏与网络设置。')
        const secret = Object.hasOwn(secrets, field)
        requireSetting(secret || Object.hasOwn(fields, field), '不支持的配置项。')
        requireSetting(!description.external.includes(field), '该项由系统环境变量指定，无法通过窗口覆盖。')
        requireSetting(typeof raw === 'string' && !/[\x00-\x1f\x7f]/.test(raw), '配置内容只能是一行文字。')
        const value = raw.trim()
        if (secret) {
            requireSetting(raw === value && !/\s/.test(value) && value.length <= 4096, 'API Key 不能包含空格或换行。')
            if (field === 'searchKey' || field === 'daemonKey') {
                requireSetting(/^[!-~]*$/.test(value), '密钥或令牌只能包含可见的英文字符、数字和符号。')
            }
            edits[secrets[field]] = value || null
        } else if (value !== values[field] || (newProvider && modelFields.includes(field))) {
            values[field] = value
            edits[fields[field]] = !value || (field === 'sync' && value === 'auto') ? null : value
        }
    }
    requireSetting(!request.profileOnly || changed('provider'), '仅保存厂商时请选择其他服务商。')
    const promotion = changed('provider') && switchProvider(current.values, environment, description, values, edits, changed)
    if (checkingLan || Object.keys(lanFields).some(changed)) {
        let config
        try {
            config = readLanSettings(Object.fromEntries(Object.entries(lanFields).map(([field, key]) => [key, values[field]])))
        } catch (error) { throw new SettingsError(error.message) }
        if (checkingLan) return checkLan(config)
    }
    validate(values, changed, description.values, hasKey, edits)
    if (changed('androidCert') || (changed('androidBrowserLogin') && values.androidBrowserLogin === '1')) {
        const env = { ...current.values, ...edits, ...environment }
        let fingerprint
        try { fingerprint = androidFingerprint(env.HOUSEHOLD_ANDROID_CERT_SHA256 ?? '') }
        catch { throw new SettingsError('请填写 APK 签名证书的 64 位十六进制 SHA-256 指纹，可按每两位用冒号分隔。') }
        if (values.androidBrowserLogin === '1') {
            requireSetting(description.phone.remote.startsWith('https://'), '开启系统浏览器验证前，请先配置有效的公网 HTTPS 入口。')
            requireSetting(fingerprint, '系统浏览器验证需要 APK 签名证书指纹。清空指纹时，请一并关闭系统浏览器验证。')
        }
    }
    if (request.profileOnly) {
        // Reuse all activation checks but leave the current default intact.
        Object.assign(edits, profileEdits(values.provider, { ...values, apiKey: edits[secrets.agentKey] }))
        for (const field of ['provider', ...modelFields]) delete edits[fields[field]]
        delete edits[secrets.agentKey]
    } else if (promotion) Object.assign(edits, promotion)
    if (changed('lanIp') || changed('lanTlsDir')) {
        const env = { ...current.values, ...edits, ...environment }
        if (changed('lanTlsDir') && values.lanTlsDir) {
            requireSetting(env.HOUSEHOLD_LAN_IPV4, '请先填写本机局域网 IPv4 地址，再指定 HTTPS 证书目录。')
        }
        phoneLanOrigin(env)
    }
    if (changed('voiceKey') && edits[secrets.voiceKey]) requireSetting(values.workspace, '使用语音 API Key 还需要填写业务空间 ID。')
    if (!Object.keys(edits).length) return { ...description, saved: false }
    const updated = updateDashboardEnv(file, current.revision, edits)
    return { ...describe(file, updated, environment), saved: true }
}

if (import.meta.main) {
    const file = fileURLToPath(new URL('../runtime/dashboard.env', import.meta.url))
    try {
        if (process.stdin.isTTY || process.stdout.isTTY) throw new Error()
        process.stdin.setEncoding('utf8')
        let data = ''
        for await (const chunk of process.stdin) data += chunk
        const result = await panelSettings(file, JSON.parse(data), process.env)
        process.stdout.write(JSON.stringify(result))
    } catch (error) {
        const message = error instanceof SettingsError || error instanceof BalanceError
            ? error.message : '无法读写配置，请检查文件权限、重复配置项或文件是否被占用。'
        process.stdout.write(JSON.stringify({ error: message }))
        process.exitCode = 1
    }
}
