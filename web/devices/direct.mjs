import { bindingRef } from '../auth/members.mjs'
import { requireSession, withHomeAssistant } from '../auth/sessions.mjs'
import { memberKey } from '../habit-events.mjs'
import { currentMember, deviceQueries } from '../home-assistant.mjs'
import { HomeAssistantError, readHomeAssistant } from '../network/ha-client.mjs'
import { body, send } from '../network/http.mjs'
import { createPhilipsProvider } from './providers/philips.mjs'

const day = 86_400_000
const fail = (message, status = 409) => { throw new HomeAssistantError(message, status) }
const denied = () => fail('当前登录没有这项直连权限。', 403)
const volume = value => Number.isInteger(value) && value >= 1 && value <= 9999
function checkInput(input, fields) {
    if (!input || typeof input !== 'object' || input.confirmed !== true ||
        typeof input.id !== 'string' || !Number.isSafeInteger(input.version) ||
        Object.keys(input).some(k => !['id', 'version', 'confirmed', 'sessionStamp', ...fields].includes(k))) {
        fail('请核对设备和操作后再确认。', 400)
    }
}

function trusted(session) {
    return session.site.secure && !session.site.remote && session.trusted && session.memberId &&
        session.credentialId && session.owner && session.trusted.state() !== 'reconnect' &&
        session.trusted.expiresAt > Date.now()
}

// Admin operations always need a current HA admin and a fresh matching inventory.
// An explicit local device grant is independently usable without contacting HA.
async function inventory(session, signal) {
    const [user, ...raw] = await withHomeAssistant(session, token => readHomeAssistant(token,
        [{ type: 'auth/current_user' }, ...deviceQueries], '无法核对设备目录。', { signal }))
    const member = currentMember(user)
    const owner = memberKey(member.id)
    if (!member.isAdmin || (session.owner && owner !== session.owner)) denied()
    session.owner = owner
    requireSession(session)
    return raw
}

export function createDirectService({ catalog, commands, history, recordAudit, water, lanStatus, onChange = () => {},
    provider = createPhilipsProvider(), readInventory = inventory }) {
    const active = new Set()
    let closed = false
    function check(session) {
        requireSession(session)
        if (session.site.remote || (!session.site.secure && !session.site.setup)) denied()
        if (closed) fail('服务正在停止。', 503)
    }
    function cancel(session, id) {
        for (const job of active) {
            if ((!session || job.session === session) && (!id || job.id === id)) job.abort.abort()
        }
    }
    async function run(session, id, work, deadline = session.mustEndAt) {
        check(session)
        const abort = new AbortController()
        const job = { session, id, abort }
        session.cancelDirect ??= () => cancel(session)
        const timeout = setTimeout(() => abort.abort(), Math.min(75_000, Math.min(session.mustEndAt, deadline) - Date.now()))
        active.add(job)
        try {
            const result = await work(abort.signal)
            check(session)
            if (abort.signal.aborted) fail('操作已取消，请重新核对。', 408)
            return result
        } finally {
            active.delete(job)
            clearTimeout(timeout)
        }
    }
    async function refresh(session, signal) {
        const raw = await readInventory(session, signal)
        check(session)
        if (signal.aborted) fail('核对已取消。', 408)
        // Windows uses one native provider for the entire appliance. The old
        // volume pilot must never reserve or grant a second write path.
        if (water) raw[2] = raw[2].filter(entry => entry.platform !== 'household_philips_water')
        const view = catalog.sync(raw)
        for (const id of view.changed) cancel(null, id)
        if (view.changed.length) onChange()
        if (view.ambiguous) fail('HA 注册表存在重复记录，已冻结直连。请先核对设备映射。')
        return view
    }
    function eligible(row, sample) {
        return provider.configured && row.mode === 'ha' && !row.unresolved && !catalog.occupied(row) &&
            volume(sample.value) && row.compared === sample.value &&
            row.checked <= Date.now() && Date.now() - row.checked < 600_000
    }
    function present(session, row, sample) {
        const last = catalog.lastComparison(row.id)
        return {
            id: row.id, version: row.version, mode: row.mode, configured: !sample.detached && provider.configured,
            detached: !!sample.detached, unavailable: !!sample.unavailable, entity: sample.haEntityId,
            eligible: Boolean(trusted(session)), granted: catalog.granted(row.id), last,
            canActivate: Boolean(trusted(session)) && eligible(row, sample),
            matched: row.matched, mismatched: row.mismatched,
            lastCheckedAt: last ? new Date(last.checked).toISOString() : null, unresolved: Boolean(row.unresolved),
        }
    }
    function report(session) {
        return run(session, null, async signal => {
            const { report, pilots } = await refresh(session, signal)
            const devices = report.filter(device => !water || !device.pilot).map(device => {
                const row = device.pilot && catalog.route(device.pilot)
                const pilot = row && present(session, row, pilots.get(row.id))
                const capabilities = device.capabilities.map(({ kind, entityCount }) => {
                    let source = entityCount ? 'ha' : 'none'
                    if (pilot && ['read', 'control'].includes(kind)) {
                        if (pilot.mode === 'direct') source = entityCount > 1 ? 'mixed' : 'direct'
                        if (pilot.mode === 'frozen') source = entityCount === 1 ? 'frozen' : 'partial'
                    }
                    return { kind, entityCount, source }
                })
                return { ...device, capabilities, pilot }
            })
            const appliance = water?.cached()
            if (appliance) {
                const count = appliance.entities.filter(e => e.controls?.length).length
                devices.push({ id: appliance.id, name: appliance.name, room: appliance.room, native: true,
                    capabilities: [
                        { kind: 'read', entityCount: appliance.entities.length, source: 'direct' },
                        { kind: 'control', entityCount: count, source: count ? 'direct' : 'none' },
                        { kind: 'diagnostics', entityCount: 1, source: 'direct' },
                    ] })
            }
            const readLan = lanStatus?.reader(session)
            if (readLan) {
                for (const device of await readLan({ signal })) {
                    devices.push({ id: device.id, name: device.name, room: device.room, native: true,
                        capabilities: [
                            { kind: 'read', entityCount: device.entities.length, source: 'direct' },
                            { kind: 'diagnostics', entityCount: 1, source: 'direct' },
                            ...(device.lanStatus.kind === 'ps5' && readLan.wake ?
                                [{ kind: 'wake', entityCount: 1, source: 'direct' }] : []),
                            ...(device.lanStatus.gameCenter ?
                                [{ kind: 'game_center', entityCount: 1, source: 'direct' }] : []),
                            ...(device.lanStatus.standbyEnabled ?
                                [{ kind: 'standby', entityCount: 1, source: 'direct' }] : []),
                        ] })
                }
            }
            return { devices, history: history() }
        })
    }

    function manage(session, input) {
        checkInput(input, ['action'])
        const { id, version, action } = input
        return run(session, id, async signal => {
            const view = await refresh(session, signal)
            if (!view.pilots.has(id)) denied()
            const entry = catalog.current(id, version)
            const actor = session.owner
            function change(mode, message) {
                catalog.transaction(() => catalog.change(entry, mode, actor, action))
                onChange()
                return { message }
            }
            if (action === 'revoke') {
                // A revocation must not wait behind the very request it revokes.
                for (const job of active) if (job.id === id && job.abort.signal !== signal) job.abort.abort()
                return change(entry.mode, '已撤销该预设的全部直连授权。')
            }
            return commands.serial('water:' + entry.ha_device, async () => {
                check(session)
                const row = catalog.current(id, version)
                const sample = view.pilots.get(id)
                if (action === 'freeze' && row.mode === 'direct') {
                    return change('frozen', '写入已冻结，原直连授权已撤销。')
                }
                if (action === 'activate' && trusted(session) && eligible(row, sample)) {
                    return change('direct', '预设水量已切换，请单独授权要使用的通行密钥。')
                }
                if (action === 'rollback' && row.mode === 'frozen' && !row.unresolved && !sample.unavailable) {
                    return change('ha', sample.detached ? '旧映射已解除，未向新设备转移授权。' : '已退回 HA，未补发任何指令。')
                }
                if (action === 'grant' && row.mode === 'direct' && !row.unresolved && provider.configured && volume(sample.value)) {
                    if (!trusted(session)) denied()
                    const until = Math.min(Date.now() + 7 * day, session.trusted.expiresAt)
                    catalog.transaction(() => catalog.grant(row, session.memberId, bindingRef(session.credentialId),
                        session.site.origin, until, actor))
                    return { message: '已授权本人的这条通行密钥，最长 7 天，随绑定到期。' }
                }
                if (action === 'reconcile' && row.unresolved) {
                    catalog.transaction(() => {
                        catalog.mark(row, false, actor, 'operator_checked')
                        catalog.change(row, row.mode, actor, 'reconciled')
                    })
                    onChange()
                    return { message: '已记录实机核对，未重发指令。直连需重新授权。' }
                }
                if (action === 'compare' && provider.configured && volume(sample.value)) {
                    // The adapter validates unique vendor identity again on every read/write.
                    catalog.startComparison(row)
                    let reading
                    try {
                        reading = await provider.read(row.fingerprint, { signal })
                    } catch (error) {
                        catalog.compare(row, sample, null, 'read_failed', actor)
                        throw error
                    }
                    const after = await refresh(session, signal)
                    const observed = after.pilots.get(id)
                    const outcome = sample.value !== observed?.value ? 'unstable' :
                        observed.value !== reading.volumeMl ? 'value' : !sameOptions(row, reading) ? 'options' :
                        observed.reportedAt && reading.reportedAt &&
                            Math.abs(Date.parse(observed.reportedAt) - Date.parse(reading.reportedAt)) > 60_000 ?
                            'time' : 'matched'
                    catalog.compare(row, sample, reading, outcome, actor)
                    return { message: outcome === 'matched' ? '两次 HA 读取与直连的水量、可选档位一致。' : '来源不一致或采样时间不符，请重新核对。' }
                }
                fail('当前状态不允许这项操作，请先核对来源和待确认结果。')
            }, true)
        })
    }

    function sameOptions(row, reading) {
        return Array.isArray(reading?.options) && reading.options.every(volume) &&
            JSON.stringify([...reading.options].sort((a, b) => a - b)) === row.options &&
            reading.options.includes(reading.volumeMl)
    }
    function allowed(session) {
        check(session)
        if (!trusted(session) || !provider.configured) return []
        return catalog.allowed(session.memberId, bindingRef(session.credentialId), session.site.origin)
    }
    function authorized(session, id, version) {
        const row = allowed(session).find(item => item.id === id)
        if (!row || (version !== undefined && row.version !== version)) denied()
        return row
    }
    function list(session) {
        return { devices: allowed(session).map(({ id, name, room, version, unresolved }) =>
            ({ id, name, room, version, canWrite: !unresolved })) }
    }
    async function read(session, id) {
        const row = authorized(session, id)
        return run(session, id, async signal => {
            const result = await provider.read(row.fingerprint, { signal })
            authorized(session, id, row.version)
            if (!sameOptions(row, result)) fail('设备档位已变化，请在设备目录中重新核对。')
            return { volumeMl: result.volumeMl, options: result.options, reportedAt: result.reportedAt,
                syncedAt: new Date().toISOString() }
        }, row.expires)
    }
    async function write(session, input) {
        checkInput(input, ['volumeMl', 'operationId'])
        const { id, version, volumeMl, operationId } = input
        const row = authorized(session, id, version)
        if (!volume(volumeMl) || !JSON.parse(row.options).includes(volumeMl) || !operationId) fail('请选择有效预设和操作编号。', 400)
        const scope = [session.owner, session.site.origin, bindingRef(session.credentialId)]
        const tag = `philips-volume:${id}:${version}`
        const result = await commands.submit(scope, { id, version, volumeMl }, operationId,
            () => commands.serial('water:' + row.ha_device, () => run(session, id, async signal => {
                if (authorized(session, id, version).unresolved) fail('有未核实的操作，请先核对实际状态。')
                const before = await provider.read(row.fingerprint, { signal })
                const latest = authorized(session, id, version)
                if (signal.aborted || latest.unresolved || !sameOptions(latest, before)) fail('档位或授权已变化，请重新读取。')
                if (before.volumeMl === volumeMl) return { status: 'already_set', message: '当前就是该预设，未发指令。' }
                // This marker survives a process exit at any point during the vendor call.
                catalog.transaction(() => catalog.mark(row, true, session.owner, 'started'))
                let observed
                try {
                    observed = await provider.write(row.fingerprint, volumeMl, {
                        signal, expectedOptions: JSON.parse(row.options),
                    })
                } catch {
                    // A request can have been accepted even if its transport failed.
                }
                // Keep the internal receipt uncertain if authority was withdrawn
                // during a write, even though its caller can no longer see it.
                try { authorized(session, id, version) }
                catch { fail('操作结果待核实，未自动重试。', 503) }
                const updated = !signal.aborted && sameOptions(row, observed) && observed.volumeMl === volumeMl
                const status = updated ? 'updated' : 'unconfirmed'
                catalog.transaction(() => {
                    catalog.mark(row, !updated, session.owner, status)
                    recordAudit({ source: 'direct', deviceName: row.name, room: row.room, entityId: row.ha_entity,
                        domain: 'household_philips_water', service: 'set_preset', params: { volumeMl },
                        outcomeStatus: status, observed: updated ? { observedVolumeMl: observed.volumeMl } : null })
                })
                return { status, message: updated ? `已回读预设 ${volumeMl} 毫升，未出水。` : '结果待核实，写入已暂停，未自动重试。' }
            }, row.expires), true), tag).catch(error => {
                authorized(session, id, version)
                throw error
            })
        authorized(session, id, version)
        return result
    }
    async function route(request, response, session, url) {
        check(session)
        if (request.headers['x-dashboard-session'] !== session.sessionStamp) denied()
        const admin = url.pathname === '/api/catalog'
        if (water && (request.method === 'POST' || (!admin && url.searchParams.has('id')))) denied()
        if (water && !admin && request.method === 'GET') return send(response, 200, { devices: [] })
        let result
        if (request.method === 'POST') {
            const input = await body(request, 2048)
            if (input?.sessionStamp !== session.sessionStamp) denied()
            result = await (admin ? manage(session, input) : write(session, input))
        } else if (request.method === 'GET') {
            result = admin ? await report(session) :
                url.searchParams.has('id') ? await read(session, url.searchParams.get('id')) : list(session)
        } else fail('请求方法无效。', 405)
        check(session)
        send(response, 200, result)
    }
    return { report, manage, list, read, write, route, cancel,
        close() { closed = true; cancel(); return provider.close() } }
}
