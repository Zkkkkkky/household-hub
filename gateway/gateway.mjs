import { spawn, spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { request } from 'node:https'
import { isIPv4 } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { remoteOrigin } from '../web/network/remote-origin.mjs'
import { remoteSettings } from '../web/network/remote-settings.mjs'

const runtime = join(import.meta.dirname, '..', 'runtime')
const cwd = join(runtime, 'gateway')
const caddyfile = join(import.meta.dirname, 'Caddyfile')
const sshDir = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'OpenSSH') : '/usr/bin'
const ssh = join(sshDir, 'ssh')
const sshKeygen = join(sshDir, 'ssh-keygen')

function check(ok, message) {
    if (!ok) throw new Error(message)
}

function configFile(path, name) {
    try {
        return parseEnv(readFileSync(path, 'utf8'))
    } catch {
        throw new Error('Cannot read ' + name)
    }
}

function systemEnvironment() {
    // Do not pass dashboard, DNS or cloud credentials into unrelated programs.
    // Windows OpenSSH also requires ProgramData with -F none.
    const allowed = /^(systemroot|windir|programdata|path|localappdata|appdata|userprofile|home|tmp|temp|tmpdir)$/i
    return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)))
}

export function config(dashboard, gateway) {
    const { HOUSEHOLD_REMOTE_ORIGIN: origin, HOUSEHOLD_REMOTE_SECRET: secret } = dashboard
    const { HOUSEHOLD_RELAY_IPV4: relay, HOUSEHOLD_ECS_IPV4: legacy, HOUSEHOLD_CADDY: binary, HOUSEHOLD_TLS_MODE: mode } = gateway
    const url = remoteOrigin(origin)
    check(/^[0-9a-f]{64}$/.test(secret), 'Invalid HOUSEHOLD_REMOTE_SECRET')
    check(!gateway.HOUSEHOLD_VPS_IPV4, 'Remove HOUSEHOLD_VPS_IPV4 and configure the dedicated relay address')
    // Keep existing dedicated deployments working, but never select between two targets.
    check(relay === undefined || !legacy, 'Remove HOUSEHOLD_ECS_IPV4 when using HOUSEHOLD_RELAY_IPV4')
    const address = relay ?? legacy
    check(isIPv4(address), 'Set HOUSEHOLD_RELAY_IPV4 to the fixed server IPv4 address')
    const source = gateway.HOUSEHOLD_SSH_BIND_IPV4
    check(!source || (isIPv4(source) && source !== '0.0.0.0'), 'Invalid HOUSEHOLD_SSH_BIND_IPV4')
    check(binary && isAbsolute(binary), 'Set HOUSEHOLD_CADDY to an absolute executable path')
    check(mode === 'alidns' || mode === 'pem', 'Set HOUSEHOLD_TLS_MODE to alidns or pem')
    // TLS SNI always uses the DNS name, whereas HTTP Host and Origin must
    // preserve the public port, even though Caddy itself listens on 19443.
    const { hostname: host, host: authority } = url
    const caddyEnv = {
        ...systemEnvironment(),
        HOUSEHOLD_GATEWAY_HOST: host,
        HOUSEHOLD_GATEWAY_AUTHORITY: authority,
        HOUSEHOLD_REMOTE_SECRET: secret,
        HOUSEHOLD_TLS_MODE: mode,
        HOUSEHOLD_AUTO_HTTPS: mode === 'alidns' ? 'disable_redirects' : 'off',
    }
    if (mode === 'alidns') {
        for (const name of ['ALIYUN_ACCESS_KEY_ID', 'ALIYUN_ACCESS_KEY_SECRET']) {
            check(gateway[name]?.trim(), 'Missing DNS credential ' + name)
            caddyEnv[name] = gateway[name]
        }
    }
    return {
        host, authority,
        caddy: { binary, args: ['run', '--config', caddyfile, '--adapter', 'caddyfile'], env: caddyEnv },
        tunnel: {
            binary: ssh,
            args: [
                '-F', 'none', '-NT', '-p', '22', '-i', './tunnel_key',
                ...(source ? ['-b', source] : []),
                '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
                '-o', 'PreferredAuthentications=publickey', '-o', 'StrictHostKeyChecking=yes',
                '-o', 'UserKnownHostsFile=./known_hosts', '-o', 'GlobalKnownHostsFile=none',
                '-o', 'UpdateHostKeys=no', '-o', 'ExitOnForwardFailure=yes',
                '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
                '-R', '127.0.0.1:18443:127.0.0.1:19443', 'hub-tunnel@' + address,
            ],
            env: systemEnvironment(),
        },
    }
}

// Run as the account which will own the tunnel. Native OpenSSH handles
// Windows private-key ACLs, which fs.chmod(0600) alone cannot establish.
export function createTunnelKey(directory = cwd) {
    check(lstatSync(directory, { throwIfNoEntry: false })?.isDirectory(),
        'Prepare a private runtime/gateway directory for the service account first')
    for (const name of ['tunnel_key', 'tunnel_key.pub']) {
        check(!lstatSync(join(directory, name), { throwIfNoEntry: false }), 'Existing tunnel key file. No changes made.')
    }
    const run = args => spawnSync(sshKeygen, args, {
        cwd: directory, env: systemEnvironment(), stdio: 'ignore', timeout: 15_000, windowsHide: true,
    }).status === 0
    check(run(['-q', '-t', 'ed25519', '-N', '', '-C', 'homehub', '-f', './tunnel_key']),
        'OpenSSH could not create a new tunnel key pair. Inspect the target directory before retrying.')
    check(run(['-y', '-P', '', '-f', './tunnel_key']), 'OpenSSH rejected the new key. Check ownership and permissions.')
}

function validate({ caddy, tunnel }) {
    for (const file of ['known_hosts', 'tunnel_key']) {
        check(statSync(join(cwd, file), { throwIfNoEntry: false })?.isFile(), 'Missing runtime/gateway/' + file)
    }
    const run = (binary, args, env) => spawnSync(binary, args, {
        cwd, env, windowsHide: true, stdio: 'ignore', timeout: 15_000,
    }).status === 0
    const address = tunnel.args.at(-1).split('@')[1]
    check(run(sshKeygen, ['-F', address, '-f', './known_hosts'], tunnel.env), 'No pinned server key in known_hosts')
    check(run(sshKeygen, ['-y', '-P', '', '-f', './tunnel_key'], tunnel.env), 'Check tunnel_key format and permissions')
    check(run(ssh, ['-G', ...tunnel.args], tunnel.env), 'OpenSSH client validation failed')
    check(run(caddy.binary, ['validate', ...caddy.args.slice(1)], caddy.env), 'Check Caddy binary, TLS module and certificate files')
}

// Never send the gateway secret in the probe. Only Caddy should inject it.
// Validate the real domain and trust chain even when connecting over loopback.
export async function probe(authority, { port = 19443, ca } = {}) {
    const { hostname } = remoteOrigin('https://' + authority)
    return new Promise(resolve => {
        const req = request({
            hostname: '127.0.0.1', port, servername: hostname, ca, rejectUnauthorized: true, agent: false,
            path: '/api/session', headers: { Host: authority }, signal: AbortSignal.timeout(4000),
        }, response => {
            if (response.statusCode !== 200) return req.destroy()
            let data = ''
            response.on('data', chunk => {
                data += chunk
                if (data.length > 4096) req.destroy()
            })
            response.on('error', () => resolve(false))
            response.on('end', () => {
                try {
                    const session = JSON.parse(data)
                    resolve(session.remote === true && session.authenticated === false)
                } catch {
                    resolve(false)
                }
            })
        })
        req.on('close', () => resolve(false))
        req.on('error', () => resolve(false))
        req.end()
    })
}

function launch({ binary, args, env }) {
    const child = spawn(binary, args, { cwd, env, stdio: 'ignore', windowsHide: true })
    let exited = false
    child.once('error', () => { exited = true })
    child.once('close', () => { exited = true })
    return {
        get exited() { return exited },
        stop() { if (!exited) child.kill() },
    }
}

// A failed probe drops the tunnel. Reconnecting never changes the destination,
// credentials or host-key policy. A dead Caddy stops the supervisor entirely.
export function supervisor(settings, start = launch, log = console.log) {
    const proxy = start(settings.caddy)
    let tunnel, startedAt, retryAt = 0, backoff = 1000, stopped = false
    function disconnect() {
        tunnel?.stop()
        tunnel = null
    }
    return {
        async tick(now, healthy) {
            if (stopped) return
            check(!proxy.exited, 'Caddy stopped. Check the listener, TLS settings and retired instances.')
            if (tunnel?.exited) {
                disconnect()
                if (now - startedAt >= 60_000) backoff = 1000
                retryAt = now + backoff
                log('SSH disconnected. Retrying in ' + backoff / 1000 + ' s.')
                backoff = Math.min(60_000, backoff * 2)
            }
            if (!healthy) {
                if (tunnel) log('Remote session probe failed. Closing SSH.')
                disconnect()
                return
            }
            if (!tunnel && now >= retryAt) {
                log('Local TLS and remote session verified. Starting SSH.')
                startedAt = now
                tunnel = start(settings.tunnel)
            }
        },
        stop() {
            stopped = true
            disconnect()
            proxy.stop()
        },
    }
}

async function run(settings) {
    const edge = supervisor(settings)
    const controller = new AbortController()
    function stop() {
        controller.abort()
        edge.stop()
    }
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
    for (const signal of signals) process.on(signal, stop)
    try {
        let healthy = false, nextProbe = 0, nextWarning = 0
        while (!controller.signal.aborted) {
            if (Date.now() >= nextProbe) {
                healthy = await probe(settings.authority)
                nextProbe = Date.now() + (healthy ? 15_000 : 3000)
                if (!healthy && Date.now() >= nextWarning) {
                    console.log('Waiting for a trusted certificate and anonymous remote session. SSH disabled.')
                    nextWarning = Date.now() + 60_000
                }
            }
            await edge.tick(Date.now(), healthy)
            await sleep(1000, undefined, { signal: controller.signal }).catch(error => {
                if (!controller.signal.aborted) throw error
            })
        }
    } finally {
        edge.stop()
        for (const signal of signals) process.off(signal, stop)
    }
}

if (import.meta.main) {
    try {
        const command = process.argv[2]
        if (command === 'init-key') {
            createTunnelKey()
            console.log('Dedicated key pair created. Only runtime/gateway/tunnel_key.pub goes to the server.')
            process.exit(0)
        }
        check(['check', 'run', 'probe'].includes(command), 'Usage: node gateway/gateway.mjs init-key|check|run|probe')
        const dashboard = configFile(join(runtime, 'dashboard.env'), 'runtime/dashboard.env')
        const gateway = configFile(join(cwd, 'gateway.env'), 'runtime/gateway/gateway.env')
        const settings = config(remoteSettings({ ...dashboard, ...process.env }), { ...gateway, ...process.env })
        if (command === 'probe') {
            check(await probe(settings.authority), 'Local TLS or remote session probe failed')
            console.log('Local TLS and anonymous remote session verified.')
        } else {
            validate(settings)
            if (command === 'run') await run(settings)
            else console.log('Local Caddy and SSH settings valid. No services started.')
        }
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
