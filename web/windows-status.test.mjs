import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

test('Windows status probes distinguish a working login from a stopped or unresponsive service', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'household status-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const switches = ['1', '0', null, 'yes', '1']
  const browserLogin = ['0', '1', '1,0', null, '1']
  const health = [...Array(4).fill('{"service":"household-dashboard","status":"ok"}'), '{"service":"other","status":"ok"}']
  const login = [...Array(4).fill('<html><ha-authorize></ha-authorize></html>'), '<html>Foreign service</html>']
  const server = createServer((request, response) => {
    const replies = { '/api/health': health, '/auth/authorize': login }[request.url]
    if (!replies?.length) return response.destroy()
    if (replies === health) {
      const flag = switches.shift()
      if (flag) response.setHeader('X-Household-Transfers', flag)
      const enabled = browserLogin.shift()
      if (enabled) response.setHeader('X-Household-Android-Browser-Login', enabled)
    }
    response.end(replies.shift())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const port = server.address().port
  const source = await readFile(new URL('windows-status.ps1', import.meta.url), 'utf8')
  const local = source.replace('127.0.0.1:8123/', '127.0.0.1:' + port + '/')
  assert.notEqual(local, source)
  await writeFile(join(cwd, 'windows-status.ps1'), local)
  await copyFile(new URL('windows-lifecycle.ps1', import.meta.url), join(cwd, 'windows-lifecycle.ps1'))
  // Neither CIM nor Docker should touch the real machine. Once the queued
  // responses are exhausted, later connections close without a status.
  const checks = `
$ErrorActionPreference = 'Stop'
. ./windows-status.ps1
$project = Join-Path $PSScriptRoot 'test folder'
$endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine'
$lookups = 0
function Get-HouseholdDashboardProcess {
    param($Root)
    $script:lookups++
    if ($Root -cne $project -or $denied) { throw 'Access denied' }
    if ($running) { return 42 }
}
function Test-HouseholdEnginePipe {
    $script:lookups++
    return $engine
}
function Read-HouseholdDockerStatus {
    param($Arguments)
    if (!$engine) { throw 'Engine offline' }
    if ($Arguments -like 'context inspect desktop-linux *') { return $endpoint }
    if ($Arguments -notlike '--context desktop-linux container ls *household-home-assistant*') { throw 'Unexpected query' }
    if ($denied) { throw 'Timeout' }
    return $container
}
function Assert-ServiceStatus {
    param($Dashboard, $Assistant, $Transfers, $AndroidBrowserLogin)
    $items = @(Get-HouseholdStatus -Root $project -Port ${port})
    if ($items.Count -ne 1 -or $items[0].Dashboard -cne $Dashboard -or $items[0].Assistant -cne $Assistant -or
        $items[0].Transfers -cne $Transfers -or $items[0].AndroidBrowserLogin -cne $AndroidBrowserLogin) {
        throw "Expected $Dashboard and $Assistant, got $($items | ConvertTo-Json -Compress)"
    }
}
Assert-ServiceStatus ready ready '1' '0'
Assert-ServiceStatus ready ready '0' '1'
Assert-ServiceStatus ready ready
Assert-ServiceStatus ready ready
Assert-ServiceStatus unknown unknown
if ($lookups) { throw 'Unexpected Docker or process lookup on responding ports' }
Assert-ServiceStatus stopped stopped
$running = $engine = $true
$container = "running|$project"
Assert-ServiceStatus unresponsive unresponsive
$container = "exited|$project"
Assert-ServiceStatus unresponsive stopped
$container = 'running|other project'
Assert-ServiceStatus unresponsive unknown
$container = ''
Assert-ServiceStatus unresponsive stopped
$endpoint = 'unexpected'
Assert-ServiceStatus unresponsive unknown
$endpoint = 'npipe:////./pipe/dockerDesktopLinuxEngine'
$denied = $true
Assert-ServiceStatus unknown unknown
`
  await writeFile(join(cwd, 'fixture.ps1'), checks)
  await promisify(execFile)('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', './fixture.ps1',
  ], { cwd, windowsHide: true, timeout: 15_000 })
  assert.deepEqual([...health, ...login], [])
})
