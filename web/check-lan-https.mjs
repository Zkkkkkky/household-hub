// Verify the local HTTPS pair using only the provisioned issuer. No device or
// microphone access. --login also checks OAuth routing and WebSocket upgrades.
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { get } from 'node:https'
import { join } from 'node:path'
import WebSocket from 'ws'
import { lanSubnet } from './lan-access.mjs'

const ip = process.env.HOUSEHOLD_LAN_IPV4
const directory = process.env.HOUSEHOLD_LAN_TLS_DIR
const page = `https://${ip}:8766`
const ha = `https://${ip}:8124`

function request(url, ca, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = get(url, { ca, headers, timeout: 4000, agent: false }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => resolve({
        status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks),
      }))
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('Timeout')))
  })
}

function upgrade(url, ca, origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url.replace('https:', 'wss:'), { ca, origin, handshakeTimeout: 4000 })
    const timeout = setTimeout(() => { ws.terminate(); reject(new Error('Timeout')) }, 5000)
    ws.on('unexpected-response', (req, res) => {
      clearTimeout(timeout)
      res.resume()
      req.destroy()
      resolve(res.statusCode)
    })
    ws.on('message', message => {
      clearTimeout(timeout)
      ws.close()
      try { resolve(JSON.parse(message).type) } catch (error) { reject(error) }
    })
    ws.on('error', error => { clearTimeout(timeout); reject(error) })
  })
}

async function check() {
  assert.ok(lanSubnet(ip))
  const ca = readFileSync(join(directory, 'ca.pem'))
  const health = await request(page + '/api/health', ca)
  assert.equal(health.status, 200)
  assert.equal(JSON.parse(health.body).service, 'household-dashboard')
  assert.equal((await request(ha + '/', ca)).status, 200)
  if (process.argv.includes('--login')) {
    const issuer = new X509Certificate(ca)
    assert.ok((await request(page + '/household-lan.cer', ca)).body.equals(issuer.raw))
    assert.equal((await request(page + '/api/session', ca, { host: new URL(ha).host })).status, 421)
    const login = await request(page + '/auth/login', ca)
    assert.equal(login.status, 303)
    assert.ok(login.headers['set-cookie'].some(value => /^__Host-household_oauth=.*; Secure$/.test(value)))
    const target = new URL(login.headers.location)
    assert.equal(target.origin + target.pathname, ha + '/auth/authorize')
    assert.equal(target.searchParams.get('client_id'), page + '/')
    assert.equal(target.searchParams.get('redirect_uri'), page + '/auth/callback')
    assert.equal(target.searchParams.get('code_challenge_method'), 'S256')
    assert.equal((await request(target, ca)).status, 200)
    assert.equal(await upgrade(ha + '/api/websocket', ca, ha), 'auth_required')
    assert.equal(await upgrade(page + '/api/voice/realtime', ca, page), 401)
    assert.equal(await upgrade(page + '/api/voice/realtime', ca, ha), 403)
    console.log('LAN OAuth and WSS checks passed. CA SHA256', issuer.fingerprint256)
  }
  console.log('LAN HTTPS       ' + page + '/')
}

if (directory) {
  check().catch(error => {
    console.error('LAN HTTPS check failed:', error.code ?? error.name)
    process.exitCode = 1
  })
}
