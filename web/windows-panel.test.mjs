import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

test('Windows panel checks both services and only dispatches confirmed, non-overlapping actions', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'household panel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'web', 'public'), { recursive: true })
  for (const file of ['windows-panel.xaml', 'windows-settings.xaml', 'public/icon-192.png']) {
    await copyFile(new URL(file, import.meta.url), join(root, 'web', file))
  }
  await mkdir(join(root, 'runtime'))
  const config = join(root, 'runtime', 'dashboard.env')
  // Short dummy keys suppress even the four-character suffix in previews.
  await writeFile(config, [
    'HOUSEHOLD_AGENT_MODEL=deepseek-flash', 'HOUSEHOLD_AGENT_API_KEY=test-a01',
    'DASHSCOPE_API_KEY=test-v02', 'DASHSCOPE_WORKSPACE_ID=demo-workspace',
    'HOUSEHOLD_OMNI_VOICE=Sunny', 'HOUSEHOLD_WEATHER_CITY=杭州',
    'HOUSEHOLD_RUNTIME_MODE=hybrid', 'HOUSEHOLD_DEVICE_SYNC=events',
    'HOUSEHOLD_CAMERA_IDLE_SECONDS=30', 'HOUSEHOLD_TRUSTED_DEVICE_DAYS=30',
  ].join('\n') + '\n')
  const editor = await readFile(new URL('windows-settings.ps1', import.meta.url), 'utf8')
  const mockEditor = editor.replace(/\[Windows\.MessageBox\]::Show\(.+?'No'\)/, '$state.Confirm')
  assert.doesNotMatch(mockEditor, /MessageBox\]::Show/)
  await writeFile(join(root, 'web', 'windows-settings.ps1'), mockEditor)
  // Keep import.meta.url in the fixture. Only dependency imports point to project code.
  const cli = await readFile(new URL('windows-settings.mjs', import.meta.url), 'utf8')
  await writeFile(join(root, 'web', 'windows-settings.mjs'), cli.replace(/from '(\.\/.+?\.mjs)'/g,
    (_, file) => 'from ' + JSON.stringify(new URL(file, import.meta.url).href)))
  await writeFile(join(root, 'web', 'windows-status.ps1'), `
function Get-HouseholdStatus {
    param($Root, $Port)
    if ($Port -ne 12345) { throw 'Bad port' }
    $values = [IO.File]::ReadAllText((Join-Path $Root 'status')).Split(',')
    [pscustomobject]@{Dashboard=$values[0]; Assistant=$values[1]}
}
`)
  // Build the real WPF visual tree off-screen. Replace the modal confirmation
  // and intercept all launches in a private fixture with no service scripts.
  const source = await readFile(new URL('windows-panel.ps1', import.meta.url), 'utf8')
  const fixture = source.replace(/\[Windows\.MessageBox\]::Show\(.+?'No'\)/, '$state.Confirm')
    .replace('$null = $window.ShowDialog()', `
    function Start-Process {
        param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)
        $state.LastCommand = "$FilePath $ArgumentList"
        if ($PassThru) {
            if ($WindowStyle -ne 'Hidden' -or $WorkingDirectory -ne $Root) { throw 'Wrong command' }
            $p = [pscustomobject]@{HasExited=$false}
            $p | Add-Member ScriptMethod Dispose {}
            return $p
        }
    }
    function Check-PanelState($status, $summary, $open, $start, $stop) {
        [IO.File]::WriteAllText((Join-Path $Root 'status'), $status)
        $state.Next = [DateTime]::MinValue
        Update-HouseholdStatus
        if (!$state.Probe.AsyncWaitHandle.WaitOne(5000)) { throw 'Probe timed out' }
        Update-HouseholdStatus
        if ($ui.Summary.Text -ne $summary -or $ui.OpenPage.IsEnabled -ne $open -or
            $ui.StartServices.IsEnabled -ne $start -or $ui.StopServices.IsEnabled -ne $stop) {
            throw "Wrong controls for $status / $summary / $($ui.Summary.Text)"
        }
    }
    function Press-PanelButton($button) {
        $button.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
    }
    function Check-PanelBounds($name, $control, $content, $frame) {
        if (!$control) { throw "Missing control: $name" }
        if ($control.Visibility -ne 'Visible') { return }
        if (!$control.IsDescendantOf($content)) { throw "Detached control: $name" }
        $bounds = $control.TransformToAncestor($content).TransformBounds([Windows.Rect]::new($control.RenderSize))
        if ($bounds.Width -lt 1 -or $bounds.Height -lt 1 -or $bounds.X -lt -0.5 -or $bounds.Y -lt -0.5 -or
            $bounds.Right -gt $frame.Width + 0.5 -or $bounds.Bottom -gt $frame.Height + 0.5) {
            throw "$name at $bounds outside $frame"
        }
    }
    function Check-PanelLayout($name, [int]$width, [int]$height, $previewName) {
        $content = $window.Content
        $frame = [Windows.Rect]::new(0,0,$width,$height)
        # Allow templates a second layout pass when switching tabs and scrollbars.
        foreach ($pass in 1,2) {
            $content.InvalidateMeasure()
            $content.Measure($frame.Size)
            $content.Arrange($frame)
            $content.UpdateLayout()
        }
        # IsVisible is always false for an off-screen window. Check the active
        # section and each button's local Visibility instead.
        foreach ($id in 'Rail','NavOverview','NavModel','NavVoice','NavGeneral') {
            Check-PanelBounds "$name / $id" $ui[$id] $content $frame
        }
        if ($ui.Settings.Visibility -eq 'Visible') {
            foreach ($id in 'Cancel','Save','Apply') { Check-PanelBounds "$name / $id" $editor[$id] $content $frame }
        } else {
            foreach ($id in 'OpenPage','StartServices','StopServices') {
                Check-PanelBounds "$name / $id" $ui[$id] $content $frame
            }
            if ($name -eq 'status') { Check-PanelBounds "$name / Configure" $ui.Configure $content $frame }
        }
        if (!$env:HOUSEHOLD_PANEL_PREVIEW -or !$previewName) { return }
        if ($editor.AgentVisible.Text -or $editor.VoiceVisible.Text -or $editor.AgentKey.Password -or $editor.VoiceKey.Password) {
            throw 'Cannot export a preview with a visible or pending key'
        }
        $preview = [Windows.Media.Imaging.RenderTargetBitmap]::new($width,$height,96,96,[Windows.Media.PixelFormats]::Pbgra32)
        # Render the window background beneath the content, including margins.
        $backdrop = [Windows.Media.DrawingVisual]::new()
        $context = $backdrop.RenderOpen()
        $context.DrawRectangle([Windows.Media.Brushes]::White,$null,$frame)
        $context.DrawRectangle($window.Background,$null,$frame)
        $context.Close()
        $preview.Render($backdrop)
        $preview.Render($content)
        $opaque = [Windows.Media.Imaging.FormatConvertedBitmap]::new($preview,[Windows.Media.PixelFormats]::Bgr24,$null,0)
        $encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
        $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($opaque))
        $file = [IO.File]::Create($env:HOUSEHOLD_PANEL_PREVIEW + $previewName + '.png')
        try { $encoder.Save($file) } finally { $file.Dispose() }
    }
    function Save-PanelPreview($name) {
        $compact = if ($name -eq 'status') { 'compact' }
        Check-PanelLayout $name 710 460 $compact
        Check-PanelLayout $name 804 565 $name
    }
    Check-PanelState 'ready,ready' '运行中' $true $false $true
    if ($ui.StartServices.Visibility -eq 'Visible') { throw 'Start should hide while both services are running' }
    Save-PanelPreview 'status'
    Check-PanelState 'ready,stopped' '部分运行' $true $true $true
    Save-PanelPreview 'partial'
    Check-PanelState 'stopped,stopped' '已关闭' $false $true $false
    if ($ui.StopServices.Visibility -eq 'Visible') { throw 'Stop should hide while both services are stopped' }
    Save-PanelPreview 'stopped'
    Check-PanelState 'ready,ready' '运行中' $true $false $true
    if ($ui.ModelName.Text -notlike '*deepseek-flash*') { throw 'Missing model summary' }
    Press-PanelButton $ui.Configure
    if ($ui.Settings.Visibility -ne 'Visible' -or $editor.Pages.SelectedIndex -ne 0) { throw 'Could not open settings' }
    if ($editor.Provider.SelectedValue -ne 'deepseek' -or $editor.Voice.SelectedValue -ne 'Sunny' -or
        $editor.Model.Text -ne 'deepseek-flash' -or $editor.City.Text -ne '杭州') { throw 'Unexpected model or city' }
    if ($editor.ContextChars.Text -ne '16000' -or !$editor.ContextChars.IsEnabled) { throw 'Missing chat context default' }
    if ($editor.AgentKey.Password -or $editor.AgentVisible.Text -or $editor.VoiceKey.Password -or $editor.VoiceVisible.Text -or
        $editor.AgentMask.Text -match 'test-a01|test-v02' -or $editor.VoiceMask.Text -match 'test-a01|test-v02') {
        throw 'Secret exposed'
    }
    Save-PanelPreview 'model'
    $editor.Advanced.IsExpanded = $true
    Save-PanelPreview 'advanced'
    if ($editor.FormViewport.ScrollableHeight -le 0) { throw 'Expected a scrollable advanced section' }
    $editor.FormViewport.ScrollToBottom()
    Check-PanelLayout 'advanced bottom' 804 565 $null
    if ($editor.FormViewport.VerticalOffset -le 0) { throw 'Cannot reach bottom of advanced section' }
    Check-PanelBounds 'OpenHistory' $view.FindName('OpenHistory') $window.Content ([Windows.Rect]::new(0,0,804,498))
    Check-PanelBounds 'ContextChars' $editor.ContextChars $window.Content ([Windows.Rect]::new(0,0,804,498))
    $editor.Advanced.IsExpanded = $false
    Press-PanelButton $view.FindName('OpenMemory')
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#memory') { throw 'Bad memory URL' }
    Press-PanelButton $view.FindName('OpenHistory')
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#agent') { throw 'Bad chat URL' }
    Check-PanelState 'stopped,ready' '部分运行' $false $true $true
    $state.LastCommand = ''
    Press-PanelButton $view.FindName('OpenMemory')
    if ($state.LastCommand -or $editor.Feedback.Text -notlike '*启动管家看板*') { throw 'Opened unavailable dashboard' }
    Check-PanelState 'ready,ready' '运行中' $true $false $true
    Press-PanelButton $editor.AgentShow
    if ($editor.AgentVisible.Text -ne 'test-a01') { throw 'Cannot reveal test key' }
    Press-PanelButton $ui.NavVoice
    if ($editor.Pages.SelectedIndex -ne 1 -or $ui.NavVoice.Tag -ne 'active' -or $ui.PageTitle.Text -ne '语音服务') { throw 'Voice navigation failed' }
    if ($editor.AgentVisible.Text) { throw 'Secret still visible across tabs' }
    Save-PanelPreview 'voice'
    Press-PanelButton $editor.VoiceShow
    if ($editor.VoiceVisible.Text -ne 'test-v02') { throw 'Cannot reveal voice test key' }
    Press-PanelButton $ui.NavGeneral
    if ($editor.Pages.SelectedIndex -ne 2 -or $editor.VoiceVisible.Text) { throw 'General navigation failed' }
    Save-PanelPreview 'general'
    $editor.FormViewport.ScrollToBottom()
    Check-PanelLayout 'activity settings' 804 565 'activity'
    foreach ($id in 'ActivityMode','ActivityMinutes','ActivityStatus','OpenActivity') {
        Check-PanelBounds "Activity / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,804,498))
    }
    if ($editor.ActivityStatus.Text -notlike '*混合模式*需配置 TP-LINK 双摄*百炼已配置*' -or
        $editor.ActivityMode.SelectedValue -ne 'ask-auto' -or !$editor.ActivityMinutes.IsEnabled -or
        $editor.ActivityMinutes.Text -ne '5') { throw 'Wrong child activity defaults' }
    Press-PanelButton $view.FindName('OpenActivity')
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#devices') { throw 'Bad activity page URL' }
    if ($ui.Draft.Visibility -eq 'Visible') { throw 'Read-only navigation marked a draft as edited' }
    $editor.City.Text = '北京'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing unsaved settings indicator' }
    Press-PanelButton $ui.NavOverview
    if ($ui.Services.Visibility -ne 'Visible' -or $ui.Settings.Visibility -eq 'Visible') { throw 'Overview navigation failed' }
    Press-PanelButton $ui.NavModel
    if ($ui.Settings.Visibility -ne 'Visible' -or $editor.Pages.SelectedIndex -ne 0) { throw 'Model navigation failed' }
    if ($editor.City.Text -ne '北京') { throw 'Discarded a draft when returning from overview' }
    $editor.City.Text = '杭州'
    if ($ui.Draft.Visibility -eq 'Visible') { throw 'Reverted values still marked as changed' }
    $editor.AgentKey.Password = 'dummy'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'No draft marker for a key edit' }
    Press-PanelButton $editor.AgentShow
    Press-PanelButton $ui.NavOverview
    if ($editor.AgentVisible.Text) { throw 'Exposed key when returning to overview' }
    Press-PanelButton $ui.NavModel
    Press-PanelButton $editor.Cancel
    if ($ui.Draft.Visibility -eq 'Visible' -or $editor.AgentKey.Password) { throw 'Cancel retained a draft' }
    Press-PanelButton $ui.NavModel
    $editor.ContextChars.Text = '3999'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing chat context draft' }
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*上下文压缩阈值*') { throw 'Invalid chat context accepted' }
    $editor.ContextChars.Text = '24000'
    Press-PanelButton $ui.NavGeneral
    $editor.CameraIdle.Text = '61'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Visibility -ne 'Visible') { throw 'Invalid value accepted' }
    $editor.CameraIdle.Text = '25'
    $editor.ActivityMinutes.Text = '0'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*自动查看间隔*') { throw 'Invalid activity interval accepted' }
    $editor.ActivityMinutes.Text = '12'
    $editor.City.Text = '南京'
    Press-PanelButton $ui.NavModel
    $editor.Provider.SelectedValue = 'openai'
    if ($editor.BaseUrl.Text -notlike 'https://api.openai.com/*') { throw 'Provider defaults not updated' }
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*API Key*') { throw 'Key reuse across providers' }
    $editor.AgentKey.Password = 'test-a03'
    $editor.Model.Text = 'gpt-4.1-mini'
    Press-PanelButton $editor.Save
    if ($ui.Settings.Visibility -ne 'Collapsed' -or $editor.AgentKey.Password -or
        $ui.ModelName.Text -notlike '*gpt-4.1-mini*') { throw 'Edited config not saved' }
    Press-PanelButton $ui.Configure
    if ($editor.CameraIdle.Text -ne '25' -or $editor.City.Text -ne '南京') { throw 'Missing saved settings' }
    if ($editor.ContextChars.Text -ne '24000') { throw 'Missing saved chat context' }
    $editor.ContextChars.Text = ''
    Press-PanelButton $editor.Save
    Press-PanelButton $ui.Configure
    if ($editor.ContextChars.Text -ne '16000') { throw 'Cannot restore chat context default' }
    $editor.ContextChars.Text = '12000'
    if ($editor.ActivityMinutes.Text -ne '12') { throw 'Missing saved activity interval' }
    Press-PanelButton $ui.NavGeneral
    $editor.ActivityMode.SelectedValue = 'manual'
    if ($editor.ActivityMinutes.IsEnabled -or $ui.Draft.Visibility -ne 'Visible') { throw 'Wrong activity mode state' }
    $state.Confirm = 'No'
    Press-PanelButton $editor.Apply
    if ($state.Child) { throw 'Cancelled restart launched a process' }
    $state.Confirm = 'Yes'
    Press-PanelButton $editor.Apply
    if ($state.LastCommand -notlike '*web\\restart-dashboard.ps1"') { throw 'Wrong restart dispatch' }
    Check-PanelState 'stopped,ready' '重启看板中' $false $false $false
    $state.Child.HasExited = $true
    $state.Child | Add-Member NoteProperty ExitCode 0
    Check-PanelState 'ready,ready' '运行中' $true $false $true
    Press-PanelButton $ui.OpenPage
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/') { throw 'Bad dashboard URL' }
    $state.LastCommand = ''
    $state.Confirm = 'No'
    Press-PanelButton $ui.StopServices
    if ($state.LastCommand) { throw 'Cancelled shutdown launched a process' }
    $state.Confirm = 'Yes'
    Press-PanelButton $ui.StopServices
    if ($state.LastCommand -notlike '*stop-windows.ps1"' -or $ui.StopServices.IsEnabled) { throw 'Wrong stop dispatch' }
    Check-PanelState 'stopped,ready' '正在关闭' $false $false $false
    $state.Child.HasExited = $true
    Check-PanelState 'stopped,stopped' '已关闭' $false $true $false
    Press-PanelButton $ui.StartServices
    if ($state.LastCommand -notlike '*open-windows.ps1" -NoBrowser') { throw 'Wrong start dispatch' }
    Check-PanelState 'ready,stopped' '正在启动' $false $false $false
    $state.Child.HasExited = $true
    Check-PanelState 'ready,stopped' '部分运行' $true $true $true
    if (!$state.Error) { throw 'Did not report partial startup' }
    Check-PanelState 'ready,ready' '运行中' $true $false $true
    if ($state.Error) { throw 'Stale error after recovery' }
    Check-PanelState 'stopped,ready' '部分运行' $false $true $true
    Check-PanelState 'unknown,stopped' '待确认' $false $true $true
    Write-Output 'Panel OK'
    `)
  assert.doesNotMatch(fixture, /MessageBox\]::Show|\.ShowDialog\(/)
  const file = join(root, 'web', 'windows-panel.ps1')
  await writeFile(file, fixture)
  const { stdout } = await promisify(execFile)('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'RemoteSigned', '-File', file, '-Root', root, '-Port', '12345',
  ], { windowsHide: true, timeout: 30000, env: Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(HOUSEHOLD_|DASHSCOPE_)/i.test(key) || key === 'HOUSEHOLD_PANEL_PREVIEW')) })
  assert.match(stdout, /Panel OK/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_AGENT_MODEL=gpt-4\.1-mini/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_CHILD_ACTIVITY_MODE=manual/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_CHILD_ACTIVITY_MINUTES=12/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_CHAT_CONTEXT_CHARS=12000/)
})
