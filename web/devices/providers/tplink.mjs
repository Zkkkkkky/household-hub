import { fileURLToPath } from 'node:url'
import { createVault } from '../../auth/vault.mjs'
import { cameraVersion, cameraWorker, probeOutput, validCameraDevice } from './camera-worker.mjs'
import { createOnvifPtz } from './onvif-ptz.mjs'

export { cameraProcess, localAddress } from './camera-worker.mjs'
export { createOnvifPtz }

const file = fileURLToPath(new URL('../../../runtime/tplink-camera.dpapi', import.meta.url))
const adapter = fileURLToPath(new URL('../../../adapters/tplink_camera.py', import.meta.url))
const ptzAdapter = fileURLToPath(new URL('../../../adapters/tplink_ptz.py', import.meta.url))
const paths = ['/stream1&channel=1', '/stream1&channel=2']

function result(channel) {
    if (['auth', 'offline', 'timeout', 'stream'].includes(channel?.error)) return { error: channel.error }
    const { codec, width, height, frames } = channel ?? {}
    if (!['h264', 'hevc'].includes(codec) || ![width, height, frames].every(n => Number.isInteger(n) && n > 0 && n <= 8192)
        || frames < 2) throw new Error('无效的摄像头检测结果。')
    return { codec, width, height, frames }
}

export function createTplinkProvider({ storage = file, vault, launch } = {}) {
    const credentials = () => vault ?? createVault(storage, { camera: true })
    const version = () => cameraVersion(storage)

    function run({ host, username, password }, channel) {
        if (!validCameraDevice({ host, username, password }) ||
            ![undefined, 1, 2].includes(channel)) throw new Error('请检查摄像头配置。')
        const operation = channel ? { op: 'stream', paths: [paths[channel - 1]] } : { op: 'probe', paths }
        return cameraWorker(adapter, channel ? 0 : 25_000, launch, { ...operation, host, port: 554, username, password })
    }

    async function probe(config) {
        const child = run(config ?? await credentials().load())
        const text = await probeOutput(child, 4096, '摄像头检测失败。')
        const { channels, distinct } = JSON.parse(text)
        if (!Array.isArray(channels) || channels.length !== 2 || ![null, false, true].includes(distinct)) {
            throw new Error('无效的双路检测结果。')
        }
        return { channels: channels.map(result), distinct }
    }

    async function pair({ host, username, password }) {
        const config = { host, username, password }
        const report = await probe(config)
        if (report.channels.some(ch => ch.error)) return { report, saved: false }
        await credentials().save(config)
        return { report, saved: true }
    }

    return {
        version, probe, pair,
        ptz: createOnvifPtz({ version, launch, script: ptzAdapter, load: () => credentials().load() }),
        async stream(channel, expected) {
            const config = await credentials().load()
            if (!expected || version() !== expected || ![1, 2].includes(channel)) throw new Error('摄像头配置已变化。')
            return run(config, channel)
        },
    }
}
