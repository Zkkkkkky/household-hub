#Requires -Version 5.1
# Read-only probes for the desktop control window's background runspace.
. (Join-Path $PSScriptRoot 'windows-lifecycle.ps1')
Add-Type -AssemblyName System.Net.Http

function Get-HouseholdEndpointState {
    param($Request, [switch]$Dashboard, [ref]$Transfers, [ref]$AndroidBrowserLogin)
    $response = $null
    try {
        $response = $Request.GetAwaiter().GetResult()
        if ([int]$response.StatusCode -ne 200) { return 'unknown' }
        $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        if ($Dashboard) {
            $health = $body | ConvertFrom-Json -ErrorAction Stop
            if ($health.service -ceq 'household-dashboard' -and $health.status -ceq 'ok') {
                if ($Transfers -and $response.Headers.Contains('X-Household-Transfers')) {
                    $flag = $response.Headers.GetValues('X-Household-Transfers') -join ','
                    if ($flag -in '0','1') { $Transfers.Value = $flag }
                }
                if ($AndroidBrowserLogin -and $response.Headers.Contains('X-Household-Android-Browser-Login')) {
                    $flag = $response.Headers.GetValues('X-Household-Android-Browser-Login') -join ','
                    if ($flag -in '0','1') { $AndroidBrowserLogin.Value = $flag }
                }
                return 'ready'
            }
        } elseif ($body -match '<ha-authorize\b') {
            return 'ready'
        }
        # Another application may have bound this port.
        return 'unknown'
    } catch {
        if ($response) { return 'unknown' }
        return 'offline'
    } finally {
        if ($response) { $response.Dispose() }
    }
}

function Read-HouseholdDockerStatus {
    param([string]$Arguments)
    $cli = [Diagnostics.Process]::new()
    try {
        $cli.StartInfo.FileName = (Get-Command docker.exe -CommandType Application -TotalCount 1).Source
        $cli.StartInfo.Arguments = $Arguments
        $cli.StartInfo.UseShellExecute = $false
        $cli.StartInfo.CreateNoWindow = $true
        $cli.StartInfo.RedirectStandardOutput = $true
        $cli.StartInfo.RedirectStandardError = $true
        $cli.StartInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
        if (!$cli.Start()) { throw 'Cannot start Docker status check.' }
        $output = $cli.StandardOutput.ReadToEndAsync()
        $null = $cli.StandardError.ReadToEndAsync()
        if (!$cli.WaitForExit(1500)) {
            # Only the short-lived read-only CLI we created, never the engine.
            $cli.Kill()
            throw 'Docker status check timed out.'
        }
        if ($cli.ExitCode -ne 0 -or !$output.Wait(200)) { throw 'Docker status unavailable.' }
        return $output.Result.Trim()
    } finally {
        $cli.Dispose()
    }
}

function Test-HouseholdEnginePipe {
    return [IO.Directory]::GetFiles('\\.\pipe\', 'dockerDesktopLinuxEngine').Length -gt 0
}

function Get-HouseholdOfflineAssistantState {
    param([string]$Root)
    if (!(Test-HouseholdEnginePipe)) { return 'stopped' }
    $endpoint = Read-HouseholdDockerStatus 'context inspect desktop-linux --format {{.Endpoints.docker.Host}}'
    if ($endpoint -ne 'npipe:////./pipe/dockerDesktopLinuxEngine') { return 'unknown' }
    $line = Read-HouseholdDockerStatus '--context desktop-linux container ls --all --filter name=^/household-home-assistant$ --format "{{.State}}|{{.Label \"org.household-butler.project-directory\"}}"'
    if (!$line) { return 'stopped' }
    $state, $owner = $line -split '\|', 2
    if (![string]::Equals($owner, $Root, [StringComparison]::OrdinalIgnoreCase)) { return 'unknown' }
    if ($state -in @('created', 'exited', 'dead')) { return 'stopped' }
    if ($state -in @('running', 'restarting', 'paused')) { return 'unresponsive' }
    return 'unknown'
}

function Get-HouseholdStatus {
    param([string]$Root, [ValidateRange(1024, 65535)][int]$Port)
    $ErrorActionPreference = 'Stop'
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.UseCookies = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromMilliseconds(900)
        $client.MaxResponseContentBufferSize = 65536
        $page = $client.GetAsync("http://127.0.0.1:$Port/api/health")
        $login = $client.GetAsync('http://127.0.0.1:8123/auth/authorize')
        $transfers = $androidBrowserLogin = $null
        $dashboard = Get-HouseholdEndpointState $page -Dashboard -Transfers ([ref]$transfers) -AndroidBrowserLogin ([ref]$androidBrowserLogin)
        $assistant = Get-HouseholdEndpointState $login
    } finally {
        $client.Dispose()
    }
    if ($dashboard -eq 'offline') {
        try {
            $PSDefaultParameterValues = @{ 'Get-CimInstance:OperationTimeoutSec' = 2 }
            $dashboard = if (Get-HouseholdDashboardProcess $Root) { 'unresponsive' } else { 'stopped' }
        } catch { $dashboard = 'unknown' }
    }
    if ($assistant -eq 'offline') {
        try { $assistant = Get-HouseholdOfflineAssistantState $Root }
        catch { $assistant = 'unknown' }
    }
    [pscustomobject]@{ Dashboard = $dashboard; Assistant = $assistant; Transfers = $transfers; AndroidBrowserLogin = $androidBrowserLogin }
}
