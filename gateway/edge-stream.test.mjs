import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const config = readFileSync(new URL('./relay/homehub.stream.conf', import.meta.url), 'utf8')
const directives = config.replace(/#[^\n]*/g, '')
const moduleLine = 'load_module /usr/lib/nginx/modules/ngx_stream_module.so;'
const pidLine = 'pid /run/homehub-nginx/nginx.pid;'
const listenLine = 'listen 443;'
const targetLine = 'proxy_pass 127.0.0.1:18443;'

function only(directive, expected) {
    const lines = directives.match(new RegExp('\\b' + directive + '\\s+[^;]+;', 'g')) ?? []
    assert.deepEqual(lines, expected)
}

test('dedicated cloud relay has one IPv4 listener on 443 and one private upstream, without HTTP or TLS termination', () => {
    only('listen', [listenLine])
    only('proxy_pass', [targetLine])
    only('load_module', [moduleLine])
    only('pid', [pidLine])
    only('daemon', ['daemon off;'])
    only('access_log', ['access_log off;'])
    only('error_log', ['error_log stderr crit;'])
    assert.doesNotMatch(directives, /\b(?:http|include|proxy_protocol|proxy_ssl|ssl\w*|udp|return)\b/)
})

test('relay bounds concurrent connections per IP and globally, with a finite idle timeout', () => {
    only('worker_processes', ['worker_processes 1;'])
    only('limit_conn_zone', [
        'limit_conn_zone $binary_remote_addr zone=homehub_source:1m;',
        'limit_conn_zone $server_port zone=homehub_total:1m;',
    ])
    only('limit_conn', ['limit_conn homehub_source 32;', 'limit_conn homehub_total 48;'])
    only('proxy_connect_timeout', ['proxy_connect_timeout 3s;'])
    only('proxy_timeout', ['proxy_timeout 5m;'])
    only('proxy_next_upstream', ['proxy_next_upstream off;'])
})

test('systemd validates and runs the standalone config under a dynamic user with only bind capability', () => {
    const unit = readFileSync(new URL('./relay/homehub-stream.service', import.meta.url), 'utf8')
    const command = '/usr/sbin/nginx -e stderr -c /etc/homehub/homehub.stream.conf'
    assert.deepEqual(unit.match(/^Exec.*$/gm), [
        'ExecStartPre=' + command.replace('nginx ', 'nginx -t '),
        'ExecStart=' + command,
    ])
    assert.deepEqual(unit.match(/^(?:AmbientCapabilities|CapabilityBoundingSet)=.*$/gm), [
        'CapabilityBoundingSet=CAP_NET_BIND_SERVICE',
        'AmbientCapabilities=CAP_NET_BIND_SERVICE',
    ])
    for (const line of ['DynamicUser=yes', 'RuntimeDirectory=homehub-nginx', 'RuntimeDirectoryMode=0700',
        'NoNewPrivileges=yes', 'KillSignal=SIGQUIT']) assert.ok(unit.split(/\r?\n/).includes(line))
    assert.doesNotMatch(unit, /^User=|nginx\.service|certbot/m)
})

const binary = process.env.HOUSEHOLD_TEST_NGINX
const host = '127.0.0.1'

test('real NGINX stream parses an isolated config and relays opaque data in both directions', {
    skip: !binary && 'Set HOUSEHOLD_TEST_NGINX to a local NGINX executable with stream support',
    timeout: 15000,
}, async t => {
    const nginx = resolve(binary)
    const cwd = mkdtempSync(join(tmpdir(), 'homehub-stream-'))
    const sockets = new Set()
    const options = { cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
    const args = ['-p', './', '-c', 'trial.conf', '-e', 'stderr']
    const pid = join(cwd, 'trial.pid')
    const backend = createServer(socket => {
        sockets.add(socket)
        socket.on('error', () => {})
        socket.write('ready\n')
        socket.pipe(socket)
    })
    let master
    t.after(async () => {
        for (const socket of sockets) socket.destroy()
        backend.close()
        if (master && master.exitCode === null && master.signalCode === null) {
            const closed = once(master, 'close')
            const stop = spawnSync(nginx, [...args, '-s', 'quit'], { ...options, timeout: 3000 })
            if (stop.status !== 0) master.kill()
            await closed
        }
        rmSync(cwd, { recursive: true, force: true })
    })
    backend.listen(0, host)
    await once(backend, 'listening')
    const reserve = createServer().listen(0, host)
    await once(reserve, 'listening')
    const port = reserve.address().port
    await new Promise(resolve => reserve.close(resolve))

    // Windows bundles stream statically. Debian loads its matching shared object.
    const version = spawnSync(nginx, ['-V'], { ...options, timeout: 3000 })
    assert.equal(version.status, 0)
    const builtIn = /--with-stream(?:\s|$)/.test(version.stderr.toString())
    const isolated = directives
        .replace(moduleLine, builtIn ? '' : moduleLine)
        .replace(pidLine, 'pid trial.pid;')
        .replace(listenLine, 'listen ' + host + ':' + port + ';')
        .replace(targetLine, 'proxy_pass ' + host + ':' + backend.address().port + ';')
    assert.deepEqual(isolated.match(/\blisten\s+[^;]+;/g), ['listen ' + host + ':' + port + ';'])
    assert.deepEqual(isolated.match(/\bproxy_pass\s+[^;]+;/g), ['proxy_pass ' + host + ':' + backend.address().port + ';'])
    assert.doesNotMatch(isolated, /\/run\/homehub-nginx/)
    writeFileSync(join(cwd, 'trial.conf'), isolated)
    const parsed = spawnSync(nginx, [...args, '-t'], { ...options, timeout: 3000 })
    assert.equal(parsed.status, 0, parsed.stderr?.toString())
    master = spawn(nginx, args, options)
    let errors = ''
    master.stderr.on('data', chunk => { errors += chunk })
    await once(master, 'spawn')
    // nginx -t can leave an empty pid file. Wait for our child to claim it.
    const claimed = () => existsSync(pid) && readFileSync(pid, 'utf8').trim() === String(master.pid)
    for (let i = 0; i < 100 && !claimed() && master.exitCode === null; i++) await sleep(25)
    assert.equal(master.exitCode, null, errors)
    assert.ok(claimed(), 'Isolated NGINX did not start. ' + errors)
    // The Windows master can publish its PID before a worker is listening.
    // Only retry connection refusals during startup. Once connected, the first
    // attempt must relay the greeting and both frames successfully.
    let client
    for (let i = 0; i < 80; i++) {
        client = createConnection({ host, port })
        try {
            await once(client, 'connect')
            break
        } catch (error) {
            client.destroy()
            if (error.code !== 'ECONNREFUSED' || master.exitCode !== null || i === 79) throw error
            await sleep(25)
        }
    }
    sockets.add(client)
    client.setTimeout(4000, () => client.destroy(new Error('stream timed out')))
    assert.equal((await once(client, 'data'))[0].toString(), 'ready\n')
    for (const frame of [Buffer.from([0, 255, 17, 33]), Buffer.from('stream\n')]) {
        client.write(frame)
        assert.deepEqual((await once(client, 'data'))[0], frame)
    }
    client.end()
    await once(client, 'close')
})
