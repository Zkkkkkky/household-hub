import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { privateIPv4 } from '../../lan-settings.mjs'

const python = fileURLToPath(new URL('../../../runtime/camera-venv/Scripts/python.exe', import.meta.url))

export function localAddress(host) {
    return typeof host === 'string' && privateIPv4(host)
}

export function validCameraDevice({ host, username, password }) {
    return localAddress(host) && typeof username === 'string' && /^[a-zA-Z0-9_.-]{1,32}$/.test(username) &&
        typeof password === 'string' && /^[^\x00-\x1f\x7f]{1,128}$/u.test(password)
}

export function cameraProcess(script, timeout, launch = spawn, canKill = () => true) {
    const child = launch(python, ['-I', '-B', '-X', 'utf8', script], {
        windowsHide: true, timeout, stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE },
    })
    child.stdin.on('error', () => { if (canKill()) child.kill() })
    return child
}

// Pairing versions are also the identity used by existing camera permissions.
// Keep the original representation across upgrades and providers.
export function cameraVersion(storage) {
    try {
        const stat = statSync(storage, { bigint: true })
        if (stat.isFile()) return [stat.ino, stat.mtimeNs, stat.size].join('-')
    } catch {}
    return null
}

export function probeOutput(child, limit, message) {
    return new Promise((resolve, reject) => {
        let output = ''
        child.once('error', reject)
        child.stdout.setEncoding('utf8').on('data', part => {
            output += part
            if (output.length > limit) child.kill()
        })
        child.once('close', status => status === 0 ? resolve(output) : reject(new Error(message)))
    })
}

export function cameraWorker(script, timeout, launch, payload) {
    const child = cameraProcess(script, timeout, launch)
    const bytes = Buffer.from(JSON.stringify(payload) + '\n')
    child.stdin.end(bytes, () => bytes.fill(0))
    return child
}
