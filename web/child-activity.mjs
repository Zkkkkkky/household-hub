import { activitySettings } from './activity-settings.mjs'
import { requireSession, isCurrent } from './auth/sessions.mjs'
import { body, send } from './network/http.mjs'
import { createTplinkObserver, local, noFrame, unavailable } from './tplink-observation.mjs'

const noResult = '这次未能确认小朋友的活动，请稍后重试或检查千问看图配置。'

// No patrol database or household broadcast. A watch belongs exclusively to
// the login and camera configuration that started it, including after an SSE reconnect.
export function createChildActivity({ camera, vision, emit, accessFor, settings = activitySettings() }) {
    const { mode, minutes } = settings
    const watches = new Map()
    const observer = createTplinkObserver(camera, accessFor)
    const { authorization, valid } = observer
    let closed = false

    function cancelWatch(session) {
        const watch = watches.get(session)
        if (!watch) return
        watches.delete(session)
        clearTimeout(watch.timer)
        clearInterval(watch.guard)
        watch.abort.abort()
    }

    function status(session, current) {
        return {
            mode, minutes, configured: vision.configured, sessionStamp: session.sessionStamp,
            enabled: Boolean(current?.enabled), last: current?.last ?? null,
        }
    }

    function describe(session) {
        if (closed || !camera || mode === 'off' || !local(session) || !isCurrent(session)) return undefined
        const watch = watches.get(session)
        if (watch) authorizedWatch(session, watch)
        if (authorization(session)) return status(session, watches.get(session))
    }

    function publish(session) {
        const status = describe(session)
        if (status) emit('child_activity', status, session)
    }

    function authorizedWatch(session, watch) {
        if (watches.get(session) !== watch) return false
        if (watch.stamp === session.sessionStamp && valid(session, watch.version)) return true
        cancelWatch(session)
        if (isCurrent(session) && !closed) {
            const reset = authorization(session) ? status(session) :
                { sessionStamp: session.sessionStamp, enabled: false, last: null,
                    ...(authorization(session, 'preview') ? { tplinkVision: false } : { tplinkCamera: false }) }
            emit('child_activity', reset, session)
        }
        return false
    }

    async function tick(session, watch) {
        if (!authorizedWatch(session, watch) || !watch.enabled) return
        const started = Date.now()
        try {
            const { result, at } = await observer.observe(session, watch.version, watch.abort.signal,
                (frame, signal, check) => vision.observe('小朋友现在在做什么？', frame, signal, check), noResult)
            if (!authorizedWatch(session, watch)) return
            const changed = watch.key !== result.key || watch.failures > 0
            watch.failures = 0
            watch.key = result.key
            if (changed) {
                watch.last = { at, text: result.text, error: false }
                publish(session)
            }
        } catch (error) {
            if (!authorizedWatch(session, watch)) return
            watch.failures++
            const stop = watch.failures >= 3
            if (stop) watch.enabled = false
            if (stop || watch.failures === 1) {
                const text = error.message === noFrame ? noFrame : noResult
                watch.last = { at: new Date().toISOString(), error: true,
                    text: stop ? '连续 3 次识别失败，已停止自动提醒。' + text : text }
                publish(session)
            }
        }
        if (authorizedWatch(session, watch) && watch.enabled) {
            const delay = Math.max(1000, minutes * 60_000 - (Date.now() - started))
            watch.timer = setTimeout(() => void tick(session, watch), delay)
        }
    }

    function start(session, version) {
        const previous = watches.get(session)
        if (previous?.enabled && previous.version === version) return false
        cancelWatch(session)
        const watch = { version, stamp: session.sessionStamp, enabled: true, failures: 0, abort: new AbortController() }
        watches.set(session, watch)
        watch.guard = setInterval(() => authorizedWatch(session, watch), 3000)
        watch.timer = setTimeout(() => void tick(session, watch), 0)
        return true
    }

    async function route(request, response, session, url) {
        requireSession(session)
        const site = request.headers['sec-fetch-site']
        if (!local(session) || url.search || (site && site !== 'same-origin')) {
            return send(response, 403, { error: '当前入口不支持小朋友行为识别。' })
        }
        const current = describe(session)
        if (!current) return send(response, 403, { error: '当前入口不支持小朋友行为识别。' })
        if (request.method === 'GET') return send(response, 200, current)
        if (request.method !== 'POST') return send(response, 405, { error: '不支持这个请求。' })
        const input = await body(request, 512)
        requireSession(session)
        if (input?.sessionStamp !== session.sessionStamp || typeof input.enabled !== 'boolean' ||
            Object.keys(input).some(k => !['enabled', 'confirmed', 'sessionStamp'].includes(k))) {
            return send(response, 400, { error: '请刷新看板后重新操作。' })
        }
        if (input.enabled) {
            if (mode !== 'ask-auto' || input.confirmed !== true) {
                return send(response, 403, { error: '开启前请确认允许定期发图给千问。' })
            }
            if (!vision.configured) return send(response, 503, { error: '请先配置阿里云百炼。' })
            const version = authorization(session)
            if (!valid(session, version)) return send(response, 403, { error: unavailable })
            if (response.destroyed) return
            if (!start(session, version)) return send(response, 200, describe(session))
        } else cancelWatch(session)
        publish(session)
        send(response, 200, describe(session))
    }

    function cancel(session) {
        cancelWatch(session)
        observer.cancel(session)
    }

    function close() {
        closed = true
        for (const session of watches.keys()) cancelWatch(session)
        observer.close()
    }

    return { describe, route, cancel, close }
}
