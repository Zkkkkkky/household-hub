// Explicit, time-limited integration check. Never load HA, dashboard.env or the real certificate.
import { spawn } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { listenDashboard, remoteSite } from '../web/network/sites.mjs'
import { config, probe, supervisor } from './gateway.mjs'
import { ephemeralCert } from './trial-cert.mjs'

const host = 'trial.homehub.test'
const root = join(import.meta.dirname, '..', 'runtime', 'gateway')

async function main() {
    const env = parseEnv(readFileSync(join(root, 'gateway.env'), 'utf8'))
    const dashboard = {
        HOUSEHOLD_REMOTE_ORIGIN: 'https://' + host,
        HOUSEHOLD_REMOTE_SECRET: randomBytes(32).toString('hex'),
    }
    const settings = config(dashboard, { ...env, HOUSEHOLD_TLS_MODE: 'pem' })
    const site = remoteSite(dashboard, { sites: new Map() })
    const receipt = randomBytes(8).toString('hex')
    const expires = Date.now() + 90 * 60_000
    let deadline = expires
    const stop = () => { deadline = 0 }
    const log = message => console.log(new Date().toISOString(), message)
    const server = listenDashboard(site, (req, res, scope) => {
        if (!scope?.remote || req.method !== 'GET' || req.url !== '/api/session') {
            return res.writeHead(404).end()
        }
        const confirm = req.headers['x-trial'] === 'relay'
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        if (confirm) res.once('finish', () => {
            log('Trial response sent. Receipt ' + receipt)
            deadline = Math.min(deadline, Date.now() + 60_000)
        })
        res.end(JSON.stringify({ remote: true, authenticated: false, ...(confirm && { receipt }) }) + '\n')
    }, (_req, socket) => socket.destroy())
    const work = mkdtempSync(join(root, 'tls-trial-'))
    const children = new Set()
    let edge
    function launch(spec) {
        const ssh = spec === settings.tunnel
        const child = spawn(spec.binary, ssh ? ['-v', ...spec.args] : spec.args, {
            cwd: ssh ? root : work, env: spec.env, windowsHide: true,
            stdio: ['ignore', 'ignore', ssh ? 'pipe' : 'ignore'],
        })
        const state = { exited: false, stop() { if (!state.exited) child.kill() } }
        const finished = new Promise(resolve => child.once('close', () => {
            state.exited = true
            children.delete(finished)
            if (ssh) log('SSH closed.')
            resolve()
        }))
        children.add(finished)
        child.once('error', () => { log('Could not start trial process.'); stop() })
        if (ssh) {
            let partial = ''
            child.stderr.setEncoding('utf8').on('data', text => {
                const lines = (partial + text).split('\n')
                partial = lines.pop().slice(-2048)
                for (const line of lines) {
                    if (line.includes('remote forward success for: listen 127.0.0.1:18443, connect 127.0.0.1:19443')) {
                        log('SSH confirmed loopback forwarding.')
                    }
                    if (line.includes('forwarded-tcpip: listen 127.0.0.1 port 18443')) log('SSH received forwarded connection.')
                    if (/host key verification failed|permission denied|remote port forwarding failed/i.test(line)) {
                        log('SSH refused the trial. Check host identity, key and port.')
                        stop()
                    }
                }
            })
        }
        return state
    }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)
    try {
        server.listen(site.port, '127.0.0.1')
        await once(server, 'listening')
        const ca = ephemeralCert(work, host)
        const spki = new X509Certificate(ca).publicKey.export({ type: 'spki', format: 'der' })
        log('Trial TLS pin sha256//' + createHash('sha256').update(spki).digest('base64'))
        log('Latest stop ' + new Date(expires).toISOString())
        edge = supervisor(settings, launch, log)
        let nextProbe = 0, healthy = false
        while (Date.now() < deadline) {
            if (Date.now() >= nextProbe) {
                healthy = await probe(settings.authority, { ca })
                nextProbe = Date.now() + (healthy ? 10000 : 1000)
            }
            if (Date.now() >= deadline) break
            await edge.tick(Date.now(), healthy)
            await sleep(500)
        }
    } finally {
        edge?.stop()
        server.close()
        server.closeAllConnections()
        await Promise.all(children)
        for (const file of ['privkey.pem', 'fullchain.pem']) {
            try { unlinkSync(join(work, file)) } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
        rmdirSync(work)
        log('Stopped and removed the temporary certificate.')
    }
}

if (import.meta.main) await main()
