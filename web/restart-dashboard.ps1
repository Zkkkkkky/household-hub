#Requires -Version 5.1
# Run only after the operator confirms a dashboard-only restart in the panel.
$ErrorActionPreference = 'Stop'

function Assert-CurrentGeneration {
    if ((Get-HouseholdGeneration $runtime) -cne $generation) { throw 'Shutdown requested.' }
}

function Test-ProjectSupervisor {
    param($Observed)
    $parentId = [uint32]$Observed.ParentProcessId
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $parentId"
    if (!$parent -or $parent.CreationDate -gt $Observed.CreationDate -or
        $parent.Name -notin @('powershell.exe', 'pwsh.exe')) { return $false }
    if (!$parent.CommandLine) { throw 'Cannot identify launcher.' }
    $path = [regex]::Escape((Join-Path $root 'autostart-windows.ps1'))
    return $parent.CommandLine -match ('\s-File\s+(?:"' + $path + '"|' + $path + ')\s+-Action\s+"?Run"?\s*$')
}

function Wait-DashboardReplacement {
    # Allow the supervisor's longest (120 second) retry delay plus startup.
    $limit = if ($managed) { 150 } else { 30 }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt $limit) {
        Assert-CurrentGeneration
        if ($child -and $child.HasExited) { throw 'Startup failed.' }
        $body = & $curl --noproxy '*' --silent --fail --max-time 1 "http://127.0.0.1:$port/api/health" 2>$null
        if ($LASTEXITCODE -eq 0 -and $body -ceq '{"service":"household-dashboard","status":"ok"}') {
            $next = @(Get-HouseholdDashboardProcess $root)
            if ($next.Count -ne 1 -or $next[0].ProcessId -eq $original.ProcessId -or
                ($child -and $next[0].ProcessId -ne $child.Id) -or
                ($managed -and $next[0].ParentProcessId -ne $original.ParentProcessId)) {
                throw 'Unexpected replacement.'
            }
            $verified = Get-HouseholdProcessHandle $next[0]
            if (!$verified) { throw 'Process changed.' }
            try {
                $listener = Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $port -OwningProcess $verified.Id
                if (!$listener -or $verified.HasExited) { throw 'Unexpected listener.' }
                Assert-CurrentGeneration
                return
            } finally { $verified.Dispose() }
        }
        Start-Sleep -Milliseconds 500
    }
    throw 'Dashboard readiness timeout.'
}

$failure = 'Dashboard restart preflight failed.'
$restartLock = $child = $null
try {
    . (Join-Path $PSScriptRoot 'windows-lifecycle.ps1')
    $root = Split-Path -Parent $PSScriptRoot
    $runtime = Join-Path $root 'runtime'
    $server = Join-Path $PSScriptRoot 'server.mjs'
    $envFile = Join-Path $runtime 'dashboard.env'
    $generation = Get-HouseholdGeneration $runtime
    # Keep simultaneous clicks from restarting the replacement a second time.
    $restartLock = [IO.File]::Open((Join-Path $runtime 'dashboard-restart.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
    $curl = (Get-Command curl.exe -CommandType Application -TotalCount 1).Source
    $port = & $node "--env-file-if-exists=$envFile" -p 'Number(process.env.HOUSEHOLD_PAGE_PORT ?? 8765)' 2>$null
    if ($LASTEXITCODE -ne 0 -or $port -notmatch '^[0-9]+$' -or [int]$port -lt 1024 -or [int]$port -gt 65535 -or
        !(Test-Path -LiteralPath $server -PathType Leaf)) { throw 'Invalid startup configuration.' }

    & $node "--env-file-if-exists=$envFile" --no-warnings $server --check-dashboard-startup 2>$null
    if ($LASTEXITCODE -ne 0) { throw 'Startup check failed.' }
    $launch = Enter-HouseholdLaunch $runtime
    try {
        Assert-CurrentGeneration
        $instances = @(Get-HouseholdDashboardProcess $root)
        if ($instances.Count -ne 1) { throw 'Expected one dashboard.' }
        $original = $instances[0]
        $managed = Test-ProjectSupervisor $original
        $old = Get-HouseholdProcessHandle $original
        if (!$old) { throw 'Process changed.' }
        try {
            if ($old.HasExited) { throw 'Dashboard exited.' }
            Assert-CurrentGeneration
            $failure = 'Could not confirm graceful dashboard shutdown.'
            $number = [string]$old.Id
            $marker = Join-Path $runtime "dashboard-stop-$number"
            $file = [IO.File]::Open($marker, 'CreateNew', 'Write', 'None')
            try {
                $bytes = [Text.Encoding]::ASCII.GetBytes($number)
                $file.Write($bytes, 0, $bytes.Length)
            } finally { $file.Dispose() }
            if (!$old.WaitForExit(30000)) { throw 'Shutdown timed out.' }
        } finally { $old.Dispose() }

        $failure = 'Could not confirm dashboard startup.'
        Assert-CurrentGeneration
        if (!$managed) {
            if (Get-HouseholdDashboardProcess $root) { throw 'Another dashboard appeared.' }
            Assert-CurrentGeneration
            $child = Start-Process -FilePath $node -WorkingDirectory $root -PassThru `
                -ArgumentList ('--env-file-if-exists="{0}" "{1}" --household-dashboard-windows' -f $envFile, $server) `
                -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtime 'dashboard-windows.log') `
                -RedirectStandardError (Join-Path $runtime 'dashboard-windows-error.log')
        }
    } finally {
        # A project supervisor needs the normal launch lock for its own retry.
        $launch.Dispose()
    }
    Wait-DashboardReplacement
} catch {
    # Never echo configuration, command lines, health responses or native errors.
    [Console]::Error.WriteLine($failure)
    exit 1
} finally {
    if ($child) { $child.Dispose() }
    if ($restartLock) { $restartLock.Dispose() }
}
exit 0
