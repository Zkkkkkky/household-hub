#Requires -Version 5.1
# Dot-sourced by the local control panel. Send data through private pipes, never argv.
function Start-PanelSettingsProcess {
    param([hashtable]$Request, [ValidateSet('windows-settings.mjs','philips-settings.mjs','windows-accounts.mjs','windows-devices.mjs','haimababi-settings.mjs','kudouding-settings.mjs','ps5-settings.mjs','psn-settings.mjs')][string]$ScriptName)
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

# This read uses the saved configuration only. A settings draft, including
# any newly typed API keys, never leaves the window during a balance check.
function Show-PanelBalanceStatus([string]$Text, [bool]$Failed = $false) {
    $editor.BalanceStatus.Text = $Text
    $editor.BalanceStatus.Foreground = if ($Failed) { '#A54525' } else { '#3C645B' }
    $editor.BalanceStatus.Visibility = if ($Text) { 'Visible' } else { 'Collapsed' }
}

function Stop-PanelBalances {
    $editor.BalanceTimer.Stop()
    if ($editor.BalanceJob) {
        $process = $editor.BalanceJob.Process
        # A submitted local write can finish even if the user has left this page.
        if (!$process.HasExited -and $editor.BalanceJob.Op -eq 'balances') { try { $process.Kill() } catch {} }
        $process.Dispose()
        $editor.BalanceJob = $null
    }
    $editor.BalanceRefresh.IsEnabled = !$editor.BalanceRecord
    if ($editor.BalanceRecord) { $editor.BalanceRecord.Form.IsEnabled = $true }
}

function Start-PanelBalances {
    if ($editor.BalanceJob -or $editor.BalanceRecord -or !$editor.Document -or !$editor.Balances.IsExpanded) { return }
    Hide-PanelKeys
    $editor.BalanceList.ItemsSource = $null
    try {
        $request = @{ op='balances'; revision=$editor.Document.revision }
        $editor.BalanceJob = Start-PanelSettingsProcess $request 'windows-settings.mjs'
        $editor.BalanceDeadline = [DateTime]::UtcNow.AddSeconds(20)
        $editor.BalanceRefresh.IsEnabled = $false
        Show-PanelBalanceStatus '正在查询已保存的密钥…'
        $editor.BalanceTimer.Start()
    } catch {
        Stop-PanelBalances
        Show-PanelBalanceStatus '无法启动查询，请检查本机 Node.js 和看板依赖。' $true
    }
}

function New-PanelBalanceRow($Item) {
    $label = switch ($Item.status) {
        'ok' { $Item.amount }
        'manual' { '手动记录  ·  ' + $Item.amount }
        'error' { '查询失败' }
        default { '暂不支持直查' }
    }
    $stamp = if ($Item.status -eq 'manual') { '记录时间' } else { '查询时间' }
    return @{
        id = $Item.id
        title = @($Item.name, $Item.mask) -join '    '
        scope = @(@($Item.usage, $Item.scope) | Where-Object { $_ }) -join '  ·  '
        amount = $label
        color = if ($Item.status -eq 'ok') { '#18715D' } elseif ($Item.status -eq 'error') { '#A54525' } else { '#425D57' }
        detail = $Item.detail
        time = "$stamp  $($Item.checkedAt)"
        timeVisibility = if ($Item.checkedAt) { 'Visible' } else { 'Collapsed' }
        url = $Item.billingUrl
        linkVisibility = if ($Item.billingUrl) { 'Visible' } else { 'Collapsed' }
        creditsVisibility = if ($Item.billingUrl -ceq 'https://platform.openai.com/settings/organization/billing/overview') { 'Visible' } else { 'Collapsed' }
        editVisibility = if ($Item.canRecord) { 'Visible' } else { 'Collapsed' }
        editLabel = if ($Item.value) { '修改记录' } else { '记录余额' }
        clearVisibility = if ($Item.value) { 'Visible' } else { 'Collapsed' }
        currency = $Item.currency
        value = $Item.value
        recordRevision = $Item.recordRevision
    }
}

function Close-PanelBalanceRecord {
    if (!$editor.BalanceRecord) { return }
    $editor.BalanceRecord.Form.Visibility = 'Collapsed'
    $editor.BalanceRecord.Form.IsEnabled = $true
    $editor.BalanceRecord.Value.Clear()
    $editor.BalanceRecord = $null
    $editor.BalanceRefresh.IsEnabled = $true
}

function Edit-PanelBalanceRecord($Row) {
    if ($editor.BalanceJob -or $Row.editVisibility -ne 'Visible') { return }
    if ($editor.BalanceRecord) {
        $editor.BalanceRecord.Form.BringIntoView()
        $editor.BalanceRecord.Status.Text = '请先保存或取消这条记录。'
        return
    }
    $list = $editor.BalanceList
    $container = $list.ItemContainerGenerator.ContainerFromItem($Row)
    $record = @{ Row=$Row }
    foreach ($part in 'Form','Value','Currency','Status') {
        $record[$part] = $list.ItemTemplate.FindName('Record' + $part, $container)
    }
    $record.Value.Text = $Row.value
    $record.Currency.SelectedValue = $Row.currency
    $record.Status.Text = ''
    $editor.BalanceRecord = $record
    $editor.BalanceRefresh.IsEnabled = $false
    $record.Form.Visibility = 'Visible'
    $record.Value.Focus() | Out-Null
    $record.Form.BringIntoView()
}

function Save-PanelBalanceRecord([bool]$Clear) {
    $record = $editor.BalanceRecord
    if (!$record -or $editor.BalanceJob -or !$editor.Document) { return }
    $value = $record.Value.Text.Trim()
    if ($Clear) {
        if (!$record.Row.value) { return }
        if ([Windows.MessageBox]::Show($window, '清除此密钥在本机的手动余额记录？', '清除记录', 'YesNo', 'Question', 'No') -ne 'Yes') { return }
        $value = ''
    } elseif ($value -notmatch '^-?[0-9]{1,12}(\.[0-9]{1,8})?$') {
        $record.Status.Text = '请输入金额，整数最多 12 位，小数最多 8 位。'
        return
    }
    try {
        $request = @{
            op='recordBalance'; revision=$editor.Document.revision; id=$record.Row.id
            recordRevision=$record.Row.recordRevision; currency=$record.Currency.SelectedValue; value=$value
        }
        $editor.BalanceJob = Start-PanelSettingsProcess $request 'windows-settings.mjs'
        $editor.BalanceDeadline = [DateTime]::UtcNow.AddSeconds(20)
        $record.Form.IsEnabled = $false
        $record.Status.Text = ''
        $editor.BalanceTimer.Start()
    } catch {
        Stop-PanelBalances
        $record.Status.Text = '无法保存此记录，请重试。'
    }
}

function Complete-PanelBalances {
    $job = $editor.BalanceJob
    if (!$job) { return }
    $record = $editor.BalanceRecord
    $ready = $job.Process.HasExited -and $job.Response.IsCompleted
    if (!$ready -and [DateTime]::UtcNow -lt $editor.BalanceDeadline) { return }
    try {
        if (!$ready) { throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($job.Op -eq 'recordBalance') {
            if ($result.error) { $record.Status.Text = $result.error; return }
            $rows = $editor.BalanceList.ItemsSource
            $index = $rows.IndexOf($record.Row)
            if ($index -lt 0 -or $result.item.id -ne $record.Row.id) { throw 'Missing balance record' }
            Close-PanelBalanceRecord
            $rows[$index] = New-PanelBalanceRow $result.item
            return
        }
        if ($result.error) { Show-PanelBalanceStatus $result.error $true; return }
        if ($null -eq $result.items) { throw 'Missing balance list' }
        $rows = [Collections.ObjectModel.ObservableCollection[object]]::new()
        foreach ($item in $result.items) { $rows.Add((New-PanelBalanceRow $item)) }
        $editor.BalanceList.ItemsSource = $rows
        if ($rows.Count) { Show-PanelBalanceStatus '' }
        else { Show-PanelBalanceStatus '暂无已配置的 API Key。保存密钥后可在这里查询余额。' }
    } catch {
        if ($record) { $record.Status.Text = '无法确认记录是否保存。请取消后刷新。' }
        else { Show-PanelBalanceStatus '余额查询未完成，请稍后刷新。' $true }
    } finally {
        Stop-PanelBalances
    }
}

function Open-PanelBilling([string]$Address) {
    try {
        $uri = [uri]$Address
        if (!$uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or !$uri.Host -or $uri.UserInfo) { throw 'Invalid link' }
        Start-Process -FilePath $uri.AbsoluteUri
    } catch { Show-PanelBalanceStatus '无法打开账单页面，请前往服务商官网查询。' $true }
}

# Preview only the LAN settings. Changes to model keys or other sections never
# leave the window during a LAN check.
function Show-PanelLanStatus([string]$Text, [bool]$Failed = $false) {
    $editor.LanStatus.Text = $Text
    $editor.LanStatus.Foreground = if ($Failed) { '#A54525' } else { '#3C645B' }
    $editor.LanStatus.Visibility = if ($Text) { 'Visible' } else { 'Collapsed' }
}

function Stop-PanelLanCheck {
    $editor.LanTimer.Stop()
    if ($editor.LanJob) {
        $process = $editor.LanJob.Process
        if (!$process.HasExited) { try { $process.Kill() } catch {} }
        $process.Dispose()
        $editor.LanJob = $null
    }
    $editor.LanPanel.IsEnabled = $true
    $editor.LanCheck.Content = '立即检查'
}

function Start-PanelLanCheck {
    if ($editor.LanJob -or !$editor.Document) { return }
    $draft = Get-PanelFieldChanges
    $changes = @{}
    foreach ($field in 'lanPs5','lanUuSsid','lanGateways','gameMonitor','gamePsn') {
        if ($draft.ContainsKey($field)) { $changes[$field] = $draft[$field] }
    }
    try {
        $request = @{ op='checkLan'; revision=$editor.Document.revision; changes=$changes }
        $editor.LanJob = Start-PanelSettingsProcess $request 'windows-settings.mjs'
        $editor.LanDeadline = [DateTime]::UtcNow.AddSeconds(15)
        $editor.LanCheck.Content = '检查中…'
        $editor.LanPanel.IsEnabled = $false
        Show-PanelLanStatus '正在检查局域网设备…'
        $editor.LanTimer.Start()
    } catch {
        Stop-PanelLanCheck
        Show-PanelLanStatus '无法启动检测，请检查本机 Node.js 和看板依赖。' $true
    }
}

function Complete-PanelLanCheck {
    $job = $editor.LanJob
    if (!$job) { return }
    if (!$job.Process.HasExited -and [DateTime]::UtcNow -lt $editor.LanDeadline) { return }
    try {
        if (!$job.Process.HasExited) { throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($result.error) { Show-PanelLanStatus $result.error $true; return }
        if (!$result.message) { throw 'Missing LAN status' }
        Show-PanelLanStatus ("检测结果  ·  " + (Get-Date -Format 'HH:mm:ss') + [Environment]::NewLine + $result.message)
    } catch {
        Show-PanelLanStatus '检测未完成，请稍后重试。' $true
    } finally {
        Stop-PanelLanCheck
        if ($editor.LanStatus.IsVisible) { $editor.LanStatus.BringIntoView() }
    }
}

function Update-PanelGameStatus {
    if (!$editor.Document -or $editor.Loading) { return }
    $monitor = if ($editor.GameMonitor.SelectedItem.Tag -ne '1') { '统计关闭' }
        elseif (!$editor.Ps5Wake.IsExpanded -or $null -eq $editor.Ps5Revision) { '统计需配对，可在下方查看' }
        elseif (!$editor.Ps5Verified) { '统计等待有效配对' }
        else { '已配对，可统计' }
    $psn = if ($editor.GamePsn.SelectedItem.Tag -ne '1') { 'PSN 云端关闭' }
        elseif (!$editor.PsnAccess.IsExpanded -or $null -eq $editor.PsnRevision) { '请核对下方 PSN 连接' }
        elseif ($editor.PsnConnected) { 'PSN 已连接' }
        else { 'PSN 未连接' }
    $hint = if ($editor.LanPs5.SelectedItem.Tag -eq '1') { "$monitor  ·  $psn。" } else { '游戏中心需要开启 PS5 局域网发现。' }
    $editor.GameStatus.Text = "$hint 开关保存并重启看板后生效。"
}

function Show-PanelPsnMessage([string]$Text, [bool]$Failed = $false) {
    $editor.PsnMessage.Text = $Text
    $editor.PsnMessage.Foreground = if ($Failed) { '#A54525' } else { '#18715D' }
}

# The cloud token never enters the ordinary configuration, LAN checks or PS5 pairing.
function Start-PanelPsnAction([ValidateSet('status','connect','remove')][string]$Action) {
    if ($editor.PsnJob -or !$editor.PsnAccess.IsExpanded) { return }
    $request = @{ op=$Action }
    if ($Action -ne 'status') {
        if ($null -eq $editor.PsnRevision) { return }
        $request.revision = $editor.PsnRevision
    }
    if ($Action -eq 'connect') {
        $request.npsso = $editor.PsnToken.Password.Trim()
        $editor.PsnToken.Clear()
        if ($request.npsso -cnotmatch '^[A-Za-z0-9_-]{64}$') {
            $request.Clear()
            Show-PanelPsnMessage '只填 64 位 NPSSO 值（英文字母、数字、_ 或 -），请勿粘贴整段 JSON。' $true
            return
        }
    } elseif ($Action -eq 'remove') {
        $editor.PsnToken.Clear()
        $prompt = '确定解除本机的 PSN 连接吗？PS5 的本地配对会保留。'
        if ([Windows.MessageBox]::Show($window, $prompt, '解除 PSN 连接', 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
    } else {
        $editor.PsnToken.Clear()
        $editor.PsnRevision = $null
        $editor.PsnStatus.Text = 'PSN 状态待确认'
        $editor.PsnConnect.IsEnabled = $false
        $editor.PsnRemove.Visibility = 'Collapsed'
        Update-PanelGameStatus
    }
    try {
        $editor.PsnJob = Start-PanelSettingsProcess $request 'psn-settings.mjs'
        $editor.PsnDeadline = [DateTime]::UtcNow.AddSeconds(25)
        $editor.PsnPanel.IsEnabled = $false
        Show-PanelPsnMessage '正在处理，请稍候…'
        $editor.PsnTimer.Start()
    } catch {
        Show-PanelPsnMessage '无法启动 PSN 连接服务，请检查本机 Node.js 和看板依赖。' $true
    } finally { $request.Clear() }
}

function Complete-PanelPsnAction {
    $job = $editor.PsnJob
    if (!$job -or (!$job.Process.HasExited -and [DateTime]::UtcNow -lt $editor.PsnDeadline)) { return }
    $editor.PsnTimer.Stop()
    try {
        if (!$job.Process.HasExited) { $job.Process.Kill(); throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($result.error) { Show-PanelPsnMessage $result.error $true; return }
        if ($result.connected -isnot [bool] -or $result.revision -isnot [string]) { throw 'Missing PSN status' }
        $editor.PsnRevision = $result.revision
        $editor.PsnConnected = $result.connected
        $editor.PsnStatus.Text = if ($result.connected) { 'PSN 已连接' } else { 'PSN 未连接' }
        Show-PanelPsnMessage $result.message
    } catch {
        $editor.PsnRevision = $null
        $editor.PsnStatus.Text = 'PSN 状态待确认'
        Show-PanelPsnMessage '未能确认操作结果，请刷新状态。' $true
    } finally {
        $job.Process.Dispose()
        $editor.PsnJob = $null
        $editor.PsnPanel.IsEnabled = $true
        $editor.PsnConnect.IsEnabled = $null -ne $editor.PsnRevision
        $editor.PsnConnect.Content = if ($editor.PsnConnected) { '更新连接' } else { '连接账号' }
        $editor.PsnRemove.Visibility = if ($editor.PsnConnected -and $null -ne $editor.PsnRevision) { 'Visible' } else { 'Collapsed' }
        Update-PanelGameStatus
    }
}

# Pairing is independent of the dashboard.env draft. Only the private helper
# receives the account ID and the one-time code, and only on explicit submit.
function Clear-PanelPs5Fields {
    $editor.Ps5Account.Clear()
    $editor.Ps5Pin.Clear()
    $editor.Ps5Host.Clear()
    $editor.Ps5Remote.IsChecked = $false
    $editor.Ps5Standby.IsChecked = $false
}

function Update-PanelPs5Form {
    $enabled = $editor.Document.values.lanPs5 -eq '1' -and $editor.LanPs5.SelectedItem.Tag -eq '1'
    $canUpgrade = $enabled -and $editor.Ps5Verified -and !$editor.Ps5HasStandby
    if (!$canUpgrade) { $editor.Ps5Upgrading = $false }
    $editor.Ps5EnableHint.Visibility = if (!$enabled) { 'Visible' } else { 'Collapsed' }
    $editor.Ps5Remove.Visibility = if ($editor.Ps5Paired) { 'Visible' } else { 'Collapsed' }
    $editor.Ps5StandbyPanel.Visibility = if ($editor.Ps5Verified) { 'Visible' } else { 'Collapsed' }
    $editor.Ps5Disable.Visibility = if ($editor.Ps5HasStandby) { 'Visible' } else { 'Collapsed' }
    $editor.Ps5Upgrade.Visibility = if ($canUpgrade) { 'Visible' } else { 'Collapsed' }
    $editor.Ps5Upgrade.Content = if ($editor.Ps5Upgrading) { '取消添加' } else { '添加待机权限' }
    $editor.Ps5StandbyStatus.Text = if ($editor.Ps5HasStandby) { '允许待机 · 每次需确认' }
        elseif ($editor.Ps5Upgrading) { '请用原主机的新配对码授权待机。' }
        else { '未授权待机' }
    $editor.Ps5HostField.Visibility = $editor.Ps5Permissions.Visibility = if ($editor.Ps5Paired) { 'Collapsed' } else { 'Visible' }
    $editor.Ps5Pair.Content = if ($editor.Ps5Upgrading) { '授权待机' } else { '配对主机' }
    $editor.Ps5Form.Visibility = if ($enabled -and (!$editor.Ps5Paired -or $editor.Ps5Upgrading) -and $null -ne $editor.Ps5Revision) { 'Visible' } else { 'Collapsed' }
    if ($editor.Ps5Form.Visibility -ne 'Visible') { Clear-PanelPs5Fields }
    Update-PanelGameStatus
}

function Show-PanelPs5Message([string]$Text, [bool]$Failed = $false) {
    $editor.Ps5Message.Text = $Text
    $editor.Ps5Message.Foreground = if ($Failed) { '#A54525' } else { '#18715D' }
}

function Start-PanelPs5Action([ValidateSet('status','pair','upgrade','disableStandby','remove')][string]$Action) {
    if ($editor.Ps5Job -or !$editor.Ps5Wake.IsExpanded) { return }
    $request = @{ op=$Action }
    if ($Action -ne 'status') { $request.revision = $editor.Ps5Revision }
    if ($Action -in 'pair','upgrade') {
        if ($editor.Ps5Form.Visibility -ne 'Visible' -or ($Action -eq 'upgrade') -ne [bool]$editor.Ps5Upgrading) { return }
        if ($Action -eq 'pair') {
            $request.host = $editor.Ps5Host.Text.Trim()
            $request.remote = [bool]$editor.Ps5Remote.IsChecked
            if ($editor.Ps5Standby.IsChecked) { $request.standby = $true }
        }
        $request.accountId = $editor.Ps5Account.Password.Trim()
        $request.pin = $editor.Ps5Pin.Password
        Clear-PanelPs5Fields
        if (($Action -eq 'pair' -and !$request.host) -or !$request.accountId -or $request.pin -notmatch '^[0-9]{8}$') {
            $request.Clear()
            Show-PanelPs5Message '请填写全部可见项，并确认配对码为 8 位数字。' $true
            return
        }
    } elseif ($Action -eq 'disableStandby') {
        if (!$editor.Ps5HasStandby) { return }
        $prompt = '确定撤销待机权限吗？PS5 配对和唤醒权限会保留。'
        if ([Windows.MessageBox]::Show($window, $prompt, '撤销待机权限', 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
    } elseif ($Action -eq 'remove') {
        if (!$editor.Ps5Paired) { return }
        $prompt = '解除配对将立即撤销 PS5 唤醒和待机权限，并停止此主机的统计。确定解除吗？'
        if ([Windows.MessageBox]::Show($window, $prompt, '解除 PS5 配对', 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
        Clear-PanelPs5Fields
    } else {
        Clear-PanelPs5Fields
        $editor.Ps5Revision = $null
        $editor.Ps5Paired = $editor.Ps5Verified = $editor.Ps5HasStandby = $false
        $editor.Ps5Status.Text = '配对状态待确认'
        Update-PanelPs5Form
    }
    try {
        $editor.Ps5Job = Start-PanelSettingsProcess $request 'ps5-settings.mjs'
        $editor.Ps5Deadline = [DateTime]::UtcNow.AddSeconds(30)
        $editor.Ps5Panel.IsEnabled = $false
        Show-PanelPs5Message '正在处理，请稍候…'
        $editor.Ps5Timer.Start()
    } catch {
        Show-PanelPs5Message '无法启动 PS5 配对服务，请检查本机 Node.js 和看板依赖。' $true
    } finally { $request.Clear() }
}

function Complete-PanelPs5Action {
    $job = $editor.Ps5Job
    if (!$job) { return }
    if (!$job.Process.HasExited -and [DateTime]::UtcNow -lt $editor.Ps5Deadline) { return }
    $editor.Ps5Timer.Stop()
    try {
        if (!$job.Process.HasExited) { $job.Process.Kill(); throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($result.error) { Show-PanelPs5Message $result.error $true; return }
        if ($result.paired -isnot [bool] -or $result.remote -isnot [bool] -or $result.revision -isnot [string]) { throw 'Missing PS5 status' }
        $editor.Ps5Revision = $result.revision
        $editor.Ps5Paired = $result.paired
        $editor.Ps5Verified = $result.paired -and $result.verified -ne $false
        $editor.Ps5HasStandby = $editor.Ps5Verified -and $result.standby -eq $true
        $editor.Ps5Upgrading = $false
        $editor.Ps5Status.Text = if (!$result.paired) { '未配对' }
            elseif ($result.verified -eq $false) { '配对无法验证 · 控制已停用' }
            elseif ($result.remote) { '已配对 · 家庭与授权公网成员可唤醒' }
            else { '已配对 · 仅家庭成员可唤醒' }
        Show-PanelPs5Message $result.message
    } catch {
        $editor.Ps5Revision = $null
        $editor.Ps5Paired = $editor.Ps5Verified = $editor.Ps5HasStandby = $false
        $editor.Ps5Status.Text = '配对状态待确认'
        Show-PanelPs5Message '未能确认操作结果，请刷新状态。' $true
    } finally {
        $job.Process.Dispose()
        $editor.Ps5Job = $null
        $editor.Ps5Panel.IsEnabled = $true
        Update-PanelPs5Form
    }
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
    param([ValidateSet('memory','agent','devices','tasks','transfers')][string]$Page)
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

function Set-PanelAccountMode([ValidateSet('list','create','reset','access','computers','phones')][string]$Mode) {
    $selected = $editor.AccountList.SelectedItem
    if ($Mode -in 'reset','access' -and !$selected) { return }
    Clear-PanelAccountPasswords
    Clear-PanelGrants
    Clear-PanelTrustDirectory
    $editor.AccountMode = $Mode
    $editor.AccountName.Clear()
    $editor.AccountTarget.Text = ''
    $editor.AccountNote.Text = ''
    Show-PanelAccountMessage ''
    $listing = $Mode -eq 'list'
    $editor.AccountDirectory.Visibility = if ($listing) { 'Visible' } else { 'Collapsed' }
    $editor.AccountDelete.Visibility = $editor.AccountReset.Visibility = $editor.AccountAccess.Visibility = $editor.AccountDirectory.Visibility
    $editor.AccountEdit.Visibility = if ($Mode -in 'create','reset') { 'Visible' } else { 'Collapsed' }
    $editor.GrantPanel.Visibility = $editor.GrantDefault.Visibility = if ($Mode -eq 'access') { 'Visible' } else { 'Collapsed' }
    $trust = $Mode -in 'computers','phones'
    $editor.TrustPanel.Visibility = $editor.TrustRevoke.Visibility = if ($trust) { 'Visible' } else { 'Collapsed' }
    $editor.AccountBack.Visibility = if ($listing) { 'Collapsed' } else { 'Visible' }
    $editor.AccountSubmit.Visibility = if ($listing -or $trust) { 'Collapsed' } else { 'Visible' }
    $editor.AccountSubmit.IsEnabled = $Mode -ne 'access'
    $editor.AccountBack.Content = '取消'
    $editor.AccountIdentity.Visibility = if ($Mode -eq 'create') { 'Visible' } else { 'Collapsed' }
    $editor.AccountTarget.Visibility = if ($Mode -eq 'reset') { 'Visible' } else { 'Collapsed' }
    $editor.AccountEdit.ScrollToTop()
    if ($listing) {
        $ui.PageTitle.Text = '账号中心'
        Show-PanelAccountMessage '账号操作立即生效，无需保存配置或重启看板。'
    } elseif ($trust) {
        $ui.PageTitle.Text = if ($Mode -eq 'phones') { '可信手机' } else { '公网可信电脑' }
        $editor.TrustHint.Text = if ($Mode -eq 'phones') {
            '家庭和公网分别授权，长期有效。手机丢失时，请撤销两个入口的信任。'
        } else { '默认不记住电脑。信任最长 30 天，退出登录或锁定账号会取消该浏览器的信任。' }
        $editor.AccountBack.Content = '返回'
        Update-PanelTrustDirectory
    } elseif ($Mode -eq 'access') {
        $ui.PageTitle.Text = '设备授权'
        $editor.GrantOwner.Text = $selected.name
        $editor.GrantMember.Text = $editor.GrantMember.ToolTip = $selected.label
        $editor.AccountSubmit.Content = '保存授权'
        $editor.AccountBack.Content = '返回'
        $editor.GrantScope.SelectedValue = 'remote'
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
    $editor.AccountReset.IsEnabled = $editor.AccountDelete.IsEnabled = $editor.AccountAccess.IsEnabled = $false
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
    $trust = $Request.op -in 'listComputers','revokeComputer','listPhones','revokePhone'
    if ($trust) { Clear-PanelTrustDirectory }
    $window.Cursor = 'Wait'
    try {
        $job = Start-PanelSettingsProcess $Request 'windows-accounts.mjs'
        if (!$job.Process.WaitForExit(20000)) { $job.Process.Kill(); throw 'Timeout' }
        $result = Read-PanelSettingsResult $job
        if ($result.error) { Show-PanelAccountMessage $result.error $true; return }
        if ($trust) { Set-PanelTrustDirectory $result; return }
        if ($Request.op -in 'deviceAccess','saveDeviceAccess') { Set-PanelGrantDirectory $result; return }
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
    if ($mode -eq 'access') { Invoke-PanelGrants -Save; return }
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
    $prompt = "确定删除「$($selected.name)」吗？`n所属 Home Assistant 成员：$($selected.label)`n`n此账号会在所有设备上退出登录，私有聊天记录、个人记忆和偏好将永久删除。中转站文件立即失效，下次清理时移除。家庭共享记忆和 Home Assistant 账号不受影响。"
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
    Clear-PanelGrants
    Clear-PanelTrustDirectory
    $editor.AccountName.Clear()
    $editor.AccountTarget.Text = ''
    $editor.AccountList.ItemsSource = $editor.AccountParent.ItemsSource = $null
    $editor.AccountPage.Visibility = 'Collapsed'
}

function Clear-PanelTrustDirectory {
    $editor.TrustList.ItemsSource = $null
    $editor.TrustRevoke.IsEnabled = $false
    $editor.TrustCount.Text = '有效授权'
    $editor.TrustEmpty.Text = '请刷新列表确认授权状态。'
    $editor.TrustEmpty.Visibility = 'Visible'
}

function Update-PanelTrustDirectory {
    if ($editor.AccountMode -eq 'phones') { Invoke-PanelAccounts @{op='listPhones'} }
    elseif ($editor.AccountMode -eq 'computers') { Invoke-PanelAccounts @{op='listComputers'} }
}

function Format-PanelTrustTime([long]$Milliseconds) {
    return [DateTimeOffset]::FromUnixTimeMilliseconds($Milliseconds).LocalDateTime.ToString('yyyy-MM-dd HH:mm')
}

function Set-PanelTrustDirectory($Result) {
    $mode = $editor.AccountMode
    if ($mode -notin 'phones','computers' -or $null -eq $Result.$mode) { throw 'Missing device trust list' }
    $phones = $mode -eq 'phones'
    $rows = @(foreach ($entry in $Result.$mode) {
        $start = Format-PanelTrustTime $entry.createdAt
        if ($phones) {
            $scope = if ($entry.scope -eq 'home') { '家庭 HTTPS' } elseif ($entry.scope -eq 'remote') { '公网' } else { throw 'Invalid phone scope' }
            $period = "$scope  ·  长期有效    添加  $start"
            $usage = '最近使用  ' + (Format-PanelTrustTime $entry.lastUsedAt)
        } else {
            $period = "开始  $start    到期  $(Format-PanelTrustTime $entry.expiresAt)"
            $usage = if ($entry.lastUsedAt -gt $entry.createdAt) { '上次恢复登录  ' + (Format-PanelTrustTime $entry.lastUsedAt) } else { '尚未恢复登录' }
        }
        [pscustomobject]@{
            id = $entry.id; shortId = $entry.id.Substring(0,8)
            title = "$($entry.name)  ·  $($entry.device)"
            period = $period
            usage = $usage
        }
    })
    $editor.TrustList.ItemsSource = $rows
    $editor.TrustCount.Text = "有效授权  ·  $($rows.Count) 项"
    $editor.TrustEmpty.Text = if ($phones) { '暂无可信手机。' } else { '暂无可信电脑。' }
    $editor.TrustEmpty.Visibility = if ($rows.Count) { 'Collapsed' } else { 'Visible' }
    if ($Result.message) { Show-PanelAccountMessage $Result.message }
    elseif ($phones) { Show-PanelAccountMessage '按本机时间显示。撤销信任会立即断开手机在该入口的登录。' }
    else { Show-PanelAccountMessage '按本机时间显示。撤销信任会立即断开对应的公网登录。' }
}

function Revoke-PanelTrust {
    $selected = $editor.TrustList.SelectedItem
    if (!$selected -or $editor.AccountMode -notin 'phones','computers') { return }
    $phone = $editor.AccountMode -eq 'phones'
    $device = if ($phone) { '手机' } else { '电脑' }
    $op = if ($phone) { 'revokePhone' } else { 'revokeComputer' }
    $prompt = "确定撤销这台$($device)的信任吗？`n`n$($selected.title)  ·  $($selected.shortId)`n$($selected.period)`n`n该入口的登录将立即断开，下次访问需要重新验证。"
    if ([Windows.MessageBox]::Show($window, $prompt, "撤销$($device)信任", 'YesNo', 'Warning', 'No') -ne 'Yes') { return }
    Invoke-PanelAccounts @{op=$op; id=$selected.id}
}

function Clear-PanelGrants {
    $editor.GrantScope.SelectedIndex = -1
    $editor.GrantScope.IsEnabled = $true
    $editor.GrantOwner.Text = $editor.GrantMember.Text = $editor.GrantMember.ToolTip = ''
    $editor.GrantChanges = @{}
    $editor.GrantRows = $editor.GrantList.ItemsSource = $null
    $editor.GrantSearch.Clear()
}

function Invoke-PanelGrants([switch]$Save) {
    $account = $editor.AccountList.SelectedItem
    $scope = $editor.GrantScope.SelectedItem.Tag
    if ($editor.AccountMode -ne 'access' -or !$account -or !$scope) { return }
    $request = @{op='deviceAccess'; owner=$account.owner; version=$account.version; scope=$scope}
    if ($Save) {
        if (!$editor.GrantChanges.Count -or $editor.GrantLoadedScope -ne $scope) { return }
        $request.op = 'saveDeviceAccess'
        $request.revision = $editor.GrantRevision
        $request.changes = $editor.GrantChanges
    } else {
        $editor.GrantRows = $editor.GrantList.ItemsSource = $null
        $editor.GrantLoadedScope = $null
        $editor.GrantSearch.Clear()
        Update-PanelGrantModules
    }
    Invoke-PanelAccounts $request
}

function Set-PanelGrantDirectory($Result) {
    $previous = $editor.GrantList.SelectedValue
    $editor.GrantLoadedScope = $Result.scope
    $editor.GrantRevision = $Result.revision
    $editor.GrantChanges = @{}
    $editor.GrantRows = @($Result.devices)
    $editor.GrantScope.IsEnabled = $true
    $editor.AccountBack.Content = '返回'
    $editor.AccountSubmit.IsEnabled = $false
    Update-PanelGrantList $previous
    $hint = if ($Result.message) { $Result.message }
        elseif ($Result.scope -eq 'remote') { '双摄和酷豆丁的公网预览默认关闭。请逐台勾选「预览」并保存，仅开放静音画面。' }
        else { '自定义授权会限制本账号的场景、脚本、全屋目录、家庭报告和全屋插件。' }
    Show-PanelAccountMessage ($hint + ' ' + $Result.warning).Trim() ([bool]$Result.warning)
}

function Update-PanelGrantList([string]$SelectedId) {
    $query = $editor.GrantSearch.Text.Trim()
    $rows = @(foreach ($device in $editor.GrantRows) {
        $source = if ($device.custom) { $device.originalName } else { $device.source }
        $details = "$($device.room)  ·  $source  ·  $($device.shortId)"
        $search = "$($device.name) $($device.originalName) $details"
        if ($query -and $search.IndexOf($query, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
        $changed = $editor.GrantChanges.ContainsKey($device.id)
        $inherited = if ($changed) { $null -eq $editor.GrantChanges[$device.id] } else { $device.inherited }
        $enabled = @($device.granted)
        if ($changed) {
            $enabled = @($editor.GrantChanges[$device.id])
            if ($inherited) { $enabled = @($device.defaults) }
        }
        $labels = @(foreach ($key in $editor.GrantKeys) {
            if ($enabled -contains $key) { $editor['Grant' + $key].Content }
        })
        $summary = if (!$device.capabilities.Count) { '此入口未开放' }
            elseif ($labels.Count) { $labels -join ' · ' } else { '已隐藏' }
        $status = if ($changed) { '未保存' } elseif ($inherited) { '默认' } else { '已指定' }
        [pscustomobject]@{ id=$device.id; name=$device.name; details=$details; summary=$summary; status=$status
            device=$device; enabled=$enabled; inherited=$inherited }
    })
    $editor.GrantList.ItemsSource = $rows
    $editor.GrantCount.Text = "$($rows.Count) 台"
    $editor.GrantEmpty.Visibility = if ($rows.Count) { 'Collapsed' } else { 'Visible' }
    $editor.GrantEmpty.Text = if ($query) { '没有匹配的设备。' } else { '暂无可管理的设备。' }
    if ($SelectedId) { $editor.GrantList.SelectedValue = $SelectedId }
    if (!$editor.GrantList.SelectedItem -and $rows.Count) { $editor.GrantList.SelectedIndex = 0 }
    if ($editor.GrantList.SelectedItem) { $editor.GrantList.ScrollIntoView($editor.GrantList.SelectedItem) }
    Update-PanelGrantModules
}

function Update-PanelGrantModules {
    $item = $editor.GrantList.SelectedItem
    $editor.GrantTarget.Text = if ($item) { "$($item.name)  ·  $($item.details)" } else { '请选择设备' }
    $editor.GrantTarget.ToolTip = $editor.GrantTarget.Text
    foreach ($key in $editor.GrantKeys) {
        $field = $editor['Grant' + $key]
        $field.IsChecked = $item.enabled -contains $key
        $field.IsEnabled = $item.device.capabilities -contains $key
    }
    if (!$editor.GrantVisible.IsChecked) { $editor.GrantControl.IsEnabled = $false }
    if (!$editor.GrantPreview.IsChecked) { $editor.GrantVision.IsEnabled = $false }
    $editor.GrantDefault.IsEnabled = $item -and !$item.inherited
}

function Edit-PanelGrant([string]$Source) {
    $item = $editor.GrantList.SelectedItem
    if (!$item -or $editor.AccountMode -ne 'access') { return }
    $device = $item.device
    if ($Source -eq 'GrantDefault') {
        if ($device.inherited) { $editor.GrantChanges.Remove($item.id) }
        else { $editor.GrantChanges[$item.id] = $null }
    } else {
        # A standalone camera has no separate status card. Its visibility and
        # preview are one choice. Other devices can stay visible without video.
        $cameraOnly = $device.directCamera -or $device.previewOnly
        if ($Source -eq 'GrantPreview' -and ($cameraOnly -or $editor.GrantPreview.IsChecked)) {
            $editor.GrantVisible.IsChecked = $editor.GrantPreview.IsChecked
        }
        if ($cameraOnly) { $editor.GrantPreview.IsChecked = $editor.GrantVisible.IsChecked }
        if (!$editor.GrantVisible.IsChecked) { $editor.GrantControl.IsChecked = $editor.GrantPreview.IsChecked = $false }
        if (!$editor.GrantPreview.IsChecked) { $editor.GrantVision.IsChecked = $false }
        $enabled = @(foreach ($key in $editor.GrantKeys) {
            if ($device.capabilities -contains $key -and $editor['Grant' + $key].IsChecked) { $key }
        })
        if (($enabled -join ',') -eq ($device.granted -join ',')) { $editor.GrantChanges.Remove($item.id) }
        else { $editor.GrantChanges[$item.id] = $enabled }
    }
    $count = $editor.GrantChanges.Count
    $editor.GrantScope.IsEnabled = !$count
    $editor.AccountSubmit.IsEnabled = $count -gt 0
    $editor.AccountBack.Content = if ($count) { '取消' } else { '返回' }
    Update-PanelGrantList $item.id
    if ($count -and $editor.GrantLoadedScope -eq 'home') {
        Show-PanelAccountMessage "已修改 $count 台。自定义授权会限制场景、脚本、全屋目录、家庭报告和全屋插件。"
    } elseif ($count) { Show-PanelAccountMessage "已修改 $count 台。保存授权后生效，取消会放弃本次修改。" }
    else { Show-PanelAccountMessage '没有待保存的修改。' }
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
    $enabled = $editor.Document.external -notcontains ($Id + 'Key')
    $editor[$Id + 'Key'].IsEnabled = $enabled
    $editor[$Id + 'Clear'].IsEnabled = $enabled
    if ($editor[$Id + 'Show']) { $editor[$Id + 'Show'].IsEnabled = $enabled }
    $editor[$Id + 'Hint'].Visibility = 'Visible'
    if ($Id -eq 'Agent' -and $editor.Document) {
        $preset = $editor.Provider.SelectedItem
        $editor.AgentMask.Text = $preset.agentKey
        $editor.AgentHint.Text = if ($preset.agentKey -eq '未配置') { '填写此服务商的 API Key' } else { '填写新密钥，留空保留原值' }
    }
}

function Show-PanelKey([string]$Id) {
    $visible = $editor[$Id + 'Visible']
    $wasVisible = $visible.Visibility -eq 'Visible'
    Hide-PanelKeys
    if ($wasVisible) { return }
    $value = $editor[$Id + 'Key'].Password
    if (!$value) {
        $request = @{op='reveal'; field=$Id.ToLowerInvariant() + 'Key'; revision=$editor.Document.revision}
        if ($Id -eq 'Agent') { $request.provider = $editor.Provider.SelectedItem.id }
        $result = Invoke-PanelSettings $request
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
    Hide-PanelKeys
    Reset-PanelKey 'Agent'
    $editor.ProfileOnly.IsChecked = $false
    $editor.ProfileOptions.Visibility = if ($preset.id -eq $editor.Document.values.provider) { 'Collapsed' } else { 'Visible' }
    $editor.Model.ItemsSource = @($preset.models)
    $editor.Model.Text = $preset.models[0]
    $editor.Api.SelectedValue = $preset.api
    $editor.BaseUrl.Text = $preset.baseUrl
    if (!$preset.saved -and $preset.id -eq 'custom') {
        $editor.BaseUrl.Text = ''
        $editor.Model.Text = ''
    }
    $editor.Advanced.IsExpanded = $preset.id -eq 'custom' -or !$editor.BaseUrl.Text
}

function Set-PanelSection([int]$Index) {
    Hide-PanelKeys
    if ($Index -ne 0) { $editor.Balances.IsExpanded = $false }
    if ($editor.AccountPage.Visibility -eq 'Visible') { Close-PanelAccounts }
    if ($editor.DevicePage.Visibility -eq 'Visible') {
        $editor.DevicePage.Visibility = 'Collapsed'
        $editor.DeviceWarning = $editor.DeviceRows = $editor.DeviceList.ItemsSource = $null
        $editor.DeviceSearch.Clear()
        Show-PanelDeviceMessage ''
    }
    $editor.FormViewport.Visibility = $editor.SettingsActions.Visibility = if ($Index -ge 3) { 'Collapsed' } else { 'Visible' }
    if ($Index -ne 2) {
        $editor.Ps5Wake.IsExpanded = $false
        $editor.PsnAccess.IsExpanded = $false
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

function Update-PanelAndroidBrowserStatus {
    if (!$editor.Document -or $editor.Loading) { return }
    $live = if ($state.Action -or $state.Dashboard -ne 'ready') { '看板未就绪' }
        elseif ($state.AndroidBrowserLogin -eq '1') { '当前已开启' }
        elseif ($state.AndroidBrowserLogin -eq '0') { '当前已关闭' }
        else { '运行状态待确认' }
    $saved = if ($editor.Document.values.androidBrowserLogin -eq '1') { '开启' } else { '关闭' }
    $source = if ($editor.Document.external -contains 'androidBrowserLogin') { '环境变量指定' } else { '已保存为' }
    $status = "$live  ·  $source$saved"
    if ($editor.AndroidBrowserLogin.SelectedItem.Tag -eq '1') {
        if ($editor.Document.phone.remote -notlike 'https://*') { $status += '  ·  需配置公网 HTTPS' }
        elseif (!$editor.AndroidCert.Text.Trim()) { $status += '  ·  需填写 APK 指纹' }
    }
    $editor.AndroidBrowserStatus.Text = $status
}

function Update-PanelTransferStatus {
    if (!$editor.Document) { return }
    $ready = !$state.Action -and $state.Dashboard -eq 'ready'
    $editor.TransferPage.IsEnabled = $ready -and $state.Transfers -eq '1'
    $current = if (!$ready) { '看板未就绪' }
        elseif ($state.Transfers -eq '1') { '当前已开启' }
        elseif ($state.Transfers -eq '0') { '当前已关闭' }
        else { '运行状态待确认' }
    if (!$ready -or $state.Transfers -ne $editor.Document.values.transferEnabled) {
        $pending = if ($editor.Document.values.transferEnabled -eq '1') { '开启' } else { '关闭' }
        $current += "  ·  重启后$pending"
    }
    $phone = if ($editor.Document.phone.lan -like 'https://*') { '家庭 HTTPS 已配置' } else { '手机需配置家庭 HTTPS' }
    $editor.TransferStatus.Text = $current + '  ·  ' + $phone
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
    $editor.ProfileOnly.IsChecked = $false
    $editor.ProfileOptions.Visibility = 'Collapsed'
    $editor.Provider.ItemsSource = @($document.providers)
    $editor.Voice.ItemsSource = @($document.voices)
    foreach ($name in $editor.Choices) { $editor[$name].SelectedValue = $document.values.$name }
    $editor.Model.ItemsSource = @($editor.Provider.SelectedItem.models)
    $editor.Provider.IsEnabled = !($document.external | Where-Object { $_ -in 'provider','api','baseUrl','model','agentKey' })
    foreach ($name in 'Api','BaseUrl','Model') { $editor[$name].IsEnabled = $document.external -notcontains $name }
    foreach ($name in $editor.TextFields) { $editor[$name].Text = $document.values.$name }
    foreach ($id in $editor.SecretFields) {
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
    $editor.TaskStatus.Text = '已保存配置  ·  ' + $document.taskStatus
    Update-PanelTransferStatus
    foreach ($name in 'LanIp','LanTlsDir','AndroidCert','AndroidBrowserLogin','LanPs5','LanUuSsid','LanGateways','GameMonitor','GamePsn',
                      'TransferEnabled','TransferMaxFileMB','TransferQuotaMB','TransferRetentionHours',
                      'TaskAgent','TaskPush','TaskLimit','TaskTimeout','TaskSearch') {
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
    Update-PanelGameStatus
    Update-PanelDraft
    Show-SettingsFeedback ''
    if ($document.external.Count) { Show-SettingsFeedback '部分配置由系统环境变量指定，无法在此窗口覆盖。' }
    Set-PanelSection $Index
}

function Close-HouseholdSettings {
    Stop-PanelLanCheck
    Show-PanelLanStatus ''
    $editor.Document = $null
    foreach ($id in $editor.SecretFields) { Reset-PanelKey $id }
    $ui.Draft.Visibility = 'Collapsed'
    Set-PanelSection -1
}

function Get-PanelFieldChanges {
    $changes = @{}
    foreach ($name in $editor.Choices + $editor.TextFields) {
        if ($name -eq 'ActivityMinutes' -and !$editor.ActivityMinutes.IsEnabled) { continue }
        $field = $name.Substring(0,1).ToLowerInvariant() + $name.Substring(1)
        # WPF can raise SelectionChanged before SelectedValue follows the new item.
        $value = if ($name -in $editor.Choices -and $editor[$name].SelectedValuePath -eq 'Tag') { $editor[$name].SelectedItem.Tag }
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
    Update-PanelAndroidBrowserStatus
    $editor.TaskPushHint.Text = if ($editor.TaskPush.SelectedItem.Tag -eq '1') {
        '用家庭 HTTPS 登录 App，在「提醒与工具」开启通知，并允许后台运行。'
    } else {
        '关闭并重启看板将撤销全家的手机订阅。重新开放后，手机需再次订阅。'
    }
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
    $dirty = (Get-PanelFieldChanges).Count
    foreach ($id in $editor.SecretFields) {
        if ($editor[$id + 'Clear'].IsChecked -or $editor[$id + 'HasValue']) { $dirty = $true; break }
    }
    $ui.Draft.Visibility = if ($dirty) { 'Visible' } else { 'Collapsed' }
}

function Save-HouseholdSettings([bool]$Restart) {
    Hide-PanelKeys
    if ($state.Action -or !$editor.Document) { return }
    $changes = Get-PanelFieldChanges
    foreach ($id in $editor.SecretFields) {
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
    try {
        $result = Invoke-PanelSettings @{
            op='save'; revision=$editor.Document.revision; changes=$changes; profileOnly=$editor.ProfileOnly.IsChecked
        }
    }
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
    Choices = @('Provider','Api','Voice','Region','Mode','Sync','CameraLayout','TplinkAutoplay','TplinkPtz','KudoudingPtz','AgentCamera','ActivityMode','LanPs5','GameMonitor','GamePsn',
                'TaskAgent','TaskPush','TaskSearch','TransferEnabled','AndroidBrowserLogin')
    TextFields = @('Model','BaseUrl','ContextChars','Workspace','City','CameraIdle','TrustedDays','ActivityMinutes','VisionMinutes',
                   'LanIp','LanTlsDir','AndroidCert','LanUuSsid','LanGateways','TaskLimit','TaskTimeout',
                   'TransferMaxFileMB','TransferQuotaMB','TransferRetentionHours')
    SecretFields = @('Agent','Voice','Search','Daemon')
    Loading = $false
}
foreach ($name in $editor.Choices + $editor.TextFields + @('Pages','FormViewport','SettingsActions','Advanced','AudioModels','CameraStatus','AgentCameraHint','ActivityStatus','VisionStatus',
                                                          'Balances','BalanceRefresh','BalanceStatus','BalanceList',
                                                          'ProfileOptions','ProfileOnly','PhoneLan','PhoneRemote','AndroidStatus','AndroidBrowserStatus','TaskPushHint','TaskStatus','VoiceMicInfo','Cancel','Save','Apply','Feedback',
                                                          'TransferPage','TransferStatus','LanPanel','LanCheck','LanStatus','GamePanel','GameStatus','GamePage')) {
    $editor[$name] = $view.FindName($name)
}
$editor.BalanceTimer = [Windows.Threading.DispatcherTimer]::new()
$editor.BalanceTimer.Interval = [TimeSpan]::FromMilliseconds(150)
$editor.BalanceTimer.Add_Tick({ Complete-PanelBalances })
$editor.Balances.Add_Expanded({ Start-PanelBalances })
$editor.Balances.Add_Collapsed({
    Stop-PanelBalances
    Close-PanelBalanceRecord
    $editor.BalanceList.ItemsSource = $null
    Show-PanelBalanceStatus ''
})
$editor.BalanceRefresh.Add_Click({ Start-PanelBalances })
$editor.BalanceList.AddHandler([Windows.Controls.Primitives.TextBoxBase]::TextChangedEvent, [Windows.Controls.TextChangedEventHandler]{
    param($sender, $event)
    if ($editor.BalanceRecord -and $event.OriginalSource -eq $editor.BalanceRecord.Value) {
        $editor.BalanceRecord.Status.Text = ''
    }
})
$editor.BalanceList.AddHandler([Windows.Controls.Button]::ClickEvent, [Windows.RoutedEventHandler]{
    param($sender, $event)
    switch ($event.OriginalSource.Name) {
        'Billing' { Open-PanelBilling $event.OriginalSource.Tag }
        'CreditGrants' { Open-PanelBilling 'https://platform.openai.com/settings/organization/billing/credit-grants' }
        'EditBalance' { Edit-PanelBalanceRecord $event.OriginalSource.DataContext }
        'RecordCancel' { Close-PanelBalanceRecord }
        'RecordSave' { Save-PanelBalanceRecord $false }
        'RecordClear' { Save-PanelBalanceRecord $true }
    }
})
$editor.LanTimer = [Windows.Threading.DispatcherTimer]::new()
$editor.LanTimer.Interval = [TimeSpan]::FromMilliseconds(150)
$editor.LanTimer.Add_Tick({ Complete-PanelLanCheck })
$editor.LanCheck.Add_Click({ Start-PanelLanCheck })
$editor.LanPs5.Add_SelectionChanged({ Show-PanelLanStatus ''; Update-PanelPs5Form })
$editor.LanUuSsid.Add_TextChanged({ Show-PanelLanStatus '' })
$editor.LanGateways.Add_TextChanged({ Show-PanelLanStatus '' })
$editor.GameMonitor.Add_SelectionChanged({ Update-PanelGameStatus })
$editor.GamePsn.Add_SelectionChanged({ Update-PanelGameStatus })
$editor.GamePage.Add_Click({ Open-HouseholdDashboardPage 'devices' })
foreach ($name in 'Access','Panel','Refresh','Status','Message','Token','Connect','Remove','Open') {
    $editor['Psn' + $name] = $view.FindName('Psn' + $name)
}
$editor.PsnTimer = [Windows.Threading.DispatcherTimer]::new()
$editor.PsnTimer.Interval = [TimeSpan]::FromMilliseconds(150)
$editor.PsnTimer.Add_Tick({ Complete-PanelPsnAction })
$editor.PsnAccess.Add_Expanded({ Start-PanelPsnAction 'status' })
$editor.PsnAccess.Add_Collapsed({ $editor.PsnToken.Clear(); Update-PanelGameStatus })
$editor.PsnRefresh.Add_Click({ Start-PanelPsnAction 'status' })
$editor.PsnConnect.Add_Click({ Start-PanelPsnAction 'connect' })
$editor.PsnRemove.Add_Click({ Start-PanelPsnAction 'remove' })
$editor.PsnOpen.Add_Click({
    Hide-PanelKeys
    try { Start-Process -FilePath 'https://ca.account.sony.com/api/v1/ssocookie' }
    catch { Show-PanelPsnMessage '无法打开索尼页面，请检查本机默认浏览器。' $true }
})
foreach ($name in 'Wake','Panel','Status','Message','EnableHint','Form','Host','Account','Pin','Remote','Pair','Refresh','Remove',
    'StandbyPanel','StandbyStatus','Standby','Upgrade','Disable','HostField','Permissions') {
    $editor['Ps5' + $name] = $view.FindName('Ps5' + $name)
}
$editor.Ps5Timer = [Windows.Threading.DispatcherTimer]::new()
$editor.Ps5Timer.Interval = [TimeSpan]::FromMilliseconds(150)
$editor.Ps5Timer.Add_Tick({ Complete-PanelPs5Action })
$editor.Ps5Wake.Add_Expanded({ Start-PanelPs5Action 'status' })
$editor.Ps5Wake.Add_Collapsed({ Clear-PanelPs5Fields; Update-PanelGameStatus })
$editor.Ps5Refresh.Add_Click({ Start-PanelPs5Action 'status' })
$editor.Ps5Upgrade.Add_Click({
    $editor.Ps5Upgrading = !$editor.Ps5Upgrading
    Update-PanelPs5Form
})
$editor.Ps5Disable.Add_Click({ Start-PanelPs5Action 'disableStandby' })
$editor.Ps5Pair.Add_Click({
    if ($editor.Ps5Upgrading) { Start-PanelPs5Action 'upgrade' }
    else { Start-PanelPs5Action 'pair' }
})
$editor.Ps5Remove.Add_Click({ Start-PanelPs5Action 'remove' })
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
    Stop-PanelBalances
    Stop-PanelLanCheck
    Clear-PanelPs5Fields
    $editor.Ps5Timer.Stop()
    if ($editor.Ps5Job) { $editor.Ps5Job.Process.Dispose() }
    $editor.PsnToken.Clear()
    $editor.PsnTimer.Stop()
    if ($editor.PsnJob) { $editor.PsnJob.Process.Dispose() }
    Clear-PanelWaterLogin
    $editor.WaterTimer.Stop()
    if ($editor.WaterJob) { $editor.WaterJob.Process.Dispose() }
    foreach ($camera in $editor.Cameras.Values) {
        $camera.Url.Clear()
        $camera.Timer.Stop()
        if ($camera.Job) { $camera.Job.Process.Dispose() }
    }
})
foreach ($id in $editor.SecretFields) {
    $parts = @('Key','Mask','Hint','Clear')
    if ($id -in 'Agent','Voice') { $parts += 'Visible','Show' }
    foreach ($part in $parts) {
        $editor[$id + $part] = $view.FindName($id + $part)
        $editor[$id + $part].Tag = $id
    }
    if ($editor[$id + 'Show']) {
        $editor[$id + 'Show'].ToolTip = '显示 12 秒，窗口失去焦点后立即隐藏'
        $editor[$id + 'Show'].Add_Click({ Show-PanelKey $this.Tag })
    }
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
        if ($editor[$this.Tag + 'Show']) { $editor[$this.Tag + 'Show'].IsEnabled = !$this.IsChecked }
        $editor[$this.Tag + 'Hint'].Visibility = if ($this.IsChecked) { 'Collapsed' } else { 'Visible' }
        Update-PanelDraft
    })
}
$editor.Provider.Add_SelectionChanged({ Set-PanelProvider })
foreach ($name in $editor.Choices) { $editor[$name].Add_SelectionChanged({ Update-PanelDraft }) }
foreach ($name in $editor.TextFields) {
    if ($name -ne 'Model') { $editor[$name].Add_TextChanged({ Update-PanelDraft }) }
}
# Editable ComboBox.Text changes both for typed IDs and drop-down selections.
$modelText = [ComponentModel.DependencyPropertyDescriptor]::FromProperty(
    [Windows.Controls.ComboBox]::TextProperty, [Windows.Controls.ComboBox])
$modelChanged = [EventHandler]{ Update-PanelDraft }
$modelText.AddValueChanged($editor.Model, $modelChanged)
$window.Add_Closed({ $modelText.RemoveValueChanged($editor.Model, $modelChanged) })
foreach ($name in 'Page','Directory','AppStatus','Authorize','Disconnect','Count','Refresh','New','Empty','List','Edit','Parent','Name','Target','Identity',
                   'Password','Confirm','Note','Message','Back','Delete','Reset','Submit','Access','Computers','Phones') {
    $editor['Account' + $name] = $view.FindName('Account' + $name)
}
$editor.AccountList.Add_SelectionChanged({
    $editor.AccountReset.IsEnabled = $editor.AccountDelete.IsEnabled = $editor.AccountAccess.IsEnabled = $null -ne $this.SelectedItem
})
foreach ($name in 'Panel','Count','Refresh','Hint','List','Empty','Revoke') {
    $editor['Trust' + $name] = $view.FindName('Trust' + $name)
}
$editor.AccountComputers.Add_Click({ Set-PanelAccountMode 'computers' })
$editor.AccountPhones.Add_Click({ Set-PanelAccountMode 'phones' })
$editor.TrustList.Add_SelectionChanged({ $editor.TrustRevoke.IsEnabled = $null -ne $this.SelectedItem })
$editor.TrustRefresh.Add_Click({ Update-PanelTrustDirectory })
$editor.TrustRevoke.Add_Click({ Revoke-PanelTrust })
$editor.GrantKeys = @('visible','control','preview','vision')
foreach ($name in $editor.GrantKeys + @('Panel','Scope','Owner','Member','Search','Count','List','Empty','Target','Default')) {
    $editor['Grant' + $name] = $view.FindName('Grant' + $name.Substring(0,1).ToUpperInvariant() + $name.Substring(1))
}
$editor.AccountAccess.Add_Click({ Set-PanelAccountMode 'access' })
$editor.GrantScope.Add_SelectionChanged({ Invoke-PanelGrants })
$editor.GrantSearch.Add_TextChanged({ Update-PanelGrantList $editor.GrantList.SelectedValue })
$editor.GrantList.Add_SelectionChanged({ Update-PanelGrantModules })
foreach ($key in $editor.GrantKeys + @('Default')) {
    $editor['Grant' + $key].Add_Click({ Edit-PanelGrant $this.Name })
}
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
$view.FindName('TaskPage').Add_Click({ Open-HouseholdDashboardPage 'tasks' })
$editor.TransferPage.Add_Click({ Open-HouseholdDashboardPage 'transfers' })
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
