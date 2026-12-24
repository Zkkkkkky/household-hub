#Requires -Version 5.1
param([Parameter(Mandatory)][string]$Root, [ValidateRange(1024, 65535)][int]$Port)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework

# One window per user and checkout. A second double-click restores a minimized panel.
$key = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value + '|' + $Root.ToUpperInvariant()
$hash = [Security.Cryptography.SHA256]::Create()
try {
    $suffix = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($key)), 0, 12)
} finally { $hash.Dispose() }
$first = $false
$activate = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::AutoReset,
    "Local\HouseholdPanel-$suffix", [ref]$first)
if (!$first) {
    $null = $activate.Set()
    $activate.Dispose()
    return
}

$window = [Windows.Markup.XamlReader]::Parse([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-panel.xaml')))
$workArea = [Windows.SystemParameters]::WorkArea
$window.MinHeight = [Math]::Min($window.MinHeight, $workArea.Height - 12)
$window.Height = [Math]::Min($window.Height, $workArea.Height - 12)
$window.Width = [Math]::Min($window.Width, $workArea.Width)
$ui = @{}
foreach ($name in 'Logo','LastCheck','Pill','Summary','Refresh','PageAddress','Dashboard','DashboardDot',
                  'Assistant','AssistantDot','Notice','Progress','OpenPage','StartServices','StopServices',
                  'Viewport','Services','Settings','Saved','ModelName','Headline','StatusTools',
                  'HeaderRow','Banner','Actions','DashboardRow','AssistantRow','ModelCard',
                  'Rail','RailFooter','Brand','NavOverview','NavAccounts','NavDevices','NavModel','NavVoice','NavGeneral','PageTitle','Draft') {
    $ui[$name] = $window.FindName($name)
}
# Keep the two status rows and model visible on short displays. Notices can still scroll.
$window.Content.Add_SizeChanged({
    if (!$_.HeightChanged) { return }
    $compact = $_.NewSize.Height -lt 540
    $ui.Rail.Margin = if ($compact) { '13,14,13,12' } else { '13,22,13,20' }
    $ui.Brand.Margin = if ($compact) { '8,0,0,14' } else { '8,0,0,29' }
    foreach ($name in 'NavOverview','NavAccounts','NavDevices','NavModel','NavVoice','NavGeneral') {
        $ui[$name].Height = if ($compact) { 38 } else { 44 }
    }
    $ui.RailFooter.Visibility = if ($_.NewSize.Height -lt 460) { 'Collapsed' } else { 'Visible' }
    $ui.HeaderRow.Height = if ($compact) { '62' } else { '78' }
    $ui.Banner.Height = if ($compact) { 112 } else { 150 }
    $ui.Actions.Margin = if ($compact) { '0,10,0,0' } else { '0,18,0,0' }
    $ui.DashboardRow.Height = $ui.AssistantRow.Height = if ($compact) { 54 } else { 64 }
    $ui.ModelCard.Height = if ($compact) { 66 } else { 78 }
})
$ui.PageAddress.Text = "127.0.0.1:$Port"
$bitmap = [Windows.Media.Imaging.BitmapImage]::new([Uri](Join-Path $PSScriptRoot 'public\icon-192.png'))
$window.Icon = $bitmap
$ui.Logo.ImageSource = $bitmap
$state = @{
    Dashboard = 'unknown'; Assistant = 'unknown'; Transfers = $null; AndroidBrowserLogin = $null; Seen = $false
    Probe = $null; Next = [DateTime]::MinValue; Revision = 0
    Action = ''; Child = $null; Error = ''; Expected = ''
}
$labels = @{
    ready        = @('运行中', '#12614E', '#DDF3E9')
    stopped      = @('已关闭', '#62716E', '#E3E9E7')
    unresponsive = @('未就绪', '#976010', '#FBEFD6')
    unknown      = @('待确认', '#976010', '#FBEFD6')
    partial      = @('部分运行', '#976010', '#FBEFD6')
    start        = @('正在启动', '#215990', '#E1EDFB')
    restart      = @('重启看板中', '#215990', '#E1EDFB')
    stop         = @('正在关闭', '#215990', '#E1EDFB')
}
$headlines = @{
    ready = '管家已就绪'; stopped = '服务已关闭'; partial = '部分服务未就绪'
    unresponsive = '服务未就绪'; unknown = '暂时无法确认状态'
    start = '正在启动服务'; restart = '正在重启看板'; stop = '正在关闭服务'
}

function Update-HouseholdPanel {
    $busy = [bool]$state.Action
    $bothReady = $state.Dashboard -eq 'ready' -and $state.Assistant -eq 'ready'
    $bothStopped = $state.Dashboard -eq 'stopped' -and $state.Assistant -eq 'stopped'
    $summary = if ($busy) { $state.Action }
        elseif ($bothReady) { 'ready' }
        elseif ($bothStopped) { 'stopped' }
        elseif ('ready' -in @($state.Dashboard, $state.Assistant)) { 'partial' }
        elseif ('unknown' -in @($state.Dashboard, $state.Assistant)) { 'unknown' }
        else { 'unresponsive' }
    $ui.Summary.Text = $labels[$summary][0]
    $ui.Headline.Text = $headlines[$summary]
    $ui.Summary.Foreground = $labels[$summary][1]
    $ui.Pill.Background = $labels[$summary][2]
    foreach ($service in 'Dashboard', 'Assistant') {
        $style = $labels[$state[$service]]
        $ui[$service].Text = $style[0]
        $ui[$service].Foreground = $style[1]
        $ui[$service + 'Dot'].Fill = $style[1]
    }
    $ui.OpenPage.IsEnabled = !$busy -and $state.Dashboard -eq 'ready'
    $ui.OpenPage.Visibility = if ($state.Dashboard -eq 'ready') { 'Visible' } else { 'Collapsed' }
    $ui.StartServices.Visibility = if ($bothReady) { 'Collapsed' } else { 'Visible' }
    $ui.StopServices.Visibility = if ($bothStopped) { 'Collapsed' } else { 'Visible' }
    foreach ($name in 'NavAccounts','NavDevices','NavModel','NavVoice','NavGeneral') { $ui[$name].IsEnabled = !$busy }
    $editor.Apply.IsEnabled = !$busy -and $state.Dashboard -eq 'ready'
    Update-PanelTransferStatus
    Update-PanelAndroidBrowserStatus
    $ui.StartServices.IsEnabled = !$busy -and !$bothReady
    $ui.StopServices.IsEnabled = !$busy -and !$bothStopped
    $ui.Progress.IsIndeterminate = $busy
    $ui.Progress.Visibility = if ($busy) { 'Visible' } else { 'Hidden' }
    $hint = if ($state.Error) { $state.Error }
        elseif ($summary -eq 'start') { '正在等待看板和登录页就绪。首次启动 Docker 可能需要一两分钟。' }
        elseif ($summary -eq 'restart') { '正在重新加载看板配置，请稍候。' }
        elseif ($summary -eq 'stop') { '正在关闭看板和 Home Assistant，请稍候。' }
        elseif ($summary -eq 'partial' -and $state.Dashboard -eq 'ready') { '登录服务未就绪。点击“启动服务”可尝试恢复 Home Assistant。' }
        elseif ($summary -eq 'partial') { '看板未就绪。点击“启动服务”可尝试恢复。' }
        elseif ($summary -in 'unresponsive','unknown') { '暂时无法确认服务状态，请稍后刷新或检查 Docker Desktop。' }
    $ui.Notice.Text = [string]$hint
    $ui.Notice.Visibility = if ($hint) { 'Visible' } else { 'Collapsed' }
}

function Invoke-HouseholdAction {
    param([ValidateSet('start','stop','restart')][string]$Action)
    if ($state.Action -or !$state.Seen) { return }
    if ($Action -eq 'stop') {
        $message = "将关闭管家看板和 Home Assistant，家庭自动化也会暂停。`n`n保留配置和设备数据，Docker Desktop 和其他容器继续运行。确定关闭吗？"
        if ([Windows.MessageBox]::Show($window, $message, '关闭家庭管家服务', 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
    }
    $file = @{start='open-windows.ps1'; stop='stop-windows.ps1'; restart='web\restart-dashboard.ps1'}[$Action]
    $arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "{0}"' -f (Join-Path $Root $file)
    if ($Action -eq 'start') { $arguments += ' -NoBrowser' }
    $state.Error = ''
    $state.Expected = ''
    try {
        $state.Child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments `
            -WorkingDirectory $Root -WindowStyle Hidden -PassThru
        $state.Action = $Action
        if ($Action -eq 'restart') { $ui.Saved.Visibility = 'Collapsed' }
        $state.Revision++
        $state.Next = [DateTime]::MinValue
    } catch {
        $state.Error = '无法执行服务管理脚本，请检查 Windows PowerShell 的运行权限。'
    }
    Update-HouseholdPanel
}

# Keep HTTP, process and container checks off the UI thread. Never queue overlapping probes.
$worker = [PowerShell]::Create()
$null = $worker.AddScript({
    param($Root, $Port)
    $ErrorActionPreference = 'Stop'
    . (Join-Path $Root 'web\windows-status.ps1')
    Get-HouseholdStatus -Root $Root -Port $Port
}).AddArgument($Root).AddArgument($Port)

function Update-HouseholdStatus {
    if ($state.Child -and $state.Child.HasExited) {
        $state.ExitCode = $state.Child.ExitCode
        $state.Child.Dispose()
        $state.Child = $null
        # Only a fresh check after script completion can confirm a start or stop.
        $state.Revision++
        $state.Next = [DateTime]::MinValue
    }
    if ($state.Probe -and $state.Probe.IsCompleted) {
        try { $result = $worker.EndInvoke($state.Probe)[0] }
        catch { $result = $null }
        $state.Probe = $null
        if ($state.ProbeRevision -eq $state.Revision) {
            foreach ($service in 'Dashboard','Assistant') {
                $value = $result.$service
                $state[$service] = if ($value -in 'ready','stopped','unresponsive') { $value } else { 'unknown' }
            }
            $state.Transfers = $result.Transfers
            $state.AndroidBrowserLogin = $result.AndroidBrowserLogin
            $state.Seen = $true
            if ($state.Action -eq 'restart' -and !$state.Child) {
                if ($state.ExitCode -eq 0 -and $state.Dashboard -eq 'ready') {
                    $ui.Saved.Text = '看板已重启，配置已加载。请刷新浏览器。'
                    $ui.Saved.Visibility = 'Visible'
                } else {
                    $state.Error = '配置已保存，未能确认看板重启成功。请检查服务状态后重试。'
                }
                $state.Action = ''
            } elseif ($state.Action -and !$state.Child) {
                if ($state.Action -eq 'start' -and $state.Dashboard -eq 'ready') { $ui.Saved.Visibility = 'Collapsed' }
                $state.Expected = if ($state.Action -eq 'start') { 'ready' } else { 'stopped' }
                if ($state.Dashboard -ne $state.Expected -or $state.Assistant -ne $state.Expected) {
                    $state.Error = if ($state.Action -eq 'start') { '启动未完成，请检查 Docker Desktop 和看板配置后重试。' }
                        else { '尚未确认两个服务都已关闭，请检查状态后重试。' }
                }
                $state.Action = ''
            }
            if ($state.Expected -and $state.Dashboard -eq $state.Expected -and $state.Assistant -eq $state.Expected) {
                $state.Error = ''
                $state.Expected = ''
            }
            $ui.LastCheck.Text = '更新于 ' + (Get-Date -Format 'HH:mm:ss')
            Update-HouseholdPanel
            $ui.Refresh.IsEnabled = $true
            $delay = if ($state.Action) { 1 } else { 5 }
            $state.Next = [DateTime]::UtcNow.AddSeconds($delay)
        }
    }
    if (!$state.Probe -and [DateTime]::UtcNow -ge $state.Next) {
        $ui.Refresh.IsEnabled = $false
        $state.ProbeRevision = $state.Revision
        $worker.Streams.Error.Clear()
        $state.Probe = $worker.BeginInvoke()
    }
}

. (Join-Path $PSScriptRoot 'windows-settings.ps1')
$ui.OpenPage.Add_Click({
    try { Start-Process -FilePath "http://127.0.0.1:$Port/" }
    catch { $state.Error = '无法启动浏览器，请检查默认浏览器设置。'; Update-HouseholdPanel }
})
$ui.StartServices.Add_Click({ Invoke-HouseholdAction 'start' })
$ui.StopServices.Add_Click({ Invoke-HouseholdAction 'stop' })
$ui.Refresh.Add_Click({ $state.Next = [DateTime]::MinValue; Update-HouseholdStatus })
$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromMilliseconds(250)
$timer.Add_Tick({
    if ($editor.HideAt -and [DateTime]::UtcNow -ge $editor.HideAt) { Hide-PanelKeys }
    if ($activate.WaitOne(0)) {
        $window.WindowState = 'Normal'
        $null = $window.Activate()
        $state.Next = [DateTime]::MinValue
    }
    Update-HouseholdStatus
})
try {
    $timer.Start()
    $null = $window.ShowDialog()
} finally {
    $timer.Stop()
    $activate.Dispose()
    $worker.Dispose()
    if ($state.Child) { $state.Child.Dispose() }
}
