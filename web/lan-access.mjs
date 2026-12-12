import { createServer } from 'node:http'
import { BlockList, isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { createProxyServer } from 'httpxy'
import { haOrigin } from './home-assistant.mjs'

// Only use the selected adapter's connected network, never a VPN or default route.
export function lanSubnet(address, interfaces = networkInterfaces()) {
  if (!isIPv4(address)) return null
  const [first, second] = address.split('.').map(Number)
  const minimum = first === 10 ? 8
    : first === 172 && second >= 16 && second <= 31 ? 12
      : first === 192 && second === 168 ? 16 : null
  const adapter = Object.values(interfaces).flat().find((entry) =>
    entry.family === 'IPv4' && !entry.internal && entry.address === address)
  const prefix = Number(adapter?.cidr?.split('/')[1])
  if (!minimum || !Number.isInteger(prefix) || prefix < minimum || prefix > 32) return null
  const subnet = new BlockList()
  subnet.addSubnet(address, prefix)
  return subnet
}

function homeAssistantProxy(allowed) {
  const proxy = createProxyServer({ target: haOrigin, upgradeTimeout: 8000 })
  function prepare(request) {
    if (!allowed(request)) return false
    // HA trusts the Docker gateway. Never relay a client's claimed proxy chain.
    const { headers } = request
    for (const key of Object.keys(headers)) {
      if (key === 'forwarded' || key === 'x-real-ip' || key.startsWith('x-forwarded-')) delete headers[key]
    }
    headers['x-forwarded-for'] = request.socket.remoteAddress
    headers['x-forwarded-proto'] = 'http'
    // Browsers share cookies across the two ports on this LAN address.
    if (headers.cookie) {
      headers.cookie = headers.cookie.split(';').filter((part) => !part.trim().startsWith('household_')).join(';')
      if (!headers.cookie) delete headers.cookie
    }
    return true
  }
  const server = createServer((request, response) => {
    if (!prepare(request)) return response.writeHead(421).end()
    proxy.web(request, response).catch(() => {
      if (response.headersSent) return response.destroy()
      response.writeHead(502).end()
    })
  })
  server.on('upgrade', (request, socket, head) => {
    if (!prepare(request)) return socket.destroy()
    proxy.ws(request, socket, {}, head).catch(() => socket.destroy())
  })
  return server
}

export function startLanAccess(address, port, handleDashboard) {
  if (!address) return
  const subnet = lanSubnet(address)
  if (!subnet) {
    console.warn('局域网入口未启动，请检查 HOUSEHOLD_LAN_IPV4 是否为本机当前的私网 IPv4 地址。')
    return
  }
  const page = new URL(`http://${address}:${port}`)
  const ha = new URL(haOrigin)
  ha.hostname = address
  const site = { origin: page.origin, authorizeOrigin: ha.origin, secure: false }
  const allowed = (request, host) => request.headers.host === host && subnet.check(request.socket.remoteAddress)
  const dashboard = createServer((request, response) => {
    handleDashboard(request, response, allowed(request, page.host) ? site : null)
  })
  const homeAssistant = homeAssistantProxy((request) => allowed(request, ha.host))
  function close() {
    dashboard.close()
    homeAssistant.close()
  }
  for (const [server, url] of [[homeAssistant, ha], [dashboard, page]]) {
    server.on('error', (error) => {
      close()
      console.error(`局域网入口已关闭，端口 ${url.port} 监听失败（${error.code}）。`)
    })
    server.listen(Number(url.port), address)
  }
  return { close }
}
