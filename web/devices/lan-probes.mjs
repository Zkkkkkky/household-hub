import { execFile } from 'node:child_process'
import { createSocket } from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { privateIPv4 } from '../lan-settings.mjs'

const runFile = promisify(execFile)
const search = Buffer.from('SRCH * HTTP/1.1\ndevice-discovery-protocol-version:00030010\n')
const numberOf = ip => ip.split('.').reduce((n, octet) => (n * 256) + Number(octet), 0)
const dotted = n => [24, 16, 8, 0].map(shift => (n >>> shift) & 255).join('.')
const windowsLan = /^(?:Ethernet|以太网|乙太網路|本地连接|Wi-?Fi|WLAN|无线网络连接)(?:[ -]?\d+)?$/i
const unixLan = /^(?:en\d+|(?:eth|en[opsx]|wl[opsx]|wlan)\d[\da-z]*)$/i

// Only send discovery on physical LAN adapters. Do not fall back to a default
// route, a VPN or a limited broadcast if the machine has no usable LAN.
export function localNetworks(interfaces) {
    const networks = []
    for (const [name, addresses] of Object.entries(interfaces)) {
        if (!windowsLan.test(name) && !unixLan.test(name)) continue
        for (const { address, internal, cidr } of addresses) {
            if (internal || !privateIPv4(address)) continue
            const bits = Number(cidr?.split('/')[1])
            if (!Number.isInteger(bits) || bits < 8 || bits > 30) continue
            const size = 2 ** (32 - bits)
            const network = Math.floor(numberOf(address) / size) * size
            const broadcast = network + size - 1
            if (!privateIPv4(dotted(network)) || !privateIPv4(dotted(broadcast))) continue
            networks.push({
                address, broadcast: dotted(broadcast),
                contains: ip => privateIPv4(ip) && numberOf(ip) > network && numberOf(ip) < broadcast,
            })
        }
    }
    return networks
}

function discover(network, { socket = createSocket, discoveryMs = 1200, includeTitle = false }, target) {
    return new Promise(resolve => {
        const udp = socket('udp4')
        const found = new Map()
        let sent = false
        let done = false
        const finish = () => {
            if (done) return
            done = true
            clearTimeout(timer)
            clearTimeout(retry)
            try { udp.close() } catch { /* bind may have failed */ }
            resolve(sent || found.size ? found : null)
        }
        const send = () => {
            if (done) return
            try {
                if (!target) udp.setBroadcast(true)
                udp.send(search, 9302, target || network.broadcast, error => {
                    if (error) finish()
                    else sent = true
                })
            } catch { finish() }
        }
        const timer = setTimeout(finish, discoveryMs)
        let retry
        udp.on('error', finish)
        udp.on('message', (packet, { address }) => {
            if (packet.length > 4096 || !network.contains(address) || (target && target !== address)) return
            const text = packet.toString('utf8')
            const code = /^HTTP\/1\.1 (200|620)\b/.exec(text)?.[1]
            if (!code || !/^host-type:[ \t]*PS5[ \t]*\r?$/im.test(text)) return
            if (!target) return found.set(address, code)
            const id = /^host-id:[ \t]*([0-9a-f]{12})[ \t]*\r?$/im.exec(text)?.[1].toLowerCase()
            if (!id) return
            const title = includeTitle && code === '200'
                ? /^running-app-name:[ \t]*([^\r\n]{1,256})/im.exec(text)?.[1] : null
            found.set(address, { id, code, localBindAddress: network.address, ...(title && { title }) })
            finish()
        })
        try {
            udp.bind(0, network.address, () => {
                if (!done) retry = setTimeout(send, discoveryMs / 2)
                send()
            })
        } catch { finish() }
    })
}

// This record is private to pairing and verification. Never project the network identity.
export async function findConsole(host, options = {}) {
    if (!privateIPv4(host)) return null
    const networks = localNetworks((options.interfaces ?? networkInterfaces)())
    if (networks.some(net => net.address === host)) return null
    const candidates = networks.filter(net => net.contains(host))
    const results = await Promise.all(candidates.map(net => discover(net, options, host).catch(() => null)))
    return results.find(result => result?.has(host))?.get(host) ?? null
}

async function ps5State(networks, options) {
    if (options.consoleTarget) {
        const { host, id } = options.consoleTarget
        const console = await findConsole(host, options)
        if (!console) return { reachable: null, status: '未发现',
            detail: '已配对的主机未回应。请检查待机联网设置和主机地址，暂时无法唤醒。' }
        if (console.id !== id) return unknown('当前地址上的主机与配对记录不符，已禁止唤醒。请在管家配置中核对配对。')
        const sleeping = console.code === '620'
        return { reachable: true, status: sleeping ? '待机中' : '已开机', canWake: sleeping,
            detail: sleeping ? '已配对的 PS5 正处于待机模式，可以尝试网络唤醒。' : '已配对的 PS5 已开机，未验证串流连接。' }
    }
    const replies = await Promise.all(networks.map(network => discover(network, options).catch(() => null)))
    if (!replies.some(Boolean)) return unknown('本机没有可用于发现主机的局域网接口，或广播受限。')
    const found = new Map(replies.flatMap(devices => devices ? [...devices] : []))
    if (!found.size) return { reachable: null, status: '未发现',
        detail: '本机未收到 PS5 响应，可能跨网段、网络隔离或休眠，不能断定已关机。' }
    const online = [...found.values()].filter(code => code === '200').length
    const status = found.size > 1 ? '发现多台' : online ? '已开机' : '待机中'
    const summary = found.size > 1 ? online + ' 台开机，' + (found.size - online) + ' 台待机' : status
    return { reachable: true, status, detail: '局域网发现响应显示 PS5 ' + summary + '，未验证串流连接。' }
}

function decode(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { return new TextDecoder('gb18030').decode(bytes) }
}

function unknown(detail) {
    return { status: '无法检测', detail, reachable: null }
}

function command(name, args, { platform = process.platform, run = runFile }) {
    const executable = platform === 'win32'
        ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', name + '.exe') : name
    return run(executable, args, { windowsHide: true, encoding: 'buffer', timeout: 2500, maxBuffer: 512 * 1024 })
}

async function hotspot(ssid, options) {
    if ((options.platform ?? process.platform) !== 'win32') return unknown('热点可见性检测需要 Windows 无线网卡。')
    const { stdout } = await command('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], options)
    const listing = decode(stdout)
    let matched = false, visible = false, scanned = false, signalPct
    for (const line of listing.split(/\r?\n/)) {
        const header = /^\s*SSID\s+\d+\s*[:：] ?(.*)$/i.exec(line)
        if (header) {
            scanned = true
            matched = header[1] === ssid
            visible ||= matched
        } else if (matched) {
            const signal = /^\s*(?:Signal|信号|訊號|信號)\s*[:：]\s*(\d{1,3})\s*%/i.exec(line)
            if (signal && Number(signal[1]) <= 100) signalPct = Math.max(signalPct ?? 0, Number(signal[1]))
        }
    }
    if (!scanned && !/(?:0 networks currently visible|当前可见\s*0\s*个网络)/i.test(listing)) {
        return unknown('未能读取无线网络列表，请检查无线网卡和系统位置权限。')
    }
    if (!visible) return { status: '未见热点', reachable: null,
        detail: '本机未看到指定热点，可能超出覆盖范围或隐藏了热点，无法判断加速状态。' }
    const signal = signalPct === undefined ? '' : '，最强信号 ' + signalPct + '%'
    return { status: '热点可见', reachable: true, ...(signalPct !== undefined && { signalPct }),
        detail: '本机检测到指定热点' + signal + '。无法确认加速是否开启。' }
}

async function gateway(ip, networks, options) {
    if (!networks.some(net => net.contains(ip)) || networks.some(net => net.address === ip)) {
        return unknown('指定地址不在本机直连的家庭局域网内或是本机地址，已跳过。')
    }
    const platform = options.platform ?? process.platform
    const args = platform === 'win32' ? ['-4', '-n', '2', '-w', '500', ip]
        : ['-n', '-c', '2', '-i', '0.3', '-W', platform === 'darwin' ? '500' : '1', ip]
    const { stdout } = await command('ping', args, options).catch(error => {
        if (!error.stdout || (error.code !== 1 && error.code !== 2 && !error.killed)) throw error
        return error
    })
    const output = decode(stdout)
    const samples = []
    let upperBound = false
    for (const line of output.split(/\r?\n/)) {
        if (line.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0] !== ip || !/\bttl\s*[=:]\s*\d+/i.test(line)) continue
        const time = /(?:time|时间|時間)\s*([=<])\s*(\d+(?:[.,]\d+)?)\s*(?:ms|毫秒)/i.exec(line)
        if (!time) continue
        upperBound ||= time[1] === '<'
        samples.push(Number(time[2].replace(',', '.')))
    }
    if (!samples.length) {
        if (!/timed out|unreachable|超时|无法访问|逾時|無法連線|100(?:\.0)?% packet loss/i.test(output)) {
            return unknown('未获得有效探测结果，无法判断局域网连通性。')
        }
        return { status: '无响应', reachable: false, lossPct: 100,
            detail: '本机未收到目标的 ping 应答，设备可能限制响应，不能据此判断宽带状态。' }
    }
    const mean = samples.reduce((a, b) => a + b) / samples.length
    const latencyMs = Math.round(mean * 10) / 10
    const range = samples.length === 2 && samples[0] !== samples[1]
        ? '，范围 ' + Math.min(...samples) + '–' + Math.max(...samples) + ' 毫秒' : ''
    const note = upperBound ? '（不足 1 毫秒按 1 毫秒计）' : ''
    return { status: samples.length < 2 ? '部分响应' : '局域网可达', reachable: true, latencyMs, lossPct: samples.length < 2 ? 50 : 0,
        detail: '本机收到 ' + samples.length + '/2 次应答，时延均值 ' + latencyMs + ' 毫秒' + range + note + '。未检测宽带连接。' }
}

// The paired console has to answer discovery first. Standby and missing
// discovery responses say nothing about ICMP packet loss during play.
export async function measureConsole(target, options = {}) {
    const console = await findConsole(target.host, options)
    if (!console || target.id !== console.id) return { state: 'unknown' }
    if (console.code === '620') return { state: 'standby' }
    const networks = localNetworks((options.interfaces ?? networkInterfaces)())
    const { latencyMs, lossPct } = await gateway(target.host, networks, options).catch(() => ({}))
    return { state: 'on', latencyMs, lossPct }
}

// Never expose raw device messages, network identifiers or command errors.
export async function probeLanDevices({ ps5, uuSsid, gateways = [] }, options = {}) {
    const tasks = []
    let networks = []
    if (ps5 || gateways.length) {
        try { networks = localNetworks((options.interfaces ?? networkInterfaces)()) } catch { /* no LAN */ }
    }
    function add(kind, index, read, failure) {
        tasks.push(read().catch(() => unknown(failure)).then(result => ({ kind, index, ...result })))
    }
    if (ps5) add('ps5', 0, () => ps5State(networks, options), '本机无法完成 PS5 局域网发现。')
    if (uuSsid) add('uu', 0, () => hotspot(uuSsid, options), '无法读取无线网络，请检查网卡和系统位置权限。')
    gateways.slice(0, 8).forEach((ip, i) => add('gateway', i, () => gateway(ip, networks, options), '本机无法完成局域网探测。'))
    return Promise.all(tasks)
}
