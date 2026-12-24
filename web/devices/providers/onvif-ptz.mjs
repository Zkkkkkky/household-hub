import { cameraProcess, validCameraDevice } from './camera-worker.mjs'

const ptzActions = new Set(['status', 'left', 'right', 'up', 'down', 'stop'])
const ptzErrors = new Set(['auth', 'invalid', 'offline', 'timeout', 'unsupported', 'unconfirmed', 'unavailable'])

function ptzError(code) {
    return Object.assign(new Error('未能确认云台请求。'), { code })
}

function decodePtz(text, action, method) {
    const result = JSON.parse(text)
    if (ptzErrors.has(result?.error)) throw ptzError(result.error)
    if (action === 'status') {
        if (result?.supported === false) return { supported: false }
        if (result?.supported === true && result.method === method &&
            result.axes?.length === 2 && result.axes[0] === 'pan' && result.axes[1] === 'tilt') {
            return { supported: true, method, axes: ['pan', 'tilt'] }
        }
    } else if (result?.ok === true) return { ok: true }
    throw ptzError('unavailable')
}

// The device provider fixes the worker and resolves the matching local grant.
// No host, credentials, movement magnitudes or protocol choices come from HTTP.
export function createOnvifPtz({ version, launch, script, load, method = 'relative' }) {
    return async function ptz(action, expected, signal) {
        if (!ptzActions.has(action)) throw ptzError('invalid')
        function check() {
            if (signal?.aborted) throw ptzError('cancelled')
            if (!expected || expected !== version()) throw ptzError('changed')
        }
        check()
        let config
        try { config = await load() } catch { throw ptzError('unavailable') }
        check()
        if (!config || !validCameraDevice(config)) throw ptzError('invalid')
        const { host, username, password } = config
        return new Promise((resolve, reject) => {
            // After GO the continuous worker owns an obligatory Stop. Keep its
            // cleanup window even if discovery was slow or the client left.
            const pulse = method === 'continuous' && action !== 'status' && action !== 'stop'
            const deadline = performance.now() + 12_000
            let child, sent = false
            const canKill = () => !pulse || !sent
            try { child = cameraProcess(script, pulse ? 24_000 : 12_000, launch, canKill) }
            catch { return reject(ptzError('unavailable')) }
            let data = ''
            const cancel = () => {
                if (!sent) child.kill()
            }
            signal?.addEventListener('abort', cancel, { once: true })
            child.once('error', () => reject(ptzError(sent ? 'unconfirmed' : 'unavailable')))
            child.stdout.setEncoding('utf8').on('data', part => {
                if (data === null) return
                data += part
                if (data.length > 1024) {
                    data = null
                    if (canKill()) child.kill()
                    return
                }
                // The worker can only discover profiles/capabilities until this
                // last check. A cancelled discovery cannot queue a later move.
                if (!sent && action !== 'status' && data === 'READY\n') {
                    try { check() } catch { return child.kill() }
                    if (pulse && performance.now() >= deadline) return child.kill()
                    sent = true
                    data = ''
                    child.stdin.end('GO\n')
                }
            })
            child.once('close', status => {
                signal?.removeEventListener('abort', cancel)
                try {
                    check()
                    if (status !== 0 || data === null) throw ptzError(sent ? 'unconfirmed' : 'unavailable')
                    const result = decodePtz(data, action, method)
                    if (action !== 'status' && !sent) throw ptzError('unavailable')
                    resolve(result)
                } catch (error) {
                    if (error instanceof SyntaxError) return reject(ptzError(sent ? 'unconfirmed' : 'unavailable'))
                    reject(error)
                }
            })
            const bytes = Buffer.from(JSON.stringify({ host, username, password, action }) + '\n')
            child.stdin.write(bytes, () => bytes.fill(0))
        })
    }
}
