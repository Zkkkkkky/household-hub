import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

// Run the real HTTP listener with a private state store. The child may accept
// loopback requests but must never attempt an outbound HA, cloud or model call.
const bootstrap = `
  import { createServer, Socket } from 'node:net'
  import { once } from 'node:events'
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  process.env.HOUSEHOLD_PAGE_PORT = String(probe.address().port)
  await new Promise(resolve => probe.close(resolve))
  Socket.prototype.connect = function () {
    process.send('outbound')
    throw new Error('Unexpected outgoing network connection during isolated startup')
  }
  process.once('disconnect', () => process.exit(2))
  process.once('message', signal => {
    if (signal === 'stop' && !process.emit('SIGTERM')) process.exit(3)
  })
  await import(${JSON.stringify(new URL('./server.mjs', import.meta.url).href)})
`

test('hybrid boots without HA, serves V3 assets, protects member APIs and exits cleanly', { timeout: 30_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'household-hybrid-'))
  const dbPath = join(dir, 'test.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))
  await Promise.all(['skills', 'plugins', 'persona'].map(name => mkdir(join(dir, name))))
  const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
    cwd: dir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    // No inherited application settings, proxy, model credentials or NODE_OPTIONS.
    env: {
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, USERPROFILE: dir }),
      HOME: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
      HOUSEHOLD_RUNTIME_MODE: 'hybrid',
      HOUSEHOLD_STATE_DB: dbPath,
      HOUSEHOLD_SKILLS_DIR: join(dir, 'skills'),
      HOUSEHOLD_PLUGINS_DIR: join(dir, 'plugins'),
      HOUSEHOLD_PERSONA_DIR: join(dir, 'persona'),
    },
  })
  const exited = once(child, 'exit')
  const messages = []
  child.on('message', item => messages.push(item))
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-2048) })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  })
  const output = createInterface({ input: child.stdout })
  const ready = new Promise(resolve => output.on('line', line => {
    const match = line.match(/^家庭管家 (http:\/\/127\.0\.0\.1:\d+)\/$/)
    if (match) resolve(match[1])
  }))
  const origin = await Promise.race([
    ready, exited.then(([code]) => { throw new Error('Service exited before readiness (' + code + '): ' + errors) }),
  ])
  const request = (path, method = 'GET', from = origin) => fetch(origin + path, {
    method, redirect: 'manual', signal: AbortSignal.timeout(3000),
    ...(method === 'POST' && { headers: { Origin: from, 'Content-Type': 'application/json' }, body: '{}' }),
  })
  const health = await request('/api/health')
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { service: 'household-dashboard', status: 'ok' })
  const guest = await request('/api/session')
  assert.equal(guest.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await guest.json(), { authenticated: false })
  for (const path of ['/api/devices', '/api/events', '/api/memories', '/api/chat/history', '/api/camera-settings', '/api/system/status', '/api/catalog', '/api/direct']) {
    const response = await request(path)
    assert.equal(response.status, 401, path)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    await response.body.cancel()
  }
  for (const [path, expected, from] of [
    ['/api/devices/control', 401], ['/api/chat', 401], ['/api/system/timings', 401],
    ['/api/devices/control', 403, 'https://other.invalid'],
    ['/api/catalog', 401], ['/api/direct', 401], ['/api/direct', 403, 'https://other.invalid'],
    ['/api/remote/login/options', 404], ['/api/trusted/login/options', 404],
  ]) {
    const response = await request(path, 'POST', from)
    assert.equal(response.status, expected, path)
    await response.body.cancel()
  }

  const assets = {
    'text/html': ['index.html', 'offline.html'],
    'text/javascript': ['app.js', 'sw.js', 'system.js', 'trusted.js', 'device-view.js', 'camera-settings.js', 'omni.js', 'catalog.js'],
    'text/css': ['trusted.css', 'offline.css', 'catalog.css'],
    'application/manifest+json': ['manifest.webmanifest'],
    'image/png': ['icon-192.png', 'icon-512.png'],
  }
  for (const [type, files] of Object.entries(assets)) {
    for (const file of files) {
      const response = await request(file === 'index.html' ? '/' : '/' + file)
      assert.equal(response.status, 200, file)
      assert.equal(response.headers.get('content-type')?.split(';')[0], type, file)
      const source = await readFile(new URL('./public/' + file, import.meta.url))
      assert.ok(source.length > 0 && source.equals(Buffer.from(await response.arrayBuffer())), file)
    }
  }

  // Sending SIGTERM via ChildProcess.kill is a forced termination on Windows.
  // IPC drives the registered signal handler in that child only.
  if (process.platform === 'win32') child.send('stop')
  else child.kill('SIGTERM')
  assert.deepEqual(await exited, [0, null], errors)
  assert.deepEqual(messages, [])
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    assert.equal(db.prepare('SELECT COUNT(*) count FROM conversation_turns').get().count, 0)
  } finally {
    db.close()
  }
})
