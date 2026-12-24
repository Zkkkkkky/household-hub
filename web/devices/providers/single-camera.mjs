import { unlink } from 'node:fs/promises'
import { cameraVersion, cameraWorker, localAddress, probeOutput } from './camera-worker.mjs'

// Only the Windows settings process accepts an address. The dashboard and
// the model use a fixed camera ID and cannot pick a host, port or path.
export function validCameraSource(value) {
    if (typeof value !== 'string' || value.length > 1536 || /[^!-~]|[#\\]|%(?![\da-f]{2})/i.test(value)) return false
    const match = /^rtsp:\/\/(?:([\w.~-]+:[\w.!$&'()*+,=:%~-]+)@)?([\d.]+)(?::([1-9]\d{0,4}))?(\/.*)?$/.exec(value)
    if (!match || (match[1]?.length ?? 0) > 127 || Number(match[3] || 554) > 65535 ||
        !(match[2] === '127.0.0.1' || localAddress(match[2]))) return false
    try {
        return !/[\x00-\x1f\x7f]/.test(decodeURIComponent(value)) && new URL(value).hostname === match[2]
    } catch { return false }
}

// Only the fixed device provider selects the worker, vault purpose and modes.
export function createSingleCameraProvider({ storage, credentials, launch, adapter, original = false }) {
    const version = () => cameraVersion(storage)

    function worker(op, url) {
        if (!validCameraSource(url)) throw new Error('视频源格式无效。')
        return cameraWorker(adapter, op === 'probe' ? 15_000 : 0, launch, { op, url })
    }

    async function probe(url) {
        const current = version()
        const source = url ?? (await credentials().load())?.url
        const child = worker('probe', source)
        const text = await probeOutput(child, 1024, '检测失败。')
        let result
        try { result = JSON.parse(text) }
        catch { throw new Error('检测失败。') }
        const { codec, width, height, frames } = result ?? {}
        if (version() !== current) throw new Error('配置已更换。')
        if (!['h264', 'hevc'].includes(codec) || frames !== 2 ||
            ![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)) {
            return { error: ['auth', 'offline', 'timeout'].includes(result?.error) ? result.error : 'stream' }
        }
        if (url !== undefined) await credentials().save({ url: source })
        return { codec, width, height, frames }
    }

    return {
        version, probe,
        async forget() {
            try { await unlink(storage) } catch (error) { if (error.code !== 'ENOENT') throw error }
        },
        async stream(channel, expected, mode = 'smooth') {
            if (!expected || channel !== 1 || version() !== expected) throw new Error('设备未授权。')
            if (mode !== 'smooth' && !(original && mode === 'original')) throw new Error('播放模式无效。')
            const config = await credentials().load()
            if (version() !== expected) throw new Error('授权已变化。')
            return worker(mode === 'original' ? 'original' : 'stream', config?.url)
        },
    }
}
