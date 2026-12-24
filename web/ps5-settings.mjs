import { fileURLToPath } from 'node:url'
import { readDashboardEnv } from './dashboard-env.mjs'
import { readLanSettings } from './lan-settings.mjs'
import { createPs5Wake } from './devices/ps5-wake.mjs'

// Native panel only. No dashboard endpoint can register a new console.
if (import.meta.main) {
    try {
        if (process.stdin.isTTY || process.stdout.isTTY) throw new Error()
        let data = ''
        process.stdin.setEncoding('utf8')
        for await (const chunk of process.stdin) {
            data += chunk
            if (data.length > 1024) throw new Error()
        }
        const request = JSON.parse(data)
        const file = fileURLToPath(new URL('../runtime/dashboard.env', import.meta.url))
        const enabled = ['pair', 'upgrade'].includes(request.op) && readLanSettings({ ...readDashboardEnv(file).values, ...process.env }).ps5
        const result = await createPs5Wake().settings(request, enabled)
        process.stdout.write(JSON.stringify(result))
    } catch {
        process.stdout.write(JSON.stringify({ error: '无法处理 PS5 配对，请刷新状态并核对本机运行账户。' }))
        process.exitCode = 1
    }
}
