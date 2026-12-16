#Requires -Version 5.1
# Shared by the three launchers. This file never starts a process by itself.
function Get-HouseholdRuntimeMode {
    param([string]$Node, [string]$EnvFile)
    $value = & $Node "--env-file-if-exists=$EnvFile" -p 'process.env.HOUSEHOLD_RUNTIME_MODE || String()'
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the dashboard runtime mode.' }
    if (!$value) { return 'compat' }
    if ($value -cnotin @('compat', 'hybrid')) { throw 'HOUSEHOLD_RUNTIME_MODE must be compat or hybrid.' }
    return $value
}

function Assert-HouseholdContainerOwner {
    param([string]$Docker, [string]$DockerContext, [string]$ContainerId, [string]$Label, [string]$Root)
    # Docker writes UTF-8. A hidden Windows PowerShell 5.1 process may decode
    # native stdout with the OEM code page, corrupting non-ASCII project paths.
    $previous = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $labels = & $Docker --context $DockerContext container inspect $ContainerId --format '{{json .Config.Labels}}'
        if ($LASTEXITCODE -ne 0 -or !$labels) { throw 'Could not read Home Assistant container labels.' }
    } finally {
        [Console]::OutputEncoding = $previous
    }
    $owner = ($labels | ConvertFrom-Json -ErrorAction Stop).$Label
    if ($owner -isnot [string] -or ![string]::Equals($owner, $Root, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The container name is already in use by another setup. Its container was left alone.'
    }
}

function Get-HouseholdDashboardProcess {
    param([string]$Root)
    $serverPath = Join-Path $Root 'web\server.mjs'
    # Windows PowerShell 5.1 Start-Process can append a space to the last
    # argument. Still require the exact script and the final standalone flag.
    $pattern = '"' + [regex]::Escape($serverPath) + '" --household-dashboard-windows[ \t]*$'
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -match $pattern }
}

function Get-HouseholdProcessHandle {
    param($Observed)
    $process = Get-Process -Id $Observed.ProcessId -ErrorAction SilentlyContinue
    if (!$process) { return }
    try {
        $null = $process.Handle
        $started = $process.StartTime.ToUniversalTime()
        $created = $Observed.CreationDate.ToUniversalTime()
        if ([Math]::Abs(($started - $created).TotalMilliseconds) -lt 2) { return $process }
    } catch [System.InvalidOperationException] {
        if (!$process.HasExited) { throw }
    }
    $process.Dispose()
}

function Enter-HouseholdLaunch {
    param([string]$Runtime)
    $null = [IO.Directory]::CreateDirectory($Runtime)
    $file = Join-Path $Runtime 'dashboard-launch.lock'
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ($true) {
        try {
            return [IO.File]::Open($file, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        } catch [IO.IOException] {
            if ([DateTime]::UtcNow -ge $deadline) { throw 'Another household command is still running.' }
            Start-Sleep -Milliseconds 250
        }
    }
}

# A new manual stop invalidates the current supervisor even during a restart delay.
function Get-HouseholdGeneration {
    param([string]$Runtime)
    $path = Join-Path $Runtime 'dashboard-supervisor.stop'
    if (![IO.File]::Exists($path)) { return 'initial' }
    return [IO.File]::ReadAllText($path)
}

function Stop-HouseholdSupervisor {
    param([string]$Runtime)
    $null = [IO.Directory]::CreateDirectory($Runtime)
    $path = Join-Path $Runtime 'dashboard-supervisor.stop'
    [IO.File]::WriteAllText($path, [Guid]::NewGuid().ToString(), [Text.Encoding]::ASCII)
}
