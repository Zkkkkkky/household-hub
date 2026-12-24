import { isCurrent } from './auth/sessions.mjs'
import { cameraAllowed } from './devices/camera-access.mjs'
import { HomeAssistantError } from './network/ha-client.mjs'

export const unavailable = '双摄配置已变化或暂不可用，请刷新看板后再试。'
export const noFrame = '这次没能读取双摄画面，请检查摄像头的局域网连接。'
export const local = session => !session.site.remote && (session.site.secure || session.site.setup)

// Both manual checks and scheduled child observations bind a fresh collage to
// the requesting login and camera version, including during the cloud handshake.
export function createTplinkObserver(camera, accessFor, source = 'tplink') {
    const requests = new Set()
    let closed = false

    function authorization(session, capability = 'vision') {
        if (closed || !local(session) || !isCurrent(session)) return null
        const version = camera?.authorization(session, capability)
        return cameraAllowed(accessFor, session, source, version, capability) ? version : null
    }

    function valid(session, version) {
        return Boolean(version) && authorization(session) === version
    }

    async function observe(session, version, interrupted, analyze, noResult) {
        const abort = new AbortController()
        const work = { session, abort }
        const stamp = session.sessionStamp
        const current = () => stamp === session.sessionStamp && valid(session, version)
        const signal = AbortSignal.any([interrupted, abort.signal, AbortSignal.timeout(
            Math.min(55_000, Math.max(0, session.mustEndAt - Date.now())))])
        function check() {
            signal.throwIfAborted()
            if (!current()) throw new HomeAssistantError(unavailable, 403)
        }
        check()
        requests.add(work)
        const guard = setInterval(() => {
            if (!current()) abort.abort()
        }, 1000)
        let frame
        try {
            frame = await camera.capture(session, signal)
            check()
            const at = new Date().toISOString()
            const result = await analyze(frame, signal, check)
            check()
            return { result, at }
        } catch {
            if (interrupted.aborted) throw interrupted.reason
            if (!current()) throw new HomeAssistantError(unavailable, 403)
            throw new HomeAssistantError(frame ? noResult : noFrame, 502)
        } finally {
            clearInterval(guard)
            requests.delete(work)
        }
    }

    function cancel(session) {
        for (const job of requests) if (job.session === session) job.abort.abort()
    }

    function close() {
        closed = true
        for (const job of requests) job.abort.abort()
    }

    return { authorization, observe, valid, cancel, close }
}
