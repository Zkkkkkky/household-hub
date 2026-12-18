import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const worker = fileURLToPath(new URL('../../../adapters/philips.py', import.meta.url))
const polling = Object.freeze({ minIntervalMs: 300_000, maxBackoffMs: 3_600_000, staleAfterMs: 600_000 })
const failures = {
    invalid: [400, '直连目标或水量参数无效。'],
    ambiguous: [409, '厂商目录存在重复标识，请先核对设备映射。'],
    missing: [409, '直连设备已不在当前厂商授权范围内。'],
    busy: [409, '饮水机或直连通道正忙。'],
    unsupported: [409, '请重新核对这个型号支持的预设水量。'],
    rejected: [409, '设备服务拒绝了水量预设。'],
    cancelled: [408, '直连请求已取消。'],
    offline: [503, '厂商报告饮水机离线。'],
    credentials: [503, '请核对飞利浦直连的独立授权文件。'],
    unavailable: [503, '飞利浦直连暂不可用，请检查配置和连接。'],
    unconfirmed: [503, '水量预设结果待核实，请先读取设备状态，勿重复发送。'],
}

function failure(code) {
    const [status, message] = failures[code]
    return Object.assign(new Error(message), { code, status })
}

const fingerprint = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)
const volume = value => Number.isInteger(value) && value >= 1 && value <= 9999
const localPath = value => typeof value === 'string' && isAbsolute(value) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(value))

// The worker is the only process receiving this token. Never pass its path
// or contents in argv, inherited environment, log messages or URL parameters.
async function readToken(file) {
    const info = await lstat(file)
    if (!info.isFile()) throw failure('credentials')
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.ino !== info.ino || stat.dev !== info.dev || stat.size > 8194 ||
            (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) throw failure('credentials')
        // Bound the read even if the file changes after stat. Keep token bytes
        // in a mutable buffer rather than creating a second immutable string.
        const token = Buffer.alloc(stat.size + 1)
        const { bytesRead } = await handle.read(token)
        let end = bytesRead
        if (token[end - 1] === 10) {
            end--
            if (token[end - 1] === 13) end--
        }
        const value = token.subarray(0, end)
        if (bytesRead !== stat.size || !value.length || end > 8192 || value.some(b => b < 33 || b > 126)) {
            token.fill(0)
            throw failure('credentials')
        }
        return value
    } finally {
        await handle.close()
    }
}

function decode(request, output) {
    const fallback = request.op === 'write' ? 'unconfirmed' : 'unavailable'
    let reply
    try { reply = JSON.parse(output) } catch { throw failure(fallback) }
    if (typeof reply?.error === 'string' && Object.hasOwn(failures, reply.error)) throw failure(reply.error)
    const result = reply?.result
    if (request.op === 'discover') {
        if (!Array.isArray(result) || result.some(row => !fingerprint(row?.fingerprint))) throw failure(fallback)
        if (new Set(result.map(row => row.fingerprint)).size !== result.length) throw failure('ambiguous')
        return result.map(({ fingerprint }) => ({ fingerprint }))
    }
    const { volumeMl, options, reportedAt } = result ?? {}
    if (!volume(volumeMl) || !Array.isArray(options) || !options.every(volume) || !options.includes(volumeMl) ||
        new Set(options).size !== options.length || (request.op === 'write' && request.volumeMl !== volumeMl) ||
        !(reportedAt === null || (typeof reportedAt === 'string' &&
            /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/.test(reportedAt) && Number.isFinite(Date.parse(reportedAt))))) {
        throw failure(fallback)
    }
    return { volumeMl, options, reportedAt }
}

export function createPhilipsProvider({ env = process.env, execute = execFile, timeoutMs = 32_000 } = {}) {
    const interpreter = env.HOUSEHOLD_PHILIPS_WATER_PYTHON
    const tokenFile = env.HOUSEHOLD_PHILIPS_WATER_TOKEN_FILE
    const configured = localPath(interpreter) && localPath(tokenFile)
    const subscriptions = new Map()
    let closed = false
    let active
    let stopWorker

    async function invoke(request, signal) {
        if (!configured || closed) throw failure('unavailable')
        if (signal?.aborted) throw failure('cancelled')
        if (active) throw failure('busy')
        const unknown = request.op === 'write' ? 'unconfirmed' : 'unavailable'
        let child
        const cancel = () => child?.kill('SIGKILL')
        stopWorker = cancel
        active = readToken(tokenFile).catch(() => { throw failure('credentials') }).then(token => {
            if (closed || signal?.aborted) {
                token.fill(0)
                throw failure('cancelled')
            }
            return new Promise((resolve, reject) => {
                try {
                    child = execute(interpreter, ['-I', '-B', '-X', 'utf8', worker], {
                        windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
                        env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
                    }, (error, stdout) => {
                        token.fill(0)
                        if (error || closed || signal?.aborted) {
                            return reject(failure(signal?.aborted && request.op !== 'write' ? 'cancelled' : unknown))
                        }
                        try { resolve(decode(request, stdout)) } catch (error) { reject(error) }
                    })
                    signal?.addEventListener('abort', cancel, { once: true })
                    child.stdin.on('error', cancel)
                    child.stdin.write(token, () => token.fill(0))
                    child.stdin.end('\n' + JSON.stringify(request))
                } catch {
                    token.fill(0)
                    cancel()
                    reject(failure(unknown))
                }
            })
        }).finally(() => {
            signal?.removeEventListener('abort', cancel)
            stopWorker = active = undefined
        })
        return active
    }

    async function read(key, { signal } = {}) {
        if (!fingerprint(key)) throw failure('invalid')
        return invoke({ op: 'read', fingerprint: key }, signal)
    }

    // Poll only while explicitly subscribed. Multiple listeners share one
    // read per target. No previous member's sample is replayed on joining.
    function subscribe(key, onReading, { signal, onError } = {}) {
        if (!configured || closed) throw failure('unavailable')
        if (!fingerprint(key) || typeof onReading !== 'function' ||
            (onError !== undefined && typeof onError !== 'function')) throw failure('invalid')
        if (signal?.aborted) return () => {}
        const channel = subscriptions.get(key) ?? {
            listeners: new Set(), abort: new AbortController(), delay: polling.minIntervalMs,
        }
        const listener = { onReading, onError, unsubscribe }
        channel.listeners.add(listener)
        signal?.addEventListener('abort', unsubscribe, { once: true })
        function unsubscribe() {
            signal?.removeEventListener('abort', unsubscribe)
            if (!channel.listeners.delete(listener) || channel.listeners.size) return
            subscriptions.delete(key)
            clearTimeout(channel.timer)
            channel.abort.abort()
        }
        async function poll() {
            const recipients = [...channel.listeners]
            let result, error
            try {
                result = await read(key, { signal: channel.abort.signal })
                channel.delay = polling.minIntervalMs
            } catch (err) {
                error = err
                channel.delay = Math.min(channel.delay * 2, polling.maxBackoffMs)
            }
            for (const item of recipients) {
                if (!channel.listeners.has(item)) continue
                try {
                    const pending = error ? item.onError?.(error) : item.onReading(structuredClone(result))
                    Promise.resolve(pending).catch(() => {})
                } catch { /* A failing consumer cannot disrupt other members. */ }
            }
            if (!channel.listeners.size) return
            channel.timer = setTimeout(poll, channel.delay)
            channel.timer.unref?.()
        }
        if (!subscriptions.has(key)) {
            subscriptions.set(key, channel)
            void poll()
        }
        return unsubscribe
    }

    return {
        configured, polling,
        discover: ({ signal } = {}) => invoke({ op: 'discover' }, signal),
        read, subscribe,
        async write(key, volumeMl, { signal, expectedOptions } = {}) {
            if (!fingerprint(key) || !volume(volumeMl)) throw failure('invalid')
            const request = { op: 'write', fingerprint: key, volumeMl }
            if (expectedOptions !== undefined) {
                if (!Array.isArray(expectedOptions) || expectedOptions.length > 9999 ||
                    !expectedOptions.every(volume) || !expectedOptions.includes(volumeMl) ||
                    new Set(expectedOptions).size !== expectedOptions.length) throw failure('unsupported')
                request.expectedOptions = [...expectedOptions].sort((a, b) => a - b)
            }
            return invoke(request, signal)
        },
        async close() {
            closed = true
            for (const channel of subscriptions.values()) {
                for (const listener of channel.listeners) listener.unsubscribe()
            }
            stopWorker?.()
            await active?.catch(() => {})
        },
    }
}
