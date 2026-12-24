import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parentPort, Worker, workerData } from 'node:worker_threads'
import { psnGrantCipher } from '../auth/vault.mjs'

const file = fileURLToPath(new URL('../../runtime/psn-direct.dpapi', import.meta.url))
const cdns = new Set(['image.api.playstation.com', 'image.playstation.com', 'images.playstation.net',
    'store.playstation.com', 'psnobj.prod.dl.playstation.net'])
export function coverAddress(raw) {
    if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\//i.test(raw) || !URL.canParse(raw)) return null
    const url = new URL(raw)
    if (!cdns.has(url.hostname) || url.username || url.password || url.port || url.search || url.hash) return null
    return url.href
}

function presence(value) {
    const info = value?.basicPresence
    const primary = info?.primaryPlatformInfo ?? info
    if (!['online', 'offline'].includes(primary?.onlineStatus)) return null
    const inactive = { gameTitle: null, coverUrl: null }
    if (primary.onlineStatus !== 'online' || primary.platform !== 'PS5' ||
        info.onlineStatus === 'offline' || !Array.isArray(info.gameTitleInfoList)) return inactive
    const game = info.gameTitleInfoList.find(entry => entry?.launchPlatform === 'PS5')
    if (typeof game?.titleName !== 'string') return inactive
    const gameTitle = game.titleName.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 128)
    return gameTitle ? { gameTitle, coverUrl: coverAddress(game.conceptIconUrl) ?? coverAddress(game.npTitleIconUrl) } : inactive
}

function trophies(value) {
    const { platinum, gold, silver, bronze } = value?.earnedTrophies ?? {}
    const counts = { platinum, gold, silver, bronze }
    return Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0) ? counts : null
}

const token = value => typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !/\s/.test(value)
async function callSdk(api, op, input) {
    if (op === 'presence') return presence(await api.getBasicPresence({ accessToken: input }, 'me'))
    if (op === 'trophies') return trophies(await api.getUserTrophyProfileSummary({ accessToken: input }, 'me'))
    let response
    if (op === 'connect') {
        const code = await api.exchangeNpssoForAccessCode(input)
        if (!token(code)) throw new Error()
        response = await api.exchangeAccessCodeForAuthTokens(code)
    } else if (op === 'refresh') {
        response = await api.exchangeRefreshTokenForAuthTokens(input)
    } else throw new Error()
    const { accessToken, refreshToken, expiresIn } = response
    if (!token(accessToken) || !token(refreshToken) || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error()
    return { accessToken, refreshToken, expiresIn }
}

// psn-api does not expose an AbortSignal. A private worker lets us stop its
// fetch on timeout without changing global fetch or logging SDK exceptions.
if (parentPort && workerData?.psnOperation) {
    try {
        const api = await import('psn-api')
        parentPort.postMessage({ result: await callSdk(api, workerData.psnOperation, workerData.input) })
    } catch { parentPort.postMessage({ failed: true }) }
}

function sdkWorker(op, input, signal) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), {
            workerData: { psnOperation: op, input }, execArgv: [], stdout: true, stderr: true,
        })
        const stop = () => { void worker.terminate() }
        signal.addEventListener('abort', stop, { once: true })
        worker.once('message', message => {
            if (message.failed) reject(new Error())
            else resolve(message.result)
            stop()
        })
        worker.once('error', () => reject(new Error()))
        worker.once('exit', () => {
            signal.removeEventListener('abort', stop)
            reject(new Error())
        })
    })
}

// Share a single wall-clock budget across decryption, refresh and both
// independent queries. Keep a completed query even if the other times out.
function deadline(ms) {
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => controller.abort(), ms)
    async function wait(action) {
        signal.throwIfAborted()
        let cancel
        const cancelled = new Promise((_, reject) => {
            cancel = () => reject(new Error())
            signal.addEventListener('abort', cancel, { once: true })
        })
        try { return await Promise.race([action(), cancelled]) }
        finally { signal.removeEventListener('abort', cancel) }
    }
    return { signal, wait, close: () => clearTimeout(timer) }
}

// Only the random binding revision is public. It is repeated inside DPAPI so
// a swapped envelope cannot silently associate a different grant with a cache.
function snapshot(storage) {
    try {
        const { revision, envelope } = JSON.parse(readFileSync(storage, 'utf8'))
        if (typeof revision === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(revision)) {
            if (envelope === undefined) return { revision }
            if (typeof envelope === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(envelope)) return { revision, envelope }
        }
        return { revision: 'damaged' }
    } catch (error) {
        return { revision: error.code === 'ENOENT' ? 'none' : 'damaged' }
    }
}

// The native editor and dashboard are separate processes. Only compare and
// commit under lock, so slow PSN calls never block revocation.
async function commit(storage, expected, next, signal) {
    const lock = storage + '.lock'
    await mkdir(dirname(storage), { recursive: true, mode: 0o700 })
    let guard
    for (let i = 0; !guard; i++) {
        signal.throwIfAborted()
        try { guard = await open(lock, 'wx', 0o600) }
        catch (error) {
            if (error.code !== 'EEXIST' || i >= 30) throw error
            await delay(15, undefined, { signal })
        }
    }
    try {
        const current = snapshot(storage)
        if (expected.revision !== current.revision || (expected.envelope && expected.envelope !== current.envelope)) throw new Error()
        signal.throwIfAborted()
        const temporary = storage + '.' + randomUUID() + '.tmp'
        try {
            await writeFile(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
            signal.throwIfAborted()
            await rename(temporary, storage)
        } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
    } finally {
        await guard.close()
        await unlink(lock)
    }
}

const empty = status => ({ status, gameTitle: null, coverUrl: null, trophies: null })
const absent = record => !record.envelope && record.revision !== 'damaged'
const fields = { status: ['op'], connect: ['op', 'revision', 'npsso'], remove: ['op', 'revision'] }
export function createPsnDirect({ storage = file, cipher = psnGrantCipher, api, now = Date.now, timeoutMs = 15_000 } = {}) {
    let access, cache, pending
    const revision = () => snapshot(storage).revision
    const call = (budget, op, input) => budget.wait(() =>
        api ? callSdk(api, op, input) : sdkWorker(op, input, budget.signal))
    async function openGrant(record, budget) {
        const grant = await budget.wait(() => cipher.open(Buffer.from(record.envelope, 'base64')))
        if (grant?.revision !== record.revision || !token(grant.refreshToken)) throw new Error()
        return grant.refreshToken
    }
    async function saveGrant(expected, version, tokens, budget) {
        const { accessToken, expiresIn, refreshToken } = tokens
        const bytes = await budget.wait(() => cipher.seal({ revision: version, refreshToken }))
        await commit(storage, expected, { revision: version, envelope: bytes.toString('base64') }, budget.signal)
        if (revision() !== version) throw new Error()
        access = { version, accessToken, expires: now() + (expiresIn - 60) * 1000 }
    }

    async function settings(request) {
        const op = request?.op
        if (typeof op !== 'string' || !Object.hasOwn(fields, op) || Object.keys(request).some(key => !fields[op].includes(key))) {
            return { error: '无效的 PSN 连接操作。' }
        }
        const record = snapshot(storage)
        const version = record.revision
        const changed = { error: 'PSN 连接已变化，请刷新状态。' }
        if (op !== 'status' && request.revision !== version) return changed
        const budget = deadline(timeoutMs)
        try {
            if (op === 'status') {
                if (absent(record)) return { connected: false, revision: version, message: '本机尚未连接 PSN。' }
                const valid = record.envelope && await openGrant(record, budget).then(() => true, () => false)
                if (revision() !== version) return changed
                return { connected: true, revision: version, message: valid ?
                    '本机已保存加密授权，读取游戏中心时会向 PSN 验证。' : '无法读取已保存的授权，请更新连接或解除。' }
            }
            const next = randomUUID()
            if (op === 'remove') {
                // Keep only a new revision. Even a slow, first-time login that
                // started before another window connected and removed a grant
                // can no longer match the original 'none' state.
                await commit(storage, { revision: version }, { revision: next }, budget.signal)
                access = cache = undefined
                return { connected: false, revision: next, message: '已删除本机 PSN 授权，游戏中心不再读取该账号。' }
            }
            if (typeof request.npsso !== 'string' || !/^[A-Za-z0-9_-]{64}$/.test(request.npsso)) {
                return { error: '请核对 64 位 PSN 授权码。' }
            }
            const tokens = await call(budget, 'connect', request.npsso)
            await saveGrant({ revision: version }, next, tokens, budget)
            cache = undefined
            return { connected: true, revision: next, message: '已加密保存 PSN 续期授权，刷新游戏中心后生效。' }
        } catch {
            if (revision() !== version) return changed
            return { error: op === 'connect' ? 'PSN 连接失败，请核对授权码、网络和 Windows 运行账户。' : '无法解除本机 PSN 授权，请稍后重试。' }
        } finally { budget.close() }
    }

    async function query(record) {
        const version = record.revision
        const budget = deadline(timeoutMs)
        try {
            if (access?.version !== version || access.expires <= now()) {
                const refresh = await openGrant(record, budget)
                if (revision() !== version) throw new Error()
                const tokens = await call(budget, 'refresh', refresh)
                await saveGrant(record, version, tokens, budget)
            }
            if (revision() !== version || access?.version !== version) throw new Error()
            const [game, counts] = await Promise.all(['presence', 'trophies'].map(op =>
                call(budget, op, access.accessToken).catch(() => null)))
            if (!game && !counts) return empty('unavailable')
            return { ...empty('ok'), ...game, trophies: counts }
        } catch { return empty('unavailable') }
        finally { budget.close() }
    }
    async function read() {
        const record = snapshot(storage)
        const version = record.revision
        if (access?.version !== version) access = undefined
        if (cache?.version !== version) cache = undefined
        if (!record.envelope) return empty(absent(record) ? 'not_configured' : 'unavailable')
        if (cache && cache.expires > now()) return structuredClone(cache.result)
        if (pending?.version !== version) {
            const promise = query(record).finally(() => { if (pending?.promise === promise) pending = undefined })
            pending = { version, promise }
        }
        const result = await pending.promise
        const latest = snapshot(storage)
        if (latest.revision !== version) return empty(absent(latest) ? 'not_configured' : 'unavailable')
        cache = { version, result, expires: now() + 30_000 }
        return structuredClone(result)
    }
    return { revision, settings, read }
}
