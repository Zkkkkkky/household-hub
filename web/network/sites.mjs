import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { remoteOrigin } from './remote-origin.mjs'
import { startLanAccess } from '../lan-access.mjs'
import { haOrigin } from './ha-client.mjs'

function httpsOrigin(name, value) {
  const url = value && URL.canParse(value) ? new URL(value) : null
  if (url?.protocol !== 'https:' || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new Error(`${name} 必须是完整的 HTTPS 来源，只包含协议、主机和可选端口`)
  }
  return url
}

export function localSites(env) {
  const host = '127.0.0.1'
  const port = Number(env.HOUSEHOLD_PAGE_PORT ?? '8765')
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('HOUSEHOLD_PAGE_PORT 必须是 1024 到 65535 之间的端口')
  }
  const origin = `http://${host}:${port}`
  const sites = new Map([[`${host}:${port}`, { origin, authorizeOrigin: haOrigin, secure: false, setup: true }]])
  const externalOrigin = env.HOUSEHOLD_PAGE_HTTPS_ORIGIN
  const externalHaOrigin = env.HOUSEHOLD_HA_HTTPS_ORIGIN
  if (externalOrigin || externalHaOrigin) {
    const page = httpsOrigin('HOUSEHOLD_PAGE_HTTPS_ORIGIN', externalOrigin)
    const ha = httpsOrigin('HOUSEHOLD_HA_HTTPS_ORIGIN', externalHaOrigin)
    if (page.origin === ha.origin) throw new Error('家庭管家与 Home Assistant 的 HTTPS 地址需要使用不同的来源')
    sites.set(page.host, { origin: page.origin, authorizeOrigin: ha.origin, secure: true })
  }

  function resolve(request) {
    const site = sites.get(request.headers.host)
    if (site?.secure && request.headers['x-forwarded-proto'] !== 'https') return null
    return site
  }

  return { host, port, origin, resolve, sites }
}

// Only a second, loopback-only listener can create remote requests. A forwarded
// header, the source IP or a Host header alone never changes the site's scope.
export function remoteSite(env, local) {
  const { HOUSEHOLD_REMOTE_ORIGIN: address, HOUSEHOLD_REMOTE_SECRET: secret } = env
  if (!address && !secret) return null
  const url = remoteOrigin(address)
  if ([...local.sites.values()].some(site =>
      [site.origin, site.authorizeOrigin].some(value => new URL(value).hostname === url.hostname))) {
    throw new Error('请为远程入口使用与现有看板和 HA 不同的主机名。')
  }
  if (!/^[0-9a-f]{64}$/.test(secret ?? '') || local.port === 18765) {
    throw new Error('请配置独立的远程网关密钥，并留出回环端口 18765。')
  }
  const expected = Buffer.from(secret)
  const site = { origin: url.origin, secure: true, remote: true, cookiePrefix: '__Host-remote-' }
  function resolve(request) {
    const headers = request.headers
    const proof = Buffer.from(headers['x-household-gateway'] ?? '')
    if (request.socket.remoteAddress !== '127.0.0.1' || headers.host !== url.host ||
        headers['x-forwarded-proto'] !== 'https' || proof.length !== expected.length || !timingSafeEqual(proof, expected)) return null
    return site
  }
  return { port: 18765, origin: site.origin, resolve }
}

export function listenDashboard(config, handleDashboard, handleUpgrade) {
  const server = createServer((req, res) => handleDashboard(req, res, config.resolve(req)))
  server.on('upgrade', (req, socket, head) => handleUpgrade(req, socket, head, config.resolve(req)))
  return server
}

export function startLocal(local, handleDashboard, handleUpgrade, env) {
  const dashboard = listenDashboard(local, handleDashboard, handleUpgrade)
  dashboard.listen(local.port, local.host, () => console.log(`家庭管家 ${local.origin}/`))
  const lan = startLanAccess(env.HOUSEHOLD_LAN_IPV4, local.port, handleDashboard, handleUpgrade, env.HOUSEHOLD_LAN_TLS_DIR)
  return {
    publicCertificate: lan?.publicCertificate,
    close() { lan?.close(); dashboard.close() },
  }
}
