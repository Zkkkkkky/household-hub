// Only the local Windows control panel can change household display names.
// Read the on-disk HA inventory without opening a session or writing HA files.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readDashboardEnv } from './dashboard-env.mjs'
import { cameraOptions } from './camera-options.mjs'
import { lanDirectory, readLanSettings } from './lan-settings.mjs'
import { remoteSettings } from './network/remote-settings.mjs'
import { HomeAssistantError, normalizeDevices } from './home-assistant.mjs'
import { transaction } from './memory-manager.mjs'
import { createDeviceNames, deviceNameKey } from './devices/names.mjs'
import { supportsRemotePreview } from './devices/camera-access.mjs'
import { waterStore } from './devices/philips-cloud.mjs'
import { createPs5Wake } from './devices/ps5-wake.mjs'
import { createTplinkProvider } from './devices/providers/tplink.mjs'
import { createHaimababiProvider } from './devices/providers/haimababi.mjs'
import { createKudoudingProvider } from './devices/providers/kudouding.mjs'
import { kudoudingBinding, withoutBackupVideo } from './devices/kudouding-binding.mjs'

// The offline registry has no live states. Only offer restrictions for domains
// the dashboard supports. Runtime checks still decide each individual action.
const controllable = new Set(['switch', 'light', 'humidifier', 'climate', 'water_heater', 'fan', 'cover', 'media_player', 'vacuum'])

function homeModules(device, policy, camera) {
    const entities = device.entities.filter(e => !policy || e.domain !== 'camera' || policy.canView(e.id))
    if (!entities.length) return []
    const capabilities = ['visible']
    if (!device.controlBlocked && entities.some(e => controllable.has(e.domain) && (!policy || policy.canControl(e.id)))) {
        capabilities.push('control')
    }
    if (entities.some(e => e.domain === 'camera') ||
        (device.robotVideo && (!policy || policy.canView(device.robotVideo.vacuumId)))) capabilities.push('preview')
    if (camera.agentCamera !== 'off' && entities.some(e => e.visionCamera)) capabilities.push('vision')
    return capabilities
}

function homeDevices(runtime, binding, scope, describe) {
    function registry(type, field) {
        const path = join(runtime, 'config', '.storage', 'core.' + type + '_registry')
        if (type === 'area' && !existsSync(path)) return []
        const rows = JSON.parse(readFileSync(path, 'utf8')).data[field]
        if (!Array.isArray(rows)) throw new Error()
        return rows
    }
    const devices = registry('device', 'devices').filter(item => !item.disabled_by)
    const ids = new Set(devices.map(item => item.id))
    if (ids.size !== devices.length || devices.some(item => typeof item.id !== 'string' || !item.id)) throw new Error()
    const entities = registry('entity', 'entities').filter(item => !/^(scene|script)\./.test(item.entity_id))
    const areas = registry('area', 'areas').map(item => ({ area_id: item.id ?? item.area_id, name: item.name }))
    // Reuse the dashboard's device/room fallbacks and its exclusion of
    // auxiliary video devices, service entries and credential entities.
    const snapshot = normalizeDevices([[], devices, entities, areas])
    const visible = scope === 'home' ? withoutBackupVideo(snapshot, binding) : snapshot
    return visible.devices
        .filter(device => device.entities.length && !device.philipsWater && (scope || device.id !== binding?.deviceId))
        .map(device => ({
            id: deviceNameKey('ha', device.id), originalName: device.name,
            room: device.room, source: 'Home Assistant',
            ...(scope && device.entities.every(e => e.domain === 'camera') && { previewOnly: true }),
            ...describe(device),
        }))
}

export async function panelInventory(runtime, { hybrid, water, env, scope } = {}) {
    const devices = []
    const warnings = []
    if (scope) env ??= readDashboardEnv(join(runtime, 'dashboard.env')).values
    const remote = scope === 'remote'
    const camera = cameraOptions(env ?? {})
    let policy
    if (remote) {
        try {
            const { localSites, remoteSite } = await import('./network/sites.mjs')
            const { createRemotePolicy } = await import('./remote-policy.mjs')
            const settings = remoteSettings(env, join(runtime, 'gateway', 'remote.env'))
            if (remoteSite(settings, localSites(env))) policy = createRemotePolicy(settings)
            else warnings.push('尚未配置公网 HTTPS 入口。')
        } catch { warnings.push('请检查公网入口和设备授权配置。') }
    }
    function modules(available, optIn = false) {
        if (!scope) return {}
        const capabilities = remote && !policy ? [] : available
        return { capabilities, defaults: optIn ? [] : capabilities }
    }
    const kudouding = hybrid && createKudoudingProvider({ storage: join(runtime, 'kudouding.dpapi') }).version()
    const binding = kudoudingBinding(runtime, kudouding)
    try {
        devices.push(...homeDevices(runtime, binding, scope, device => modules(homeModules(device, policy, camera))))
    } catch {
        warnings.push('未能读取本机 Home Assistant 设备清单，请检查接入状态后刷新。')
    }
    try {
        const settings = readLanSettings(env ?? readDashboardEnv(join(runtime, 'dashboard.env')).values)
        const paired = scope && settings.ps5 && await createPs5Wake({ storage: join(runtime, 'ps5-wake.dpapi') }).refresh()
        for (const { name, room, identity, kind } of lanDirectory(settings)) {
            const ps5 = kind === 'ps5' ? paired : null
            devices.push({ id: deviceNameKey('lan', identity), originalName: name, room, source: '局域网检测',
                ...modules(remote && !ps5?.remote ? [] : ps5 ? ['visible', 'control'] : ['visible']) })
        }
    } catch {
        warnings.push('未能读取局域网设备，请检查「基础设置」中的游戏与网络配置。')
    }
    if (hybrid) {
        const dual = createTplinkProvider({ storage: join(runtime, 'tplink-camera.dpapi') }).version()
        const baby = createHaimababiProvider({ storage: join(runtime, 'haimababi.dpapi') }).version()
        for (const [source, originalName, version] of [
            ['tplink', 'TP-LINK 双摄', dual], ['haimababi', '海马爸比智慧 SC-AI28', baby],
            ['kudouding', '酷豆丁摄像头', kudouding],
        ]) {
            if (!version) continue
            const remotePreview = remote && supportsRemotePreview(source)
            const ptz = source === 'tplink' ? camera.ptz : source === 'kudouding' && camera.kudoudingPtz
            const capabilities = remote ? (remotePreview ? ['visible', 'preview'] : []) :
                ['visible', ...(ptz ? ['control'] : []), 'preview', ...(camera.agentCamera !== 'off' ? ['vision'] : [])]
            devices.push({ id: deviceNameKey(source, version), originalName, ...(scope && { directCamera: true }),
                room: '未分配房间', source: '摄像头直连',
                ...modules(capabilities, remotePreview) })
        }
    }
    try {
        const grant = water?.version() && await water.load()
        const chosen = grant && grant.devices.find(item => item.fingerprint === grant.fingerprint)
        if (chosen) devices.push({ id: deviceNameKey('philips', chosen.fingerprint),
            originalName: '飞利浦净水器', room: chosen.name, source: '飞利浦直连',
            ...modules(remote ? [] : grant.enabled === false ? ['visible'] : ['visible', 'control']) })
    } catch {
        warnings.push('未能读取净水器授权，请核对本机运行账户。')
    }
    return { devices, warning: warnings.join(' ') }
}

function directory(devices, overrides) {
    return devices.map(device => {
        const { id, originalName } = device
        const custom = overrides.has(id)
        const name = overrides.get(id) ?? originalName
        const version = createHash('sha256').update(JSON.stringify([device, name, custom])).digest('hex')
        return { ...device, name, custom, version, shortId: id.slice(0, 8) }
    }).sort((a, b) => a.room.localeCompare(b.room, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN'))
}

const fields = { list: [], rename: ['id', 'version', 'name'], reset: ['id', 'version'] }
function validate(request) {
    const op = request?.op
    if (typeof op !== 'string' || !Object.hasOwn(fields, op) ||
        Object.keys(request).some(key => key !== 'op' && !fields[op].includes(key)) ||
        fields[op].some(key => typeof request[key] !== 'string')) {
        throw new HomeAssistantError('无效的设备名称请求。', 400)
    }
    if (op === 'rename' && (request.name.length > 48 || !/[\p{L}\p{N}]/u.test(request.name) ||
        /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(request.name))) {
        throw new HomeAssistantError('请输入单行设备名称，至少包含一个文字或数字，最多 48 个字符。', 400)
    }
}

export function panelDevices(db, request, inventory) {
    validate(request)
    const names = createDeviceNames(db)
    const read = () => directory(inventory.devices, names.all())
    const { warning } = inventory
    if (request.op === 'list') return { devices: read(), message: '', warning }
    return transaction(db, () => {
        const item = read().find(device => device.id === request.id)
        if (!item || item.version !== request.version) {
            throw new HomeAssistantError('设备或名称已变化，请刷新列表后再试。', 409)
        }
        const name = request.op === 'reset' ? null : request.name.trim()
        names.set(item.id, name === item.originalName ? null : name)
        const devices = read()
        const saved = devices.find(device => device.id === item.id)
        if (saved.name !== (name ?? item.originalName)) throw new Error()
        const message = (saved.custom ? '已保存名称。' : '已恢复原名。') + '网页和 App 刷新后生效。'
        return { devices, message, warning }
    })
}

if (import.meta.main) {
    let db
    try {
        if (process.stdin.isTTY || process.stdout.isTTY) throw new Error()
        process.stdin.setEncoding('utf8')
        let data = ''
        for await (const chunk of process.stdin) {
            data += chunk
            if (data.length > 4096) throw new Error()
        }
        const request = JSON.parse(data)
        validate(request)
        const root = resolve(import.meta.dirname, '..')
        const runtime = join(root, 'runtime')
        const { values } = readDashboardEnv(join(runtime, 'dashboard.env'))
        const configured = (process.env.HOUSEHOLD_STATE_DB ?? values.HOUSEHOLD_STATE_DB)?.trim()
        if (configured === ':memory:') throw new HomeAssistantError('临时数据库无法保存设备名称。', 400)
        const path = configured ? resolve(root, configured) : join(runtime, 'butler.sqlite')
        const inventory = await panelInventory(runtime, {
            hybrid: (process.env.HOUSEHOLD_RUNTIME_MODE ?? values.HOUSEHOLD_RUNTIME_MODE) === 'hybrid',
            env: { ...values, ...process.env },
            water: waterStore(dirname(path)),
        })
        mkdirSync(dirname(path), { recursive: true })
        db = new DatabaseSync(path)
        db.exec('PRAGMA busy_timeout = 5000')
        process.stdout.write(JSON.stringify(panelDevices(db, request, inventory)))
    } catch (error) {
        const message = error instanceof HomeAssistantError ? error.message : '无法管理设备名称，请检查本机配置和数据库权限。'
        process.stdout.write(JSON.stringify({ error: message }))
        process.exitCode = 1
    } finally {
        db?.close()
    }
}
