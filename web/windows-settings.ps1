#Requires -Version 5.1
# Dot-sourced by the local control panel. Send data through private pipes, never argv.
function Invoke-PanelSettings {
    param([hashtable]$Request)
    $process = [Diagnostics.Process]::new()
    try {
        $info = $process.StartInfo
        $info.FileName = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
        $info.WorkingDirectory = $Root
        $info.Arguments = '"{0}"' -f (Join-Path $Root 'web\windows-settings.mjs')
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
        if (!$process.WaitForExit(20000)) { throw 'Timeout' }
        $result = $response.GetAwaiter().GetResult() | ConvertFrom-Json
        if (!$result -or ($process.ExitCode -ne 0 -and !$result.error)) { throw 'Invalid settings response' }
        return $result
    } catch {
        return @{ error = '无法读取或保存配置，请检查 Node.js、看板依赖和配置文件权限。' }
    } finally { $process.Dispose() }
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

function Open-HouseholdAccountPage {
    param([ValidateSet('memory','agent','devices')][string]$Page)
    Hide-PanelKeys
    if ($state.Action -or $state.Dashboard -ne 'ready') {
        Show-SettingsFeedback '请先启动管家看板，等看板就绪后再打开网页。'
        return
    }
    try { Start-Process -FilePath "http://127.0.0.1:$Port/#$Page" }
    catch { Show-SettingsFeedback '无法打开看板，请检查默认浏览器设置。' }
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
    $navigation = 'NavOverview','NavModel','NavVoice','NavGeneral'
    foreach ($name in $navigation) { $ui[$name].Tag = $null }
    $ui[$navigation[$Index + 1]].Tag = 'active'
    $ui.PageTitle.Text = @('运行概览','对话模型','语音服务','基础设置')[$Index + 1]
    if ($Index -lt 0) {
        $ui.Settings.Visibility = 'Collapsed'
        $ui.StatusTools.Visibility = 'Visible'
        $ui.Services.Visibility = 'Visible'
        $ui.Viewport.ScrollToTop()
    } else {
        $ui.Services.Visibility = 'Collapsed'
        $ui.StatusTools.Visibility = 'Collapsed'
        $ui.Settings.Visibility = 'Visible'
        $editor.Pages.SelectedIndex = $Index
        $editor.FormViewport.ScrollToTop()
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
    $editor.ActivityStatus.Text = '配置检查  ·  ' + $document.activityStatus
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
        $value = if ($name -eq 'ActivityMode') { $editor.ActivityMode.SelectedItem.Tag }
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
    Choices = @('Provider','Api','Voice','Region','Mode','Sync','ActivityMode')
    TextFields = @('Model','BaseUrl','ContextChars','Workspace','City','CameraIdle','TrustedDays','ActivityMinutes')
    Loading = $false
}
foreach ($name in $editor.Choices + $editor.TextFields + @('Pages','FormViewport','Advanced','AudioModels','ActivityStatus','Cancel','Save','Apply','Feedback')) {
    $editor[$name] = $view.FindName($name)
}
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
$view.FindName('OpenMemory').Add_Click({ Open-HouseholdAccountPage 'memory' })
$view.FindName('OpenHistory').Add_Click({ Open-HouseholdAccountPage 'agent' })
$view.FindName('OpenActivity').Add_Click({ Open-HouseholdAccountPage 'devices' })
$editor.Pages.Add_SelectionChanged({
    if ($_.OriginalSource -eq $editor.Pages -and $editor.Pages.SelectedIndex -ge 0) {
        Set-PanelSection $editor.Pages.SelectedIndex
    }
})
$editor.Cancel.Add_Click({ Close-HouseholdSettings })
$editor.Save.Add_Click({ Save-HouseholdSettings $false })
$editor.Apply.Add_Click({ Save-HouseholdSettings $true })
$ui.Configure.Add_Click({ Show-HouseholdSettings 0 })
$ui.NavOverview.Add_Click({
    if ($ui.Draft.Visibility -eq 'Visible') { Set-PanelSection -1 }
    else { Close-HouseholdSettings }
})
$ui.NavModel.Add_Click({ Show-HouseholdSettings 0 })
$ui.NavVoice.Add_Click({ Show-HouseholdSettings 1 })
$ui.NavGeneral.Add_Click({ Show-HouseholdSettings 2 })
$window.Add_Deactivated({ if ($editor.HideAt) { Hide-PanelKeys } })
$window.Add_Closed({ Hide-PanelKeys })
Set-PanelSection -1
Set-PanelModelName (Invoke-PanelSettings @{op='read'})
