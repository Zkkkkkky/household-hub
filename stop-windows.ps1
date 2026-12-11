#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on Windows.' }

$marker = '--household-dashboard-windows'
$server = Join-Path $PSScriptRoot 'web\server.mjs'
$commandPattern = '"' + [regex]::Escape($server) + '" ' + $marker + '$'
$dashboardProcesses = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -match $commandPattern }
foreach ($dashboardProcess in $dashboardProcesses) {
    $process = Get-Process -Id $dashboardProcess.ProcessId -ErrorAction SilentlyContinue
    if (!$process) { continue }
    try {
        # Hold the handle and check its start time in case the PID was reused.
        $null = $process.Handle
        $started = $process.StartTime.ToUniversalTime()
        $observed = $dashboardProcess.CreationDate.ToUniversalTime()
        if ([Math]::Abs(($started - $observed).TotalMilliseconds) -lt 2) {
            $process.Kill()
            if (!$process.WaitForExit(5000)) { throw 'The dashboard process did not exit.' }
        }
    } catch [System.InvalidOperationException] {
        if (!$process.HasExited) { throw }
    } finally {
        $process.Dispose()
    }
}
Write-Host 'Dashboard stopped.'

$docker = (Get-Command docker.exe -CommandType Application).Source
$dockerContext = 'desktop-linux'
$container = 'household-home-assistant'
$label = 'org.household-butler.project-directory'
$endpoint = & $docker context inspect $dockerContext --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -ne 'npipe:////./pipe/dockerDesktopLinuxEngine') {
    throw 'The local Docker Desktop Linux engine could not be identified.'
}
$containerId = & $docker --context $dockerContext container ls --all --no-trunc `
    --filter "name=^/$container$" --format '{{.ID}}'
if ($LASTEXITCODE -ne 0) { throw 'Could not look up the Home Assistant container.' }
if ($containerId) {
    $labels = & $docker --context $dockerContext container inspect $containerId --format '{{json .Config.Labels}}'
    if ($LASTEXITCODE -ne 0 -or !$labels -or ($labels | ConvertFrom-Json).$label -ne $PSScriptRoot) {
        throw 'The container name is already in use by another setup. Its container was left alone.'
    }
    & $docker --context $dockerContext container stop --timeout 30 $containerId | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not stop Home Assistant.' }
}
Write-Host 'Home Assistant stopped. Configuration and device data are kept.'
