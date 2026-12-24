import { bindingRef } from '../auth/members.mjs'
import { requireSession } from '../auth/sessions.mjs'
import { body, send } from '../network/http.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { isSensitiveMemory } from '../memory-extractor.mjs'

function check(ok, message, status = 403) {
    if (!ok) throw new HomeAssistantError(message, status)
}

// The background reader may cover more devices than the account that
// scheduled the task. Keep its original safety flags for taskSnapshot, which
// excludes protected devices even when the account may see them interactively.
function taskReader(daemon, access, current, scopeTaskDevices) {
    if (!daemon || !access) return daemon
    function requireAccess() {
        check(current(), '任务的设备授权已变更。')
    }
    return {
        status: () => ({ configured: daemon.status().configured }),
        async getSnapshot(options) {
            requireAccess()
            const snapshot = await daemon.getSnapshot(options)
            requireAccess()
            const devices = snapshot.devices.filter(device =>
                !device.philipsDirect && access.allows('ha', device.id, 'visible'))
            const water = snapshot.devices.filter(device => device.philipsDirect)
            if (water.length) {
                if (scopeTaskDevices) devices.push(...scopeTaskDevices({ devices: water }, access).devices)
                else if (!access.restricted) devices.push(...water)
            }
            return { devices, updatedAt: snapshot.updatedAt, haUnavailable: snapshot.haUnavailable }
        },
        async getDiagnostics(device, options) {
            requireAccess()
            check(!device.philipsDirect && access.allows('ha', device.id, 'visible'), '当前账号无权读取此设备。')
            const result = await daemon.getDiagnostics(device, options)
            requireAccess()
            return result
        },
    }
}

export function createTaskService({ memoryStore, settings, trusted, modelConfigured, daemon, getPersona,
    runAgent, scopeTaskDevices, changed = () => {}, waitMs = 25_000 }) {
    const { tasks, accounts, appGrant, deviceAccess, trustedPhones } = memoryStore
    const waiting = new Map()
    const running = new Map()
    let closed = false
    const privateSite = site => !site.remote && (site.secure || site.setup)
    const phoneSite = site => !site.remote && site.secure && site.lan

    function authorized(grant) {
        if (closed || !grant?.owner || !grant.parent || !trusted.allowed(grant.parent)) return false
        const account = accounts.resolve({ owner: grant.parent, assistant: { owner: grant.owner, version: grant.version } })
        return account?.owner === grant.owner && account.protected === Boolean(grant.version) &&
            (!grant.app || appGrant.active(grant.parent, grant.app)) &&
            (!grant.binding || trusted.taskBindingActive(grant.parent, grant.binding))
    }

    function grantFor(session) {
        requireSession(session)
        const account = accounts.resolve(session)
        check(privateSite(session.site) && account, '请用本机或家庭 HTTPS 看板登录管家账号。')
        const grant = { parent: session.owner, owner: account.owner, version: account.protected ? session.assistant.version : 0 }
        if (session.appSession) grant.app = appGrant.binding().revision
        else if (session.trusted) grant.binding = bindingRef(session.credentialId)
        check(authorized(grant), '账号或设备授权已变更，请重新登录。')
        return grant
    }

    // A task belongs to the account. Only delivery to a particular phone
    // depends on its trust record, which survives short-session rotation.
    function authorizedSubscription(grant) {
        return authorized(grant) && (!Object.hasOwn(grant, 'phoneId') ||
            trustedPhones.hasHomePhone(grant.phoneId, grant.owner))
    }

    function bindPhone(session) {
        if (!session.phone || !phoneSite(session.site)) return
        tasks.bindPhone(session.sessionStamp, session.assistant.owner, session.site.origin, session.phone.id)
    }

    function capabilities() {
        return {
            agentEnabled: settings.agentEnabled, modelConfigured: modelConfigured(),
            webSearch: settings.webSearchEnabled, deviceRead: !!daemon?.status().configured,
            pushEnabled: settings.pushEnabled, hourlyLimit: settings.hourlyLimit,
            timeoutSeconds: settings.timeoutSeconds,
        }
    }

    function view(grant, site) {
        const owner = grant.owner
        return { ...capabilities(), phoneSite: Boolean(phoneSite(site)),
            ...tasks.pushStatus(owner, authorizedSubscription), results: tasks.inbox(owner) }
    }

    function validate(taskType, payload, grant, creating = false, title = '') {
        check(authorized(grant), '请先登录管家账号。')
        if (creating) check(tasks.count(grant.owner) < 100, '个人任务已达 100 条，请先删除不用的任务。', 429)
        if (taskType === 'agent') {
            check(settings.agentEnabled && modelConfigured(), '请先在管家配置中启用自主任务并配置对话模型。')
            check(!payload.webSearch || settings.webSearchEnabled, '网页检索未配置，请在管家配置中启用检索并填写密钥。')
        }
        check(typeof payload.message === 'string' && payload.message.trim() && payload.message.length <= 1500,
            '任务内容请填写 1 至 1500 字。', 400)
        check(typeof title === 'string' && title.length <= 120 && !isSensitiveMemory(title) && !isSensitiveMemory(payload.message),
            '请将标题限制在 120 字内并移除密码或其他敏感信息。', 400)
    }

    function notify(owner, resultId) {
        for (const item of waiting.values()) if (!owner || item.owner === owner) item.finish()
        if (owner) changed(owner, resultId)
    }

    async function execute(task) {
        const grant = tasks.grant(task.id)
        const controller = new AbortController()
        const validGrant = () => authorized(grant) && tasks.ownerOf(task.id) === grant.owner
        const revoked = { status: 'skipped', summary: '任务授权已失效，请核对账号后重新启用。', pause: true }
        if (!validGrant()) return revoked
        const owner = grant.owner
        const access = task.taskType === 'agent' ? deviceAccess?.forOwner(owner, 'home') : null
        const revision = access?.revision
        function unchanged() {
            try { return !access || deviceAccess.forOwner(owner, 'home').revision === revision }
            catch { return false }
        }
        const current = () => !controller.signal.aborted && validGrant() && unchanged()
        running.set(task.id, controller)
        let timer, watch
        let outcome
        try {
            if (task.taskType === 'reminder') {
                outcome = { status: 'ok', summary: task.payload.message }
            } else if (!settings.agentEnabled || !modelConfigured()) {
                outcome = { status: 'skipped', summary: '自主任务已停用或对话模型未配置。' }
            } else if (task.payload.webSearch && !settings.webSearchEnabled) {
                outcome = { status: 'skipped', summary: '网页检索授权已关闭，未执行本次检索任务。' }
            } else if (!tasks.reserve(owner, settings.hourlyLimit)) {
                outcome = { status: 'skipped', summary: '本小时自主任务次数已达上限，已跳过本次执行。' }
            } else {
                const stopped = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }))
                timer = setTimeout(() => controller.abort('timeout'), settings.timeoutSeconds * 1000)
                if (access) watch = setInterval(() => {
                    if (!unchanged()) controller.abort('permissions')
                }, 1000).unref()
                outcome = await Promise.race([stopped, runAgent({
                    title: task.title, goal: task.payload.message, getPersona,
                    daemon: taskReader(daemon, access, current, scopeTaskDevices),
                    settings: { ...settings, webSearchEnabled: Boolean(settings.webSearchEnabled && task.payload.webSearch) },
                    authorize: current, signal: controller.signal,
                })])
            }
        } catch {
            outcome = { status: 'error', summary: '自主任务未能完成，请核对工具授权和模型服务。' }
        } finally {
            clearTimeout(timer)
            clearInterval(watch)
            running.delete(task.id)
        }
        if (closed) return { status: 'interrupted' }
        if (controller.signal.reason === 'cancel') return { status: 'cancelled' }
        if (!validGrant()) return revoked
        if (controller.signal.reason === 'permissions' || !unchanged()) {
            return { status: 'skipped', summary: '设备授权已变化，本次任务已停止。' }
        }
        if (controller.signal.reason === 'timeout') outcome = { status: 'error', summary: '自主任务执行超时，未得到完整结果。' }
        if (!outcome?.summary) outcome = { status: 'error', summary: '本次任务没有得到有效结果。' }
        notify(owner, tasks.publish(owner, task, outcome))
        return outcome
    }

    async function feed(request, response, site) {
        check(!closed, '看板正在重启。', 503)
        check(phoneSite(site) && settings.pushEnabled, '手机通知未启用。')
        const token = /^Bearer ([\w-]{43})$/.exec(request.headers.authorization || '')?.[1]
        check(token, '手机通知凭据无效。', 401)
        const read = () => {
            check(!closed, '看板正在重启。', 503)
            const subscription = tasks.subscription(token, site.origin)
            check(subscription && authorizedSubscription(subscription.grant), '手机通知授权已失效。', 401)
            return subscription
        }
        const input = await body(request, 512)
        const { owner, after } = read()
        if (input?.action === 'revoke') {
            tasks.revoke(token)
            waiting.get(token)?.finish()
            return send(response, 200, { ok: true })
        }
        check(Number.isSafeInteger(input?.after) && input.after >= 0 && typeof input.wait === 'boolean',
            '请核对消息游标。', 400)
        const cursor = Math.max(after, input.after)
        tasks.touch(token)
        if (input.wait && !tasks.feed(owner, cursor).length && !response.destroyed) {
            check(!waiting.has(token), '已有接收连接。', 409)
            await new Promise(resolve => {
                const timer = setTimeout(finish, waitMs)
                function finish() {
                    clearTimeout(timer)
                    waiting.delete(token)
                    response.off('close', finish)
                    resolve()
                }
                waiting.set(token, { owner, finish })
                response.once('close', finish)
            })
        }
        if (response.destroyed) return
        const items = tasks.feed(owner, cursor)
        read()
        send(response, 200, { items })
    }

    async function manage(request, response, session, site) {
        const input = await body(request, 1024)
        const grant = grantFor(session)
        check(input?.sessionStamp === session.sessionStamp, '登录已切换，请刷新页面。', 409)
        if (input.action === 'check') {
            const token = /^Bearer ([\w-]{43})$/.exec(request.headers.authorization || '')?.[1]
            const sub = token && tasks.subscription(token, site.origin)
            check(phoneSite(site) && settings.pushEnabled && sub?.owner === grant.owner && authorizedSubscription(sub.grant) &&
                (!sub.grant.phoneId || sub.grant.phoneId === session.phone?.id),
                '请用当前账号重新订阅。')
            tasks.resume(token, session.sessionStamp)
            bindPhone(session)
            return send(response, 200, { ok: true })
        }
        if (input.action === 'subscribe') {
            check(phoneSite(site) && settings.pushEnabled, '请在家庭 HTTPS 入口开启手机通知。')
            const delivery = session.phone ? { ...grant, phoneId: session.phone.id } : grant
            const subscription = tasks.subscribe(delivery, site.origin, session.sessionStamp)
            notify(grant.owner)
            return send(response, 200, subscription)
        }
        if (input.action === 'revoke_all') {
            tasks.revokeAll(grant.owner)
        } else if (input.action === 'read' && Number.isSafeInteger(input.through)) {
            tasks.markRead(grant.owner, input.through)
        } else throw new HomeAssistantError('不支持此任务操作。', 400)
        notify(grant.owner)
        send(response, 200, { ok: true, tasks: view(grant, site), sessionStamp: session.sessionStamp })
    }

    const maintenance = setInterval(() => tasks.clean(Date.now()), 3_600_000)
    maintenance.unref()
    for (const task of tasks.interrupted()) {
        if (authorized(tasks.grant(task.id))) {
            tasks.publish(task.owner, task, { status: 'error', summary: '看板重启中断了上次执行。请按需点击「立即执行」。' })
        } else {
            memoryStore.updateSchedule(task.id, { enabled: false, lastStatus: 'skipped', lastError: '请重新核对任务授权。' })
        }
    }
    if (!settings.pushEnabled) tasks.revokeAllDevices()
    return {
        grantFor, authorized, privateSite, capabilities, view, validate, execute, feed, manage, bindPhone,
        cancel(id) { running.get(id)?.abort('cancel') },
        logout(stamp) {
            if (!stamp) return
            tasks.revokeSession(stamp)
            notify()
        },
        close() {
            closed = true
            clearInterval(maintenance)
            for (const controller of running.values()) controller.abort('cancel')
            notify()
        },
    }
}
