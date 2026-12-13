#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on Windows.' }

$projectRoot = $PSScriptRoot
$runtime = Join-Path $projectRoot 'runtime'
$config = Join-Path $runtime 'config'
$envFile = Join-Path $runtime 'dashboard.env'
$server = Join-Path $projectRoot 'web\server.mjs'
$container = 'household-home-assistant'
$label = 'org.household-butler.project-directory'
$dockerContext = 'desktop-linux'
$homeAssistantUrl = 'http://127.0.0.1:8123/'
$node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
$docker = (Get-Command docker.exe -CommandType Application -TotalCount 1).Source
$curl = (Get-Command curl.exe -CommandType Application -TotalCount 1).Source

function Test-Dashboard {
    param([string]$Url = $dashboardUrl)
    $body = & $curl --noproxy '*' --silent --fail --max-time 2 "$Url/api/health"
    return ($LASTEXITCODE -eq 0 -and $body -ceq '{"service":"household-dashboard","status":"ok"}')
}

$port = & $node "--env-file-if-exists=$envFile" -p 'Number(process.env.HOUSEHOLD_PAGE_PORT ?? 8765)'
if ($LASTEXITCODE -ne 0 -or $port -notmatch '^[0-9]+$' -or [int]$port -lt 1024 -or [int]$port -gt 65535) {
    throw 'Use Node.js 22.19+ or 24+ and a dashboard port between 1024 and 65535.'
}
$dashboardUrl = "http://127.0.0.1:$port"

$endpoint = & $docker context inspect $dockerContext --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -ne 'npipe:////./pipe/dockerDesktopLinuxEngine') {
    throw 'Start Docker Desktop with its local Linux container engine.'
}
$engine = & $docker --context $dockerContext info --format '{{.OSType}}'
if ($LASTEXITCODE -ne 0 -or $engine -ne 'linux') {
    throw 'The local Docker Desktop Linux engine is unavailable.'
}

$containerId = & $docker --context $dockerContext container ls --all --no-trunc `
    --filter "name=^/$container$" --format '{{.ID}}'
if ($LASTEXITCODE -ne 0) { throw 'Could not look up the Home Assistant container.' }
if ($containerId) {
    $labels = & $docker --context $dockerContext container inspect $containerId --format '{{json .Config.Labels}}'
    if ($LASTEXITCODE -ne 0 -or !$labels -or ($labels | ConvertFrom-Json).$label -ne $projectRoot) {
        throw 'The container name is already in use by another setup. Its container was left alone.'
    }
}

& $node (Join-Path $projectRoot 'home-assistant\sync-components.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Could not synchronize the Home Assistant integrations.' }

if ($containerId) {
    & $docker --context $dockerContext container start $containerId | Out-Null
} else {
    # Only Ecovacs reads this value. Empty means a direct HTTPS connection.
    $proxyOptions = @('--env', 'HOUSEHOLD_ECOVACS_PROXY=')
    if ($env:HOUSEHOLD_ECOVACS_PROXY) { $proxyOptions = @('--env', 'HOUSEHOLD_ECOVACS_PROXY') }
    if ($env:HOUSEHOLD_XIAOMI_PROXY) { $proxyOptions += @('--env', 'HOUSEHOLD_XIAOMI_PROXY') }
    if ($env:HOUSEHOLD_PHILIPS_WATER_PROXY) { $proxyOptions += @('--env', 'HOUSEHOLD_PHILIPS_WATER_PROXY') }
    & $docker --context $dockerContext run --detach --name $container `
        --label "$label=$projectRoot" --publish '127.0.0.1:8123:8123' `
        --volume "${config}:/config" @proxyOptions 'ghcr.io/home-assistant/home-assistant:2026.12.1' | Out-Null
}
if ($LASTEXITCODE -ne 0) { throw 'Could not start Home Assistant.' }

$homeAssistantReady = $false
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    & $curl --noproxy '*' --silent --fail --max-time 2 --output NUL $homeAssistantUrl
    if ($LASTEXITCODE -eq 0) { $homeAssistantReady = $true; break }
    Start-Sleep -Seconds 1
}
if (!$homeAssistantReady) {
    throw "Home Assistant did not respond at $homeAssistantUrl. Check the household-home-assistant container logs."
}

$marker = '--household-dashboard-windows'
$commandPattern = '"' + [regex]::Escape($server) + '" ' + $marker + '$'
$dashboardProcess = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -match $commandPattern }
if (!$dashboardProcess) {
    if (Test-Dashboard) { throw "A different dashboard is already using $dashboardUrl." }
    Start-Process -FilePath $node -WorkingDirectory $projectRoot `
        -ArgumentList ('--env-file-if-exists="{0}" "{1}" {2}' -f $envFile, $server, $marker) `
        -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtime 'dashboard-windows.log') `
        -RedirectStandardError (Join-Path $runtime 'dashboard-windows-error.log')
}
for ($attempt = 0; $attempt -lt 15; $attempt++) {
    if (Test-Dashboard) {
        Write-Host "Home Assistant  $homeAssistantUrl"
        Write-Host "Dashboard       $dashboardUrl/"
        $lanIp = & $node "--env-file-if-exists=$envFile" -p 'process.env.HOUSEHOLD_LAN_IPV4 ?? String()'
        if ($lanIp) {
            $lanUrl = "http://${lanIp}:$port"
            if ($lanIp -match '^\d{1,3}(\.\d{1,3}){3}$' -and
                (Get-NetIPAddress -IPAddress $lanIp -AddressFamily IPv4 -ErrorAction SilentlyContinue) -and
                (Test-Dashboard -Url $lanUrl)) {
                Write-Host "LAN dashboard   $lanUrl/"
                & $node "--env-file-if-exists=$envFile" (Join-Path $projectRoot 'web\check-lan-https.mjs')
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning 'Check HOUSEHOLD_LAN_TLS_DIR, the certificate and LAN ports 8766 and 8124.'
                }
            } else {
                Write-Warning 'LAN access unavailable. Check HOUSEHOLD_LAN_IPV4 and runtime\dashboard-windows-error.log.'
            }
        }
        return
    }
    Start-Sleep -Seconds 1
}
throw 'The dashboard did not start. Check runtime\dashboard-windows-error.log.'
