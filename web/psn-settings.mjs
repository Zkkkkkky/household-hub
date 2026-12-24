import { createPsnDirect } from './devices/psn-direct.mjs'

// Only the native panel provisions PSN access, over private pipes. Never
// include inputs, SDK errors or authorization responses in a diagnostic.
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
        data = ''
        const result = await createPsnDirect().settings(request)
        process.stdout.write(JSON.stringify(result))
    } catch {
        process.stdout.write(JSON.stringify({ error: '无法处理 PSN 连接，请刷新状态并核对本机运行账户。' }))
        process.exitCode = 1
    }
}
