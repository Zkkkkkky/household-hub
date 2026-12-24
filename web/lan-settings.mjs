import { isIPv4 } from 'node:net'

export function privateIPv4(value) {
    if (!isIPv4(value)) return false
    const [a, b] = value.split('.').map(Number)
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export function readLanSettings(env = process.env) {
    const enabled = env.HOUSEHOLD_LAN_PS5?.trim() || '0'
    if (!['0', '1'].includes(enabled)) throw new Error('PS5 检测开关只支持 0 或 1。')
    const monitor = env.HOUSEHOLD_GAME_MONITOR?.trim() || '0'
    const psn = env.HOUSEHOLD_GAME_PSN?.trim() || '0'
    if (!['0', '1'].includes(monitor) || !['0', '1'].includes(psn)) {
        throw new Error('游戏中心监控和 PSN 开关只支持 0 或 1。')
    }
    const uuSsid = env.HOUSEHOLD_LAN_UU_SSID?.trim() || ''
    if (Buffer.byteLength(uuSsid) > 32 || /[\x00-\x1f\x7f\u0085\u2028\u2029]/u.test(uuSsid)) {
        throw new Error('UU 热点名称请填写单行 Wi-Fi 名，最多 32 个 UTF-8 字节。')
    }
    const addresses = env.HOUSEHOLD_LAN_GATEWAYS?.trim()
    const gateways = addresses ? addresses.split(',').map(item => item.trim()) : []
    if (gateways.length > 8 || new Set(gateways).size !== gateways.length || !gateways.every(privateIPv4)) {
        throw new Error('网关请填写不重复的私网 IPv4 地址，主网关排第一，用英文逗号分隔，最多 8 个。')
    }
    return { ps5: enabled === '1', uuSsid, gateways, gameMonitor: monitor === '1', gamePsn: psn === '1' }
}

// The identity is local to the name store. Never include it in a device snapshot.
export function lanDirectory({ ps5, uuSsid, gateways }) {
    const devices = []
    function add(kind, index, name, source) {
        devices.push({ kind, index, name, room: '游戏与网络', id: 'lan_' + kind + '_' + index,
            identity: kind + ':' + source })
    }
    if (ps5) add('ps5', 0, 'PS5', 'discovery')
    if (uuSsid) add('uu', 0, '网易 UU 加速盒', uuSsid)
    gateways.forEach((ip, index) => add('gateway', index, index ? '电信子网关 ' + index : '电信主网关', ip))
    return devices
}
