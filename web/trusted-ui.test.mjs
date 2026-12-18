import assert from 'node:assert/strict'
import test from 'node:test'
import { createTrustedAccess } from './public/trusted.js'

class Element extends EventTarget {
  children = []
  textContent = ''
  setAttribute(name, value) { this[name] = value }
  append(...children) { this.children.push(...children) }
  before(element) { this.previous = element }
  replaceChildren(...children) { this.children = children }
  showModal() { this.open = true }
  close() { this.open = false; this.dispatchEvent(new Event('close')) }
  find(text) {
    if (this.textContent === text) return this
    for (const child of this.children) {
      const item = child.find(text)
      if (item) return item
    }
  }
}

function fixture(t, session, handle) {
  const calls = []
  const document = { head: new Element(), body: new Element(), createElement: () => new Element() }
  const signIn = Object.assign(new Element(), { href: '/auth/login' })
  const label = new Element()
  const browser = {
    isSecureContext: true,
    PublicKeyCredential: {
      parseCreationOptionsFromJSON: options => options,
      parseRequestOptionsFromJSON: options => options,
    },
    navigator: { credentials: {
      get: t.mock.fn(async () => ({ toJSON: () => ({ id: 'assertion' }) })),
      create: t.mock.fn(async () => ({ toJSON: () => ({ id: 'new-key' }) })),
    } },
    confirm: () => true,
  }
  const location = { reload: t.mock.fn(), assign: t.mock.fn() }
  Object.assign(globalThis, { window: browser, document, location })
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
    delete globalThis.location
  })
  const ui = createTrustedAccess({
    byId: id => id === 'sign-in' ? signIn : label,
    session: () => session,
    async jsonRequest(path, options) {
      assert.equal(options.redirect, 'error')
      assert.equal(options.method, 'POST')
      const data = JSON.parse(options.body)
      calls.push([path, data])
      return handle(path.slice('/api/trusted/'.length), data)
    },
  })
  return {
    ...ui, calls, location, browser, dialog: document.body.children[0], entry: signIn.previous, label,
    update(value) { session = value; ui.render() },
  }
}

const auth = { authenticated: true, trusted: { days: 30, restored: true }, sessionStamp: 'first' }
const guest = { authenticated: false, trusted: { days: 30 } }
const member = { memberId: '01234567-member', bindings: [] }

test('guest sees a separate HA fallback and passkey access requires a gesture', async t => {
  const ui = fixture(t, guest, (action, data) => {
    if (action === 'login/options') return { options: {}, challengeId: 'proof' }
    assert.equal(action, 'login/verify')
    assert.deepEqual(data, { challengeId: 'proof', credential: { id: 'assertion' } })
    return { ok: true }
  })
  assert.equal(ui.entry.textContent, '通行密钥登录')
  await ui.open()
  assert.equal(ui.calls.length, 0)
  assert.equal(ui.dialog.find('使用 Home Assistant 登录').href, '/auth/login')
  await ui.dialog.find('使用通行密钥').onclick()
  assert.equal(ui.location.reload.mock.callCount(), 1)
  assert.equal(ui.browser.navigator.credentials.get.mock.callCount(), 1)
})

test('after separate consent, enrollment completes only after a successful local WebAuthn ceremony', async t => {
  let pending = true
  const ui = fixture(t, auth, (action, data) => {
    assert.equal(data.sessionStamp, auth.sessionStamp)
    if (action === 'list') return { ...member, pending: pending && { id: 'pending' } }
    if (action === 'register/options') {
      assert.equal(data.token, 'pending')
      return { challengeId: data.token, options: {} }
    }
    assert.equal(action, 'register/verify')
    assert.equal(data.credential.id, 'new-key')
    pending = false
    return { ok: true }
  })
  await ui.open()
  assert.equal(ui.browser.navigator.credentials.create.mock.callCount(), 0)
  await ui.dialog.find('创建通行密钥').onclick()
  assert.equal(ui.browser.navigator.credentials.create.mock.callCount(), 1)
  assert.ok(ui.dialog.find('已绑定。下次可用通行密钥登录管家。'))
  assert.ok(ui.dialog.find('授权并绑定此设备'))
})

test('account switch clears a pending result and closes the old management dialog', async t => {
  const wait = Promise.withResolvers()
  const ui = fixture(t, auth, () => wait.promise)
  const pending = ui.open()
  ui.update(guest)
  wait.resolve({ ...member, bindings: [{ label: 'previous user' }] })
  await pending
  assert.ok(!ui.dialog.open)
  assert.ok(!ui.dialog.find('previous user'))
  await ui.open()
  assert.equal(ui.dialog.children[2].inert, false)
  assert.ok(ui.dialog.find('使用通行密钥'))
})

test('delegation repair is separate from sign-out, removing the current credential refreshes the page', async t => {
  const ui = fixture(t, { ...auth, trusted: { ...auth.trusted, deviceAuth: 'reconnect' } }, (action, data) => {
    if (action === 'list') return { ...member, bindings: [
      { label: 'Device', ref: 'key-reference', current: true, reconnect: true, expiresAt: Date.now() + 100_000 },
    ] }
    if (action === 'repair') return { url: 'https://ha.example.test/auth/authorize' }
    assert.equal(action, 'unlink')
    assert.equal(data.ref, 'key-reference')
    return { ok: true, signedOut: true }
  })
  assert.equal(ui.entry.textContent, '恢复设备授权')
  await ui.open()
  await ui.dialog.find('重新连接 Home Assistant').onclick()
  assert.equal(ui.location.assign.mock.calls[0].arguments[0], 'https://ha.example.test/auth/authorize')
  await ui.dialog.find('解除绑定').onclick()
  assert.equal(ui.location.reload.mock.callCount(), 1)
})
