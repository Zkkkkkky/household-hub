#Requires -Version 5.1
# Dot-sourced by the local control panel. Send data through private pipes, never argv.
function Start-PanelSettingsProcess {
    param([hashtable]$Request, [ValidateSet('windows-settings.mjs','philips-settings.mjs','windows-accounts.mjs','windows-devices.mjs','haimababi-settings.mjs','kudouding-settings.mjs')][string]$ScriptName)
    $process = [Diagnostics.Process]::new()
    try {
        $info = $process.StartInfo
        $info.FileName = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
        $info.WorkingDirectory = $Root
        $info.Arguments = '"{0}"' -f (Join-Path $Root ('web\' + $ScriptName))
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = [Text.Encoding]::UTF8
        $null = $process.Start()
        $response = $process.StandardOutput.ReadToEndAsync()
        $null = $process.StandardError.ReadToEndAsync()
        $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Request -Depth 4 -Compress))
        try { $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length) }
        finally {
            [Array]::Clear($bytes, 0, $bytes.Length)
            $process.StandardInput.Close()
        }
        return @{ Process=$process; Response=$response; Op=$Request.op }
    } catch {
        $process.Dispose()
        throw
    }
}

function Read-PanelSettingsResult($Job) {
    $result = $Job.Response.GetAwaiter().GetResult() | ConvertFrom-Json
    if (!$result -or ($Job.Process.ExitCode -ne 0 -and !$result.error)) { throw 'Invalid settings response' }
    return $result
}

function Invoke-PanelSettings {
    param([hashtable]$Request)
    $job = $null
    try {
        $job = Start-PanelSettingsProcess $Request 'windows-settings.mjs'
        if (!$job.Process.WaitForExit(20000)) { throw 'Timeout' }
        return Read-PanelSettingsResult $job
    } catch {
        return @{ error = '无法读取或保存配置，请检查 Node.js、看板依赖和配置文件权限。' }
    } finally { if ($job) { $job.Process.Dispose() } }
}

# The water account has a separate encrypted store. Keep credentials and immediate
# actions out of the dashboard.env draft, even when the user has unsaved edits.
function Clear-PanelWaterLogin {
    $editor.WaterPhone.Clear()
    $editor.WaterCode.Clear()
}

function Show-PanelWaterMessage([string]$Text, [bool]$Failed = $false) {
    $editor.WaterMessage.Text = $Text
    $editor.WaterMessage.Foreground = if ($Failed) { '#A54525' } else { '#18715D' }
    $editor.WaterMessage.Visibility = if ($Text) { 'Visible' } else { 'Collapsed' }
}

function Set-PanelWaterStatus($Result) {
    $editor.WaterRevision = $Result.revision
    $editor.WaterFingerprint = $Result.fingerprint
    $editor.WaterEnabled = $Result.enabled
    $editor.WaterStatus.Text = $Result.status
    $editor.WaterCheck.Content = if ($Result.fingerprint) { '检查连接' } else { '刷新状态' }
    $editor.WaterToggle.Content = if ($Result.enabled) { '暂停直连' } else { '启用直连' }
    $editor.WaterToggle.Visibility = if ($Result.fingerprint) { 'Visible' } else { 'Collapsed' }
    $editor.WaterForget.Visibility = if ($Result.configured) { 'Visible' } else { 'Collapsed' }
    $editor.WaterLogin.Content = if ($Result.configured) { '重新登录' } else { '登录并授权' }
    $devices = @(foreach ($device in $Result.devices) {
        $label = $device.name
        if ($device.model -and $device.model -ne $label) { $label += ' · ' + $device.model }
        if ($Result.devices.Count -gt 1) { $label += ' · ' + $device.fingerprint.Substring(0, 8) }
        [pscustomobject]@{ fingerprint=$device.fingerprint; label=$label }
    })
    $editor.WaterSelection.Visibility = if ($devices.Count) { 'Visible' } else { 'Collapsed' }
    $editor.WaterDevice.ItemsSource = $devices
    $editor.WaterDevice.SelectedValue = $Result.fingerprint
    $editor.WaterSelect.IsEnabled = $false
}

function Start-PanelWaterAction([string]$Action) {
    if ($editor.WaterJob) { return }
    $request = @{op=$Action}
    if ($Action -ne 'status') { $request.revision = $editor.WaterRevision }
    if ($Action -in 'sms','login') {
        $request.phone = $editor.WaterPhone.Password.Trim() -replace '[ -]', ''
        if ($request.phone -notmatch '^(?:\+?86)?1[0-9]{10}$') {
            Show-PanelWaterMessage '请填写绑定净水器的中国大陆手机号。' $true
            return
        }
        if ($Action -eq 'login') {
            $request.code = $editor.WaterCode.Password
            if ($request.code -notmatch '^[0-9]{6}$') {
                Show-PanelWaterMessage '请输入 6 位数字短信验证码。' $true
                return
            }
        }
        $editor.WaterCode.Clear()
    } elseif ($Action -eq 'select') {
        $request.fingerprint = $editor.WaterDevice.SelectedValue
        if (!$request.fingerprint) { return }
    } elseif ($Action -eq 'toggle') {
        $request.enabled = !$editor.WaterEnabled
    } elseif ($Action -eq 'forget') {
        $prompt = '将关闭净水器直连并删除本机保存的飞利浦授权。下次使用需重新登录，确定解除吗？'
        if ([Windows.MessageBox]::Show($window, $prompt, '解除飞利浦授权', 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
    }
    try {
        $editor.WaterJob = Start-PanelSettingsProcess $request 'philips-settings.mjs'
        $editor.WaterDeadline = [DateTime]::UtcNow.AddSeconds(50)
        $editor.WaterPanel.IsEnabled = $false
        Show-PanelWaterMessage '正在处理，请稍候…'
        $editor.WaterTimer.Start()
    } catch {
        Show-PanelWaterMessage '无法启动飞利浦直连，请检查本机 Node.js 和看板依赖。' $true
    } finally { $request.Clear() }
}

# Poll the private subprocess without blocking the WPF dispatcher on cloud I/O.
function Complete-PanelWaterAction {
    $job = $editor.WaterJob
    if (!$job) { return }
    if (!$job.Process.HasExited -and [DateTime]::UtcNow -lt $editor.WaterDeadline) { return }
    $editor.WaterTimer.Stop()
    try {
        if (!$job.Process.HasExited) { $job.Process.Kill(); throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($null -ne $result.revision) { Set-PanelWaterStatus $result }
        if ($result.error) {
            Show-PanelWaterMessage $result.error $true
            return
        }
        if ($job.Op -in 'login','forget') { Clear-PanelWaterLogin }
        Show-PanelWaterMessage $result.message
    } catch {
        Show-PanelWaterMessage '未能确认结果，请刷新净水器状态后再操作。' $true
    } finally {
        $job.Process.Dispose()
        $editor.WaterJob = $null
        $editor.WaterPanel.IsEnabled = $true
    }
}

# Keep the camera URL (including possible credentials) out of the settings draft.
# Opening the section only reads the local pairing status.
function Show-PanelCameraStatus($Camera, [string]$Text, [bool]$Failed = $false) {
    $Camera.Status.Text = $Text
    $Camera.Status.Foreground = if ($Failed) { '#A54525' } else { '#18715D' }
}

function Start-PanelCameraAction($Camera, [ValidateSet('status','pair','probe','forget')][string]$Action) {
    if ($Camera.Job) { return }
    $request = @{op=$Action}
    if ($Action -eq 'pair') {
        $request.url = $Camera.Url.Password
        $Camera.Url.Clear()
        # Keep one extra character so a long pasted URL cannot be silently truncated.
        if (!$request.url -or $request.url.Length -gt 1536) {
            Show-PanelCameraStatus $Camera '请填写已授权的 RTSP 视频地址，最长 1536 个字符。' $true
            return
        }
    } elseif ($Action -eq 'forget') {
        $prompt = "将停用$($Camera.Name)直连并删除本机保存的视频地址。重新接入时需再次填写，确定移除吗？"
        if ([Windows.MessageBox]::Show($window, $prompt, "移除$($Camera.Name)直连", 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
        $Camera.Url.Clear()
    }
    try {
        $Camera.Job = Start-PanelSettingsProcess $request $Camera.Script
        $Camera.Deadline = [DateTime]::UtcNow.AddSeconds(25)
        $Camera.Panel.IsEnabled = $false
        $message = switch ($Action) {
            'status' { '正在读取接入状态…' }
            'forget' { '正在移除视频源…' }
            default { '正在检测视频画面…' }
        }
        Show-PanelCameraStatus $Camera $message
        $Camera.Timer.Start()
    } catch {
        Show-PanelCameraStatus $Camera '无法启动视频源管理，请检查本机 Node.js 和看板依赖。' $true
    } finally { $request.Clear() }
}

function Complete-PanelCameraAction($Camera) {
    $job = $Camera.Job
    if (!$job) { return }
    if (!$job.Process.HasExited -and [DateTime]::UtcNow -lt $Camera.Deadline) { return }
    $Camera.Timer.Stop()
    try {
        if (!$job.Process.HasExited) { $job.Process.Kill(); throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($result.error) {
            Show-PanelCameraStatus $Camera $result.error $true
            return
        }
        if ($result.configured -isnot [bool] -or !$result.status) { throw 'Invalid camera status' }
        $Camera.Configured = $result.configured
        $Camera.Check.Content = if ($result.configured) { '重新检测' } else { '刷新状态' }
        $Camera.Forget.Visibility = if ($result.configured) { 'Visible' } else { 'Collapsed' }
        $Camera.Pair.Content = if ($result.configured) { '检测并更换' } else { '检测并接入' }
        Show-PanelCameraStatus $Camera $result.status
    } catch {
        Show-PanelCameraStatus $Camera '未能确认接入结果，请重新打开基础设置核对。' $true
    } finally {
        $job.Process.Dispose()
        $Camera.Job = $null
        $Camera.Panel.IsEnabled = $true
    }
}

function Set-PanelModelName($Description) {
    if (!$Description.values) {
        $ui.ModelName.Text = '配置暂不可用'
        return
    }
    $provider = $Description.providers | Where-Object { $_.id -eq $Description.values.provider } | Select-Object -First 1
    $ui.ModelName.Text = $provider.name + '  ·  ' + $Description.values.model
    if ($Description.agentKey -eq '未配置') { $ui.ModelName.Text += '  ·  未填密钥' }
}

function Show-SettingsFeedback([string]$Text) {
    $editor.Feedback.Text = $Text
    $editor.Feedback.Visibility = if ($Text) { 'Visible' } else { 'Collapsed' }
}

function Open-HouseholdDashboardPage {
    param([ValidateSet('memory','agent','devices')][string]$Page)
    Hide-PanelKeys
    if ($state.Action -or $state.Dashboard -ne 'ready') {
        Show-SettingsFeedback '请先启动管家看板，等看板就绪后再打开网页。'
        return
    }
    try { Start-Process -FilePath "http://127.0.0.1:$Port/#$Page" }
    catch { Show-SettingsFeedback '无法打开看板，请检查默认浏览器设置。' }
}

# Account operations commit independently of the configuration draft. The
# local helper receives only the selected identity and this operation's fields.
function Clear-PanelAccountPasswords {
    $editor.AccountPassword.Clear()
    $editor.AccountConfirm.Clear()
}

function Show-PanelAccountMessage([string]$Text, [bool]$Failed = $false) {
    $editor.AccountMessage.Text = $Text
    $editor.AccountMessage.Foreground = if ($Failed) { '#A53527' } else { '#18715D' }
    $editor.AccountMessage.Visibility = if ($Text) { 'Visible' } else { 'Collapsed' }
}

function Set-PanelAccountNote {
    $parent = $editor.AccountParent.SelectedItem
    if (!$parent) {
        $editor.AccountNote.Text = '请选择所属 Home Assistant 成员。只有授权默认连接的成员名下的账号才可在 App 直接登录。'
        return
    }
    $privacy = if ($parent.protected) { '新账号从空白记录和默认偏好开始。' }
        else { '该成员的首个管家账号将保留已有聊天、个人记忆和偏好。' }
    $login = if ($editor.AppOwner -eq $parent.parent) { '已选 App 默认成员，创建后可用管家账号直接登录 App。' }
        elseif ($editor.AppOwner) { '当前成员仅支持网页登录。要直接登录 App，请选择默认连接的成员。' }
        else { '授权该成员为 App 默认连接后，才能用管家账号直接登录 App。' }
    $editor.AccountNote.Text = $privacy + $login
}

function Set-PanelAccountMode([ValidateSet('list','create','reset')][string]$Mode) {
    $selected = $editor.AccountList.SelectedItem
    if ($Mode -eq 'reset' -and !$selected) { return }
    Clear-PanelAccountPasswords
    $editor.AccountMode = $Mode
    $editor.AccountName.Clear()
    $editor.AccountTarget.Text = ''
    $editor.AccountNote.Text = ''
    Show-PanelAccountMessage ''
    $listing = $Mode -eq 'list'
    $editor.AccountDirectory.Visibility = if ($listing) { 'Visible' } else { 'Collapsed' }
    $editor.AccountDelete.Visibility = $editor.AccountReset.Visibility = $editor.AccountDirectory.Visibility
    $editor.AccountEdit.Visibility = if ($listing) { 'Collapsed' } else { 'Visible' }
    $editor.AccountSubmit.Visibility = $editor.AccountEdit.Visibility
    $editor.AccountBack.Visibility = $editor.AccountEdit.Visibility
    $editor.AccountIdentity.Visibility = if ($Mode -eq 'create') { 'Visible' } else { 'Collapsed' }
    $editor.AccountTarget.Visibility = if ($Mode -eq 'reset') { 'Visible' } else { 'Collapsed' }
    $editor.AccountEdit.ScrollToTop()
    if ($listing) {
        $ui.PageTitle.Text = '账号中心'
        Show-PanelAccountMessage '账号操作立即生效，无需保存配置或重启看板。'
    } elseif ($Mode -eq 'create') {
        $ui.PageTitle.Text = '新增管家账号'
        $editor.AccountSubmit.Content = '创建账号'
        if ($editor.AppOwner) { $editor.AccountParent.SelectedValue = $editor.AppOwner }
        else { $editor.AccountParent.SelectedIndex = if ($editor.AccountParent.Items.Count -eq 1) { 0 } else { -1 } }
        Set-PanelAccountNote
        if ($editor.AccountParent.SelectedItem) { $null = $editor.AccountName.Focus() }
        else { $null = $editor.AccountParent.Focus() }
    } else {
        $ui.PageTitle.Text = '重置密码'
        $editor.AccountSubmit.Content = '确认重置密码'
        $editor.AccountTarget.Text = $selected.name + '  ·  ' + $selected.label
        $editor.AccountNote.Text = '重置后，这个账号会在所有设备上退出登录。聊天记录、个人记忆和偏好全部保留。'
        $null = $editor.AccountPassword.Focus()
    }
}

function Set-PanelAccountDirectory($Result) {
    $members = @{}
    foreach ($parent in $Result.parents) { $members[$parent.parent] = $parent.label }
    $editor.AppOwner = $Result.app.owner
    $connected = [bool]$editor.AppOwner
    $pending = $Result.app.pending
    $editor.AccountAppStatus.Text = if (!$Result.app) { 'App 默认连接 · 读取中' }
        elseif ($connected) {
            $label = $members[$editor.AppOwner]
            if (!$label) { $label = $Result.app.label }
            'App 已授权 · ' + $label
        }
        elseif ($pending) { 'App 默认连接 · 待授权' }
        else { 'App 默认连接 · 未授权' }
    $editor.AccountAppStatus.ToolTip = $editor.AccountAppStatus.Text
    $editor.AccountAuthorize.Visibility = if ($connected) { 'Collapsed' } else { 'Visible' }
    $editor.AccountAuthorize.IsEnabled = [bool]$Result.app -and !$connected
    $editor.AccountAuthorize.Content = if ($pending) { '重新授权' } else { '授权默认连接' }
    $editor.AccountDisconnect.Visibility = if ($connected -or $pending) { 'Visible' } else { 'Collapsed' }
    $editor.AccountDisconnect.Content = if ($connected) { '解除连接' } else { '取消授权' }
    $rows = @(foreach ($account in $Result.accounts) {
        [pscustomobject]@{name=$account.name; label=$members[$account.parent]; owner=$account.owner; version=$account.version}
    })
    $editor.AccountParent.ItemsSource = @($Result.parents)
    $editor.AccountList.ItemsSource = $rows
    $editor.AccountCount.Text = "全部账号  ·  $($rows.Count)"
    $editor.AccountEmpty.Visibility = if ($rows.Count) { 'Collapsed' } else { 'Visible' }
    $editor.AccountEmpty.Text = if ($members.Count) { '还没有管家账号，点击「新增账号」开始。' }
        elseif ($pending) { '请在浏览器完成授权，再点「刷新」。' }
        else { '请先点「授权默认连接」，完成后点「刷新」再新增账号。' }
    $editor.AccountNew.IsEnabled = $members.Count -gt 0
    $editor.AccountReset.IsEnabled = $editor.AccountDelete.IsEnabled = $false
    Set-PanelAccountMode 'list'
    if ($Result.message) { Show-PanelAccountMessage $Result.message }
}

function Open-PanelAppAuthorization($Ticket) {
    if ($Ticket -isnot [string] -or $Ticket -cnotmatch '\A[A-Za-z0-9_-]{43}\z') {
        Show-PanelAccountMessage '授权链接无效，请刷新后重试。' $true
        return
    }
    try { Start-Process -FilePath "http://127.0.0.1:$Port/auth/app/setup?ticket=$Ticket" }
    catch { Show-PanelAccountMessage '无法打开授权页，请检查默认浏览器后点「重新授权」。' $true }
}

function Invoke-PanelAccounts([hashtable]$Request) {
    $job = $null
    $window.Cursor = 'Wait'
    try {
        $job = Start-PanelSettingsProcess $Request 'windows-accounts.mjs'
        if (!$job.Process.WaitForExit(20000)) { $job.Process.Kill(); throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($result.error) { Show-PanelAccountMessage $result.error $true; return }
        Set-PanelAccountDirectory $result
        if ($Request.op -eq 'authorize') { Open-PanelAppAuthorization $result.ticket }
    } catch {
        Show-PanelAccountMessage '未能确认账号状态，请检查本机数据库权限，刷新列表后再试。' $true
    } finally {
        $Request.Clear()
        Clear-PanelAccountPasswords
        if ($job) { $job.Process.Dispose() }
        $window.Cursor = $null
    }
}

function Connect-PanelApp {
    if ($editor.AppOwner -or !$editor.AccountAuthorize.IsEnabled) { return }
    if ($state.Action -or $state.Dashboard -ne 'ready' -or $state.Assistant -ne 'ready') {
        Show-PanelAccountMessage '请先启动管家看板和 Home Assistant，等两个服务就绪后再授权。' $true
        return
    }
    Invoke-PanelAccounts @{op='authorize'}
}

function Disconnect-PanelApp {
    $prompt = if ($editor.AppOwner) { '确定解除 App 默认连接吗？正在使用此连接的 App 会退出登录，管家账号、聊天记录和个人记忆将保留。' }
        else { '确定取消本次授权吗？如果浏览器已完成授权，也会解除刚建立的默认连接。' }
    if ([Windows.MessageBox]::Show($window, $prompt, '解除 App 默认连接', 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
    Invoke-PanelAccounts @{op='disconnect'}
}

function Save-PanelAccount {
    $mode = $editor.AccountMode
    $request = @{op=$mode}
    if ($mode -eq 'create') {
        $request.parent = $editor.AccountParent.SelectedItem.parent
        $request.name = $editor.AccountName.Text.Trim()
        if (!$request.parent) { Show-PanelAccountMessage '请选择所属 Home Assistant 成员。' $true; return }
        if (!$request.name) { Show-PanelAccountMessage '请填写管家账号名。' $true; return }
    } elseif ($mode -eq 'reset' -and $editor.AccountList.SelectedItem) {
        $request.owner = $editor.AccountList.SelectedItem.owner
        $request.version = $editor.AccountList.SelectedItem.version
    } else { return }
    if ([string]::IsNullOrWhiteSpace($editor.AccountPassword.Password)) {
        Show-PanelAccountMessage '请填写新密码。' $true
        return
    }
    if (![string]::Equals($editor.AccountPassword.Password, $editor.AccountConfirm.Password, [StringComparison]::Ordinal)) {
        Show-PanelAccountMessage '两次输入的密码不一致。' $true
        $editor.AccountConfirm.Clear()
        $null = $editor.AccountConfirm.Focus()
        return
    }
    $request.password = $editor.AccountPassword.Password
    Invoke-PanelAccounts $request
}

function Remove-PanelAccount {
    $selected = $editor.AccountList.SelectedItem
    if (!$selected -or $editor.AccountMode -ne 'list') { return }
    $prompt = "确定删除「$($selected.name)」吗？`n所属 Home Assistant 成员：$($selected.label)`n`n此账号会在所有设备上退出登录，私有聊天记录、个人记忆和偏好将永久删除。家庭共享记忆和 Home Assistant 账号不受影响。"
    if ([Windows.MessageBox]::Show($window, $prompt, '删除管家账号', 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
    Invoke-PanelAccounts @{op='delete'; owner=$selected.owner; version=$selected.version}
}

function Open-PanelAccounts {
    $editor.AccountPage.Visibility = 'Visible'
    Set-PanelAccountDirectory @{parents=@(); accounts=@()}
    Invoke-PanelAccounts @{op='list'}
}

function Close-PanelAccounts {
    Clear-PanelAccountPasswords
    $editor.AccountName.Clear()
    $editor.AccountTarget.Text = ''
    $editor.AccountList.ItemsSource = $editor.AccountParent.ItemsSource = $null
    $editor.AccountPage.Visibility = 'Collapsed'
}

function Show-PanelDeviceMessage([string]$Text, [bool]$Failed = $false) {
    if ($editor.DeviceWarning) { $Text = ($Text + ' ' + $editor.DeviceWarning).Trim() }
    $editor.DeviceMessage.Text = if ($Text) { $Text } else { '只修改家庭管家中的设备名称。保存后，刷新网页或 App 即可看到新名称。' }
    $editor.DeviceMessage.Foreground = if (!$Text) { '#607370' } elseif ($Failed -or $editor.DeviceWarning) { '#A54525' } else { '#18715D' }
}

function Update-PanelDeviceList([string]$SelectedId) {
    $query = $editor.DeviceSearch.Text.Trim()
    $rows = @(foreach ($device in $editor.DeviceRows) {
        $fields = $device.name, $device.originalName, $device.room, $device.shortId
        if (!$query -or ($fields -join ' ').IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $device }
    })
    $editor.DeviceCount.Text = if ($query) { "找到 $($rows.Count) 台" } else { "全部设备  ·  $($rows.Count)" }
    $editor.DeviceList.ItemsSource = $rows
    $editor.DeviceEmpty.Visibility = if ($rows.Count) { 'Collapsed' } else { 'Visible' }
    $editor.DeviceEmpty.Text = if ($query) { '没有匹配的设备，换个名称或房间试试。' } else { '暂时没有可改名的设备。' }
    if ($SelectedId) {
        $editor.DeviceList.SelectedValue = $SelectedId
        if ($editor.DeviceList.SelectedItem) { $editor.DeviceList.ScrollIntoView($editor.DeviceList.SelectedItem) }
    }
}

function Invoke-PanelDevices([ValidateSet('list','rename','reset')][string]$Action) {
    $selected = $editor.DeviceList.SelectedItem
    $request = @{op=$Action}
    if ($Action -ne 'list') {
        if (!$selected) { return }
        $request.id = $selected.id
        $request.version = $selected.version
        if ($Action -eq 'rename') {
            $request.name = $editor.DeviceName.Text.Trim()
            if (!$request.name) { Show-PanelDeviceMessage '请填写设备名称。' $true; return }
        }
    }
    $job = $null
    $window.Cursor = 'Wait'
    try {
        $job = Start-PanelSettingsProcess $request 'windows-devices.mjs'
        if (!$job.Process.WaitForExit(20000)) { $job.Process.Kill(); throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($result.error) { Show-PanelDeviceMessage $result.error $true; return }
        $editor.DeviceRows = $result.devices
        $editor.DeviceWarning = $result.warning
        Update-PanelDeviceList $selected.id
        # A filter on the previous custom name may no longer match after saving.
        if ($Action -ne 'list' -and !$editor.DeviceList.SelectedItem) {
            $editor.DeviceSearch.Clear()
            $editor.DeviceList.SelectedValue = $selected.id
            $editor.DeviceList.ScrollIntoView($editor.DeviceList.SelectedItem)
        }
        Show-PanelDeviceMessage $result.message
    } catch {
        Show-PanelDeviceMessage '未能确认设备名称，请检查本机数据权限，刷新列表后再试。' $true
    } finally {
        if ($job) { $job.Process.Dispose() }
        $window.Cursor = $null
    }
}

function Hide-PanelKeys {
    foreach ($id in 'Agent','Voice') {
        $editor[$id + 'Visible'].Visibility = 'Collapsed'
        $editor[$id + 'Visible'].Clear()
        $editor[$id + 'Show'].Content = '显示'
    }
    $editor.HideAt = $null
}

function Reset-PanelKey([string]$Id) {
    $editor[$Id + 'Key'].Clear()
    $editor[$Id + 'Clear'].IsChecked = $false
    $editor[$Id + 'Key'].IsEnabled = $true
    $editor[$Id + 'Show'].IsEnabled = $true
    $editor[$Id + 'Hint'].Visibility = 'Visible'
}

function Show-PanelKey([string]$Id) {
    $visible = $editor[$Id + 'Visible']
    $wasVisible = $visible.Visibility -eq 'Visible'
    Hide-PanelKeys
    if ($wasVisible) { return }
    $value = $editor[$Id + 'Key'].Password
    if (!$value) {
        $result = Invoke-PanelSettings @{op='reveal'; field=$Id.ToLowerInvariant() + 'Key'; revision=$editor.Document.revision}
        if ($result.error) { Show-SettingsFeedback $result.error; return }
        $value = $result.value
    }
    if (!$value) { Show-SettingsFeedback '还没有配置此密钥。'; return }
    Show-SettingsFeedback ''
    $visible.Text = $value
    $visible.Visibility = 'Visible'
    $visible.Focus() | Out-Null
    $editor[$Id + 'Show'].Content = '隐藏'
    $editor.HideAt = [DateTime]::UtcNow.AddSeconds(12)
}

function Set-PanelProvider {
    $preset = $editor.Provider.SelectedItem
    if ($editor.Loading -or !$preset) { return }
    $old = $editor.Document.values
    $editor.Model.Text = $preset.model
    $editor.Api.SelectedValue = $preset.api
    $editor.BaseUrl.Text = $preset.baseUrl
    if ($preset.id -eq $old.provider) {
        $editor.Model.Text = $old.model
        $editor.Api.SelectedValue = $old.api
        $editor.BaseUrl.Text = $old.baseUrl
    } elseif ($preset.id -eq 'custom') {
        $editor.BaseUrl.Text = ''
        $editor.Model.Text = ''
    }
    $editor.Advanced.IsExpanded = $preset.id -eq 'custom' -or !$editor.BaseUrl.Text
    Hide-PanelKeys
    Reset-PanelKey 'Agent'
}

function Set-PanelSection([int]$Index) {
    Hide-PanelKeys
    if ($editor.AccountPage.Visibility -eq 'Visible') { Close-PanelAccounts }
    if ($editor.DevicePage.Visibility -eq 'Visible') {
        $editor.DevicePage.Visibility = 'Collapsed'
        $editor.DeviceWarning = $editor.DeviceRows = $editor.DeviceList.ItemsSource = $null
        $editor.DeviceSearch.Clear()
        Show-PanelDeviceMessage ''
    }
    $editor.FormViewport.Visibility = $editor.SettingsActions.Visibility = if ($Index -ge 3) { 'Collapsed' } else { 'Visible' }
    if ($Index -ne 2) {
        Clear-PanelWaterLogin
        foreach ($camera in $editor.Cameras.Values) { $camera.Url.Clear() }
    }
    $navigation = 'NavOverview','NavModel','NavVoice','NavGeneral','NavAccounts','NavDevices'
    foreach ($name in $navigation) { $ui[$name].Tag = $null }
    $ui[$navigation[$Index + 1]].Tag = 'active'
    $ui.PageTitle.Text = @('运行概览','对话模型','语音服务','基础设置','账号中心','设备名称')[$Index + 1]
    if ($Index -lt 0) {
        $ui.Settings.Visibility = 'Collapsed'
        $ui.StatusTools.Visibility = 'Visible'
        $ui.Services.Visibility = 'Visible'
        $ui.Viewport.ScrollToTop()
    } else {
        $ui.Services.Visibility = 'Collapsed'
        $ui.StatusTools.Visibility = 'Collapsed'
        $ui.Settings.Visibility = 'Visible'
        # These local actions commit independently of the settings draft.
        if ($Index -eq 3) { Open-PanelAccounts; return }
        if ($Index -eq 4) {
            $editor.DevicePage.Visibility = 'Visible'
            Invoke-PanelDevices 'list'
            return
        }
        $editor.Pages.SelectedIndex = $Index
        $editor.FormViewport.ScrollToTop()
        if ($Index -eq 2) {
            Start-PanelWaterAction 'status'
            foreach ($camera in $editor.Cameras.Values) { Start-PanelCameraAction $camera 'status' }
        }
    }
}

function Show-HouseholdSettings([int]$Index = 0) {
    if ($state.Action) { return }
    # All three sections edit one draft, even when checking service status.
    if ($editor.Document) { Set-PanelSection $Index; return }
    $document = Invoke-PanelSettings @{op='read'}
    if ($document.error) {
        $state.Error = $document.error
        Update-HouseholdPanel
        return
    }
    Set-PanelModelName $document
    $editor.Document = $document
    $editor.Loading = $true
    $editor.Provider.ItemsSource = @($document.providers)
    $editor.Voice.ItemsSource = @($document.voices)
    foreach ($name in $editor.Choices) { $editor[$name].SelectedValue = $document.values.$name }
    foreach ($name in $editor.TextFields) { $editor[$name].Text = $document.values.$name }
    foreach ($id in 'Agent','Voice') {
        Reset-PanelKey $id
        $key = $id + 'Key'
        $editor[$id + 'Mask'].Text = $document.$key
    }
    $editor.AudioModels.Text = "语音识别    $($document.asrModel)`n语音合成    $($document.ttsModel)"
    $editor.CameraStatus.Text = '双摄配置  ·  ' + $document.cameraStatus
    $editor.PhoneLan.Text = '局域网  ·  ' + $document.phone.lan
    $editor.PhoneRemote.Text = '公网  ·  ' + $document.phone.remote
    $editor.VoiceMicInfo.Text = if ($document.phone.lan -like 'https://*') {
        '局域网已配置 HTTPS。请在手机上允许家庭管家使用麦克风。已授权仍无法录音时，请覆盖安装新版 App。'
    } elseif ($document.phone.lan -like 'http://*') {
        '局域网仅配置了 HTTP，手机无法通过此入口录音。请在「基础设置 → 手机 App 连接」配置 HTTPS 并重启看板。'
    } else {
        '手机录音需要 HTTPS 和麦克风权限。局域网 HTTPS 尚未就绪，请检查「基础设置 → 手机 App 连接」。'
    }
    $editor.AndroidStatus.Text = $document.phone.fingerprint
    foreach ($name in 'LanIp','LanTlsDir','AndroidCert') {
        $editor[$name].IsEnabled = $document.external -notcontains $name
    }
    $editor.CameraLayout.IsEnabled = $document.external -notcontains 'cameraLayout'
    $editor.TplinkAutoplay.IsEnabled = $document.external -notcontains 'tplinkAutoplay'
    $editor.TplinkPtz.IsEnabled = $document.external -notcontains 'tplinkPtz'
    $editor.KudoudingPtz.IsEnabled = $document.external -notcontains 'kudoudingPtz'
    $editor.ActivityStatus.Text = '配置检查  ·  ' + $document.activityStatus
    $editor.AgentCamera.IsEnabled = $document.external -notcontains 'agentCamera'
    $editor.VisionStatus.Text = '配置检查  ·  ' + $document.visionStatus
    $editor.VisionMinutes.IsEnabled = $document.external -notcontains 'visionMinutes'
    $editor.ActivityMode.IsEnabled = $document.external -notcontains 'activityMode'
    $editor.ContextChars.IsEnabled = $document.external -notcontains 'contextChars'
    $editor.Advanced.IsExpanded = $document.values.provider -eq 'custom' -or !$document.values.baseUrl
    $editor.Apply.IsEnabled = $state.Dashboard -eq 'ready'
    $editor.Loading = $false
    Update-PanelDraft
    Show-SettingsFeedback ''
    if ($document.external.Count) { Show-SettingsFeedback '部分配置由系统环境变量指定，无法在此窗口覆盖。' }
    Set-PanelSection $Index
}

function Close-HouseholdSettings {
    $editor.Document = $null
    Reset-PanelKey 'Agent'
    Reset-PanelKey 'Voice'
    $ui.Draft.Visibility = 'Collapsed'
    Set-PanelSection -1
}

function Get-PanelFieldChanges {
    $changes = @{}
    foreach ($name in $editor.Choices + $editor.TextFields) {
        if ($name -eq 'ActivityMinutes' -and !$editor.ActivityMinutes.IsEnabled) { continue }
        $field = $name.Substring(0,1).ToLowerInvariant() + $name.Substring(1)
        # WPF can raise SelectionChanged before SelectedValue follows the new item.
        $value = if ($name -in 'Mode','CameraLayout','TplinkAutoplay','TplinkPtz','KudoudingPtz','AgentCamera','ActivityMode') { $editor[$name].SelectedItem.Tag }
            elseif ($name -in $editor.Choices) { $editor[$name].SelectedValue }
            else { $editor[$name].Text }
        if ($null -eq $value) { continue }
        if ($value -cne $editor.Document.values.$name -or
            ($editor.Provider.SelectedValue -ne $editor.Document.values.provider -and $field -in 'api','model','baseUrl')) {
            $changes[$field] = $value
        }
    }
    return $changes
}

function Update-PanelDraft {
    if ($editor.Loading -or !$editor.Document) { return }
    $editor.AgentCameraHint.Text = switch ($editor.AgentCamera.SelectedItem.Tag) {
        'ptz' {
            $enabled = @(
                if ($editor.TplinkPtz.SelectedItem.Tag -eq '1') { 'TP-LINK' }
                if ($editor.KudoudingPtz.SelectedItem.Tag -eq '1') { '酷豆丁' }
            )
            if ($editor.Mode.SelectedItem.Tag -ne 'hybrid') { '当前选择兼容模式，管家只能看图。云台点动需要混合模式和摄像头直连。' }
            elseif ($enabled.Count) { "管家可按需看图。$($enabled -join '、') 直连并支持云台时，可小幅点动，不自动巡航。" }
            else { '两台摄像头的云台总开关已关闭，管家只能看图。' }
        }
        'read' { '管家只能看图，不能转动云台。' }
        default { '对话中禁用摄像头工具，无法手动询问小朋友在做什么。视频预览和自动提醒仍按各自设置运行。' }
    }
    $editor.ActivityMinutes.IsEnabled = $editor.ActivityMode.SelectedItem.Tag -eq 'ask-auto' -and
        $editor.Document.external -notcontains 'activityMinutes'
    # Only check whether a password field is populated. Read its value on save.
    $dirty = (Get-PanelFieldChanges).Count -or $editor.AgentClear.IsChecked -or $editor.VoiceClear.IsChecked -or
        $editor.AgentHasValue -or $editor.VoiceHasValue
    $ui.Draft.Visibility = if ($dirty) { 'Visible' } else { 'Collapsed' }
}

function Save-HouseholdSettings([bool]$Restart) {
    Hide-PanelKeys
    if ($state.Action -or !$editor.Document) { return }
    $changes = Get-PanelFieldChanges
    foreach ($id in 'Agent','Voice') {
        $key = $id.ToLowerInvariant() + 'Key'
        if ($editor[$id + 'Clear'].IsChecked) { $changes[$key] = '' }
        elseif ($editor[$id + 'Key'].Password) { $changes[$key] = $editor[$id + 'Key'].Password }
    }
    if ($Restart) {
        if ($state.Dashboard -ne 'ready') { Show-SettingsFeedback '看板未运行，请先保存配置，之后再启动服务。'; return }
        $prompt = "保存后只重启管家看板。进行中的对话会中断，浏览器可能需要重新登录。`n`nHome Assistant 将继续运行。现在重启看板吗？"
        if ([Windows.MessageBox]::Show($window, $prompt, '保存并重启看板', 'YesNo', 'Question', 'No') -ne 'Yes') { return }
    }
    $window.Cursor = 'Wait'
    try { $result = Invoke-PanelSettings @{op='save'; revision=$editor.Document.revision; changes=$changes} }
    finally { $window.Cursor = $null; $changes.Clear() }
    if ($result.error) { Show-SettingsFeedback $result.error; return }
    Set-PanelModelName $result
    Close-HouseholdSettings
    if ($result.saved) {
        $ui.Saved.Text = '配置已保存，下一次启动或重启管家看板时生效。'
        $ui.Saved.Visibility = 'Visible'
    }
    if ($Restart) { Invoke-HouseholdAction 'restart' }
}

$view = [Windows.Markup.XamlReader]::Parse([IO.File]::ReadAllText((Join-Path $Root 'web\windows-settings.xaml')))
$ui.Settings.Content = $view
$editor = @{
    Choices = @('Provider','Api','Voice','Region','Mode','Sync','CameraLayout','TplinkAutoplay','TplinkPtz','KudoudingPtz','AgentCamera','ActivityMode')
    TextFields = @('Model','BaseUrl','ContextChars','Workspace','City','CameraIdle','TrustedDays','ActivityMinutes','VisionMinutes',
                   'LanIp','LanTlsDir','AndroidCert')
    Loading = $false
}
foreach ($name in $editor.Choices + $editor.TextFields + @('Pages','FormViewport','SettingsActions','Advanced','AudioModels','CameraStatus','AgentCameraHint','ActivityStatus','VisionStatus',
                                                          'PhoneLan','PhoneRemote','AndroidStatus','VoiceMicInfo','Cancel','Save','Apply','Feedback')) {
    $editor[$name] = $view.FindName($name)
}
foreach ($name in 'Panel','Check','Toggle','Forget','Status','Selection','Device','Select','Phone','Sms','Code','Login','Message') {
    $editor['Water' + $name] = $view.FindName('Water' + $name)
}
$editor.WaterTimer = [Windows.Threading.DispatcherTimer]::new()
$editor.WaterTimer.Interval = [TimeSpan]::FromMilliseconds(150)
$editor.WaterTimer.Add_Tick({ Complete-PanelWaterAction })
$editor.WaterPhone.Add_PasswordChanged({ $editor.WaterCode.Clear() })
$editor.WaterDevice.Add_SelectionChanged({
    $fingerprint = $this.SelectedItem.fingerprint
    $editor.WaterSelect.IsEnabled = $fingerprint -and $fingerprint -ne $editor.WaterFingerprint
    # The connection check and toggle operate on the saved device.
    $editor.WaterCheck.IsEnabled = $editor.WaterToggle.IsEnabled = !$editor.WaterSelect.IsEnabled
})
$editor.WaterCheck.Add_Click({
    if ($editor.WaterFingerprint) { Start-PanelWaterAction 'check' }
    else { Start-PanelWaterAction 'status' }
})
$editor.WaterSms.Add_Click({ Start-PanelWaterAction 'sms' })
$editor.WaterLogin.Add_Click({ Start-PanelWaterAction 'login' })
$editor.WaterSelect.Add_Click({ Start-PanelWaterAction 'select' })
$editor.WaterToggle.Add_Click({ Start-PanelWaterAction 'toggle' })
$editor.WaterForget.Add_Click({ Start-PanelWaterAction 'forget' })
$editor.Cameras = @{
    Kudouding = @{ Name='酷豆丁'; Script='kudouding-settings.mjs' }
    Haimababi = @{ Name='海马爸比'; Script='haimababi-settings.mjs' }
}
foreach ($prefix in $editor.Cameras.Keys) {
    $camera = $editor.Cameras[$prefix]
    foreach ($name in 'Panel','Status','Check','Forget','Url','Pair') {
        $camera[$name] = $view.FindName($prefix + $name)
    }
    $camera.Timer = [Windows.Threading.DispatcherTimer]::new()
    $camera.Timer.Interval = [TimeSpan]::FromMilliseconds(150)
    $camera.Timer.Tag = $camera.Check.Tag = $camera.Pair.Tag = $camera.Forget.Tag = $prefix
    $camera.Timer.Add_Tick({ Complete-PanelCameraAction $editor.Cameras[$this.Tag] })
    $camera.Check.Add_Click({
        $source = $editor.Cameras[$this.Tag]
        if ($source.Configured) { Start-PanelCameraAction $source 'probe' }
        else { Start-PanelCameraAction $source 'status' }
    })
    $camera.Pair.Add_Click({ Start-PanelCameraAction $editor.Cameras[$this.Tag] 'pair' })
    $camera.Forget.Add_Click({ Start-PanelCameraAction $editor.Cameras[$this.Tag] 'forget' })
}
$window.Add_Closed({
    Clear-PanelWaterLogin
    $editor.WaterTimer.Stop()
    if ($editor.WaterJob) { $editor.WaterJob.Process.Dispose() }
    foreach ($camera in $editor.Cameras.Values) {
        $camera.Url.Clear()
        $camera.Timer.Stop()
        if ($camera.Job) { $camera.Job.Process.Dispose() }
    }
})
foreach ($id in 'Agent','Voice') {
    foreach ($part in 'Key','Mask','Hint','Clear','Visible','Show') {
        $editor[$id + $part] = $view.FindName($id + $part)
        $editor[$id + $part].Tag = $id
    }
    $editor[$id + 'Show'].ToolTip = '显示 12 秒，窗口失去焦点后立即隐藏'
    $editor[$id + 'Show'].Add_Click({ Show-PanelKey $this.Tag })
    $editor[$id + 'Key'].Add_PasswordChanged({
        $secret = $this.SecurePassword
        try { $editor[$this.Tag + 'HasValue'] = $secret.Length -gt 0 }
        finally { $secret.Dispose() }
        $editor[$this.Tag + 'Hint'].Visibility = if ($editor[$this.Tag + 'HasValue']) { 'Collapsed' } else { 'Visible' }
        Update-PanelDraft
    })
    $editor[$id + 'Clear'].Add_Click({
        Hide-PanelKeys
        $editor[$this.Tag + 'Key'].Clear()
        $editor[$this.Tag + 'Key'].IsEnabled = !$this.IsChecked
        $editor[$this.Tag + 'Show'].IsEnabled = !$this.IsChecked
        $editor[$this.Tag + 'Hint'].Visibility = if ($this.IsChecked) { 'Collapsed' } else { 'Visible' }
        Update-PanelDraft
    })
}
$editor.Provider.Add_SelectionChanged({ Set-PanelProvider })
foreach ($name in $editor.Choices) { $editor[$name].Add_SelectionChanged({ Update-PanelDraft }) }
foreach ($name in $editor.TextFields) { $editor[$name].Add_TextChanged({ Update-PanelDraft }) }
foreach ($name in 'Page','Directory','AppStatus','Authorize','Disconnect','Count','Refresh','New','Empty','List','Edit','Parent','Name','Target','Identity',
                   'Password','Confirm','Note','Message','Back','Delete','Reset','Submit') {
    $editor['Account' + $name] = $view.FindName('Account' + $name)
}
$editor.AccountList.Add_SelectionChanged({
    $editor.AccountReset.IsEnabled = $editor.AccountDelete.IsEnabled = $null -ne $this.SelectedItem
})
$editor.AccountParent.Add_SelectionChanged({ Set-PanelAccountNote })
$editor.AccountAuthorize.Add_Click({ Connect-PanelApp })
$editor.AccountDisconnect.Add_Click({ Disconnect-PanelApp })
$editor.AccountNew.Add_Click({ Set-PanelAccountMode 'create' })
$editor.AccountReset.Add_Click({ Set-PanelAccountMode 'reset' })
$editor.AccountDelete.Add_Click({ Remove-PanelAccount })
$editor.AccountSubmit.Add_Click({ Save-PanelAccount })
$editor.AccountRefresh.Add_Click({ Invoke-PanelAccounts @{op='list'} })
$editor.AccountBack.Add_Click({ Set-PanelAccountMode 'list' })
$window.Add_Closed({ Clear-PanelAccountPasswords })
foreach ($name in 'Page','Count','Search','Refresh','List','Empty','Original','Name','Save','Reset','Message') {
    $editor['Device' + $name] = $view.FindName('Device' + $name)
}
$editor.DeviceSearch.Add_TextChanged({ Update-PanelDeviceList $editor.DeviceList.SelectedValue })
$editor.DeviceList.Add_SelectionChanged({
    $selected = $this.SelectedItem
    $editor.DeviceOriginal.Text = if ($selected) { "$($selected.room)  ·  $($selected.shortId)  ·  原名  $($selected.originalName)" }
        else { '请选择要改名的设备' }
    $editor.DeviceOriginal.ToolTip = $editor.DeviceOriginal.Text
    $editor.DeviceName.IsEnabled = [bool]$selected
    $editor.DeviceName.Text = $selected.name
    $editor.DeviceSave.IsEnabled = $false
    $editor.DeviceReset.IsEnabled = [bool]$selected.custom
    Show-PanelDeviceMessage ''
})
$editor.DeviceName.Add_TextChanged({
    $name = $this.Text.Trim()
    $editor.DeviceSave.IsEnabled = $name -and $editor.DeviceList.SelectedItem -and $name -cne $editor.DeviceList.SelectedItem.name
    Show-PanelDeviceMessage ''
})
$editor.DeviceRefresh.Add_Click({ Invoke-PanelDevices 'list' })
$editor.DeviceSave.Add_Click({ Invoke-PanelDevices 'rename' })
$editor.DeviceReset.Add_Click({ Invoke-PanelDevices 'reset' })
$view.FindName('OpenMemory').Add_Click({ Open-HouseholdDashboardPage 'memory' })
$view.FindName('OpenHistory').Add_Click({ Open-HouseholdDashboardPage 'agent' })
$view.FindName('OpenDevices').Add_Click({ Open-HouseholdDashboardPage 'devices' })
$editor.Pages.Add_SelectionChanged({
    if ($_.OriginalSource -eq $editor.Pages -and $editor.Pages.SelectedIndex -ge 0) {
        Set-PanelSection $editor.Pages.SelectedIndex
    }
})
$editor.Cancel.Add_Click({ Close-HouseholdSettings })
$editor.Save.Add_Click({ Save-HouseholdSettings $false })
$editor.Apply.Add_Click({ Save-HouseholdSettings $true })
$ui.NavOverview.Add_Click({
    if ($ui.Draft.Visibility -eq 'Visible') { Set-PanelSection -1 }
    else { Close-HouseholdSettings }
})
$ui.NavAccounts.Add_Click({ if (!$state.Action) { Set-PanelSection 3 } })
$ui.NavDevices.Add_Click({ if (!$state.Action) { Set-PanelSection 4 } })
$ui.NavModel.Add_Click({ Show-HouseholdSettings 0 })
$ui.NavVoice.Add_Click({ Show-HouseholdSettings 1 })
$ui.NavGeneral.Add_Click({ Show-HouseholdSettings 2 })
$window.Add_Deactivated({ if ($editor.HideAt) { Hide-PanelKeys } })
$window.Add_Closed({ Hide-PanelKeys })
Set-PanelSection -1
Set-PanelModelName (Invoke-PanelSettings @{op='read'})
