#Requires -Version 5.1
param([ValidateSet('Install', 'Uninstall', 'Status', 'Run')][string]$Action = 'Status')
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on Windows.' }

. (Join-Path $PSScriptRoot 'web\windows-lifecycle.ps1')
$runtime = Join-Path $PSScriptRoot 'runtime'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$hash = [Security.Cryptography.SHA256]::Create()
try {
    $inputBytes = [Text.Encoding]::UTF8.GetBytes($identity.User.Value + '|' + $PSScriptRoot.ToUpperInvariant())
    $suffix = [BitConverter]::ToString($hash.ComputeHash($inputBytes), 0, 8).Replace('-', '')
} finally {
    $hash.Dispose()
}
$taskName = "HouseholdDashboard-$suffix"

function Test-HouseholdAccount {
    # This deliberately runs as the installing user. Never print the vault data
    # or register a system account which cannot read the member's DPAPI keys.
    $node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
    $envFile = Join-Path $runtime 'dashboard.env'
    $null = Get-HouseholdRuntimeMode $node $envFile
    Push-Location -LiteralPath (Join-Path $PSScriptRoot 'web')
    try {
        $preflight = @'
import { createVault } from './auth/vault.mjs'
import { remoteSettings } from './network/remote-settings.mjs'
import { dirname, join } from 'node:path'
import { access } from 'node:fs/promises'
import 'node:sqlite'
for (const name of ['ws', 'httpxy', '@simplewebauthn/server', '@earendil-works/pi-agent-core']) {
    await access(new URL(import.meta.resolve(name)))
}
process.chdir('..')
const db = process.env.HOUSEHOLD_STATE_DB?.trim() || 'runtime/butler.sqlite'
await createVault(join(dirname(db), 'trusted-access.dpapi'), { household: true }).load()
const remote = remoteSettings(process.env)
if (remote.HOUSEHOLD_REMOTE_ORIGIN) await createVault(remote.HOUSEHOLD_REMOTE_VAULT || undefined).load()
'@
        $preflight | & $node "--env-file-if-exists=$envFile" --input-type=module -
        if ($LASTEXITCODE -ne 0) { throw 'Check Node dependencies, the vault location and the current Windows account.' }
    } finally {
        Pop-Location
    }
}

function Start-HouseholdSupervisor {
    $null = [IO.Directory]::CreateDirectory($runtime)
    $generation = Get-HouseholdGeneration $runtime
    $delays = @(5, 15, 45, 120)
    $restarts = 0
    $assistantRetries = 0
    $startup = Join-Path $PSScriptRoot 'start-windows.ps1'
    $log = Join-Path $runtime 'dashboard-supervisor.log'
    while ((Get-HouseholdGeneration $runtime) -ceq $generation) {
        $report = @{ HomeAssistantReady = $false }
        try {
            & $startup -SupervisorGeneration $generation -LaunchReport $report
        } catch {
            # Include only the exception type and line number. A command or
            # exception message can contain private configuration.
            Add-Content -LiteralPath $log -Value "$([DateTime]::UtcNow.ToString('o')) startup failed ($($_.Exception.GetType().Name) at line $($_.InvocationInfo.ScriptLineNumber))"
        }
        if ((Get-HouseholdGeneration $runtime) -cne $generation) { return }
        $instances = @(Get-HouseholdDashboardProcess $PSScriptRoot)
        if ($instances.Count -gt 1) { throw 'Multiple dashboards found. Automatic restart stopped.' }
        $process = $null
        if ($instances.Count -eq 1) { $process = Get-HouseholdProcessHandle $instances[0] }
        if ($process) {
            try {
                if (!$report.HomeAssistantReady -and $assistantRetries -lt $delays.Count) {
                    $delay = $delays[$assistantRetries++]
                    Add-Content -LiteralPath $log -Value "$([DateTime]::UtcNow.ToString('o')) retrying HA in $delay seconds $($report.Failure)"
                    Start-Sleep -Seconds $delay
                    continue
                }
                $since = [DateTime]::UtcNow
                while (!$process.WaitForExit(2000)) {
                    if ((Get-HouseholdGeneration $runtime) -cne $generation) { return }
                }
                if (([DateTime]::UtcNow - $since).TotalMinutes -ge 15) {
                    $restarts = 0
                    $assistantRetries = 0
                }
            } finally {
                $process.Dispose()
            }
        }
        if ((Get-HouseholdGeneration $runtime) -cne $generation) { return }
        if ($restarts -ge $delays.Count) {
            Add-Content -LiteralPath $log -Value "$([DateTime]::UtcNow.ToString('o')) restart limit reached"
            throw 'Automatic restart limit reached.'
        }
        $delay = $delays[$restarts++]
        Add-Content -LiteralPath $log -Value "$([DateTime]::UtcNow.ToString('o')) retrying dashboard in $delay seconds"
        Start-Sleep -Seconds $delay
    }
}

if ($Action -eq 'Run') {
    Start-HouseholdSupervisor
    return
}
$existing = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction SilentlyContinue
if ($Action -eq 'Status') {
    if ($existing) { $existing | Select-Object TaskName, State }
    else { Write-Host 'Household autostart is not installed for this account and project.' }
    return
}
$executable = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}" -Action Run' -f $PSCommandPath
if ($existing -and ($existing.Actions.Count -ne 1 -or $existing.Actions[0].Execute -ne $executable -or
        $existing.Actions[0].Arguments -ne $arguments)) {
    throw 'The scheduled task name belongs to another command. It was left alone.'
}
if ($Action -eq 'Uninstall') {
    if ($existing) {
        Stop-HouseholdSupervisor $runtime
        Unregister-ScheduledTask -TaskPath '\' -TaskName $taskName -Confirm:$false
    }
    Write-Host 'Automatic startup removed. Use stop-windows.ps1 to stop a running dashboard.'
    return
}

Test-HouseholdAccount
if (!$existing) {
    $launch = New-ScheduledTaskAction -Execute $executable -Argument $arguments -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    Register-ScheduledTask -TaskPath '\' -TaskName $taskName -Action $launch -Trigger $trigger `
        -Principal $principal -Settings $settings | Out-Null
}
Write-Host 'Automatic startup is configured for this account at its next sign-in.'
