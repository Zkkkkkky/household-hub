import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { findConsole, measureConsole, probeLanDevices } from './lan-probes.mjs'

const nic = (address, prefix = 24) => [{ address, cidr: address + '/' + prefix, internal: false }]
const interfaces = () => ({
    以太网: nic('192.168.2.140', 25),
    'vEthernet (WSL)': nic('172.18.2.2'),
    FlClash: nic('10.0.0.2'),
    Tailscale: nic('10.2.0.2'),
    'Wi-Fi': nic('203.0.113.2'),
})
const options = { interfaces, platform: 'win32', discoveryMs: 25 }
const ip = '192.168.2.129'

function discovery(packets) {
    const udp = new EventEmitter()
    const sent = []
    udp.bind = (port, address, bound) => { udp.bound = [port, address]; bound() }
    udp.setBroadcast = value => { udp.broadcast = value }
    udp.close = () => { udp.closed = true }
    udp.send = (msg, port, address, sentCallback) => {
        sent.push([msg.toString(), port, address])
        sentCallback()
        for (const [code, host = 'PS5', address = '192.168.2.156', id = ''] of packets) {
            const data = 'HTTP/1.1 ' + code + ' Ok\r\nhost-type:' + host + '\r\nhost-name:Private\r\nrunning-app-name:Secret\nhost-id:' + id + '\r\n'
            udp.emit('message', Buffer.from(data), { address })
        }
    }
    return { udp, sent, socket: () => udp }
}

test('paired PS5 only queries the registered address and requires the paired identity before offering wake', async () => {
    const consoleTarget = { host: ip, id: 'afe000000111' }
    for (const [code, address, id, status, canWake] of [
        [620, ip, consoleTarget.id.toUpperCase(), '待机中', true],
        [200, ip, consoleTarget.id, '已开机', false],
        [620, ip, 'aaaaaaaaaaaa', '无法检测', undefined],
        [620, '192.168.2.156', consoleTarget.id, '未发现', undefined],
    ]) {
        const { socket, sent, udp } = discovery([[code, 'PS5', address, id]])
        const [ps] = await probeLanDevices({ ps5: true }, { ...options, socket, consoleTarget })
        assert.equal(ps.status, status)
        assert.equal(ps.canWake, canWake)
        assert.ok(!udp.broadcast && sent.length && sent.every(([, port, target]) => target === ip && port === 9302))
        assert.doesNotMatch(JSON.stringify(ps), /afe000|192\.168|Private|Secret/i)
    }
})

test('only a matched, active console is pinged and app titles are withheld outside the game center', async t => {
    const target = { host: ip, id: 'aabbccddeeff' }
    const run = t.mock.fn(async () => ({ stdout: Buffer.from('Reply from ' + ip + ': bytes=32 time<1ms TTL=64') }))
    const settings = (code, id = target.id) => ({ ...options, run, ...discovery([[code, 'PS5', ip, id]]) })
    assert.deepEqual(await measureConsole(target, settings(200, '000000000000')), { state: 'unknown' })
    assert.deepEqual(await measureConsole(target, settings(620)), { state: 'standby' })
    assert.equal(run.mock.callCount(), 0)
    assert.deepEqual(await measureConsole(target, settings(200)), { state: 'on', latencyMs: 1, lossPct: 50 })
    assert.equal(run.mock.callCount(), 1)
    assert.equal((await findConsole(ip, settings(200))).title, undefined)
    assert.equal((await findConsole(ip, { ...settings(200), includeTitle: true })).title, 'Secret')
    assert.equal((await findConsole(ip, { ...settings(620), includeTitle: true })).title, undefined)
})

test('DDP uses only local directed SRCH, distinguishes on/standby and drops private fields', async () => {
    for (const [code, status] of [[200, '已开机'], [620, '待机中']]) {
        const { socket, udp, sent } = discovery([[code]])
        const [ps] = await probeLanDevices({ ps5: true }, { ...options, socket })
        assert.equal(ps.status, status)
        assert.equal(ps.reachable, true)
        assert.doesNotMatch(JSON.stringify(ps), /192\.|Secret|Private/)
        assert.deepEqual(udp.bound, [0, '192.168.2.140'])
        assert.equal(udp.broadcast, true)
        assert.equal(udp.closed, true)
        assert.ok(sent.length > 0)
        for (const request of sent) assert.deepEqual(request, [
            'SRCH * HTTP/1.1\ndevice-discovery-protocol-version:00030010\n', 9302, '192.168.2.255',
        ])
    }
})

test('no valid DDP response leaves power unknown, unavailable interfaces do not fall back to VPN', async () => {
    const { socket } = discovery([[200, 'PS4'], [200, 'PS5', '10.0.0.4'], [500]])
    const [ps] = await probeLanDevices({ ps5: true }, { ...options, socket })
    assert.equal(ps.reachable, null)
    assert.equal(ps.status, '未发现')
    assert.match(ps.detail, /不能断定/)
    let opened = false
    const [absent] = await probeLanDevices({ ps5: true }, {
        interfaces: () => ({ VPN: nic('10.0.0.3') }), socket() { opened = true },
    })
    assert.equal(opened, false)
    assert.equal(absent.status, '无法检测')
})

test('one broken adapter does not erase other responses or duplicate consoles on retries', async () => {
    const { socket } = discovery([[200], [620, 'PS5', '192.168.2.161']])
    let created = 0
    const [result] = await probeLanDevices({ ps5: true }, {
        ...options, interfaces: () => ({ WLAN: nic('192.168.10.3'), ...interfaces() }),
        socket() {
            if (!created++) throw new Error('disabled')
            return socket()
        },
    })
    assert.equal(result.status, '发现多台')
    assert.match(result.detail, /1 台开机，1 台待机/)
})

test('SSID comparison is literal, retains strongest matching signal and never sends name to netsh', async () => {
    const uuSsid = 'UU-[a]:x'
    const listing = [
        'SSID 1 : UU-[a]:x', ' Signal : 52%', ' Channel Utilization: 1 (99 %)',
        '  信号 : 63%', 'SSID 2 : UU-[a]:x-guest', '  Signal : 94%', 'SSID 3 : uu-[a]:x', ' Signal : 100%',
    ]
    const run = async (exe, args, opts) => {
        assert.match(exe, /netsh.exe$/)
        assert.deepEqual(args, ['wlan', 'show', 'networks', 'mode=bssid'])
        assert.ok(opts.timeout > 0 && !opts.shell)
        return { stdout: Buffer.from(listing.join('\r\n')) }
    }
    const [uu] = await probeLanDevices({ uuSsid }, { ...options, run })
    assert.equal(uu.signalPct, 63)
    assert.match(uu.detail, /无法确认加速/)
    assert.ok(!JSON.stringify(uu).includes(uuSsid))
    const [other] = await probeLanDevices({ uuSsid: 'UU' }, { ...options, run })
    assert.equal(other.status, '未见热点')
    assert.equal(other.reachable, null)
    assert.equal(other.signalPct, undefined)
})

test('netsh handles GBK names, permissions failures and unsupported hosts without reporting missing hardware', async () => {
    const stdout = Buffer.concat([Buffer.from('SSID 1 : '), Buffer.from('b2e2cad40d0ad0c5bac5', 'hex'), Buffer.from(' : 77%')])
    const config = { uuSsid: '测试' }
    const [uu] = await probeLanDevices(config, { ...options, run: async () => ({ stdout }) })
    assert.equal(uu.signalPct, 77)
    for (const platform of ['win32', 'darwin']) {
        const [denied] = await probeLanDevices(config, { platform,
            run: async () => ({ stdout: Buffer.from('Location access is required to view wireless networks') }) })
        assert.equal(denied.reachable, null)
        assert.equal(denied.status, '无法检测')
    }
})

test('only configured on-link unicast gateways may be probed and partial failures stay isolated', async () => {
    const calls = []
    const gateways = [ip, '192.168.2.130', '8.8.8.8', '10.0.0.3', '192.168.2.255', '192.168.2.140', '-t', '192.168.2.131']
    const run = async (exe, args, opts) => {
        if (exe.endsWith('netsh.exe')) throw new Error('Secret network')
        const address = args.at(-1)
        calls.push(address)
        assert.ok(!opts.shell && opts.timeout > 0)
        if (address === ip) return { stdout: Buffer.from('Reply from ' + ip + ': bytes=32 time<1ms TTL=64\n来自 ' +
            ip + ' 的回复: 字节=32 时间=4ms TTL=64') }
        if (address.endsWith('130')) return { stdout: Buffer.from('来自 ' + address + ' 的回复: 字节=32 时间=2ms TTL=64\n请求超时。') }
        throw Object.assign(new Error('Secret gateway'), { stdout: Buffer.from('Request timed out.'), code: 1 })
    }
    const [uu, ...items] = await probeLanDevices({ uuSsid: 'private', gateways }, { ...options, run })
    assert.equal(uu.reachable, null)
    assert.deepEqual(calls, [ip, gateways[1], gateways[7]])
    assert.deepEqual(items.map(it => it.index), gateways.map((_, i) => i))
    assert.equal(items[0].latencyMs, 2.5)
    assert.match(items[0].detail, /按 1 毫秒计.*未检测宽带/)
    assert.equal(items[1].status, '部分响应')
    assert.ok(items.slice(2, 7).every(item => item.reachable === null))
    assert.equal(items[7].reachable, false)
    assert.doesNotMatch(JSON.stringify([uu, ...items]), /Secret|private|192\.168/)
})

test('disabled checks do nothing and a subprocess timeout cannot become a confirmed outage', async () => {
    let called = false
    const fail = () => { called = true; throw new Error('unexpected') }
    assert.deepEqual(await probeLanDevices({}, { run: fail, socket: fail, interfaces: fail }), [])
    assert.equal(called, false)
    const [gateway] = await probeLanDevices({ gateways: [ip] }, {
        ...options, run: async () => { throw Object.assign(new Error('timeout'), { killed: true }) },
    })
    assert.equal(gateway.reachable, null)
})
