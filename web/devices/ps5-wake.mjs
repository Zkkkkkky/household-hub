import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createVault } from '../auth/vault.mjs'
import { privateIPv4 } from '../lan-settings.mjs'
import { findConsole } from './lan-probes.mjs'
import { runPlayStation, standbyKeys } from './ps5-playactor.mjs'

const file = fileURLToPath(new URL('../../runtime/ps5-wake.dpapi', import.meta.url))
const messages = {
    updated: '已收到配对主机的开机响应。',
    already: 'PS5 已经开机，无需重复唤醒。',
    busy: '正在处理或刚刚处理过主机电源请求，请稍后刷新。',
    offline: '未收到配对主机的回应，请检查待机联网设置和局域网地址。',
    unpaired: '配对已改变，请刷新设备列表后重试。',
    unconfirmed: '暂未收到开机确认，请稍后刷新状态，未重复发送。',
    unavailable: '暂时无法核对 PS5 的配对或状态。',
    permission_denied: '当前登录或入口没有唤醒权限。',
}
const standbyMessages = {
    ...messages,
    updated: '配对的 PS5 已进入待机模式。',
    already: 'PS5 已经待机，无需重复操作。',
    unconfirmed: '暂未收到待机确认，请稍后刷新状态，未重复发送。',
    permission_denied: '尚未授权此 PS5 进入待机模式，请在管家配置中启用。',
}
function revisionOf(path) {
    try {
        const stat = statSync(path, { bigint: true })
        return createHash('sha256').update([stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')).digest('hex').slice(0, 24)
    } catch (error) {
        return error.code === 'ENOENT' ? 'none' : 'unavailable'
    }
}

// Only the panel can supply a host and registration data. The dashboard sees
// an opaque version and the local target, never a PIN, account ID or wake key.
export function createPs5Wake({ storage = file, vault, find = findConsole, run = runPlayStation,
    revision = () => revisionOf(storage), remove = () => unlink(storage), now = Date.now, wait = delay } = {}) {
    const store = () => vault ?? createVault(storage, { ps5: true })
    let target, loading, busy = false, retryAt = 0

    function current() {
        return target && target.revision === revision() ? target : null
    }
    async function refresh() {
        const version = revision()
        if (target?.revision === version) return target
        target = null
        if (version === 'none' || version === 'unavailable') return null
        if (loading) return loading
        loading = Promise.resolve().then(async () => {
            const record = await store().load()
            if (!valid(record) || version !== revision()) return null
            const { host, id, remote } = record
            target = Object.freeze({ host, id, remote, standby: Boolean(standbyKeys(record.registration)), revision: version })
            return target
        }).catch(() => null).finally(() => { loading = null })
        return loading
    }
    function valid(record) {
        return record && privateIPv4(record.host) && /^[a-f0-9]{12}$/.test(record.id) &&
            typeof record.remote === 'boolean' && typeof record.credential === 'string' && /^\d{1,20}$/.test(record.credential)
    }

    async function settings(request, enabled) {
        if (vault || !['pair', 'upgrade', 'disableStandby', 'remove'].includes(request?.op)) return edit(request, enabled)
        const lock = storage + '.lock'
        const guard = await open(lock, 'wx', 0o600).catch(() => null)
        if (!guard) return { error: '当前无法独占配对文件，请关闭其他配对窗口后重试。' }
        try { return await edit(request, enabled) }
        finally {
            await guard.close()
            await unlink(lock)
        }
    }
    async function edit(request, enabled) {
        const op = request?.op
        const fields = { status: ['op'], remove: ['op', 'revision'], disableStandby: ['op', 'revision'],
            pair: ['op', 'revision', 'host', 'accountId', 'pin', 'remote', 'standby'],
            upgrade: ['op', 'revision', 'accountId', 'pin'] }
        const fail = error => ({ error })
        if (!Object.hasOwn(fields, op) || Object.keys(request).some(key => !fields[op].includes(key))) return fail('无效的配对操作。')
        const version = revision()
        if (version === 'unavailable') return fail('无法读取配对文件，请检查运行账户。')
        if (op !== 'status' && request.revision !== version) return fail('配对信息已变化，请刷新状态。')
        let previous
        if (op === 'upgrade' || op === 'disableStandby') {
            previous = version !== 'none' && await store().load().catch(() => null)
            if (!valid(previous) || revision() !== version) return fail('未能核对已有配对，请刷新状态。')
        }
        let message = ''
        if (op === 'remove') {
            if (version !== 'none') await remove()
            target = null
            message = '本机已删除配对凭据，唤醒和待机权限均已撤销。'
        } else if (op === 'disableStandby') {
            const { host, id, remote, credential } = previous
            await store().save({ host, id, remote, credential })
            target = null
            message = '已删除待机授权，保留原有唤醒设置。'
        } else if (op === 'pair' || op === 'upgrade') {
            if (!enabled) return fail('请先保存并启用 PS5 局域网发现。')
            if (op === 'pair' && version !== 'none') return fail('请先解除已有配对。')
            if (standbyKeys(previous?.registration)) return fail('主机已启用待机权限，请刷新状态。')
            const { host, remote } = previous ?? request
            const { accountId, pin } = request
            const standby = op === 'upgrade' || request.standby === true
            if ((request.standby !== undefined && typeof request.standby !== 'boolean') ||
                !privateIPv4(host) || typeof remote !== 'boolean' || typeof accountId !== 'string' ||
                !/^(?:\d{1,20}|[A-Za-z0-9+/]{11}=)$/.test(accountId) || typeof pin !== 'string' || !/^\d{8}$/.test(pin)) {
                return fail('请核对私网 IPv4、数字或 Base64 账号 ID 和 8 位关联码。')
            }
            const device = await find(host)
            if (!device || device.code !== '200') return fail('未找到已开机的 PS5，请核对主机地址并保持白灯。')
            const { id, localBindAddress } = device
            if ((previous && previous.id !== id) || revision() !== version) return fail('主机或配对信息已变化，请核对后刷新。')
            const result = await run({ op: 'pair', host, id, localBindAddress, accountId, pin,
                ...(standby && { standby: true }) }).catch(() => null)
            const record = { host, id, remote, credential: result?.credential }
            if (standby) record.registration = standbyKeys(result?.registration)
            if (!valid(record) || (standby && !record.registration)) {
                return fail('配对未完成。请确认账号与主机一致，并在“关联设备”页面重新获取配对码。')
            }
            if (revision() !== version) return fail('配对信息已变化，请刷新状态。')
            await store().save(record)
            target = null
            message = standby ? '已授权唤醒和待机，刷新看板后可使用。' : '已配对。刷新看板后，主机待机时可唤醒。'
        }
        const paired = await refresh()
        const present = revision() !== 'none'
        if (present && !paired) message = '无法验证已保存的配对，唤醒已停用。可解除后重新配对。'
        return { paired: present, verified: Boolean(paired), remote: Boolean(paired?.remote),
            standby: Boolean(paired?.standby), revision: revision(),
            message: message || (paired ? '已读取本机加密配对。' : '等待 PS5 开机后在本机完成配对。') }
    }

    // Wake and standby share a lock and cooldown. Never resend a command on
    // timeout. Only an independent DDP read can confirm the requested state.
    async function power(op, binding, check, signal) {
        const sleep = op === 'standby'
        const outcome = status => ({ status, message: (sleep ? standbyMessages : messages)[status] })
        if (!binding || current() !== binding) return outcome('unpaired')
        check(signal)
        if (sleep && !binding.standby) return outcome('permission_denied')
        if (busy || now() < retryAt) return outcome('busy')
        busy = true
        const { host, id } = binding
        let sent = false
        try {
            const [before, record] = await Promise.all([find(host), store().load()])
            check(signal)
            if (current() !== binding || !valid(record) || record.host !== host || record.id !== id ||
                record.remote !== binding.remote || (before && before.id !== id)) return outcome('unpaired')
            const registration = standbyKeys(record.registration)
            if (binding.standby !== Boolean(registration)) return outcome('unpaired')
            const requested = sleep ? '620' : '200'
            if (before?.code === requested) return outcome('already')
            if (before?.code !== (sleep ? '200' : '620')) return outcome('offline')
            retryAt = now() + 20_000
            sent = true
            const monitor = new AbortController()
            const timer = setInterval(() => {
                try {
                    check(signal)
                    if (current() !== binding) monitor.abort()
                } catch { monitor.abort() }
            }, 200)
            try {
                await run({ op, host, id, localBindAddress: before.localBindAddress,
                    ...(sleep ? { registration } : { credential: record.credential }) },
                { signal: signal ? AbortSignal.any([signal, monitor.signal]) : monitor.signal })
                    .catch(() => null)
            } finally { clearInterval(timer) }
            check(signal)
            if (current() !== binding) return outcome('unpaired')
            // A standby session can close while the console is still saving.
            // Retry discovery only, without starting a second session.
            for (const pause of sleep ? [0, 800, 1400] : [0]) {
                if (pause) await wait(pause, undefined, { signal })
                check(signal)
                if (current() !== binding) return outcome('unpaired')
                const after = await find(host)
                check(signal)
                if (current() !== binding) return outcome('unpaired')
                if (after && after.id !== id) break
                if (after?.code === requested) return outcome('updated')
            }
            return outcome('unconfirmed')
        } catch {
            check(signal)
            return outcome(sent ? 'unconfirmed' : 'unavailable')
        } finally { busy = false }
    }
    return { current, refresh, settings,
        wake: (binding, check, signal) => power('wake', binding, check, signal),
        standby: (binding, check, signal) => power('standby', binding, check, signal) }
}
