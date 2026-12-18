#Requires -Version 5.1
param([switch]$InstallShortcut, [switch]$NoBrowser, [switch]$ControlPanel)
$ErrorActionPreference = 'Stop'
$runtime = Join-Path $PSScriptRoot 'runtime'

if ($InstallShortcut) {
    $desktop = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
    $path = Join-Path $desktop '启动家庭管家.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($path)
    $target = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $previous = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}"' -f $PSCommandPath
    $arguments = $previous + ' -ControlPanel'
    if ((Test-Path -LiteralPath $path) -and
        ($shortcut.TargetPath -ne $target -or $shortcut.Arguments -notin @($previous, $arguments))) {
        throw '桌面已有同名快捷方式，已保留原文件。'
    }

    # Wrap the dashboard's original 192px PNG in a single-entry Windows icon.
    $null = [IO.Directory]::CreateDirectory($runtime)
    $icon = Join-Path $runtime 'dashboard.ico'
    $png = [IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'web\public\icon-192.png'))
    [byte[]]$header = 0,0,1,0,1,0,192,192,0,0,1,0,24,0
    [IO.File]::WriteAllBytes($icon, ($header + [BitConverter]::GetBytes($png.Length) + [BitConverter]::GetBytes(22) + $png))
    $shortcut.TargetPath = $target
    $shortcut.Arguments = $arguments
    $shortcut.WorkingDirectory = $PSScriptRoot
    $shortcut.IconLocation = "$icon,0"
    $shortcut.Description = '查看运行状态，启动或关闭家庭管家和 Home Assistant'
    $shortcut.Save()
    Write-Output $path
    return
}

function Test-HouseholdLoginReady {
    $status = & $curl --noproxy '*' --silent --max-time 3 --output NUL --write-out '%{http_code}' 'http://127.0.0.1:8123/auth/authorize'
    return ($LASTEXITCODE -eq 0 -and $status -eq '200')
}

function Test-HouseholdPageReady {
    $body = & $curl --noproxy '*' --silent --fail --max-time 3 "$url/api/health"
    return ($LASTEXITCODE -eq 0 -and $body -ceq '{"service":"household-dashboard","status":"ok"}')
}

try {
    $node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
    $curl = (Get-Command curl.exe -CommandType Application -TotalCount 1).Source
    $port = & $node "--env-file-if-exists=$runtime\dashboard.env" -p 'Number(process.env.HOUSEHOLD_PAGE_PORT ?? 8765)'
    if ($LASTEXITCODE -ne 0 -or $port -notmatch '^[0-9]+$' -or [int]$port -lt 1024 -or [int]$port -gt 65535) {
        throw '请检查 Node.js 和看板端口配置。'
    }
    $url = "http://127.0.0.1:$port"
    if ($ControlPanel) {
        & (Join-Path $PSScriptRoot 'web\windows-panel.ps1') -Root $PSScriptRoot -Port $port
        return
    }
    $loginReady = Test-HouseholdLoginReady
    if (!$loginReady -or !(Test-HouseholdPageReady)) {
        if (!$loginReady) {
            $docker = (Get-Command docker.exe -CommandType Application -TotalCount 1).Source
            $endpoint = & $docker context inspect desktop-linux --format '{{.Endpoints.docker.Host}}'
            if ($endpoint -ne 'npipe:////./pipe/dockerDesktopLinuxEngine') { throw '请检查 Docker Desktop 的本机 Linux 引擎。' }
            try { $engine = & $docker --context desktop-linux info --format '{{.OSType}}' 2>$null }
            catch { $engine = $null }
            if ($engine -ne 'linux') {
                & $docker desktop start --timeout 120
                if ($LASTEXITCODE -ne 0) { throw 'Docker Desktop 未能启动。请检查它的运行状态。' }
            }
        }
        # Reuse the normal launcher's project lock, ownership checks and HA readiness wait.
        & (Join-Path $PSScriptRoot 'start-windows.ps1')
        if (!(Test-HouseholdLoginReady)) { throw 'Home Assistant 登录页尚未就绪。请检查 Docker Desktop 中的 household-home-assistant 容器。' }
        if (!(Test-HouseholdPageReady)) { throw '家庭管家看板尚未就绪，请检查启动日志。' }
    }
    if ($NoBrowser) { Write-Output "Ready: $url/"; return }
    Start-Process -FilePath "$url/"
} catch {
    if ($NoBrowser) { throw }
    $shell = New-Object -ComObject WScript.Shell
    $null = $shell.Popup($_.Exception.Message, 0, '家庭管家启动失败', 16)
    exit 1
}
