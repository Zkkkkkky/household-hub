import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { deviceList, invokePhilips, sampleFrom, sensors, validToken, waterDescription, waterError, waterMessage, waterStore } from './devices/philips-cloud.mjs'

const available = () => existsSync(new URL('../runtime/water-venv/Scripts/python.exe', import.meta.url))
const current = (grant, revision) => (grant?.revision ?? '') === revision
const safeError = error => waterMessage(error?.code?.length && error.status ? error.code : 'storage')

function panelStore() {
    const env = new URL('../runtime/dashboard.env', import.meta.url)
    const db = (process.env.HOUSEHOLD_STATE_DB ??
        (existsSync(env) ? parseEnv(readFileSync(env, 'utf8').replace(/^\uFEFF/, '')).HOUSEHOLD_STATE_DB : ''))?.trim()
    return waterStore(db && db !== ':memory:' ? dirname(resolve(import.meta.dirname, '..', db)) : undefined)
}

export function createPhilipsSettings({ store = panelStore(), invoke = invokePhilips, ready = available } = {}) {
    async function describe(grant, message) {
        const device = grant?.devices.find(item => item.fingerprint === grant.fingerprint)
        const latest = grant && await store.latest(grant.revision)
        const state = !ready() ? 'dependency' : !grant ? 'login' : !device ? 'select' :
            !grant.enabled ? 'disabled' : latest?.code ?? 'pending'
        const parts = [device?.name, state === 'login' ? '未登录' :
            state === 'credentials' ? '授权已失效，请重新登录。' : waterMessage(state)]
        if (latest) {
            if (state !== latest.code) parts.push(waterMessage(latest.code))
            parts.push('最近检查 ' + new Date(latest.at).toLocaleString('zh-CN', { hour12: false }))
        }
        return {
            configured: Boolean(grant), enabled: Boolean(grant?.enabled),
            revision: grant?.revision ?? '', devices: grant?.devices ?? [], fingerprint: grant?.fingerprint ?? '',
            status: parts.filter(Boolean).join(' · '), message,
        }
    }
    async function change(input) {
        const { op, phone, code, revision } = input
        let grant
        try { grant = await store.load() }
        catch {
            // Without the original Windows user we cannot decrypt the grant.
            // Only an explicit, version-bound removal can clear this file.
            const version = store.version()
            if (!version) throw waterError('storage')
            const repair = 'repair-' + createHash('sha256').update(version).digest('hex')
            if (op === 'forget' && revision === repair && store.version() === version) {
                await store.forget()
                return describe(null, '已清除无法读取的本机授权，请重新登录。')
            }
            const status = '本机授权无法读取，请核对 Windows 账户。需要更换授权时，请先解除授权再登录。'
            return { configured: true, enabled: false, revision: repair, devices: [], fingerprint: '',
                status, ...(op !== 'status' && { error: status }) }
        }
        if (op === 'status') return describe(grant)
        if (!current(grant, revision)) return { ...await describe(grant), error: waterMessage('changed') }
        if (op === 'sms' || op === 'login') {
            if (typeof phone !== 'string' || !/^(?:\+?86)?1\d{10}$/.test(phone.replace(/[ -]/g, ''))) throw waterError('invalid')
            if (op === 'login' && (typeof code !== 'string' || !/^\d{6}$/.test(code))) throw waterError('invalid_code')
            if (!ready()) throw waterError('dependency')
        }
        if (op === 'sms') {
            if (!(await invoke({ op, phone }))?.sent) throw waterError('sms_rejected')
            return describe(grant, '验证码已发送，请在本窗口输入。')
        }
        if (op === 'forget') {
            await store.forget()
            return describe(null, '已移除本机授权，管家不再连接此净水器。')
        }
        let next, message
        if (op === 'login') {
            const result = await invoke({ op, phone, code })
            if (!validToken(result?.token)) throw waterError('credentials')
            const devices = deviceList(result.devices)
            // Never silently move an existing grant to a different appliance.
            const match = devices.find(d => d.fingerprint === grant?.fingerprint) ??
                (!grant?.fingerprint && devices.length === 1 ? devices[0] : null)
            const activate = grant?.activateOnSelection ?? grant?.enabled ?? true
            next = { token: result.token, devices, fingerprint: match?.fingerprint ?? '',
                enabled: Boolean(match) && activate, ...(!match && { activateOnSelection: activate }) }
            message = match ? (next.enabled ? '登录成功，直连已启用。' : '已更新授权，直连仍处于暂停状态。') :
                '登录成功，请选择本机要连接的设备。'
        } else if (!grant) {
            throw waterError('login')
        } else if (op === 'select') {
            if (!grant.devices.some(d => d.fingerprint === input.fingerprint)) throw waterError('missing')
            next = { ...grant, fingerprint: input.fingerprint, enabled: grant.activateOnSelection ?? grant.enabled }
            delete next.activateOnSelection
            message = next.enabled ? '设备已选用，直连已启用。' : '设备已选用，直连仍处于暂停状态。'
        } else if (!grant.fingerprint) {
            throw waterError('select')
        } else if (op === 'toggle' && typeof input.enabled === 'boolean') {
            next = { ...grant, enabled: input.enabled }
            message = next.enabled ? '已启用直连。' : '已暂停直连，授权保留在本机。'
        } else if (op === 'check') {
            let sample
            try {
                sample = sampleFrom(await invoke({ op: 'read', token: grant.token, fingerprint: grant.fingerprint }))
            } catch (error) {
                await store.record(revision, { code: error.status ? error.code : 'unavailable', at: Date.now() })
                return { ...await describe(grant), error: error.status ? safeError(error) : waterMessage('unavailable') }
            }
            await store.record(revision, sample)
            const values = Object.entries(sensors).flatMap(([key, [label, unit]]) => {
                const { value } = sample.readings[key]
                return value === null ? [] : [label + ' ' + value + (typeof value === 'number' ? ' ' + unit : '')]
            })
            return describe(grant, [waterDescription(sample), ...values].join(' · '))
        } else throw waterError('invalid')
        next.revision = randomUUID()
        await store.save(next)
        return describe(next, message)
    }
    return async input => {
        try {
            if (input?.op === 'status') return await change(input)
            return await store.exclusive(() => change(input))
        } catch (error) { return { error: safeError(error) } }
    }
}

if (import.meta.main) {
    try {
        let text = ''
        process.stdin.setEncoding('utf8')
        for await (const part of process.stdin) {
            text += part
            if (text.length > 4096) throw waterError('invalid')
        }
        const reply = await createPhilipsSettings()(JSON.parse(text.replace(/^\uFEFF/, '')))
        process.stdout.write(JSON.stringify(reply))
    } catch { process.stdout.write(JSON.stringify({ error: waterMessage('storage') })) }
}
