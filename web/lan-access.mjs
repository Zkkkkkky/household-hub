import { createPrivateKey, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { BlockList, isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { createProxyServer } from 'httpxy'
import { haOrigin } from './network/ha-client.mjs'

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

export function loadLanTls(address, directory) {
  const issuer = new X509Certificate(readFileSync(join(directory, 'ca.pem')))
  const cert = readFileSync(join(directory, 'server.pem'))
  const leaf = new X509Certificate(cert)
  const key = readFileSync(join(directory, 'server-key.pem'))
  const now = Date.now()
  const valid = (x) => Date.parse(x.validFrom) <= now && Date.parse(x.validTo) > now
  if (!valid(issuer) || !valid(leaf) || !issuer.ca || leaf.ca || !leaf.checkIP(address) ||
      !leaf.checkIssued(issuer) || !leaf.verify(issuer.publicKey) || !leaf.checkPrivateKey(createPrivateKey(key))) {
    throw new Error('Invalid LAN certificate')
  }
  return { options: { key, cert, minVersion: 'TLSv1.2' }, publicCertificate: issuer.raw }
}

function homeAssistantProxy(allowed, listen, secure) {
  const proxy = createProxyServer({ target: haOrigin, upgradeTimeout: 8000 })
  function prepare(request) {
    if (!allowed(request)) return false
    // HA trusts the Docker gateway. Never relay a client's claimed proxy chain.
    const { headers } = request
    for (const key of Object.keys(headers)) {
      if (key === 'forwarded' || key === 'x-real-ip' || key.startsWith('x-forwarded-')) delete headers[key]
    }
    headers['x-forwarded-for'] = request.socket.remoteAddress
    headers['x-forwarded-proto'] = secure ? 'https' : 'http'
    // Browsers share cookies across the two ports on this LAN address.
    if (headers.cookie) {
      headers.cookie = headers.cookie.split(';').filter((part) => !/^(?:__Host-)?household_/.test(part.trim())).join(';')
      if (!headers.cookie) delete headers.cookie
    }
    return true
  }
  const server = listen((request, response) => {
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

function listenPair(address, subnet, port, handleDashboard, handleUpgrade, tls) {
  const secure = Boolean(tls)
  const protocol = secure ? 'https' : 'http'
  const page = new URL(`${protocol}://${address}:${port}`)
  const ha = new URL(`${protocol}://${address}:${secure ? 8124 : new URL(haOrigin).port}`)
  const site = { origin: page.origin, authorizeOrigin: ha.origin, secure, lan: true, setup: secure, cookiePrefix: secure ? '__Host-' : '' }
  const listen = secure ? (handler) => createSecureServer(tls.options, handler) : createServer
  const allowed = (request, host) => request.headers.host === host && subnet.check(request.socket.remoteAddress)
  const pageSite = (request) => allowed(request, page.host) ? site : null
  const dashboard = listen((request, response) => handleDashboard(request, response, pageSite(request)))
  if (secure) {
    dashboard.on('upgrade', (request, socket, head) => handleUpgrade(request, socket, head, pageSite(request)))
  }
  const homeAssistant = homeAssistantProxy((request) => allowed(request, ha.host), listen, secure)
  function close() {
    dashboard.close()
    homeAssistant.close()
  }
  for (const [server, url] of [[homeAssistant, ha], [dashboard, page]]) {
    server.on('error', (error) => {
      close()
      console.error(`局域网 ${protocol} 入口已关闭，端口 ${url.port} 监听失败（${error.code}）。`)
    })
    server.listen(Number(url.port), address)
  }
  return { close }
}

export function startLanAccess(address, port, handleDashboard, handleUpgrade, tlsDirectory) {
  if (!address) return
  const subnet = lanSubnet(address)
  if (!subnet) {
    console.warn('局域网入口未启动，请检查 HOUSEHOLD_LAN_IPV4 是否为本机当前的私网 IPv4 地址。')
    return
  }
  const http = listenPair(address, subnet, port, handleDashboard)
  if (!tlsDirectory) return http
  try {
    if (port === 8766 || port === 8124) throw new Error('Port conflict')
    const tls = loadLanTls(address, tlsDirectory)
    const https = listenPair(address, subnet, 8766, handleDashboard, handleUpgrade, tls)
    return {
      publicCertificate: tls.publicCertificate,
      close() { http.close(); https.close() },
    }
  } catch (error) {
    // Avoid printing key paths or OpenSSL details into the service log.
    const reason = error.message === 'Invalid LAN certificate' ? 'certificate'
      : error.message === 'Port conflict' ? 'port'
        : /^[A-Z][A-Z0-9_]{1,60}$/.test(error.code) ? error.code : 'unknown'
    console.error(`局域网 HTTPS 启动失败（${reason}），请核对局域网 IP、证书目录、有效期和端口。`)
    return http
  }
}
