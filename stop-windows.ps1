#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on Windows.' }

. (Join-Path $PSScriptRoot 'web\windows-lifecycle.ps1')
$runtime = Join-Path $PSScriptRoot 'runtime'
$node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
$runtimeMode = Get-HouseholdRuntimeMode $node (Join-Path $runtime 'dashboard.env')

function Stop-HouseholdDashboard {
    foreach ($observed in Get-HouseholdDashboardProcess $PSScriptRoot) {
        $process = Get-HouseholdProcessHandle $observed
        if (!$process) { continue }
        try {
            $number = [string]$process.Id
            $file = Join-Path $runtime "dashboard-stop-$number"
            [IO.File]::WriteAllText($file, $number, [Text.Encoding]::ASCII)
            if (!$process.WaitForExit(30000)) {
                # A previous release may not understand the file request.
                # Leave an incident marker. Never replay unconfirmed commands.
                $incident = Join-Path $runtime "dashboard-unclean-$number"
                [IO.File]::WriteAllText($incident, [DateTime]::UtcNow.ToString('o'), [Text.Encoding]::ASCII)
                Write-Warning "Dashboard did not finish shutdown. Check unresolved operations after restart."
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
}

function Stop-HouseholdAssistant {
    $docker = (Get-Command docker.exe -CommandType Application -TotalCount 1).Source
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
        Assert-HouseholdContainerOwner $docker $dockerContext $containerId $label $PSScriptRoot
        & $docker --context $dockerContext container stop --timeout 30 $containerId | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not stop Home Assistant.' }
    }
    Write-Host 'Home Assistant stopped. Configuration and device data are kept.'
}

Stop-HouseholdSupervisor $runtime
$guard = Enter-HouseholdLaunch $runtime
try {
    Stop-HouseholdDashboard
    if ($runtimeMode -eq 'hybrid') {
        try {
            Stop-HouseholdAssistant
        } catch {
            Write-Warning "Home Assistant stop could not be confirmed. $($_.Exception.Message)"
        }
    } else {
        Stop-HouseholdAssistant
    }
} finally {
    $guard.Dispose()
}
