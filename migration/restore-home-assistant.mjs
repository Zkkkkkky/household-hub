import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const runtime = fileURLToPath(new URL('../runtime/', import.meta.url))
const destination = join(runtime, 'config')
const encrypted = fileURLToPath(new URL('home-assistant-config.tar.gz.gpg', import.meta.url))
const [keyFile] = process.argv.slice(2)

function run(command, args) {
    const result = spawnSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`${command} 执行失败。`)
}

try {
    if (!keyFile) throw new Error('用法：node migration/restore-home-assistant.mjs <独立保存的恢复密钥文件>')
    if (existsSync(destination)) throw new Error('runtime/config 已存在。请先停止 Home Assistant 并把旧配置移到备份目录。')

    mkdirSync(runtime, { recursive: true })
    const staging = mkdtempSync(join(runtime, '.ha-restore-'))
    try {
        const archive = join(staging, 'home-assistant-config.tar.gz')
        run('gpg', ['--no-options', '--batch', '--no-tty', '--pinentry-mode', 'loopback', '--no-symkey-cache',
            '--passphrase-file', keyFile, '--output', archive, '--decrypt', encrypted])
        run('tar', ['-xzf', archive, '-C', staging])

        const source = join(staging, 'config')
        const required = ['configuration.yaml', '.HA_VERSION', '.storage/core.config_entries', 'home-assistant_v2.db']
        if (required.some((path) => !existsSync(join(source, path)))) throw new Error('快照缺少 Home Assistant 配置文件。')
        if (existsSync(destination)) throw new Error('恢复期间创建了 runtime/config。请停止 Home Assistant 后重试。')
        renameSync(source, destination)
        console.log('已恢复 Home Assistant 到 runtime/config。')
    } finally {
        rmSync(staging, { recursive: true, force: true })
    }
} catch (error) {
    console.error(error.message)
    process.exitCode = 1
}
