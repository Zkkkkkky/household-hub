import { cookies } from './cookies.mjs'
import { requireSession } from './sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'

// This name is exclusive to the public HTTPS origin. Browser tokens never
// appear in API bodies, Web Storage, QR links or the Android handoff.
const name = '__Host-remote-computer'
const tokenOf = request => cookies(request, {}).get(name)

function setCookie(response, token = '', seconds = 0) {
  response.appendHeader('Set-Cookie',
    `${name}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`)
}

// The label helps the operator distinguish authorizations. It is not used
// as proof of identity. Never persist raw user agents or network addresses.
function desktop(request) {
  const ua = request.headers['user-agent'] ?? ''
  if (!ua || /Android|Mobile|iPhone|iPad|iPod|Tablet|HouseholdBrowserLogin/i.test(ua) ||
      request.headers['sec-ch-ua-mobile'] === '?1') return null
  const system = /Windows/i.test(ua) ? 'Windows' : /Macintosh/i.test(ua) ? 'macOS' :
    /CrOS/i.test(ua) ? 'ChromeOS' : /Linux|X11/i.test(ua) ? 'Linux' : '电脑'
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' :
    /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '浏览器'
  return browser + ' · ' + system
}

export function createComputerLogin({ origin, computers, accounts, keys }) {
  function describe(request, session) {
    if (session) return session.computer ? {
      trustedComputerUntil: session.computer.expiresAt, trustedComputerId: session.computer.id.slice(0, 8),
    } : {}
    return desktop(request) && computers.find(tokenOf(request), origin) ? { remoteResume: true } : {}
  }

  function forget(request, response, session) {
    const token = tokenOf(request)
    const current = computers.find(token, origin)
    if (current) computers.revoke(current.id)
    if (session?.computer && current?.id !== session.computer.id) computers.revoke(session.computer.id)
    if (session) delete session.requestedComputer
    if (token || session?.computer) setCookie(response)
  }

  function bind(session, response, record) {
    const { id, generation, expiresAt } = record
    session.computer = { id, generation, expiresAt }
    setCookie(response, record.token, Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)))
  }

  function unlocked(session, response) {
    const device = session.requestedComputer
    if (!device || !accounts.resolve(session)) return
    requireSession(session)
    delete session.requestedComputer
    bind(session, response, computers.issue({
      origin, owner: session.owner, credentialId: session.credentialId, assistant: session.assistant, device,
    }))
  }

  function requestTrust(request) {
    const device = desktop(request)
    if (!device) throw new HomeAssistantError('请在自己的电脑浏览器中设置信任。', 403)
    return device
  }

  async function restore(request) {
    const token = tokenOf(request)
    const record = desktop(request) && computers.find(token, origin)
    if (!record) throw new HomeAssistantError('请重新使用通行密钥登录。', 403)
    const grant = await keys.resumeDevice(record)
    return { grant, record, token }
  }

  function complete(request, response, session, { device, restore }) {
    if (restore) {
      bind(session, response, computers.rotate(restore.token, origin, restore.record))
      return
    }
    // A fresh passkey login replaces any previous browser trust. A protected
    // account only gets a persistent credential after its password succeeds.
    forget(request, response)
    if (device) {
      session.requestedComputer = device
      unlocked(session, response)
    }
  }

  return { describe, forget, requestTrust, restore, complete, unlocked }
}
