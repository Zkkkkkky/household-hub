import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { cameraProcess, createTplinkProvider, localAddress } from './devices/providers/tplink.mjs'

const provider = createTplinkProvider()
const script = fileURLToPath(new URL('../adapters/tplink_prompt.py', import.meta.url))

function summary(report) {
    const errors = {
        auth: '设备未接受登录，请核对设备密码',
        offline: '无法连接设备',
        stream: '无法解码视频',
        timeout: '视频超时',
    }
    const lines = report.channels.map((ch, i) => '通道 ' + (i + 1) + '  ' +
        (ch.error ? errors[ch.error] : ch.codec.toUpperCase() + '  ' + ch.width + ' × ' + ch.height))
    if (report.channels.every(ch => !ch.error)) {
        lines.push(report.distinct ? '两路画面有明显差异。' : '两路均能出图，视角是否不同还需目视确认。')
    } else lines.push('未保存本次配置。')
    return lines.join('\n')
}

async function main(arg) {
    if (arg === '--probe') {
        console.log(JSON.stringify(await provider.probe()))
        return
    }
    if (!localAddress(arg)) throw new Error()
    const prompt = cameraProcess(script, 0)
    const lines = createInterface({ input: prompt.stdout })
    const closed = new Promise((resolve, reject) => {
        prompt.once('error', reject)
        prompt.once('close', status => resolve(status))
    })
    prompt.stdin.write(JSON.stringify({ host: arg }) + '\n')
    const { value } = await lines[Symbol.asyncIterator]().next()
    if (value) {
        try {
            const { report, saved } = await provider.pair(JSON.parse(value))
            console.log(JSON.stringify({ ...report, saved }))
            prompt.stdin.end(JSON.stringify({ saved, message: summary(report) }) + '\n')
            if (!saved) process.exitCode = 1
        } catch {
            prompt.stdin.end('{"message":"请检查 IP、视频解码环境和 Windows 账户。"}\n')
            process.exitCode = 1
        }
    } else console.log('已取消。')
    if (await closed !== 0) throw new Error()
}

main(process.argv[2]).catch(() => {
    console.error('请先安装摄像头依赖，用当前 Windows 账户运行 node web/setup-tplink.mjs <局域网 IP>，已配置后可用 --probe 检测两路画面。')
    process.exitCode = 1
})
