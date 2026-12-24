import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createVault } from '../auth/vault.mjs'

const runtime = fileURLToPath(new URL('../../runtime/', import.meta.url))
const worker = fileURLToPath(new URL('../../adapters/philips_water.py', import.meta.url))
const messages = {
    credentials: '飞利浦授权已失效，请到管家配置 → 基础设置 → 飞利浦净水器重新登录。',
    invalid: '请核对绑定的手机号、六位验证码或预设档位。',
    invalid_code: '验证码无效或已过期，请核对后再试。',
    sms_rejected: '飞利浦未发送验证码，请核对手机号或稍后重试。',
    offline: '净水器离线，仅显示云端已有读数。',
    missing: '授权中找不到此净水器，请重新登录并核对设备。',
    ambiguous: '厂商返回了重复的设备标识，无法确定操作对象。',
    unsupported: '净水器不支持此预设，请刷新后重新选择。',
    busy: '净水器或授权正在使用中，请稍后再试。',
    rejected: '飞利浦拒绝了本次预设。',
    unavailable: '飞利浦云端暂不可用，请检查主机网络和设备连接。',
    unconfirmed: '预设尚未确认，请核对机器面板，避免重复提交。',
    unsynced: '云端预设与设备上报尚未同步，请核对机器面板。',
    dependency: '飞利浦直连环境不可用，请按 README 安装或修复 runtime/water-venv。',
    storage: '无法读写本机飞利浦授权，请核对 Windows 运行账户和目录权限。',
    changed: '授权或设备已变化，请刷新后再操作。',
    disabled: '净水器直连已暂停，可在管家配置中启用。',
    select: '已登录，请在管家配置中选用净水器。',
    login: '请在管家配置 → 基础设置 → 飞利浦净水器登录。',
    pending: '已授权，正在等待读取。',
    online: '直连正常',
    partial: '直连成功，部分读数暂缺。',
}
export const waterMessage = code => Object.hasOwn(messages, code) ? messages[code] : messages.unavailable
export function waterError(code) {
    const status = ['changed', 'busy', 'unsupported', 'missing', 'offline', 'disabled', 'rejected'].includes(code) ? 409 :
        code === 'invalid' ? 400 : 503
    return Object.assign(new Error(waterMessage(code)), { code, status })
}

export const sensors = {
    preset_temperature: ['预设水温', '°C'],
    preset_volume: ['预设水量', 'mL'],
    purified_tds: ['净水 TDS', 'ppm'],
    filter_life: ['五合一滤芯剩余寿命', '%'],
    total_water: ['累计用水量', 'L'],
    average_tds: ['平均 TDS', 'ppm'],
}
export const modes = new Map([['常温', 'ambient'], ['冰水', 'ice']])
export const validToken = value => typeof value === 'string' && /^[!-~]{1,8192}$/.test(value)
export const validFingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export function deviceList(devices) {
    if (!Array.isArray(devices) || !devices.length) throw waterError('missing')
    const ids = new Set()
    return devices.map(({ fingerprint, name, model }) => {
        if (!validFingerprint(fingerprint) || ids.has(fingerprint)) throw waterError('ambiguous')
        ids.add(fingerprint)
        const label = s => typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) : ''
        return { fingerprint, name: label(name) || '飞利浦净水器', model: label(model) }
    })
}

function validReading(key, v) {
    if (key === 'preset_temperature') return modes.has(v) || (Number.isInteger(v) && v >= 0 && v <= 100)
    if (key === 'preset_volume') return Number.isInteger(v) && v > 0 && v <= 9999
    return Number.isFinite(v) && v >= 0 && (key !== 'filter_life' || v <= 100)
}

export function sampleFrom(result) {
    if (typeof result?.online !== 'boolean') throw waterError('unavailable')
    const readings = {}
    let count = 0
    let unsynced = false
    for (const key of Object.keys(sensors)) {
        const item = result.readings?.[key]
        const value = validReading(key, item?.value) ? item.value : null
        const options = Array.isArray(item?.options) ? item.options.filter(v => validReading(key, v)) : []
        const reportedAt = value !== null && typeof item.reportedAt === 'string' && Number.isFinite(Date.parse(item.reportedAt))
            ? new Date(item.reportedAt).toISOString() : null
        if (value !== null) count++
        readings[key] = { value, options, reportedAt }
        if (['preset_temperature', 'preset_volume'].includes(key) && value !== null &&
            item.pending !== value && options.includes(item.pending)) {
            readings[key].pending = item.pending
            unsynced = true
        }
    }
    const code = !result.online ? 'offline' : count === 0 ? 'unavailable' :
        unsynced ? 'unsynced' : count === Object.keys(sensors).length ? 'online' : 'partial'
    return { readings, count, code, at: Date.now() }
}

export function waterDescription(sample) {
    const parts = []
    for (const key of ['preset_temperature', 'preset_volume']) {
        const item = sample.readings?.[key]
        if (item?.pending === undefined) continue
        const [label, unit] = sensors[key]
        const format = value => typeof value === 'number' ? value + ' ' + unit : value
        parts.push(label + '未同步，云端目标' + format(item.pending) + '，设备上报' + format(item.value))
    }
    if (!parts.length) return waterMessage(sample.code)
    return (sample.code === 'offline' ? '净水器离线。' : '') + parts.join('。') + '。请核对机器面板。'
}

// No credentials in arguments, environment, tracebacks or dashboard responses.
export function invokePhilips(request, { signal, execute = execFile } = {}) {
    const python = join(runtime, 'water-venv', 'Scripts', 'python.exe')
    const failed = request.op === 'write' ? 'unconfirmed' : 'unavailable'
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(waterError('changed'))
        const child = execute(python, ['-I', '-B', '-X', 'utf8', worker], {
            windowsHide: true, timeout: 36_000, maxBuffer: 128 * 1024, signal, killSignal: 'SIGKILL',
            env: { SystemRoot: process.env.SystemRoot },
        }, (error, stdout) => {
            if (error) return reject(waterError(error.code === 'ENOENT' || error.code === 1 ? 'dependency' : failed))
            let reply
            try { reply = JSON.parse(stdout) } catch { return reject(waterError(failed)) }
            if (reply?.error || !reply?.result) {
                return reject(waterError(Object.hasOwn(messages, reply?.error) ? reply.error : failed))
            }
            resolve(reply.result)
        })
        child.stdin.on('error', () => child.kill())
        child.stdin.end(JSON.stringify(request))
    })
}

// Shared by the control window and server. DPAPI protects the whole grant,
// including device labels. A non-secret health record never contains readings.
export function waterStore(directory = runtime, vault) {
    const file = join(directory, 'philips-water.dpapi')
    const health = join(directory, 'philips-water.status.json')
    const lock = join(directory, 'philips-water.lock')
    vault ??= createVault(file, { philips: true })
    function version() {
        const s = statSync(file, { bigint: true, throwIfNoEntry: false })
        return s ? [s.ino, s.mtimeNs, s.size].join('-') : ''
    }
    async function load() {
        const data = await vault.load()
        if (!data) return null
        if (!validToken(data.token) || !data.revision || typeof data.enabled !== 'boolean') throw waterError('storage')
        const devices = deviceList(data.devices)
        if (data.fingerprint && !devices.some(d => d.fingerprint === data.fingerprint)) throw waterError('storage')
        return { ...data, devices }
    }
    async function record(revision, sample) {
        const tmp = health + '.' + randomUUID()
        try {
            const code = Object.hasOwn(messages, sample.code) ? sample.code : 'unavailable'
            const at = Number.isSafeInteger(sample.at) ? sample.at : Date.now()
            await writeFile(tmp, JSON.stringify({ revision, code, at }), { flag: 'wx', mode: 0o600 })
            await rename(tmp, health)
        } finally { await unlink(tmp).catch(() => {}) }
    }
    async function latest(revision) {
        try {
            const item = JSON.parse(await readFile(health, 'utf8'))
            if (item.revision === revision && Number.isSafeInteger(item.at) && Object.hasOwn(messages, item.code)) return item
        } catch { /* No check yet. */ }
    }
    // A change of login or target cannot overtake a write already in flight.
    async function exclusive(work) {
        await mkdir(directory, { recursive: true })
        const prior = await stat(lock).catch(() => null)
        if (prior && Date.now() - prior.mtimeMs > 120_000) await unlink(lock).catch(() => {})
        const handle = await open(lock, 'wx').catch(() => { throw waterError('busy') })
        try { return await work() }
        finally {
            await handle.close()
            await unlink(lock).catch(() => {})
        }
    }
    return { load, version, record, latest, exclusive, save: vault.save,
        async forget() {
            await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
            await unlink(health).catch(() => {})
        } }
}
