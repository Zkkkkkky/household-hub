import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { memberKey } from '../habit-events.mjs'
import { createAppGrant } from './app-grant.mjs'
import { createAssistantAccounts } from './assistant-accounts.mjs'
import { loginLifetime } from './cookies.mjs'
import { appGrantCipher, createVault } from './vault.mjs'

const member = { id: 'fixture-ha-member', name: ' 家庭\u0000成员 ' }
const owner = memberKey(member.id)
const grant = { refreshToken: 'fixture-app-grant-only', clientId: 'http://127.0.0.1:8765/' }
const denied = { status: 403 }
const unbound = { owner: '', label: '', pending: false }

// Each envelope is an opaque handle. Only this fixture can resolve it.
function fakeCipher() {
  const vault = new Map()
  return {
    async seal(value) {
      const key = 'envelope-' + vault.size
      vault.set(key, { ...value })
      return Buffer.from(key)
    },
    async open(bytes) {
      const value = vault.get(Buffer.from(bytes).toString())
      if (!value) throw new Error('unknown envelope')
      return { ...value }
    },
  }
}

function fixture(t, { persistent = false, cipher = fakeCipher(), revokeGrant = async () => {} } = {}) {
  const dir = persistent && mkdtempSync(join(tmpdir(), 'household-app-grant-'))
  const path = dir ? join(dir, 'state.sqlite') : ':memory:'
  let time = Date.now()
  let db
  t.after(() => {
    db?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  function reopen() {
    db?.close()
    db = new DatabaseSync(path)
    const accounts = createAssistantAccounts(db)
    const app = createAppGrant(db, { cipher, revokeGrant, now: () => time })
    return { db, accounts, app }
  }
  return { ...reopen(), dir, path, reopen, expire: () => { time += loginLifetime * 1000 } }
}

test('setup stores only the ticket digest, supersedes previous tickets and consumes each ticket once', async t => {
  const { db, app, accounts } = fixture(t)
  assert.deepEqual(app.status(), unbound)
  const replaced = app.begin()
  const ticket = app.begin()
  assert.match(ticket, /^[\w-]{43}$/)
  assert.deepEqual(app.status(), { ...unbound, pending: true })
  const saved = db.prepare('SELECT ticket_hash FROM app_ha_grant').get()
  assert.match(saved.ticket_hash, /^[a-f0-9]{64}$/)
  for (const bad of [replaced, undefined, '', ticket + 'x', '*'.repeat(43)]) {
    assert.throws(() => app.consume(bad), denied)
  }
  const flow = app.consume(ticket)
  assert.notEqual(flow, ticket)
  assert.equal(db.prepare('SELECT ticket_hash FROM app_ha_grant').get().ticket_hash, null)
  assert.throws(() => app.consume(ticket), denied)
  await assert.rejects(app.install(ticket, grant, member, accounts), denied)
  await app.install(flow, grant, member, accounts)
  await assert.rejects(app.install(flow, grant, member, accounts), denied)
  assert.throws(() => app.begin(), { status: 409 })
})

test('a setup ticket and its OAuth callback share a strict expiry and can be cancelled independently', async t => {
  const { app, accounts, expire } = fixture(t)
  const ticket = app.begin()
  expire()
  assert.deepEqual(app.status(), unbound)
  assert.throws(() => app.consume(ticket), denied)
  const flow = app.consume(app.begin())
  expire()
  await assert.rejects(app.install(flow, grant, member, accounts), denied)
  const aborted = app.begin()
  app.disconnect()
  assert.throws(() => app.consume(aborted), denied)
  const cancelled = app.consume(app.begin())
  app.disconnect()
  await assert.rejects(app.install(cancelled, grant, member, accounts), denied)
  assert.deepEqual(app.status(), unbound)
})

test('cancelling a callback during encryption cannot register its member or overwrite a replacement grant', async t => {
  const cipher = fakeCipher()
  const { db, accounts, app } = fixture(t, { cipher })
  const gate = Promise.withResolvers()
  const seal = cipher.seal
  cipher.seal = async value => { await gate.promise; return seal(value) }
  const stale = app.install(app.consume(app.begin()), grant, { id: 'former-member', name: '旧成员' }, accounts)
  app.disconnect()
  cipher.seal = seal
  await app.install(app.consume(app.begin()), grant, member, accounts)
  gate.resolve()
  await assert.rejects(stale, denied)
  assert.deepEqual(app.status(), { owner, label: '家庭成员', pending: false })
  assert.deepEqual(db.prepare('SELECT parent FROM assistant_parents').all().map(row => row.parent), [owner])
})

test('a persisted grant retains its label and resolves credentials only for its HA owner and revision', async t => {
  const { app, accounts, reopen, path } = fixture(t, { persistent: true })
  const ticket = app.begin()
  assert.equal(readFileSync(path).includes(ticket), false)
  await app.install(app.consume(ticket), grant, member, accounts)
  const { revision } = app.binding()
  const restored = reopen()
  assert.equal(readFileSync(path).includes(grant.refreshToken), false)
  assert.deepEqual(restored.app.status(), { owner, label: '家庭成员', pending: false })
  assert.equal(restored.app.active(owner, revision), true)
  assert.deepEqual(await restored.app.credentials(owner, revision), grant)
  for (const [who, version] of [[memberKey('other'), revision], [owner, 'old-revision']]) {
    assert.equal(restored.app.active(who, version), false)
    await assert.rejects(restored.app.credentials(who, version), denied)
  }
  restored.accounts.rememberMember(owner, '新显示名')
  assert.equal(restored.app.status().label, '新显示名')
})

test('disconnect during credential lookup invalidates in-flight results without affecting a later binding', async t => {
  const cipher = fakeCipher()
  const { app, accounts } = fixture(t, { cipher })
  await app.install(app.consume(app.begin()), grant, member, accounts)
  const { revision } = app.binding()
  const gate = Promise.withResolvers()
  const open = cipher.open
  cipher.open = async bytes => { await gate.promise; return open(bytes) }
  const pending = app.credentials(owner, revision)
  app.disconnect(revision)
  assert.equal(app.active(owner, revision), false)
  const replacement = { ...grant, refreshToken: 'fixture-replacement' }
  await app.install(app.consume(app.begin()), replacement, member, accounts)
  const next = app.binding().revision
  assert.notEqual(next, revision)
  app.disconnect(revision)
  gate.resolve()
  await assert.rejects(pending, denied)
  assert.deepEqual(await app.credentials(owner, next), replacement)
})

test('revocation survives an offline restart, coalesces concurrent retries and leaves the new grant active', async t => {
  const revokeGrant = t.mock.fn(async () => { throw new Error('offline') })
  const { app, accounts, reopen } = fixture(t, { persistent: true, revokeGrant })
  await app.install(app.consume(app.begin()), grant, member, accounts)
  const { revision } = app.binding()
  app.disconnect()
  app.disconnect()
  assert.deepEqual(app.status(), unbound)
  await assert.rejects(app.credentials(owner, revision), denied)
  await app.drain()
  assert.equal(revokeGrant.mock.callCount(), 1)
  const restored = reopen()
  const identity = { id: 'other-ha-owner', name: '其他成员' }
  await restored.app.install(restored.app.consume(restored.app.begin()), { ...grant, refreshToken: 'other-token' },
    identity, restored.accounts)
  revokeGrant.mock.mockImplementation(async () => {})
  await Promise.all([restored.app.drain(), restored.app.drain()])
  await restored.app.drain()
  assert.equal(revokeGrant.mock.callCount(), 2)
  assert.deepEqual(revokeGrant.mock.calls[1].arguments[0], { ...grant, owner, revision })
  assert.equal(restored.app.status().owner, memberKey(identity.id))
  assert.equal(restored.db.prepare('SELECT count(*) AS n FROM app_ha_revocations').get().n, 0)
})

test('a swapped encrypted envelope cannot be used for either login or revocation', async t => {
  const revokeGrant = t.mock.fn()
  const { app, accounts, db } = fixture(t, { revokeGrant })
  await app.install(app.consume(app.begin()), grant, member, accounts)
  app.disconnect()
  await app.install(app.consume(app.begin()), { ...grant, refreshToken: 'second-token' }, member, accounts)
  const { revision } = app.binding()
  const old = db.prepare('SELECT envelope FROM app_ha_revocations').get().envelope
  db.exec('UPDATE app_ha_revocations SET envelope=(SELECT envelope FROM app_ha_grant)')
  db.prepare('UPDATE app_ha_grant SET envelope=?').run(old)
  await assert.rejects(app.credentials(owner, revision), denied)
  await app.drain()
  assert.equal(revokeGrant.mock.callCount(), 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM app_ha_revocations').get().n, 1)
})

test('DPAPI protects the app grant across restarts and separates it from the remote access vault', {
  skip: process.platform !== 'win32', timeout: 30_000,
}, async t => {
  const { app, accounts, reopen, dir, path } = fixture(t, { persistent: true, cipher: appGrantCipher })
  await app.install(app.consume(app.begin()), grant, member, accounts)
  const { revision } = app.binding()
  const restored = reopen()
  assert.equal(readFileSync(path).includes(grant.refreshToken), false)
  assert.deepEqual(await restored.app.credentials(owner, revision), grant)
  const file = join(dir, 'mock-remote.dpapi')
  writeFileSync(file, restored.db.prepare('SELECT envelope FROM app_ha_grant').get().envelope)
  await assert.rejects(createVault(file).load(), /DPAPI/)
})
