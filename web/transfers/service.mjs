import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { requireSession } from '../auth/sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { send } from '../network/http.mjs'
import { transferSettings } from './settings.mjs'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const mb = 1024 * 1024

function check(ok, status, message) {
    if (!ok) throw new HomeAssistantError(message, status)
}

function uploadName(value) {
    let name
    try { name = decodeURIComponent(value || '').trim() } catch { /* malformed header */ }
    check(name && Buffer.byteLength(name) <= 255 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/u.test(name) &&
        !name.endsWith('.') && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name),
        400, '请使用有效文件名，最多 255 字节，不含路径、控制字符或系统保留名称。')
    return name
}

export function createTransferService({ memoryStore, settings = transferSettings(), now = Date.now, changed = () => {} }) {
    const { accounts, dbPath, transfers: store } = memoryStore
    const temporary = dbPath === ':memory:'
    const directory = temporary ? join(tmpdir(), 'household-transfers-' + randomUUID()) : dbPath + '.transfers'
    const limits = {
        maxFiles: 200, maxFileBytes: settings.maxFileMB * mb, quotaBytes: settings.quotaMB * mb,
        retentionHours: settings.retentionHours,
    }
    const available = site => settings.enabled && !site.remote && (site.setup || site.secure)

    // Neither owner keys nor client-supplied names ever become path components.
    function path(id) {
        check(uuid.test(id), 404, '文件不存在。')
        return join(directory, id + '.bin')
    }

    async function checkDirectory() {
        check((await lstat(directory)).isDirectory(), 503, '中转站目录不可用。')
    }

    async function clean(id) {
        try {
            await checkDirectory()
            await unlink(path(id))
        } catch (error) {
            if (error.code !== 'ENOENT') return // e.g. a busy file, retry on the next sweep
        }
        store.cleaned(id)
    }

    async function sweep(time = now()) {
        for (const id of store.collect(time)) await clean(id)
    }
    const collect = () => sweep().catch(() => console.warn('文件中转站清理未完成，将自动重试。'))
    collect()
    const timer = setInterval(collect, 60_000).unref()

    function access(session) {
        requireSession(session)
        check(available(session.site), 403, '请使用已开启中转站的本机或家庭 HTTPS 看板。')
        const owner = accounts.resolve(session)?.owner
        check(owner, 423, '请先登录管家账号。')
        const { sessionStamp: stamp, site, permissionVersion } = session
        function verify() {
            requireSession(session)
            check(session.site === site && available(site) && session.permissionVersion === permissionVersion &&
                session.sessionStamp === stamp && accounts.resolve(session)?.owner === owner,
                409, '管家账号已变化，请刷新页面。')
        }
        return { owner, stamp, verify }
    }

    function view(owner) {
        const files = store.list(owner, now())
        return { files, ...limits, usedBytes: files.reduce((total, file) => total + file.size, 0) }
    }

    // The model receives aggregate status only. Even file names may contain
    // sensitive information or untrusted text from another device.
    function reader(session) {
        if (!session || !available(session.site) || !accounts.resolve(session)) return
        const { owner, verify } = access(session)
        return {
            verify,
            read() {
                verify()
                const stats = store.summary(owner, now())
                return { ...limits, ...stats, remainingBytes: Math.max(0, limits.quotaBytes - stats.usedBytes) }
            },
        }
    }

    async function upload(request, { owner, verify }) {
        check(request.headers['content-type'] === 'application/octet-stream' && !request.headers['content-encoding'],
            415, '请直接上传文件。')
        const name = uploadName(request.headers['x-file-name'])
        const size = Number(request.headers['content-length'])
        check(Number.isSafeInteger(size) && size >= 0, 411, '未获得文件大小，请重新选择文件。')
        check(size <= limits.maxFileBytes, 413, '文件超过单文件大小限制。')
        const id = store.reserve(owner, name, size, limits, now())
        try {
            await mkdir(directory, { recursive: true, mode: 0o700 })
            await checkDirectory()
            const handle = await open(path(id), 'wx', 0o600)
            try {
                let written = 0
                let nextCheck = 0
                for await (const chunk of request) {
                    if (now() >= nextCheck) {
                        verify()
                        nextCheck = now() + 250
                    }
                    written += chunk.length
                    check(written <= size, 413, '上传内容超过声明的大小。')
                    await handle.writeFile(chunk)
                }
                check(written === size && (await handle.stat()).size === size, 400, '上传不完整，请重试。')
            } finally {
                await handle.close()
            }
            verify()
            return store.publish(owner, id, limits.retentionHours, now())
        } catch (error) {
            store.discard(owner, id)
            await clean(id)
            if (error.code === 'ENOSPC') throw new HomeAssistantError('管家电脑磁盘空间不足。', 507)
            throw error
        }
    }

    async function download(response, { owner, verify }, id) {
        const file = store.get(owner, id, now())
        let handle
        try {
            await checkDirectory()
            const target = path(id)
            check((await lstat(target)).isFile(), 404, '文件不可用。')
            handle = await open(target, 'r')
            const info = await handle.stat()
            check(info.size === file.size && info.isFile(), 409, '文件不完整，请重新上传。')
            const validate = () => {
                verify()
                store.get(owner, id, now())
            }
            validate()
            const encoded = encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
            response.writeHead(200, {
                'Content-Type': 'application/octet-stream', 'Content-Length': file.size,
                'Content-Disposition': 'attachment; filename="download"; filename*=UTF-8\'\'' + encoded,
                'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox",
            })
            let nextCheck = now() + 250
            await pipeline(handle.createReadStream(), async function* (source) {
                for await (const chunk of source) {
                    if (now() >= nextCheck) {
                        validate()
                        nextCheck = now() + 250
                    }
                    yield chunk
                }
            }, response)
        } catch (error) {
            if (error.code === 'ENOENT') throw new HomeAssistantError('文件已丢失，请重新上传。', 404)
            throw error
        } finally {
            await handle?.close()
        }
    }

    async function route(request, response, url, session) {
        const { method, headers } = request
        const grant = access(session)
        const { stamp: sessionStamp, owner } = grant
        const item = /^\/api\/transfers\/([^/]+)(\/delete)?$/.exec(url.pathname)
        const id = item?.[1]
        check(!url.search && (!headers['sec-fetch-site'] || ['same-origin', 'none'].includes(headers['sec-fetch-site'])),
            403, '请从文件中转站操作。')
        if (item && !uuid.test(id)) throw new HomeAssistantError('文件不存在。', 404)
        if (method === 'GET' && item && !item[2]) return download(response, grant, id)
        check(headers['x-dashboard-session'] === sessionStamp, 409, '请刷新文件中转站。')
        if (url.pathname === '/api/transfers') {
            if (method === 'GET') return send(response, 200, { sessionStamp, ...view(owner) })
            if (method === 'POST') {
                const file = await upload(request, grant)
                changed(owner)
                return send(response, 201, { sessionStamp, file })
            }
        }
        if (method === 'POST' && item?.[2]) {
            check(store.discard(owner, id), 404, '文件不存在或已过期。')
            changed(owner)
            await clean(id)
            grant.verify()
            return send(response, 200, { sessionStamp, deleted: true })
        }
        throw new HomeAssistantError('这个页面不存在。', 404)
    }

    return {
        available, route, reader, sweep,
        async close() {
            clearInterval(timer)
            if (temporary) {
                await sweep(Number.MAX_SAFE_INTEGER)
                await rmdir(directory).catch(() => {})
            }
        },
    }
}
