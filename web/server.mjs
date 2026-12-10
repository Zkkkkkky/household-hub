import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { agentStatus, chat } from './agent.mjs'
import { haForm, haOrigin, HomeAssistantError, readDevices } from './home-assistant.mjs'

const host = '127.0.0.1'
const port = Number(process.env.HOUSEHOLD_PAGE_PORT ?? '8765')
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('HOUSEHOLD_PAGE_PORT 必须是 1024 到 65535 之间的端口')
}
const origin = `http://${host}:${port}`
const clientId = `${origin}/`
const pending = new Map()
const sessions = new Map()
const loginLifetime = 600
const sessionLifetime = 8 * 60 * 60
const loginCookie = 'household_oauth'
const sessionCookie = 'household_session'
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
])

function nonce() {
  return randomBytes(32).toString('base64url')
}

function cookies(request) {
  return new Map((request.headers.cookie ?? '').split(';').map((part) => part.trim().split('=', 2)))
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`
}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

function redirect(response, location, setCookies = []) {
  if (setCookies.length) response.setHeader('Set-Cookie', setCookies)
  response.writeHead(303, { Location: location })
  response.end()
}

async function revoke(session) {
  await haForm('/auth/revoke', { token: session.refreshToken })
}

function endSession(id, session) {
  sessions.delete(id)
  return revoke(session)
}

function sessionFor(id) {
  const session = sessions.get(id)
  if (!session || session.mustEndAt > Date.now()) return session
  endSession(id, session).catch(() => {})
}

async function accessToken(session) {
  if (session.accessExpiresAt > Date.now() + 30_000) return session.accessToken
  session.refreshing ??= (async () => {
    const tokens = await haForm('/auth/token', {
      grant_type: 'refresh_token', client_id: clientId, refresh_token: session.refreshToken,
    })
    session.accessToken = tokens.access_token
    session.accessExpiresAt = Date.now() + tokens.expires_in * 1000
    return session.accessToken
  })().finally(() => { session.refreshing = undefined })
  return session.refreshing
}

async function getDevices(session) {
  try {
    return await readDevices(await accessToken(session))
  } catch (error) {
    if (!(error instanceof HomeAssistantError) || error.status !== 401) throw error
    session.accessExpiresAt = 0
    return readDevices(await accessToken(session))
  }
}

function startLogin(response) {
  if (pending.size >= 64) pending.delete(pending.keys().next().value)
  const state = nonce()
  const browserId = nonce()
  const verifier = nonce()
  pending.set(state, { browserId, verifier, expiresAt: Date.now() + loginLifetime * 1000 })
  const authorize = new URL('/auth/authorize', haOrigin)
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${origin}/auth/callback`,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  })
  redirect(response, authorize.href, [cookie(loginCookie, browserId, loginLifetime)])
}

async function finishLogin(response, query, browserCookies) {
  const state = query.get('state')
  const attempt = pending.get(state)
  const clearAttempt = cookie(loginCookie, '', 0)
  if (!attempt || attempt.expiresAt < Date.now() || attempt.browserId !== browserCookies.get(loginCookie)) {
    redirect(response, '/?auth=failed', [clearAttempt])
    return
  }
  pending.delete(state)
  const code = query.get('code')
  if (!code) {
    redirect(response, '/?auth=denied', [clearAttempt])
    return
  }

  try {
    const tokens = await haForm('/auth/token', {
      grant_type: 'authorization_code', client_id: clientId, code, code_verifier: attempt.verifier,
    })
    if (!tokens.access_token || !tokens.refresh_token || !Number.isFinite(tokens.expires_in)) {
      throw new Error('Home Assistant 返回了不完整的授权信息')
    }
    const id = nonce()
    const previousId = browserCookies.get(sessionCookie)
    const previous = sessionFor(previousId)
    if (previous) endSession(previousId, previous).catch(() => {})
    sessions.set(id, {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      accessExpiresAt: Date.now() + tokens.expires_in * 1000,
      mustEndAt: Date.now() + sessionLifetime * 1000,
      history: [],
      chatting: false,
    })
    redirect(response, '/', [clearAttempt, cookie(sessionCookie, id, sessionLifetime)])
  } catch {
    redirect(response, '/?auth=failed', [clearAttempt])
  }
}

async function body(request) {
  const type = request.headers['content-type']?.split(';')[0].trim()
  if (type !== 'application/json') throw new HomeAssistantError('请求必须使用 JSON。', 415)
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 8192) throw new HomeAssistantError('消息太长，请缩短后再试。', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HomeAssistantError('无法读取这条消息。', 400)
  }
}

async function respondToChat(request, response, session) {
  if (session.chatting) return send(response, 409, { error: '管家正在回答上一条消息。' })
  const input = await body(request)
  const message = typeof input?.message === 'string' ? input.message.trim() : ''
  if (!message || message.length > 2000) return send(response, 400, { error: '请输入 1 到 2,000 字的消息。' })
  if (session.chatting) return send(response, 409, { error: '管家正在回答上一条消息。' })
  session.chatting = true
  try {
    let snapshot
    const result = await chat({ message, history: session.history, getDevices: () => (snapshot ??= getDevices(session)) })
    session.history = [...session.history, { role: 'user', content: message }, { role: 'assistant', content: result.answer }].slice(-12)
    send(response, 200, result)
  } finally {
    session.chatting = false
  }
}

async function route(request, response) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
  if (request.headers.host !== `${host}:${port}`) return send(response, 421, { error: '请通过本机地址打开家庭管家。' })
  const method = request.method
  const url = new URL(request.url, origin)
  if (url.origin !== origin) return send(response, 400, { error: '无效的本机请求。' })
  if (method === 'POST' && request.headers.origin !== origin) return send(response, 403, { error: '请求必须来自家庭管家页面。' })

  if (method === 'GET' || method === 'HEAD') {
    const asset = assets.get(url.pathname)
    if (asset) {
      const [name, contentType] = asset
      const content = await readFile(new URL(`./public/${name}`, import.meta.url))
      response.writeHead(200, { 'Content-Type': contentType })
      response.end(method === 'HEAD' ? undefined : content)
      return
    }
  }

  const browserCookies = cookies(request)
  const id = browserCookies.get(sessionCookie)
  const session = sessionFor(id)
  if (method === 'GET') {
    if (url.pathname === '/api/health') return send(response, 200, { service: 'household-dashboard', status: 'ok' })
    if (url.pathname === '/auth/login') return session ? redirect(response, '/') : startLogin(response)
    if (url.pathname === '/auth/callback') return finishLogin(response, url.searchParams, browserCookies)
    if (url.pathname === '/api/session') return send(response, 200, { authenticated: Boolean(session), ...agentStatus() })
    if (url.pathname === '/api/devices' && session) return send(response, 200, await getDevices(session))
  }
  if (method === 'POST' && url.pathname === '/api/logout') {
    response.setHeader('Set-Cookie', cookie(sessionCookie, '', 0))
    if (session) await endSession(id, session)
    return send(response, 200, { ok: true })
  }
  if (method === 'POST' && url.pathname === '/api/chat' && session) return respondToChat(request, response, session)
  if ((url.pathname === '/api/devices' || url.pathname === '/api/chat') && !session) {
    return send(response, 401, { error: '请先连接 Home Assistant。' })
  }
  return send(response, 404, { error: '这个页面不存在。' })
}

const server = createServer((request, response) => {
  route(request, response).catch((error) => {
    if (response.headersSent || response.destroyed) return
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
    if (status === 401) {
      const id = cookies(request).get(sessionCookie)
      const session = sessionFor(id)
      if (session) endSession(id, session).catch(() => {})
      response.setHeader('Set-Cookie', cookie(sessionCookie, '', 0))
    }
    send(response, status, { error: status === 500 ? '家庭管家暂时无法处理这个请求。' : error.message })
  })
})

setInterval(() => {
  for (const [state, attempt] of pending) if (attempt.expiresAt < Date.now()) pending.delete(state)
  for (const id of sessions.keys()) sessionFor(id)
}, 30_000).unref()

function stop() {
  server.close()
  Promise.allSettled([...sessions].map(([id, session]) => endSession(id, session))).then(() => process.exit(0))
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
server.listen(port, host, () => console.log(`家庭管家 ${origin}/`))
