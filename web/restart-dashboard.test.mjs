import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('Windows dashboard-only reload respects ownership, supervisor handoff, shutdown and readiness', {
  skip: process.platform !== 'win32',
}, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'household restart-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const root = join(tmp, 'project 甲')
  const web = join(root, 'web')
  await mkdir(web, { recursive: true })
  await mkdir(join(root, 'runtime'))
  await writeFile(join(web, 'server.mjs'), '')
  await copyFile(new URL('restart-dashboard.ps1', import.meta.url), join(web, 'restart-dashboard.ps1'))
  const lifecycle = await readFile(new URL('windows-lifecycle.ps1', import.meta.url), 'utf8')
  // The real ownership matcher and locks run in a private folder. All process,
  // network, timing and command discovery operations are simulated.
  const fakes = `
function Get-Command {
    param($Name, $CommandType, $TotalCount)
    if ($Name -eq 'node.exe') { return [pscustomobject]@{Source='Read-FakePort'} }
    if ($Name -eq 'curl.exe') { return [pscustomobject]@{Source='Read-FakeHealth'} }
    throw 'Unexpected command'
}
function Read-FakePort {
    if ($args[0] -ne "--env-file-if-exists=$envFile") { throw 'wrong env file' }
    Set-Variable -Scope 1 -Name LASTEXITCODE -Value 0
    if ($args[-1] -eq '--check-dashboard-startup') {
        if ($case.name -eq 'brokenModule') { Set-Variable -Scope 1 -Name LASTEXITCODE -Value 1 }
        return
    }
    if ($case.name -eq 'badPort') { return 65536 }
    return 12345
}
function Get-CimInstance {
    param($ClassName, $Filter)
    if ($Filter -eq 'ProcessId = 77') {
        $path = Join-Path $root 'autostart-windows.ps1'
        if (!$case.managed) { $path = 'C:\\elsewhere\\autostart-windows.ps1' }
        return [pscustomobject]@{ Name='powershell.exe'; CreationDate=$created.AddMinutes(-1)
            CommandLine='powershell.exe -File "' + $path + '" -Action Run' }
    }
    if ($Filter -ne "Name = 'node.exe'") { throw 'Unexpected query' }
    if ($case.stopped -and !$case.new) { return }
    $id = if ($case.new) { $case.id + 1 } else { $case.id }
    $command = 'node "' + $server + '" --household-dashboard-windows'
    if ($case.name -eq 'foreign') { $command = 'node "other" --household-dashboard-windows' }
    $item = [pscustomobject]@{ProcessId=$id; ParentProcessId=77; CommandLine=$command; CreationDate=$created}
    if ($case.name -eq 'duplicate') { $item }
    $item
}
function Get-Process {
    param($Id, $ErrorAction)
    $start = if ($case.name -eq 'reused') { $created.AddSeconds(5) } else { $created }
    $process = [pscustomobject]@{Id=$Id; HasExited=$false; Handle=1; StartTime=$start}
    $process | Add-Member ScriptMethod WaitForExit {
        param($milliseconds)
        $marker = Join-Path $runtime "dashboard-stop-$($this.Id)"
        if ($milliseconds -ne 30000 -or [IO.File]::ReadAllText($marker) -cne [string]$case.id) { throw 'Invalid stop' }
        $case.waited = $true
        if ($case.name -eq 'timeout') { return $false }
        if ($case.name -eq 'cancelled') { $case.cancelled = $true }
        $case.stopped = $true
        return $true
    }
    $process | Add-Member ScriptMethod Kill { $case.killed = $true }
    $process | Add-Member ScriptMethod Dispose {}
    return $process
}
function Get-HouseholdGeneration {
    if ($case.cancelled) { return 'changed' }
    return 'initial'
}
function Start-Process {
    param($FilePath, $WorkingDirectory, $ArgumentList, $WindowStyle, $RedirectStandardOutput, $RedirectStandardError, [switch]$PassThru)
    $case.launched = $true
    $expected = '--env-file-if-exists="' + $envFile + '" "' + $server + '" --household-dashboard-windows'
    if (!$case.stopped -or $case.managed -or $FilePath -ne 'Read-FakePort' -or !$PassThru -or
        $WindowStyle -ne 'Hidden' -or $WorkingDirectory -ne $root -or $ArgumentList -cne $expected -or
        $RedirectStandardOutput -ne (Join-Path $runtime 'dashboard-windows.log') -or
        $RedirectStandardError -ne (Join-Path $runtime 'dashboard-windows-error.log')) { throw 'Invalid launch' }
    $case.new = $true
    Get-Process -Id ($case.id + 1)
}
function Read-FakeHealth {
    $case.probes++
    if ($args[-1] -cne 'http://127.0.0.1:12345/api/health') { throw 'Wrong port' }
    # Fails if the original launch lock is still held.
    [IO.File]::Open((Join-Path $runtime 'dashboard-launch.lock'), 'Open', 'ReadWrite', 'None').Dispose()
    if ($case.probes -eq 1) {
        Set-Variable -Scope 1 -Name LASTEXITCODE -Value 7
        return
    }
    if ($case.managed) { $case.new = $true }
    Set-Variable -Scope 1 -Name LASTEXITCODE -Value 0
    return '{"service":"household-dashboard","status":"ok"}'
}
function Start-Sleep { if ($case.probes -gt 1) { throw 'Unexpected retry' } }
function Get-NetTCPConnection {
    param($State, $LocalAddress, $LocalPort, $OwningProcess)
    if ($case.name -eq 'listenerFailure') { throw 'never-echo-this-secret' }
    $case.listener = $State -eq 'Listen' -and $LocalAddress -eq '127.0.0.1' -and $LocalPort -eq 12345 -and $OwningProcess -eq $case.id + 1
    return $case.listener
}
`
  await writeFile(join(web, 'windows-lifecycle.ps1'), lifecycle + '\n' + fakes)
  const harness = `
$ErrorActionPreference = 'Stop'
$created = [DateTime]::Now
$index = 0
foreach ($name in 'manual','managed','badPort','brokenModule','foreign','duplicate','reused','timeout','cancelled','listenerFailure','busy') {
    $case = @{name=$name;managed=($name -eq 'managed');id=(40000 + $index++);probes=0}
    $lock = $null
    if ($name -eq 'busy') { $lock = [IO.File]::Open((Join-Path $PSScriptRoot 'runtime\\dashboard-restart.lock'),'OpenOrCreate','ReadWrite','None') }
    try {
        & ./web/restart-dashboard.ps1
        $case.code = $LASTEXITCODE
    } finally { if ($lock) { $lock.Dispose() } }
    $case | ConvertTo-Json -Compress
}
exit 0
`
  await writeFile(join(root, 'fixture.ps1'), harness)
  const result = spawnSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', './fixture.ps1',
  ], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15_000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.doesNotMatch(result.stderr + result.stdout, /never-echo-this-secret/)
  const cases = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(cases.length, 11)
  for (const info of cases) {
    const ok = ['manual', 'managed'].includes(info.name)
    assert.equal(info.code, ok ? 0 : 1, JSON.stringify(info))
    assert.equal(Boolean(info.waited), ok || ['timeout', 'cancelled', 'listenerFailure'].includes(info.name), info.name)
    assert.equal(Boolean(info.launched), ['manual', 'listenerFailure'].includes(info.name), info.name)
    assert.equal(Boolean(info.listener), ok, info.name)
    assert.ok(!info.killed, info.name)
  }
})
