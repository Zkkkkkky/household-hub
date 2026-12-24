import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { knownVoice } from '../omni-voices.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { transaction } from '../memory-manager.mjs'

const derive = promisify(scrypt)
const cost = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const defaults = { thinking: false, autoSpeak: false, voice: '' }

function fail(message, status = 400) {
  throw new HomeAssistantError(message, status)
}

function accountName(input) {
  const name = typeof input === 'string' ? input.normalize('NFKC').trim() : ''
  if (!/^[\p{Script=Han}A-Za-z0-9 _-]{1,24}$/u.test(name)) fail('账号名限 1 到 24 个中英文、数字、空格、下划线或短横线。')
  return name
}

function password(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 256 ||
      [...input].length < 8 || [...input].length > 128) fail('密码长度须为 8 到 128 个字符。')
  return input
}

export async function passwordVerifier(value) {
  const salt = randomBytes(16)
  return { salt, verifier: await derive(password(value), salt, 64, cost) }
}

// An assistant login is scoped to its HA member. Device-specific permissions
// are resolved by account owner and cannot expand the parent's HA grant.
export function createAssistantAccounts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS assistant_accounts (
    parent TEXT NOT NULL, owner TEXT PRIMARY KEY, name TEXT NOT NULL,
    salt BLOB NOT NULL, verifier BLOB NOT NULL, version INTEGER NOT NULL DEFAULT 1,
    UNIQUE(parent, name COLLATE NOCASE)
  );
  CREATE TABLE IF NOT EXISTS assistant_preferences (
    owner TEXT PRIMARY KEY, thinking INTEGER NOT NULL, auto_speak INTEGER NOT NULL, voice TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS assistant_parents (
    parent TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '', protected INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO assistant_parents(parent, protected) SELECT DISTINCT parent, 1 FROM assistant_accounts;`)
  // Keep protection independent of any one account. Deleting even the last
  // account must never reopen the HA user's original private archive.
  const parentState = db.prepare('SELECT protected, label FROM assistant_parents WHERE parent=?')
  const hasLogin = db.prepare('SELECT 1 FROM assistant_accounts WHERE parent=? LIMIT 1')
  const register = db.prepare(`INSERT INTO assistant_parents(parent,label) VALUES(?,?)
    ON CONFLICT(parent) DO UPDATE SET label=excluded.label WHERE excluded.label<>''`)
  const active = db.prepare('SELECT name FROM assistant_accounts WHERE parent=? AND owner=? AND version=?')
  const lookup = db.prepare('SELECT * FROM assistant_accounts WHERE parent=? AND name=? COLLATE NOCASE')
  const insert = db.prepare('INSERT INTO assistant_accounts(parent,owner,name,salt,verifier) VALUES(?,?,?,?,?)')
  const change = db.prepare('UPDATE assistant_accounts SET salt=?, verifier=?, version=version+1 WHERE parent=? AND owner=? AND version=?')
  const read = db.prepare('SELECT * FROM assistant_preferences WHERE owner=?')
  const write = db.prepare('INSERT OR REPLACE INTO assistant_preferences(owner,thinking,auto_speak,voice) VALUES(?,?,?,?)')
  const attempts = new Map()
  let hashing = 0

  function rememberMember(parent, name) {
    if (!/^member:[a-f0-9]{64}$/.test(parent)) return
    const label = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : ''
    const current = parentState.get(parent)
    if (!current || (label && current.label !== label)) register.run(parent, label)
  }

  function setupRequired(parent) {
    return Boolean(parent && parentState.get(parent)?.protected && !hasLogin.get(parent))
  }

  function resolve(session) {
    const { owner: parent, assistant } = session
    if (!parent) return null
    // Preserve the old owner's exact key. Once claimed, every entry path,
    // including a restored passkey session, requires a separate unlock.
    if (!parentState.get(parent)?.protected) return { owner: parent, protected: false, name: '' }
    const row = assistant && active.get(parent, assistant.owner, assistant.version)
    return row ? { owner: assistant.owner, protected: true, name: row.name } : null
  }

  function view(session, secure) {
    const account = resolve(session)
    const row = account && read.get(account.owner)
    return {
      sessionStamp: session.sessionStamp, available: true, secure,
      protected: account?.protected ?? true, locked: !account, name: account?.name || '',
      setupRequired: !account && setupRequired(session.owner),
      preferences: row ? { thinking: Boolean(row.thinking), autoSpeak: Boolean(row.auto_speak),
        voice: knownVoice(row.voice) ? row.voice : '' } : { ...defaults },
    }
  }

  // Called only by the native administration process. The dashboard has
  // no registration API, including on its loopback listener.
  async function provision(parent, input, checkCurrent = () => {}) {
    const state = parentState.get(parent)
    if (!state) fail('请选择已连接过家庭管家的 Home Assistant 成员。')
    const name = accountName(input.name)
    const { salt, verifier } = await passwordVerifier(input.password)
    return transaction(db, () => {
      checkCurrent()
      const first = !state.protected
      if (first && parentState.get(parent)?.protected) fail('首个账号已经创建，请刷新后重试。', 409)
      if (lookup.get(parent, name)) fail('这个账号名已被使用。', 409)
      const owner = first ? parent : 'member:assistant_' + randomUUID()
      insert.run(parent, owner, name, salt, verifier)
      if (first) db.prepare('UPDATE assistant_parents SET protected=1 WHERE parent=?').run(parent)
      return { owner, version: 1, first }
    })
  }

  function preferences(session, patch) {
    const account = resolve(session)
    if (!account) fail('请先登录管家账号。', 423)
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
        Object.entries(patch).some(([key, value]) => key === 'voice' ? value !== '' && !knownVoice(value) :
          !['thinking', 'autoSpeak'].includes(key) || typeof value !== 'boolean')) fail('个人偏好无效。')
    const next = { ...view(session, true).preferences, ...patch }
    write.run(account.owner, Number(next.thinking), Number(next.autoSpeak), next.voice)
  }

  async function authenticate(session, input, checkCurrent) {
    const parent = session.owner
    const account = resolve(session)
    const { action } = input
    if (!parent || !['login', 'changePassword'].includes(action)) fail('无效的账号操作。')
    if (action === 'changePassword' && !account?.protected) fail('请先登录管家账号。', 423)
    const name = action === 'changePassword' ? account.name : accountName(input.name)
    const next = password(input.password)
    const previous = action === 'changePassword' ? password(input.oldPassword) : next
    const now = Date.now()
    for (const [key, value] of attempts) if (value.until <= now) attempts.delete(key)
    const bucket = attempts.get(parent) || { count: 0, until: now + 60000 }
    if (bucket.count >= 8 || hashing >= 4) fail('尝试过于频繁，请稍后再试。', 429)
    attempts.set(parent, bucket)
    bucket.count++
    hashing++
    try {
      const row = lookup.get(parent, name)
      const hash = await derive(previous, row?.salt || randomBytes(16), 64, cost)
      checkCurrent()
      if (!row || !timingSafeEqual(hash, row.verifier)) fail('账号名或密码不正确。', 403)
      if (!active.get(parent, row.owner, row.version)) fail('账号已变化，请重新登录。', 409)
      if (action === 'login') {
        bucket.count--
        return { owner: row.owner, version: row.version }
      }
      const { salt, verifier } = await passwordVerifier(next)
      checkCurrent()
      if (!change.run(salt, verifier, parent, row.owner, row.version).changes) fail('账号已变化，请重新登录。', 409)
      bucket.count--
      return { owner: row.owner, version: row.version + 1 }
    } finally {
      hashing--
    }
  }
  return { resolve, view, preferences, authenticate, rememberMember, provision, setupRequired,
    hasAccounts: parent => Boolean(hasLogin.get(parent)) }
}
