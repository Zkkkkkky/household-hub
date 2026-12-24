import { body, send } from '../network/http.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'

const actions = ['left', 'right', 'up', 'down', 'stop']
const failures = {
    offline: [503, '无法连接摄像头，请检查局域网连接。'],
    timeout: [504, '云台响应超时，请先查看画面再操作。'],
    auth: [502, '摄像头拒绝了云台认证，请检查设备凭据。'],
    unsupported: [409, '设备不支持这项云台操作。'],
    changed: [409, '摄像头配置或访问权限已变化，请刷新看板。'],
    cancelled: [409, '云台操作已取消。'],
    unconfirmed: [502, '无法确认云台是否已移动，请先查看画面。'],
    unavailable: [503, '云台暂不可用，请检查摄像头连接。'],
}

function failure(code) {
    const [status, error] = typeof code === 'string' && Object.hasOwn(failures, code) ? failures[code] : failures.unavailable
    return new HomeAssistantError(error, status)
}

// Return only dashboard fields. Never forward ONVIF endpoints, tokens or errors.
function result(action, data, method) {
    if (action !== 'status') return data?.ok === true ? { ok: true } : null
    if (data?.supported === false) return { supported: false }
    if (data?.supported !== true || data.method !== method || !Array.isArray(data.axes)) return null
    if (!data.axes.includes('pan') || !data.axes.includes('tilt')) return null
    return { supported: true, method, axes: ['pan', 'tilt'] }
}

// One motion controller per physical head, shared by the dashboard and agent.
export function createCameraPtz(provider, authorization, method = 'relative') {
    const jobs = new Set()
    let nextMove = 0
    let stopGeneration = 0

    function cancel(session) {
        for (const job of jobs) {
            if (!session || job.session === session) job.controller.abort()
        }
    }

    async function execute(session, action, options, generation = stopGeneration) {
        const { version, stamp, signal } = options ?? {}
        if ((action !== 'status' && !actions.includes(action)) || (signal != null && !(signal instanceof AbortSignal))) {
            throw new HomeAssistantError('无效的云台请求。', 400)
        }
        const current = () => version && stamp && stamp === session.sessionStamp && authorization(session) === version
        if (!current()) throw failure('changed')
        if (signal?.aborted) throw failure('cancelled')

        // Dashboard and agent share a single physical head. A stop from either
        // cancels in-flight work and invalidates pending HTTP request bodies.
        if (action === 'stop') {
            stopGeneration++
            if ([...jobs].some(job => job.action === 'stop')) {
                throw new HomeAssistantError('正在停止云台。', 429)
            }
            cancel()
        } else {
            if (generation !== stopGeneration) throw failure('cancelled')
            if (jobs.size || (action !== 'status' && Date.now() < nextMove)) {
                throw new HomeAssistantError('云台正在处理上一项操作，请稍后再试。', 429)
            }
            if (action !== 'status') nextMove = Date.now() + 300
        }

        const controller = new AbortController()
        const job = { session, action, controller }
        jobs.add(job)
        const disconnect = () => controller.abort()
        const timer = setTimeout(() => controller.abort('timeout'), Math.min(30_000, session.mustEndAt - Date.now()))
        const guard = setInterval(() => { if (!current()) controller.abort() }, 150)
        signal?.addEventListener('abort', disconnect, { once: true })
        try {
            let data, code
            try {
                data = result(action, await provider.ptz(action, version, controller.signal), method)
            } catch (error) {
                code = error?.code
            }
            if (!current()) throw failure('changed')
            if (controller.signal.aborted) throw failure(controller.signal.reason === 'timeout' ? 'timeout' : 'cancelled')
            if (!data) throw failure(code)
            return data
        } finally {
            signal?.removeEventListener('abort', disconnect)
            clearTimeout(timer)
            clearInterval(guard)
            jobs.delete(job)
        }
    }

    async function route(request, response, session) {
        const version = authorization(session)
        if (!version) return send(response, 404, { error: '摄像头尚未配置。' })
        const generation = stopGeneration
        const stamp = request.headers['x-dashboard-session']
        let action = 'status'
        if (request.method === 'POST') {
            const input = await body(request, 512)
            if (input?.sessionStamp !== session.sessionStamp || !actions.includes(input.action) ||
                Object.keys(input).length !== 2) return send(response, 400, { error: '无效的云台请求。' })
            action = input.action
        } else if (request.method !== 'GET') {
            return send(response, 405, { error: '不支持这个请求。' })
        }
        if (response.destroyed) return
        const controller = new AbortController()
        const disconnect = () => controller.abort()
        response.once('close', disconnect)
        try {
            const data = await execute(session, action, { version, stamp, signal: controller.signal }, generation)
            if (!response.destroyed) send(response, 200, data)
        } catch (error) {
            const safe = error instanceof HomeAssistantError ? error : failure('unavailable')
            if (!response.destroyed) send(response, safe.status, { error: safe.message })
        } finally {
            response.off('close', disconnect)
        }
    }

    return { route, execute, cancel, generation: () => stopGeneration }
}
