import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { config, probe } from './gateway.mjs'
import { ephemeralCert } from './trial-cert.mjs'

// Prepare the test credentials before the dashboard replaces process.env.
// The upstream's random loopback port is only known after it starts.
export function prepareTestProxy(t, binary, dashboard) {
    const { hostname, host } = new URL(dashboard.HOUSEHOLD_REMOTE_ORIGIN)
    const { caddy } = config(dashboard, {
        HOUSEHOLD_RELAY_IPV4: '192.0.2.1',
        HOUSEHOLD_CADDY: resolve(binary), HOUSEHOLD_TLS_MODE: 'pem',
    })
    assert.equal(caddy.env.HOUSEHOLD_GATEWAY_HOST, hostname)
    assert.equal(caddy.env.HOUSEHOLD_GATEWAY_AUTHORITY, host)
    const root = join(import.meta.dirname, '.test-tools')
    mkdirSync(root, { recursive: true })
    const cwd = mkdtempSync(join(root, 'proxy-'))
    let child
    t.after(async () => {
        // Windows keeps the working directory open until the process exits.
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
            const closed = once(child, 'close')
            child.kill()
            await closed
        }
        rmSync(cwd, { recursive: true, force: true })
    })
    const ca = ephemeralCert(cwd, hostname)
    return async upstreamPort => {
        const listener = createServer().listen(0, '127.0.0.1')
        await once(listener, 'listening')
        const port = listener.address().port
        await new Promise(resolve => listener.close(resolve))
        const template = readFileSync(join(import.meta.dirname, 'Caddyfile'), 'utf8')
        writeFileSync(join(cwd, 'Caddyfile'), template.replace(':19443', ':' + port).replace(':18765', ':' + upstreamPort))
        writeFileSync(join(cwd, 'tls-pem.caddy'), readFileSync(join(import.meta.dirname, 'tls-pem.caddy')))
        child = spawn(caddy.binary, ['run', '--config', 'Caddyfile', '--adapter', 'caddyfile'], {
            cwd, env: caddy.env, stdio: 'ignore', windowsHide: true,
        })
        await once(child, 'spawn')
        for (let i = 0; i < 40; i++) {
            assert.equal(child.exitCode, null, 'Caddy could not start')
            if (await probe(host, { port, ca })) return { port, ca, servername: hostname }
            await sleep(100)
        }
        assert.fail('Local TLS must reach the remote listener')
    }
}
