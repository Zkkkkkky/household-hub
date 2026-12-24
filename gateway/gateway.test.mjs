import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { config, createTunnelKey, supervisor } from './gateway.mjs'

const dashboard = { HOUSEHOLD_REMOTE_ORIGIN: 'https://hub.example.com', HOUSEHOLD_REMOTE_SECRET: 'a7'.repeat(32) }
const gateway = {
    HOUSEHOLD_RELAY_IPV4: '192.0.2.1', HOUSEHOLD_CADDY: resolve('caddy'), HOUSEHOLD_TLS_MODE: 'alidns',
    ALIYUN_ACCESS_KEY_ID: 'test-id', ALIYUN_ACCESS_KEY_SECRET: 'test-key',
}
const settings = config(dashboard, gateway)
const source = name => readFileSync(join(import.meta.dirname, name), 'utf8')

test('configuration fails closed on partial secrets, ambiguous origins or command arguments', () => {
    for (const value of ['', 'http://hub.example.com', 'https://127.0.0.1', 'https://localhost', 'https://hub.example.com:443', 'https://hub.example.com:0', 'https://hub.example.com:08443',
        'https://hub.example.com:80', 'https://hub.example.com:65536', 'https://hub.example.com:18443',
        'https://hub.example.com/other', 'https://someone@hub.example.com', 'https://hub.example.com\n}', 'https://*.example.com']) {
        assert.throws(() => config({ ...dashboard, HOUSEHOLD_REMOTE_ORIGIN: value }, gateway))
    }
    for (const value of ['', 'a'.repeat(63), 'B'.repeat(64), 'G'.repeat(64)]) {
        assert.throws(() => config({ ...dashboard, HOUSEHOLD_REMOTE_SECRET: value }, gateway))
    }
    for (const key of Object.keys(gateway)) {
        assert.throws(() => config(dashboard, { ...gateway, [key]: '' }))
    }
    assert.throws(() => config(dashboard, { ...gateway, HOUSEHOLD_RELAY_IPV4: '-o ConnectTimeout=1' }))
})

test('legacy HTTPS origins without a port still work and never fall back to the old VPN gateway', () => {
    assert.equal(settings.authority, 'hub.example.com')
    assert.equal(settings.host, settings.authority)
    assert.throws(() => config(dashboard, { ...gateway, HOUSEHOLD_VPS_IPV4: '192.0.2.2' }), /HOUSEHOLD_VPS_IPV4/)
    assert.throws(() => config(dashboard, { ...gateway, HOUSEHOLD_RELAY_IPV4: '', HOUSEHOLD_VPS_IPV4: '192.0.2.2' }))
    assert.match(source('gateway.env.example'), /^HOUSEHOLD_RELAY_IPV4=$/m)
    assert.doesNotMatch(source('gateway.env.example'), /HOUSEHOLD_VPS_IPV4/)
})

test('a legacy dedicated address works alone but cannot override a lightweight server', () => {
    const { HOUSEHOLD_RELAY_IPV4, ...base } = gateway
    const previous = { ...base, HOUSEHOLD_ECS_IPV4: '192.0.2.2' }
    assert.equal(config(dashboard, previous).tunnel.args.at(-1), 'hub-tunnel@192.0.2.2')
    for (const address of [HOUSEHOLD_RELAY_IPV4, '']) {
        assert.throws(() => config(dashboard, { ...previous, HOUSEHOLD_RELAY_IPV4: address }), /Remove HOUSEHOLD_ECS_IPV4/)
    }
    assert.equal(settings.tunnel.args.at(-1), 'hub-tunnel@192.0.2.1')
})

test('the optional SSH source address binds only the outgoing connection', () => {
    for (const value of ['0.0.0.0', 'host', '::1', '192.0.2.3 -L', '192.0.2.300']) {
        assert.throws(() => config(dashboard, { ...gateway, HOUSEHOLD_SSH_BIND_IPV4: value }), /SSH_BIND_IPV4/)
    }
    const unbound = config(dashboard, { ...gateway, HOUSEHOLD_SSH_BIND_IPV4: '' })
    assert.deepEqual(unbound.tunnel.args, settings.tunnel.args)
    const bound = config(dashboard, { ...gateway, HOUSEHOLD_SSH_BIND_IPV4: '192.0.2.3' })
    const args = [...bound.tunnel.args]
    assert.deepEqual(args.splice(args.indexOf('-b'), 2), ['-b', '192.0.2.3'])
    assert.deepEqual(args, settings.tunnel.args)
    assert.deepEqual(bound.caddy, settings.caddy)
})

test('an explicit HTTPS port remains part of the public authority and never changes the tunnel', () => {
    for (const port of [8443, 9443]) {
        const trial = config({ ...dashboard, HOUSEHOLD_REMOTE_ORIGIN: 'https://hub.example.com:' + port }, gateway)
        assert.equal(trial.host, 'hub.example.com')
        assert.equal(trial.authority, 'hub.example.com:' + port)
        assert.equal(trial.caddy.env.HOUSEHOLD_GATEWAY_HOST, trial.host)
        assert.equal(trial.caddy.env.HOUSEHOLD_GATEWAY_AUTHORITY, trial.authority)
        assert.deepEqual(trial.tunnel.args, settings.tunnel.args)
    }
})

test('only the Caddy child receives gateway / DNS credentials, never via arguments', () => {
    const { caddy, tunnel } = settings
    assert.equal(caddy.env.HOUSEHOLD_REMOTE_SECRET, dashboard.HOUSEHOLD_REMOTE_SECRET)
    assert.equal(caddy.env.ALIYUN_ACCESS_KEY_SECRET, gateway.ALIYUN_ACCESS_KEY_SECRET)
    assert.equal(caddy.env.HOUSEHOLD_AUTO_HTTPS, 'disable_redirects')
    for (const secret of [dashboard.HOUSEHOLD_REMOTE_SECRET, gateway.ALIYUN_ACCESS_KEY_SECRET]) {
        assert.ok(!JSON.stringify([caddy.args, tunnel]).includes(secret))
    }
    const pem = config(dashboard, { ...gateway, HOUSEHOLD_TLS_MODE: 'pem' })
    assert.equal(pem.caddy.env.ALIYUN_ACCESS_KEY_SECRET, undefined)
    assert.equal(pem.caddy.env.HOUSEHOLD_AUTO_HTTPS, 'off')
})

test('tunnel key setup preserves existing public or private files and never uses the operator SSH directory', t => {
    for (const name of ['tunnel_key', 'tunnel_key.pub']) {
        const dir = mkdtempSync(join(tmpdir(), 'homehub-key-'))
        t.after(() => rmSync(dir, { recursive: true, force: true }))
        const file = join(dir, name)
        writeFileSync(file, 'keep')
        assert.throws(() => createTunnelKey(dir), /Existing tunnel key/)
        assert.equal(readFileSync(file, 'utf8'), 'keep')
    }
})

test('OpenSSH parses the isolated client arguments without dialing the relay', t => {
    const { tunnel } = settings
    const child = spawnSync(tunnel.binary, ['-G', ...tunnel.args], { env: tunnel.env, encoding: 'utf8' })
    if (child.error?.code === 'ENOENT') return t.skip('OpenSSH client is not installed')
    assert.equal(child.status, 0)
    for (const line of [
        /^user hub-tunnel$/m, /^hostname 192\.0\.2\.1$/m, /^identityagent none$/m,
        /^stricthostkeychecking (true|yes)$/m, /^exitonforwardfailure (true|yes)$/m,
        /^userknownhostsfile \.\/known_hosts$/m, /^globalknownhostsfile none$/m,
        /^remoteforward \[127\.0\.0\.1\]:18443 \[127\.0\.0\.1\]:19443$/m,
    ]) assert.match(child.stdout, line)
    assert.equal(child.stdout.match(/^remoteforward /gm).length, 1)
    assert.doesNotMatch(child.stdout, /^localforward /m)
})

test('Relay handles only TCP 8443 and loopback forwarding, with no SSH session', () => {
    const stream = source('relay/homehub.stream.conf')
    assert.match(stream, /listen 8443;/)
    assert.match(source('gateway.env.example'), /HOUSEHOLD_REMOTE_ORIGIN=https:\/\/home\.example\.com:8443\b/)
    assert.match(stream, /proxy_pass 127\.0\.0\.1:18443;/)
    assert.doesNotMatch(stream, /ssl_|proxy_protocol|8123|8765|18765/)
    const sshd = source('relay/sshd_config.homehub')
    for (const key of ['AllowTcpForwarding remote', 'PermitListen 127.0.0.1:18443', 'PermitOpen none', 'GatewayPorts no',
        'MaxSessions 0', 'AuthenticationMethods publickey', 'AllowStreamLocalForwarding no', 'PermitTTY no']) {
        assert.ok(sshd.includes(key))
    }
    assert.match(source('relay/authorized_keys.example'), /^restrict,port-forwarding,permitlisten="127\.0\.0\.1:18443" ssh-ed25519 /)
})

test('Relay preflight reports only status and flags the old listener, conflicting ports or unavailable checks', t => {
    const script = readFileSync(new URL('./relay/preflight.sh', import.meta.url), 'utf8')
        .replaceAll('/usr/sbin/nginx', '/bin/sh')
        .replaceAll('/usr/lib/nginx/modules/ngx_stream_module.so', '/bin/sh')
    // Never inspect the test machine's sockets, modules or system services.
    const mock = `ss() {
        case "$3" in
            "sport = :22"|"sport = :$busy") echo private-listener-data ;;
            "sport = :443"|"sport = :8443"|"sport = :18443") [ "$busy" != unknown ] ;;
        esac
    }\n`
    for (const busy of ['none', '443', '8443', '18443', 'unknown']) {
        const check = spawnSync('sh', ['-s'], {
            input: 'busy=' + busy + '\n' + mock + script, encoding: 'utf8', timeout: 3000, windowsHide: true,
        })
        if (check.error?.code === 'ENOENT') return t.skip('POSIX sh not installed')
        assert.equal(check.status, busy === 'none' ? 0 : 1, check.stderr + check.stdout)
        assert.match(check.stdout, /^TCP 22 listening$/m)
        assert.doesNotMatch(check.stdout, /private-listener-data/)
        for (const port of ['443', '8443', '18443']) {
            const state = busy === port ? 'listening' : busy === 'unknown' ? 'unknown' : 'no-listener'
            assert.ok(check.stdout.includes('TCP ' + port + ' ' + state))
        }
    }
})

test('supervisor waits for readiness, backs off, closes SSH on health failure and stops only its children', async () => {
    const children = []
    const edge = supervisor(settings, spec => {
        const process = { spec, exited: false, stop() { this.exited = true } }
        children.push(process)
        return process
    }, () => {})
    await edge.tick(0, false)
    assert.deepEqual(children.map(child => child.spec), [settings.caddy])
    await edge.tick(1000, true)
    assert.equal(children[1].spec, settings.tunnel)
    children[1].exited = true
    await edge.tick(2000, true)
    await edge.tick(2999, true)
    assert.equal(children.length, 2)
    await edge.tick(3000, true)
    children[2].exited = true
    await edge.tick(4000, true)
    await edge.tick(5999, true)
    assert.equal(children.length, 3)
    await edge.tick(6000, true)
    await edge.tick(7000, false)
    assert.equal(children[3].exited, true)
    await edge.tick(8000, true)
    assert.equal(children.length, 5)
    children[0].exited = true
    await assert.rejects(edge.tick(9000, true), /Caddy stopped/)
    edge.stop()
    await edge.tick(10000, true)
    assert.ok(children.every(child => child.exited))
})
