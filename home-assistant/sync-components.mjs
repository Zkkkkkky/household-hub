import { createHash } from 'node:crypto'
import {
    lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// Only replace known complete distributions. A manifest version alone cannot rule out local edits.
const previousHashes = {
    household_ecovacs: [
        '09388e2df3323adbdba1a5b12c9444b16c57fcc910a6e86d27b2d72e552fb3c9', // 0.1.0
        '131cd006a646c15915414547f939daa176b87c674f6897f2c57f48cd5e645b7f', // 0.2.0
    ],
    household_philips_water: [
        'b26d706c9de567cce5a0172af3ae644880e86e64b9b52a84439bbd90ecdc860a', // 0.1.0
    ],
    household_camera: [
        'b991a69fd3288bb00343ac03b392bf0dc41cf6ae984b298f14634cacabce4669', // 0.1.0
        '4f7976b5a50d6f684ec119b82d628be26e686d56f5ee25656edc60e179cb8f52', // 0.2.0
    ],
}

function directory(path, create = false) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat && create) mkdirSync(path)
    else if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error(`不是普通目录，已停止同步 ${path}`)
    return path
}

function component(path) {
    const files = new Map()
    function visit(prefix) {
        for (const item of readdirSync(join(path, prefix), { withFileTypes: true })) {
            const relative = prefix + item.name
            if (item.isDirectory()) {
                if (item.name !== '__pycache__') visit(relative + '/')
            } else if (item.isFile()) {
                files.set(relative, readFileSync(join(path, relative)))
            } else {
                throw new Error(`集成包含链接或特殊文件，已停止同步 ${relative}`)
            }
        }
    }
    directory(path)
    visit('')
    const hash = createHash('sha256')
    for (const name of [...files.keys()].sort()) {
        // Preserve all bytes except CRLF, including any UTF-8 BOM.
        const content = files.get(name).toString('latin1').replaceAll('\r\n', '\n')
        hash.update(name).update('\0').update(content, 'latin1').update('\0')
    }
    return { files, hash: hash.digest('hex') }
}

export function syncComponents(root, known = previousHashes, { nativeWater = false } = {}) {
    const ha = directory(join(directory(root), 'home-assistant'))
    const sources = directory(join(ha, 'custom_components'))
    const runtime = directory(join(root, 'runtime'), true)
    const config = directory(join(runtime, 'config'), true)
    const installed = directory(join(config, 'custom_components'), true)
    let backupRoot
    const results = []
    for (const name of Object.keys(previousHashes)) {
        if (nativeWater && name === 'household_philips_water') continue
        const source = component(join(sources, name))
        if (JSON.parse(source.files.get('manifest.json'))?.domain !== name) {
            throw new Error(`集成清单不匹配 ${name}`)
        }
        const target = join(installed, name)
        const current = lstatSync(target, { throwIfNoEntry: false }) && component(target)
        if (current && (current.hash === source.hash || !known[name]?.includes(current.hash))) {
            results.push({ name, status: current.hash === source.hash ? 'current' : 'modified' })
            continue
        }

        // Build a private replacement outside HA's custom_components scan path.
        const staging = mkdtempSync(join(runtime, '.component-stage-'))
        let backup
        try {
            for (const [relative, data] of source.files) {
                const file = join(staging, relative)
                mkdirSync(dirname(file), { recursive: true })
                writeFileSync(file, data, { flag: 'wx' })
            }
            if (current) {
                backupRoot ??= mkdtempSync(join(runtime, 'component-backup-'))
                backup = join(backupRoot, name)
                renameSync(target, backup)
            }
            try {
                if (backup && component(backup).hash !== current.hash) throw new Error(`同步时集成已更改 ${name}`)
                if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`安装位置已被占用 ${name}`)
                renameSync(staging, target)
            } catch (error) {
                if (backup && !lstatSync(target, { throwIfNoEntry: false })) renameSync(backup, target)
                throw error
            }
        } finally {
            rmSync(staging, { recursive: true, force: true })
        }
        results.push({ name, status: backup ? 'upgraded' : 'installed', backup })
    }
    return results
}

if (import.meta.main) {
    try {
        const results = syncComponents(resolve(import.meta.dirname, '..'), previousHashes, { nativeWater: process.platform === 'win32' })
        for (const { name, status, backup } of results) {
            if (status === 'modified') console.warn(`${name} 有本地改动，已保留原目录，未覆盖。`)
            if (status === 'installed') console.log(`已安装 ${name}`)
            if (status === 'upgraded') console.log(`已更新 ${name}，旧版备份在 ${backup}`)
        }
        if (results.some(({ status }) => status === 'upgraded')) {
            console.log('如果 Home Assistant 正在运行，需要重启后才能加载新版集成。')
        }
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
