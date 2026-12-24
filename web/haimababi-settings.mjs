import { createHaimababiProvider, validCameraSource } from './devices/providers/haimababi.mjs'

const failures = {
    auth: '视频源拒绝了观看授权，请核对设备端设置。',
    timeout: '连接超时，请确认已开启视频源。',
    offline: '连接失败，请检查设备和视频源地址。',
    stream: '未解出两帧 H.264 或 H.265 视频，无法确认可用。',
}

export async function cameraSettings(input, provider = createHaimababiProvider()) {
    const op = input?.op
    if (!['status', 'pair', 'probe', 'forget'].includes(op) ||
        Object.keys(input).some(key => key !== 'op' && !(op === 'pair' && key === 'url'))) return { error: '请求无效。' }
    try {
        if (op === 'forget') await provider.forget()
        const configured = Boolean(provider.version())
        if (op === 'status' || op === 'forget') return { configured,
            status: configured ? '已保存视频源，在线状态需重新检测。' : '尚未配置视频源。' }
        if (op === 'pair' && !validCameraSource(input.url)) {
            return { error: '请输入使用私网 IPv4 或 127.0.0.1 的完整 rtsp:// 地址。' }
        }
        if (op === 'probe' && !configured) return { error: '请先接入视频源。' }
        const result = await provider.probe(input.url)
        if (result.error) return { error: failures[result.error] ?? failures.stream }
        return { configured: true, status: `已解出两帧 ${result.codec === 'h264' ? 'H.264' : 'H.265'} 视频，${result.width} × ${result.height}。请刷新看板核对画面。` }
    } catch {
        return { error: '操作未完成，请检查本机视频组件、连接和 Windows 账户。' }
    }
}

export async function runCameraSettings(provider) {
    try {
        if (process.stdin.isTTY || process.stdout.isTTY) throw new Error()
        let data = ''
        process.stdin.setEncoding('utf8')
        for await (const chunk of process.stdin) {
            data += chunk
            if (data.length > 4096) throw new Error()
        }
        process.stdout.write(JSON.stringify(await cameraSettings(JSON.parse(data), provider)))
    } catch {
        process.stdout.write(JSON.stringify({ error: '无法读取接入设置。' }))
    }
}

if (import.meta.main) await runCameraSettings(createHaimababiProvider())
