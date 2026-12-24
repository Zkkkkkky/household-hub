import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { findConsole } from './lan-probes.mjs'
import { coverAddress } from './psn-direct.mjs'

async function fetchCover(url, request) {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { Accept: 'image/png,image/jpeg,image/webp' } })
    const limit = 4 * 1024 * 1024
    if (!response.ok || Number(response.headers.get('content-length')) > limit ||
        !/^image\/(?:jpeg|png|webp)(?:;|$)/i.test(response.headers.get('content-type'))) {
        await response.body?.cancel()
        throw new Error()
    }
    let size = 0
    const chunks = []
    for await (const bytes of response.body) {
        size += bytes.length
        if (size > limit) throw new Error()
        chunks.push(bytes)
    }
    const data = Buffer.concat(chunks)
    if (!(data[0] === 255 && data[1] === 216) && data.readUInt32BE(0) !== 0x89504e47 &&
        !(data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP')) throw new Error()
    return sharp(data, { limitInputPixels: 16_000_000 }).resize(512, 512, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 86 }).toBuffer()
}

function clean(value) {
    if (typeof value !== 'string') return null
    return value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 128) || null
}

const denied = () => new HomeAssistantError('游戏中心授权已变化，请刷新后重试。', 403)
const expired = () => new HomeAssistantError('待机确认已失效，请重新核对主机状态。', 409)

export function createGameCenter({ monitor, psn, find = findConsole, now = Date.now, request = fetch }) {
    const pending = new WeakMap()
    const covers = new WeakMap()
    let local
    function title(target) {
        if (!target) return null
        if (local?.target === target && now() - local.at < 5000) return local.result
        const result = find(target.host, { includeTitle: true }).then(device =>
            device?.id === target.id && device.code === '200' ? clean(device.title) : null).catch(() => null)
        local = { target, at: now(), result }
        return result
    }

    function forReader({ session, owner, binding, read, check, runStandby }) {
        const { sessionStamp, permissionVersion, site } = session
        const scoped = () => ({ sessionStamp, owner, permissionVersion, site, binding })
        const valid = entry => entry && entry.sessionStamp === sessionStamp && entry.owner === owner &&
            entry.permissionVersion === permissionVersion && entry.site === site && entry.binding === binding &&
            entry.expires > now()
        const standbyEnabled = Boolean(binding?.standby && runStandby)
        // A model may still be composing its response when the Windows panel
        // removes a PSN account. Recheck the same grant before delivery.
        function gameGuard() {
            const revision = psn?.revision()
            return signal => {
                check(signal)
                if (psn?.revision() !== revision) throw denied()
            }
        }
        async function center({ signal, summary = false } = {}) {
            check(signal)
            const revision = psn?.revision()
            const [items, cloud, app] = await Promise.all([
                read({ signal }),
                psn ? psn.read().catch(() => ({ status: 'unavailable' })) : { status: 'disabled' },
                title(binding),
            ])
            check(signal)
            if (psn?.revision() !== revision) throw denied()
            const power = items.find(item => item.lanStatus.kind === 'ps5').lanStatus
            const uu = items.find(item => item.lanStatus.kind === 'uu')?.lanStatus
            const gateways = items.filter(item => item.lanStatus.kind === 'gateway').map(({ name, lanStatus }) =>
                ({ name: clean(name), status: lanStatus.status, latencyMs: lanStatus.latencyMs ?? null }))
            const reported = cloud.status === 'ok' ? clean(cloud.gameTitle) : null
            const current = power.status === '已开机' ? app : null
            const picture = reported && (!current || current === reported) && coverAddress(cloud.coverUrl)
            if (!summary) {
                const last = covers.get(session)
                if (!picture) covers.delete(session)
                else if (!valid(last) || picture !== last.url || last.revision !== revision) {
                    covers.set(session, { ...scoped(), url: picture, revision, expires: now() + 60_000 })
                }
            }
            const stats = monitor.snapshot(binding)
            if (summary) {
                stats.latest = stats.history.at(-1) ?? null
                delete stats.history
            }
            return {
                power: { status: power.status, checkedAt: power.checkedAt, canWake: Boolean(power.canWake),
                    standbyEnabled, canStandby: Boolean(power.canStandby) },
                pendingStandby: Boolean(standbyEnabled && valid(pending.get(session)) && !pending.get(session).confirmationId),
                monitor: stats,
                psn: { status: cloud.status, gameTitle: current || reported, hasCover: Boolean(picture),
                    source: current ? 'console' : reported ? 'psn' : null, trophies: cloud.trophies ?? null },
                network: { uu: uu ? { status: uu.status, signalPct: uu.signalPct ?? null } : null, gateways },
            }
        }
        async function cover() {
            check()
            const entry = covers.get(session)
            if (!valid(entry) || !psn || entry.revision !== psn.revision()) throw denied()
            entry.bytes ??= fetchCover(entry.url, request).catch(() => null)
            const bytes = await entry.bytes
            check()
            if (!valid(entry) || entry !== covers.get(session) || entry.revision !== psn.revision()) throw denied()
            if (!bytes) throw new HomeAssistantError('暂时无法载入游戏封面。', 502)
            return bytes
        }
        // Agent requests never receive a capability to execute the action.
        // Only the dashboard can prepare a fresh, single-use confirmation.
        async function prepare({ signal, manual = false, operationId } = {}) {
            check(signal)
            if (!standbyEnabled) throw denied()
            const devices = await read({ force: true, signal })
            check(signal)
            if (!devices.some(d => d.lanStatus.canStandby)) {
                pending.delete(session)
                return { status: 'unavailable', message: '没有确认已配对的 PS5 正在开机，未发出待机指令。' }
            }
            const expires = now() + 60_000
            const confirmationId = manual ? randomUUID() : null
            pending.set(session, { ...scoped(), expires, confirmationId, operationId })
            return { status: 'pending_confirmation', expiresAt: new Date(expires).toISOString(),
                ...(manual && { confirmationId }),
                message: '尚未执行。请先保存游戏，60 秒内到 PS5 游戏中心点待机并确认，串流会中断。' }
        }
        async function standby(options) {
            check()
            const entry = pending.get(session)
            if (!standbyEnabled || !valid(entry) || !entry.confirmationId ||
                entry.confirmationId !== options.confirmationId || entry.operationId === options.operationId) throw expired()
            pending.delete(session)
            return runStandby(options)
        }
        return { center, cover, gameGuard, standbyEnabled, ...(standbyEnabled && {
            requestStandby: signal => prepare({ signal }),
            prepareStandby: operationId => prepare({ manual: true, operationId }), standby,
        }) }
    }
    return { forReader }
}
