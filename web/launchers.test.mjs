import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'household launch-'))
  t.after(async () => rm(cwd, { recursive: true, force: true }))
  await mkdir(join(cwd, 'web'))
  return cwd
}

const run = (file, args, cwd, options = {}) => spawnSync(file, args, {
  cwd, encoding: 'utf8', timeout: 15_000, windowsHide: true, ...options,
})

const shell = run('sh', ['-c', 'exit 0'], root).status === 0

test('POSIX launchers parse without executing services', { skip: !shell }, () => {
  for (const file of ['resume.sh', 'start-mac.sh', 'stop-mac.sh', 'web/dashboard.sh']) {
    const result = run('sh', ['-n', file], root)
    assert.equal(result.status, 0, result.stderr)
  }
})

test('Mac hybrid starts the dashboard before HA, compat fails closed and a different checkout is left alone', {
  skip: !shell,
}, async t => {
  const cwd = await fixture(t)
  for (const name of ['start-mac.sh', 'stop-mac.sh', 'web/dashboard.sh']) {
    const source = await readFile(join(root, name), 'utf8')
    await writeFile(join(cwd, name), source.replaceAll('\r\n', '\n'))
  }
  await mkdir(join(cwd, 'fakes'))
  const fake = (name, code) => writeFile(join(cwd, 'fakes', name), '#!/bin/sh\nset -eu\n' + code + '\n', { mode: 0o755 })
  await Promise.all([
    fake('uname', 'echo Darwin'),
    fake('node', 'case "$*" in *RUNTIME_MODE*) echo "$MODE" ;; *PAGE_PORT*) echo 8765 ;; *) echo sync >>events ;; esac'),
    fake('curl', 'case "$*" in */api/health*) test -e up || exit 1; echo \'{"service":"household-dashboard","status":"ok"}\' ;; esac'),
    fake('colima', 'echo "colima $*" >>events'),
    fake('docker', 'exit 1'),
    fake('launchctl', `case "$1" in
        list) test -e up || exit 1; cat up ;;
        submit) echo start >>events; printf '"%s/web/server.mjs"\\n' "$PWD" >up ;;
        remove) echo stop >>events ;;
        *) exit 1 ;;
    esac`),
    writeFile(join(cwd, 'resume.sh'), 'echo ha >>events\nexit 1\n'),
  ])
  const invoke = (mode, operation = 'start') => run('sh', ['-c',
    'PATH="$PWD/fakes:$PATH"; export PATH; sh ' + operation + '-mac.sh'], cwd, {
    env: { ...process.env, MODE: mode },
  })
  const log = () => readFile(join(cwd, 'events'), 'utf8')
  assert.notEqual(invoke('standalone').status, 0)
  assert.notEqual(invoke('compat').status, 0)
  assert.equal(await log(), 'sync\nha\n')
  const hybrid = invoke('hybrid')
  assert.equal(hybrid.status, 0, hybrid.stderr)
  assert.match(hybrid.stderr, /Home Assistant/)
  assert.equal(await log(), 'sync\nha\nstart\nsync\nha\n')
  const stop = invoke('hybrid', 'stop')
  assert.equal(stop.status, 0, stop.stderr)
  assert.ok((await log()).endsWith('stop\ncolima stop household\n'))
  const before = await log()
  await writeFile(join(cwd, 'up'), '"/another/app/web/server.mjs"\n')
  assert.notEqual(invoke('hybrid', 'stop').status, 0)
  assert.equal(await log(), before)
})

test('Windows PowerShell reads UTF-8 Docker labels under a legacy code page and rejects foreign containers', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = await fixture(t)
  await copyFile(join(root, 'web/windows-lifecycle.ps1'), join(cwd, 'web/windows-lifecycle.ps1'))
  // Emit raw UTF-8 on a native stdout pipe. No Docker install or endpoint is needed.
  const fakeDocker = [
    "const expected = ['--context', 'desktop-linux', 'container', 'inspect', 'fake-id', '--format', '{{json .Config.Labels}}']",
    'if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected)) process.exit(2)',
    "const label = 'org.household-butler.project-directory'",
    'const mode = process.env.FIXTURE_MODE',
    "if (mode !== 'empty') console.log(JSON.stringify(mode === 'missing' ? {} : { [label]: process.env.FIXTURE_ROOT }))",
    "if (mode === 'failed') process.exitCode = 1",
  ].join('\n')
  await writeFile(join(cwd, 'fake-docker.cjs'), fakeDocker)
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '. ./web/windows-lifecycle.ps1',
    'function Invoke-FakeDocker { & $env:FIXTURE_NODE ./fake-docker.cjs @args }',
    '[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(936)',
    "foreach ($mode in @('matching', 'foreign', 'missing', 'failed', 'empty')) {",
    '    $env:FIXTURE_MODE = $mode',
    '    $root = $env:FIXTURE_ROOT',
    "    if ($mode -eq 'foreign') { $root += '-other' }",
    '    $accepted = $false',
    '    try {',
    "        Assert-HouseholdContainerOwner Invoke-FakeDocker desktop-linux fake-id org.household-butler.project-directory $root",
    '        $accepted = $true',
    '    } catch {',
    "        if ($mode -eq 'matching') { throw }",
    '    }',
    '    if ($accepted -ne ($mode -eq "matching")) { throw "wrong owner check: $mode" }',
    '    if ([Console]::OutputEncoding.CodePage -ne 936) { throw "encoding leaked: $mode" }',
    '}',
  ].join('\n')
  await writeFile(join(cwd, 'fixture.ps1'), script)
  const result = run('powershell.exe', ['-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'RemoteSigned',
    '-File', './fixture.ps1'], cwd, {
    env: { ...process.env, FIXTURE_NODE: process.execPath, FIXTURE_ROOT: join(cwd, '项目 甲') },
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test('PowerShell 5.1 isolated launch order, project lock, stop handshake, timeout and generation cancellation', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = await fixture(t)
  const names = ['start-windows.ps1', 'stop-windows.ps1', 'autostart-windows.ps1', 'web/windows-lifecycle.ps1']
  for (const name of names) await copyFile(join(root, name), join(cwd, name))
  // Execute only the dispatch logic and the PID handshake with a fake process.
  // No real CIM, task scheduler, Docker endpoint or Node service is consulted.
  const script = `
$ErrorActionPreference = 'Stop'
foreach ($name in @('start-windows.ps1', 'stop-windows.ps1', 'autostart-windows.ps1', 'web/windows-lifecycle.ps1')) {
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $name), [ref]$null, [ref]$errors)
    if ($errors.Count) { throw $errors[0] }
    if ($name -eq 'start-windows.ps1') {
        $dispatch = [ScriptBlock]::Create($ast.EndBlock.Statements[-1].Extent.Text)
    }
    if ($name -eq 'stop-windows.ps1') {
        $stop = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -eq 'Stop-HouseholdDashboard'}, $true)
        . ([ScriptBlock]::Create($stop.Extent.Text))
    }
    if ($name -eq 'autostart-windows.ps1') {
        $supervisor = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
            $n.Name -eq 'Start-HouseholdSupervisor'}, $true)
        $source = $supervisor.Extent.Text.Replace('Start-Sleep', 'Wait-FakeDelay')
        $source = $source.Replace("Join-Path $([char]36)PSScriptRoot 'start-windows.ps1'", "'Invoke-FakeStartup'")
        if (!$source.Contains("'Invoke-FakeStartup'")) { throw 'missing supervisor fixture' }
        . ([ScriptBlock]::Create($source))
    }
}
. ./web/windows-lifecycle.ps1
$runtime = Join-Path $PSScriptRoot 'runtime'
function Get-CimInstance {
    param($ClassName, $Filter)
    $path = Join-Path $PSScriptRoot 'web\\server.mjs'
    $base = 'node "' + $path + '" --household-dashboard-windows'
    foreach ($line in @($base, ($base + ' '), ($base + ' --extra'), ($base + 'x'), ($base.Replace('server.mjs','another.mjs')))) {
        [pscustomobject]@{ CommandLine = $line }
    }
}
if (@(Get-HouseholdDashboardProcess $PSScriptRoot).Count -ne 2) { throw 'dashboard command line ownership regression' }
function Start-HouseholdDashboard { $script:events += 'D' }
function Start-HouseholdAssistant { $script:events += 'H'; if ($fail) { throw 'fake offline' } }
$generation = Get-HouseholdGeneration $runtime
$runtimeMode = 'compat'
$guard = Enter-HouseholdLaunch $runtime
$events = ''
& $dispatch
if ($events -ne 'HD') { throw 'compat order' }
$events = ''
$runtimeMode = 'hybrid'
$fail = $true
$guard = Enter-HouseholdLaunch $runtime
& $dispatch
if ($events -ne 'DH') { throw 'hybrid order' }
$events = ''
Stop-HouseholdSupervisor $runtime
$guard = Enter-HouseholdLaunch $runtime
& $dispatch
if ($events) { throw 'stop must cancel pending supervisor launch' }
function Get-HouseholdDashboardProcess { [pscustomobject]@{ ProcessId = 41414141 } }
function Get-HouseholdProcessHandle {
    $p = [pscustomobject]@{ Id = 41414141; HasExited = $false }
    $p | Add-Member ScriptMethod WaitForExit {
        param($delay)
        $path = Join-Path $runtime 'dashboard-stop-41414141'
        if ([IO.File]::ReadAllText($path) -cne '41414141') { throw 'wrong stop request' }
        $script:events += "W$delay"
        return $graceful -or $delay -eq 5000
    }
    $p | Add-Member ScriptMethod Kill { $script:events += 'K' }
    $p | Add-Member ScriptMethod Dispose { $script:events += 'X' }
    return $p
}
$graceful = $true
Stop-HouseholdDashboard
if ($events -ne 'W30000X') { throw "unexpected force stop $events" }
$events = ''
$graceful = $false
Stop-HouseholdDashboard
if ($events -ne 'W30000KW5000X') { throw "incorrect timeout $events" }
if (!(Test-Path -LiteralPath "$runtime/dashboard-unclean-41414141")) { throw 'missing incident marker' }
function Get-HouseholdDashboardProcess { return }
function Wait-FakeDelay { param($Seconds) $script:events += "W$Seconds" }
function Invoke-FakeStartup {
    param($SupervisorGeneration, $LaunchReport)
    $script:events += 'S'
    if ($cancelStartup) { Stop-HouseholdSupervisor $runtime }
    throw 'simulated launch failure'
}
$events = ''
try {
    Start-HouseholdSupervisor
    throw 'restart limit missing'
} catch {
    if ($_.Exception.Message -ne 'Automatic restart limit reached.') { throw }
}
if ($events -ne 'SW5SW15SW45SW120S') { throw "unexpected restart budget $events" }
$events = ''
$cancelStartup = $true
Start-HouseholdSupervisor
if ($events -ne 'S') { throw 'manual stop must suppress a restart' }
`
  await writeFile(join(cwd, 'fixture.ps1'), script)
  const result = run('powershell.exe', ['-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'RemoteSigned',
    '-File', './fixture.ps1'], cwd)
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

test('Windows install preflight resolves the ESM dependencies from web before touching the key store', async () => {
  const script = await readFile(join(root, 'autostart-windows.ps1'), 'utf8')
  const preflight = script.split("$preflight = @'")[1].split("\n'@")[0]
  const code = preflight.split("process.chdir('..')")[0]
  assert.ok(code.includes('import.meta.resolve'))
  assert.doesNotMatch(code, /\.load\(|remoteSettings\(/)
  const result = run(process.execPath, ['--input-type=module', '-'], join(root, 'web'), { input: code })
  assert.equal(result.status, 0, result.stderr)
})
