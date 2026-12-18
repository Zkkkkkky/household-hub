// This module is shared by the gateway CLI and the dashboard. Do not normalize
// a user-provided path, credentials or noncanonical port into a trusted origin.
const reserved = new Set([8123, 8124, 8765, 8766, 18443, 18765, 19443])
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

export function remoteOrigin(value) {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null
  if (url?.protocol !== 'https:' || url.origin !== value || url.hostname.length > 253 ||
      !dnsName.test(url.hostname) || (url.port && (Number(url.port) < 1024 || reserved.has(Number(url.port))))) {
    throw new Error('HOUSEHOLD_REMOTE_ORIGIN 必须是规范的 HTTPS 域名，可指定独立公网端口，例如 :8443。')
  }
  return url
}
