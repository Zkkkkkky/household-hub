import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createAssistantAccounts } from './auth/assistant-accounts.mjs'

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
    'HOUSEHOLD_PAGE_PORT=12345', 'HOUSEHOLD_REMOTE_ORIGIN=https://home.example.com',
    'HOUSEHOLD_REMOTE_SECRET=' + '13'.repeat(32),
    'HOUSEHOLD_CAMERA_IDLE_SECONDS=30', 'HOUSEHOLD_TRUSTED_DEVICE_DAYS=30',
    'HOUSEHOLD_HOME_PRESENCE=0',
  ].join('\n') + '\n')
  const editor = await readFile(new URL('windows-settings.ps1', import.meta.url), 'utf8')
  const mockEditor = editor.replace(/\[Windows\.MessageBox\]::Show\(.+?'No'\)/g, '$state.Confirm')
  assert.doesNotMatch(mockEditor, /MessageBox\]::Show/)
  await writeFile(join(root, 'web', 'windows-settings.ps1'), mockEditor)
  // Keep import.meta.url in the fixture. Only dependency imports point to project code.
  const cli = await readFile(new URL('windows-settings.mjs', import.meta.url), 'utf8')
  const adapter = [
    "import os from 'node:os'",
    "import { syncBuiltinESMExports } from 'node:module'",
    "os.networkInterfaces = () => ({ LAN: [{ family: 'IPv4', address: '192.168.50.42', cidr: '192.168.50.42/24' }] })",
    'syncBuiltinESMExports()', '',
  ].join('\n')
  await writeFile(join(root, 'web', 'windows-settings.mjs'), adapter + cli.replace(/from '(\.\/.+?\.mjs)'/g,
    (_, file) => 'from ' + JSON.stringify(new URL(file, import.meta.url).href)))
  // Exercise the native CLI against a private SQLite fixture. Only synthetic
  // members are created here. Account changes must travel over stdin alone.
  const db = new DatabaseSync(join(root, 'runtime', 'butler.sqlite'))
  try {
    const accounts = createAssistantAccounts(db)
    const first = 'member:' + 'a'.repeat(64)
    accounts.rememberMember(first, 'A 家长')
    accounts.rememberMember('member:' + 'b'.repeat(64), 'B 家人')
    await accounts.provision(first, { name: '小绿', password: 'Original demo' })
  } finally { db.close() }
  const storage = join(root, 'runtime', 'config', '.storage')
  await mkdir(storage, { recursive: true })
  const devices = ['台灯', '台灯', '电视', '空气净化器', '落地灯', '扫地机器人', '加湿器', '智能插座']
    .map((name, i) => ({ id: 'device' + i, name, area_id: i < 5 ? 'living' : 'bedroom' }))
  const areas = [{ id: 'living', name: '客厅' }, { id: 'bedroom', name: '卧室' }]
  const entities = devices.map(({ id }) => ({ device_id: id, entity_id: 'sensor.' + id, platform: 'test' }))
  for (const [key, data] of Object.entries({ device: { devices }, entity: { entities }, area: { areas } })) {
    await writeFile(join(storage, 'core.' + key + '_registry'), JSON.stringify({ data }))
  }
  for (const file of ['windows-accounts.mjs', 'windows-devices.mjs']) {
    const helper = await readFile(new URL(file, import.meta.url), 'utf8')
    await writeFile(join(root, 'web', file),
      "if (process.argv.length !== 2) throw new Error('Unexpected arguments')\n" +
      helper.replace(/from '(\.\/.+?\.mjs)'/g, (_, file) => 'from ' + JSON.stringify(new URL(file, import.meta.url).href)))
  }
  // Use the production settings protocol with a synthetic local store and no
  // network access. Neither the test account nor this process can send a text.
  await writeFile(join(root, 'web', 'philips-settings.mjs'), `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs'
    import assert from 'node:assert/strict'
    import { createPhilipsSettings } from ${JSON.stringify(new URL('philips-settings.mjs', import.meta.url).href)}
    assert.equal(process.argv.length, 2)
    const store = {
      exclusive: change => change(),
      load: () => existsSync('water.json') ? JSON.parse(readFileSync('water.json')) : null,
      save: value => writeFileSync('water.json', JSON.stringify(value)),
      forget: () => store.save(null),
      record() {}, latest() {},
    }
    function invoke(req) {
      if (req.op === 'read') {
        assert.equal(req.fingerprint, 'b'.repeat(64))
        return { online: true, readings: { filter_life: { value: 96 } } }
      }
      if (req.op === 'sms') {
        assert.equal(req.phone, '+8610000000000')
        return { sent: true }
      }
      assert.ok(['+8610000000000', '10000000000'].includes(req.phone))
      assert.equal(req.op, 'login')
      if (req.code !== '001234') throw { status: 400, code: 'invalid_code' }
      const devices = ['a', 'b'].map(id => ({ name: '测试机', model: id, fingerprint: id.repeat(64) }))
      return { devices, token: 'synthetic' }
    }
    let input = ''
    for await (const bytes of process.stdin) input += bytes
    const perform = createPhilipsSettings({ store, invoke, ready: () => true })
    console.log(JSON.stringify(await perform(JSON.parse(input))))
  `)
  // Run the camera protocol with a synthetic provider. Status checks must
  // never open the source, and a failed replacement keeps the old pairing.
  await mkdir(join(root, 'web', 'devices', 'providers'), { recursive: true })
  for (const camera of ['Haimababi', 'Kudouding']) {
    const slug = camera.toLowerCase()
    const file = slug + '-settings.mjs'
    await copyFile(new URL(file, import.meta.url), join(root, 'web', file))
    await writeFile(join(root, 'web', 'devices', 'providers', slug + '.mjs'), `
      import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
      import assert from 'node:assert/strict'
      export { validCameraSource } from ${JSON.stringify(new URL('devices/providers/haimababi.mjs', import.meta.url).href)}
      assert.equal(process.argv.length, 2)
      const flag = '${slug}-test.enabled'
      export const create${camera}Provider = () => ({
        version: () => existsSync(flag) ? 'test' : null,
        forget() { unlinkSync(flag) },
        probe(url) {
          if (url !== undefined) {
            if (url.endsWith('/denied')) return { error: 'auth' }
            assert.equal(url, 'rtsp://camera:test-mask@127.0.0.1:8554/${slug}')
            writeFileSync(flag, '1')
          } else {
            assert.ok(existsSync(flag))
          }
          return { codec: url ? 'h264' : 'hevc', width: 800, height: 450 }
        },
      })
    `)
  }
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
    .replace('$null = $window.ShowDialog()', () => `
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
        if ($editor.WaterJob) {
            if ($editor.WaterPanel.IsEnabled -or !$editor.WaterTimer.IsEnabled) { throw 'Missing water busy state' }
            if (!$editor.WaterJob.Process.WaitForExit(5000)) { throw 'Water command timed out' }
            Complete-PanelWaterAction
            if (!$editor.WaterPanel.IsEnabled -or $editor.WaterTimer.IsEnabled) { throw 'Stuck in water busy state' }
        }
        foreach ($item in $editor.Cameras.Values) {
            if (!$item.Job) { continue }
            if ($item.Panel.IsEnabled -or !$item.Timer.IsEnabled) { throw 'Missing camera busy state' }
            if (!$item.Job.Process.WaitForExit(5000)) { throw 'Camera command timed out' }
            Complete-PanelCameraAction $item
            if (!$item.Panel.IsEnabled -or $item.Timer.IsEnabled) { throw 'Stuck in camera busy state' }
        }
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
        foreach ($id in 'Rail','NavOverview','NavAccounts','NavDevices','NavModel','NavVoice','NavGeneral','RailFooter') {
            Check-PanelBounds "$name / $id" $ui[$id] $content $frame
        }
        if ($ui.RailFooter.Visibility -eq 'Visible') {
            $bottom = $ui.NavGeneral.TranslatePoint([Windows.Point]::new(0,$ui.NavGeneral.ActualHeight),$ui.Rail).Y
            if ($bottom -gt $ui.RailFooter.TranslatePoint([Windows.Point]::new(0,0),$ui.Rail).Y) {
                throw "Navigation overlaps service status in $name"
            }
        }
        if ($editor.AccountPage.Visibility -eq 'Visible') {
            $actions = if ($editor.AccountMode -eq 'list') {
                'AccountAppStatus','AccountAuthorize','AccountDisconnect','AccountList','AccountRefresh','AccountNew','AccountReset','AccountDelete'
            }
                else { 'AccountPassword','AccountConfirm','AccountSubmit' }
            foreach ($id in @('AccountBack') + $actions) { Check-PanelBounds "$name / $id" $editor[$id] $content $frame }
        } elseif ($editor.DevicePage.Visibility -eq 'Visible') {
            foreach ($id in 'DeviceSearch','DeviceRefresh','DeviceList','DeviceName','DeviceReset','DeviceSave','DeviceMessage') {
                Check-PanelBounds "$name / $id" $editor[$id] $content $frame
            }
        } elseif ($ui.Settings.Visibility -eq 'Visible') {
            foreach ($id in 'Cancel','Save','Apply') { Check-PanelBounds "$name / $id" $editor[$id] $content $frame }
        } else {
            foreach ($id in 'OpenPage','StartServices','StopServices') {
                Check-PanelBounds "$name / $id" $ui[$id] $content $frame
            }
        }
        if (!$env:HOUSEHOLD_PANEL_PREVIEW -or !$previewName) { return }
        if ($editor.AgentVisible.Text -or $editor.VoiceVisible.Text -or $editor.AgentKey.Password -or $editor.VoiceKey.Password -or
            $editor.Cameras.Haimababi.Url.Password -or $editor.Cameras.Kudouding.Url.Password -or
            $editor.WaterPhone.Password -or $editor.WaterCode.Password -or
            $editor.AccountPassword.Password -or $editor.AccountConfirm.Password) {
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
    Press-PanelButton $ui.NavAccounts
    if ($editor.Document -or $ui.Services.Visibility -eq 'Visible' -or $ui.Settings.Visibility -ne 'Visible' -or
        $ui.PageTitle.Text -ne '账号中心' -or $ui.NavAccounts.Tag -ne 'active' -or $ui.NavOverview.Tag -or
        $editor.AccountPage.Visibility -ne 'Visible' -or $editor.AccountBack.Visibility -eq 'Visible') {
        throw 'Account navigation should not depend on model settings'
    }
    Check-PanelLayout 'direct account navigation' 710 420 'account-compact'
    Press-PanelButton $editor.AccountNew
    $editor.AccountName.Text = '模拟'
    $editor.AccountPassword.Password = $editor.AccountConfirm.Password = 'Cancelled demo'
    Press-PanelButton $ui.NavOverview
    if ($ui.NavAccounts.Tag -or $ui.NavOverview.Tag -ne 'active' -or $editor.AccountName.Text -or
        $editor.AccountPassword.Password -or $editor.AccountConfirm.Password -or $editor.AccountList.Items.Count) {
        throw 'Account details remained after leaving for the overview'
    }
    Press-PanelButton $ui.NavDevices
    if ($editor.Document -or $ui.PageTitle.Text -ne '设备名称' -or $ui.NavDevices.Tag -ne 'active' -or
        $editor.DevicePage.Visibility -ne 'Visible' -or $editor.SettingsActions.Visibility -ne 'Collapsed' -or
        $editor.DeviceList.Items.Count -ne 8 -or $editor.DeviceSave.IsEnabled -or $editor.DeviceReset.IsEnabled) {
        throw "Device list failed to load: $($editor.DeviceMessage.Text)"
    }
    $editor.DeviceSearch.Text = '*'
    if ($editor.DeviceList.Items.Count -or $editor.DeviceEmpty.Visibility -ne 'Visible') { throw 'Search must be literal' }
    $editor.DeviceSearch.Text = '客厅'
    if ($editor.DeviceList.Items.Count -ne 5) { throw 'Room search failed' }
    $editor.DeviceSearch.Text = '台灯'
    $editor.DeviceList.SelectedIndex = 1
    $lamp = $editor.DeviceList.SelectedItem
    if ($editor.DeviceList.Items.Count -ne 2 -or $lamp.shortId -eq $editor.DeviceList.Items[0].shortId -or
        $editor.DeviceName.Text -ne '台灯' -or !$editor.DeviceName.IsEnabled) { throw 'Cannot distinguish identical names' }
    $editor.DeviceName.Text = '   '
    if ($editor.DeviceSave.IsEnabled) { throw 'Blank device name enabled' }
    $editor.DeviceName.Text = '!!!'
    Press-PanelButton $editor.DeviceSave
    if ($editor.DeviceMessage.Text -notlike '*文字或数字*' -or $editor.DeviceName.Text -ne '!!!') { throw 'Missing validation feedback' }
    $editor.DeviceName.Text = '  沙发阅读灯  '
    if (!$editor.DeviceSave.IsEnabled) { throw 'Cannot save device name' }
    Press-PanelButton $editor.DeviceSave
    if ($editor.DeviceList.SelectedValue -ne $lamp.id -or $editor.DeviceList.Items.Count -ne 2 -or
        $editor.DeviceName.Text -ne '沙发阅读灯' -or $editor.DeviceOriginal.Text -notlike '*台灯*' -or
        $editor.DeviceSave.IsEnabled -or !$editor.DeviceReset.IsEnabled -or $editor.DeviceMessage.Text -notlike '*已保存*') {
        throw "Wrong device after rename: $($editor.DeviceMessage.Text)"
    }
    Check-PanelLayout 'device rename' 710 420 'devices-compact'
    Press-PanelButton $ui.NavOverview
    if ($editor.DeviceList.Items.Count -or $editor.DeviceName.Text -or $editor.DeviceSearch.Text -or $ui.NavDevices.Tag) {
        throw 'Device details remained after closing the directory'
    }
    Press-PanelButton $ui.NavModel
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
    $editor.FormViewport.ScrollToBottom()
    Check-PanelLayout 'conversation and memory' 710 460 $null
    if ($view.FindName('OpenAccount')) { throw 'Duplicate account entry under model settings' }
    foreach ($id in 'OpenMemory','OpenHistory','MemoryInfo') {
        $control = $view.FindName($id)
        if ($control.Visibility -ne 'Visible') { throw "Missing account control $id" }
        Check-PanelBounds "Account / $id" $control $window.Content ([Windows.Rect]::new(0,0,710,393))
    }
    if ($view.FindName('MemoryInfo').Text -notlike '*个人记忆*聊天记录*偏好*管家账号*家庭共享记忆*设备权限*') {
        throw 'Missing account scope disclosure'
    }
    $editor.Advanced.IsExpanded = $false
    Press-PanelButton $editor.AgentShow
    if ($editor.AgentVisible.Text -ne 'test-a01') { throw 'Cannot reveal test key before opening account center' }
    $state.LastCommand = ''
    $editor.ContextChars.Text = '24500'
    Press-PanelButton $ui.NavDevices
    $editor.DeviceList.SelectedValue = $lamp.id
    if ($editor.DeviceName.Text -ne '沙发阅读灯' -or $editor.AgentVisible.Text -or $state.LastCommand) {
        throw 'Device names were not persisted locally or a settings secret is visible'
    }
    Save-PanelPreview 'devices'
    $editor.DeviceSearch.Text = '沙发阅读灯'
    $editor.DeviceList.SelectedItem.version = $lamp.version
    Press-PanelButton $editor.DeviceReset
    if ($editor.DeviceMessage.Text -notlike '*刷新*' -or $editor.DeviceName.Text -ne '沙发阅读灯') { throw 'Stale rename not blocked' }
    Press-PanelButton $editor.DeviceRefresh
    Press-PanelButton $editor.DeviceReset
    if ($editor.DeviceSearch.Text -or $editor.DeviceList.SelectedValue -ne $lamp.id -or $editor.DeviceName.Text -ne '台灯' -or
        $editor.DeviceReset.IsEnabled -or $editor.DeviceMessage.Text -notlike '*已恢复*' -or $editor.ContextChars.Text -ne '24500' -or
        $ui.Draft.Visibility -ne 'Visible' -or [IO.File]::ReadAllText((Join-Path $Root 'runtime/dashboard.env')) -match '24500|沙发阅读灯') {
        throw 'Reset did not restore the selected device independently of settings'
    }
    Press-PanelButton $ui.NavAccounts
    if ($ui.NavAccounts.Tag -ne 'active' -or $ui.NavModel.Tag -or $ui.PageTitle.Text -ne '账号中心' -or
        $editor.AgentVisible.Text -or $state.LastCommand -or $editor.AccountPage.Visibility -ne 'Visible' -or
        $editor.SettingsActions.Visibility -ne 'Collapsed' -or $editor.AccountList.Items.Count -ne 1 -or
        $editor.AccountReset.IsEnabled -or $editor.AccountDelete.IsEnabled -or
        $editor.AccountList.Items[0].label -notlike 'A 家长*') { throw 'Account center must list accounts locally and mask settings' }
    Save-PanelPreview 'accounts'
    if (!$editor.AccountAuthorize.IsEnabled -or $editor.AccountDisconnect.Visibility -ne 'Collapsed' -or
        $editor.AccountAppStatus.Text -notlike '*未授权*') { throw 'Bad initial default connection' }
    Open-PanelAppAuthorization (('t' * 43) + '&unsafe=1')
    if ($state.LastCommand -or $editor.AccountMessage.Text -notlike '*无效*') { throw 'Opened malformed authorization URL' }
    Press-PanelButton $editor.AccountAuthorize
    if ($state.LastCommand.Trim() -cnotmatch '^http://127[.]0[.]0[.]1:12345/auth/app/setup[?]ticket=[A-Za-z0-9_-]{43}$' -or
        $editor.AccountMessage.Text -notlike '*浏览器*刷新*' -or $editor.AccountAppStatus.Text -notlike '*待授权*') {
        throw 'Bad default authorization launch'
    }
    $state.LastCommand = ''
    Press-PanelButton $editor.AccountRefresh
    if ($state.LastCommand -or $editor.AccountAppStatus.Text -notlike '*待授权*') { throw 'Refresh must not launch a browser' }
    Save-PanelPreview 'account-pending'
    $state.Confirm = 'No'
    Press-PanelButton $editor.AccountDisconnect
    Press-PanelButton $editor.AccountRefresh
    if ($editor.AccountAppStatus.Text -notlike '*待授权*') { throw 'Cancelled authorization without consent' }
    $state.Confirm = 'Yes'
    Press-PanelButton $editor.AccountDisconnect
    if ($editor.AccountAppStatus.Text -notlike '*未授权*' -or $editor.AccountMessage.Text -notlike '*已解除*') {
        throw 'Pending connection not removed'
    }
    # Simulate the panel result after OAuth. The underlying grant install is
    # exercised in windows-accounts.test.mjs with an isolated cipher.
    $parents = @($editor.AccountParent.ItemsSource)
    Set-PanelAccountDirectory @{parents=$parents; accounts=@(); app=@{owner=$parents[1].parent; pending=$false}}
    if ($editor.AccountAppStatus.Text -notlike '*已授权*B 家人*' -or $editor.AccountAuthorize.Visibility -ne 'Collapsed' -or
        $editor.AccountDisconnect.Visibility -ne 'Visible') { throw 'Wrong bound member' }
    Save-PanelPreview 'account-linked'
    Press-PanelButton $editor.AccountAuthorize
    if ($state.LastCommand) { throw 'Tried to replace active default connection' }
    Press-PanelButton $editor.AccountNew
    if ($editor.AccountParent.SelectedIndex -ne 1 -or $editor.AccountNote.Text -notlike '*直接登录 App*') {
        throw 'Did not default to the app member'
    }
    $editor.AccountParent.SelectedIndex = 0
    if ($editor.AccountNote.Text -notlike '*仅支持网页登录*') { throw 'Missing non-default member guidance' }
    Press-PanelButton $editor.AccountBack
    Press-PanelButton $editor.AccountRefresh
    Press-PanelButton $editor.AccountNew
    Save-PanelPreview 'account-new'
    if ($editor.AccountPassword -isnot [Windows.Controls.PasswordBox] -or $editor.AccountConfirm -isnot [Windows.Controls.PasswordBox]) {
        throw 'Account passwords need native masked controls'
    }
    Press-PanelButton $editor.AccountSubmit
    if ($editor.AccountMessage.Text -notlike '*成员*') { throw 'Did not require parent selection' }
    $editor.AccountParent.SelectedIndex = 0
    if ($editor.AccountNote.Text -notlike '*空白*') { throw 'Missing independent account info' }
    $editor.AccountParent.SelectedIndex = 1
    if ($editor.AccountNote.Text -notlike '*首个*保留*') { throw 'Missing initial claim info' }
    $editor.AccountName.Text = ' 小星 '
    $editor.AccountPassword.Password = 'Demo轻轻松松'
    $editor.AccountConfirm.Password = 'demo轻轻松松'
    Press-PanelButton $editor.AccountSubmit
    if ($editor.AccountMessage.Text -notlike '*不一致*' -or $editor.AccountConfirm.Password) { throw 'Accepted mismatched passwords' }
    $editor.AccountConfirm.Password = 'Demo轻轻松松'
    Press-PanelButton $editor.AccountSubmit
    if ($editor.AccountList.Items.Count -ne 2 -or $editor.AccountList.Items[1].label -notlike 'B 家人*' -or
        $editor.AccountPassword.Password -or $editor.AccountConfirm.Password -or $editor.AccountMessage.Text -notlike '*首个账号*已创建*') {
        throw 'Account creation did not refresh list and clear inputs'
    }
    Press-PanelButton $editor.AccountNew
    $editor.AccountParent.SelectedIndex = 1
    $editor.AccountName.Text = '小星'
    $editor.AccountPassword.Password = $editor.AccountConfirm.Password = 'Demo轻轻松松'
    Press-PanelButton $editor.AccountSubmit
    if ($editor.AccountMessage.Text -notlike '*账号名已被使用*' -or $editor.AccountPassword.Password -or $editor.AccountConfirm.Password) {
        throw 'Missing account CLI error or credentials remained'
    }
    Press-PanelButton $editor.AccountBack
    $editor.AccountList.SelectedIndex = 1
    if (!$editor.AccountReset.IsEnabled -or !$editor.AccountDelete.IsEnabled) { throw 'Missing selected account actions' }
    Press-PanelButton $editor.AccountReset
    Save-PanelPreview 'account-reset'
    if ($editor.AccountTarget.Text -notlike '*小星*家人*' -or $editor.AccountNote.Text -notlike '*退出登录*保留*') {
        throw 'Missing account reset disclosure'
    }
    $editor.AccountPassword.Password = $editor.AccountConfirm.Password = 'New password 😄'
    Press-PanelButton $editor.AccountSubmit
    if ($editor.AccountMessage.Text -notlike '*已重置密码*' -or $editor.AccountList.Items[1].version -ne 2 -or
        $editor.AccountPassword.Password -or $editor.AccountConfirm.Password) { throw 'Password reset failed' }
    $editor.AccountList.SelectedIndex = 1
    $state.Confirm = 'No'
    Press-PanelButton $editor.AccountDelete
    if ($editor.AccountList.Items.Count -ne 2) { throw 'Deleted account without confirmation' }
    $state.Confirm = 'Yes'
    Press-PanelButton $editor.AccountDelete
    if ($editor.AccountMessage.Text -notlike '*已删除账号*' -or $editor.AccountList.Items.Count -ne 1 -or
        $editor.AccountList.Items[0].name -ne '小绿') { throw 'Deleted wrong account' }
    Press-PanelButton $ui.NavModel
    if ($ui.NavAccounts.Tag -or $ui.NavModel.Tag -ne 'active' -or $ui.PageTitle.Text -ne '对话模型' -or
        $editor.AccountPage.Visibility -ne 'Collapsed' -or $editor.SettingsActions.Visibility -ne 'Visible' -or
        $editor.ContextChars.Text -ne '24500' -or $ui.Draft.Visibility -ne 'Visible' -or $state.LastCommand) {
        throw 'Account center launched a browser or changed the settings draft'
    }
    $editor.ContextChars.Text = '16000'
    Press-PanelButton $view.FindName('OpenMemory')
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#memory') { throw 'Bad memory URL' }
    Press-PanelButton $view.FindName('OpenHistory')
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#agent') { throw 'Bad chat URL' }
    Check-PanelState 'stopped,ready' '部分运行' $false $true $true
    $state.LastCommand = ''
    Press-PanelButton $ui.NavAccounts
    if ($state.LastCommand -or $editor.AccountList.Items.Count -ne 1) { throw 'Stopped dashboard should not prevent local account management' }
    Press-PanelButton $editor.AccountNew
    $editor.AccountPassword.Password = $editor.AccountConfirm.Password = 'Cancelled demo'
    Press-PanelButton $ui.NavModel
    if ($editor.AccountPassword.Password -or $editor.AccountConfirm.Password -or $editor.AccountPage.Visibility -ne 'Collapsed') {
        throw 'Account secrets remained after navigation'
    }
    Press-PanelButton $ui.NavAccounts
    Set-PanelAccountDirectory @{accounts=@(); parents=@(); app=@{owner='';pending=$false}}
    if ($editor.AccountNew.IsEnabled -or $editor.AccountEmpty.Text -notlike '*授权默认连接*刷新*') {
        throw 'Missing first connection guidance'
    }
    Press-PanelButton $editor.AccountAuthorize
    if ($state.LastCommand -or $editor.AccountMessage.Text -notlike '*启动管家看板*') { throw 'Tried to authorize with dashboard stopped' }
    Press-PanelButton $editor.AccountRefresh
    if (!$editor.AccountNew.IsEnabled -or $editor.AccountList.Items.Count -ne 1) { throw 'Missing refreshed members' }
    Press-PanelButton $ui.NavModel
    Press-PanelButton $view.FindName('OpenMemory')
    if ($state.LastCommand -or $editor.Feedback.Text -notlike '*启动管家看板*') { throw 'Opened unavailable dashboard' }
    Check-PanelState 'ready,ready' '运行中' $true $false $true
    Press-PanelButton $editor.AgentShow
    if ($editor.AgentVisible.Text -ne 'test-a01') { throw 'Cannot reveal test key' }
    Press-PanelButton $ui.NavVoice
    if ($editor.Pages.SelectedIndex -ne 1 -or $ui.NavVoice.Tag -ne 'active' -or $ui.PageTitle.Text -ne '语音服务') { throw 'Voice navigation failed' }
    if ($editor.AgentVisible.Text) { throw 'Secret still visible across tabs' }
    Save-PanelPreview 'voice'
    $editor.FormViewport.ScrollToBottom()
    Check-PanelLayout 'call history' 710 460 $null
    foreach ($id in 'OpenVoiceMemory','OpenVoiceHistory','OpenActivity') {
        if ($view.FindName($id)) { throw "Duplicated shortcut $id" }
    }
    Check-PanelBounds 'Call history' $view.FindName('VoiceHistoryInfo') $window.Content ([Windows.Rect]::new(0,0,710,393))
    Check-PanelBounds 'Microphone' $editor.VoiceMicInfo $window.Content ([Windows.Rect]::new(0,0,710,393))
    if ($editor.VoiceMicInfo.Text -notlike '*HTTPS*麦克风权限*手机 App 连接*') { throw 'Missing microphone guidance' }
    if ($view.FindName('VoiceHistoryInfo').Text -notlike '*对话模型*个人通话*共用上下文*不保存录音*共享通话不读写个人记录*') {
        throw 'Missing personal call disclosure'
    }
    Press-PanelButton $editor.VoiceShow
    if ($editor.VoiceVisible.Text -ne 'test-v02') { throw 'Cannot reveal voice test key' }
    Check-PanelState 'stopped,stopped' '已关闭' $false $true $false
    Press-PanelButton $ui.NavGeneral
    if ($editor.Pages.SelectedIndex -ne 2 -or $editor.VoiceVisible.Text) { throw 'General navigation failed' }
    Save-PanelPreview 'general'
    $devices = $view.FindName('OpenDevices')
    Check-PanelBounds 'OpenDevices' $devices $window.Content ([Windows.Rect]::new(0,0,804,498))
    if ($devices.Visibility -ne 'Visible' -or $devices.Content -ne '查看全屋设备') { throw 'Missing device shortcut' }
    $state.LastCommand = ''
    Press-PanelButton $devices
    if ($state.LastCommand -or $editor.Feedback.Text -notlike '*启动管家看板*') { throw 'Opened devices with dashboard stopped' }
    Show-SettingsFeedback ''
    if ($editor.WaterStatus.Text -notlike '*登录*' -or $editor.WaterForget.Visibility -eq 'Visible' -or
        $editor.WaterPhone -isnot [Windows.Controls.PasswordBox] -or $editor.WaterCode -isnot [Windows.Controls.PasswordBox]) {
        throw 'Bad water login defaults'
    }
    $waterOffset = $editor.WaterPanel.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
    $editor.FormViewport.ScrollToVerticalOffset($waterOffset - 2)
    Check-PanelLayout 'water login' 710 460 'water-login'
    foreach ($id in 'WaterPhone','WaterSms','WaterCode','WaterLogin','WaterStatus') {
        Check-PanelBounds "Water / $id" $editor[$id] $window.Content ([Windows.Rect]::new(0,0,710,393))
    }
    Press-PanelButton $editor.WaterSms
    if ($editor.WaterMessage.Text -notlike '*手机号*') { throw 'Accepted empty phone' }
    $editor.City.Text = '临时'
    $editor.WaterPhone.Password = '+86 100-0000-0000'
    Press-PanelButton $editor.WaterSms
    if ($editor.WaterMessage.Text -notlike '*验证码已发送*') { throw 'Missing SMS feedback' }
    $editor.WaterCode.Password = '123'
    Press-PanelButton $editor.WaterLogin
    if ($editor.WaterMessage.Text -notlike '*6 位*') { throw 'Accepted short code' }
    $editor.WaterCode.Password = '001234'
    Press-PanelButton $editor.WaterLogin
    if ($editor.WaterStatus.Text -notlike '*选用*' -or $editor.WaterLogin.Content -ne '重新登录' -or
        $editor.WaterCode.Password -or $editor.WaterPhone.Password -or $editor.WaterSelect.IsEnabled -or
        $editor.WaterDevice.Items.Count -ne 2) { throw 'Failed to authorize and load devices' }
    $editor.WaterDevice.SelectedIndex = 1
    if ($editor.WaterDevice.SelectedItem.label -ne '测试机 · b · bbbbbbbb') { throw 'Expected a single fingerprint' }
    if (!$editor.WaterSelect.IsEnabled -or $editor.WaterCheck.IsEnabled) { throw 'Bad unsaved water selection' }
    Press-PanelButton $editor.WaterSelect
    if ($editor.WaterDevice.SelectedIndex -ne 1 -or $editor.WaterSelect.IsEnabled -or
        $editor.WaterToggle.Content -ne '暂停直连' -or !$editor.WaterCheck.IsEnabled) { throw 'Failed to save device selection' }
    Check-PanelLayout 'water controls' 804 565 'water'
    foreach ($id in 'WaterCheck','WaterToggle','WaterForget','WaterSelect','WaterDevice','WaterLogin') {
        Check-PanelBounds "Water / $id" $editor[$id] $window.Content ([Windows.Rect]::new(0,0,804,498))
    }
    Press-PanelButton $editor.WaterCheck
    if ($editor.WaterMessage.Text -notlike '*滤芯*96*') { throw 'Missing connection feedback' }
    Press-PanelButton $editor.WaterToggle
    if ($editor.WaterStatus.Text -notlike '*已暂停*' -or $editor.WaterToggle.Content -ne '启用直连') { throw 'Cannot pause water' }
    $editor.WaterPhone.Password = '10000000000'
    $editor.WaterCode.Password = '111111'
    Press-PanelButton $editor.WaterLogin
    if ($editor.WaterMessage.Text -notlike '*验证码无效*' -or $editor.WaterCode.Password -or
        $editor.WaterStatus.Text -notlike '*已暂停*') { throw 'Failed renewal affected existing settings' }
    $editor.WaterCode.Password = '001234'
    Press-PanelButton $editor.WaterLogin
    if ($editor.WaterPhone.Password -or $editor.WaterDevice.SelectedIndex -ne 1 -or
        $editor.WaterStatus.Text -notlike '*已暂停*') { throw 'Failed to renew water login' }
    Press-PanelButton $editor.WaterToggle
    if ($editor.WaterToggle.Content -ne '暂停直连' -or $editor.City.Text -ne '临时' -or
        $ui.Draft.Visibility -ne 'Visible') { throw 'Water controls lost unrelated draft' }
    $editor.City.Text = '杭州'
    $editor.WaterPhone.Password = '10000000000'
    $editor.WaterCode.Password = '000000'
    Press-PanelButton $ui.NavAccounts
    if ($editor.WaterPhone.Password -or $editor.WaterCode.Password) { throw 'Water credentials left in UI' }
    Press-PanelButton $ui.NavGeneral
    if ($editor.WaterToggle.Content -ne '暂停直连') { throw 'Water status did not reload' }
    $state.Confirm = 'No'
    Press-PanelButton $editor.WaterForget
    if ($editor.WaterToggle.Content -ne '暂停直连') { throw 'Cancelled water logout' }
    $state.Confirm = 'Yes'
    Press-PanelButton $editor.WaterForget
    if ($editor.WaterStatus.Text -notlike '*登录*' -or $editor.WaterSelection.Visibility -eq 'Visible' -or
        $editor.WaterDevice.Items.Count -ne 0 -or $ui.Draft.Visibility -eq 'Visible') { throw 'Water logout failed' }
    Check-PanelLayout 'water cleared' 804 565 $null
    Check-PanelState 'ready,ready' '运行中' $true $false $true
    Press-PanelButton $devices
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#devices' -or $ui.Draft.Visibility -eq 'Visible') {
        throw 'Device shortcut must open the local dashboard without editing settings'
    }
    $state.LastCommand = ''
    $cameraOffset = $editor.CameraStatus.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
    $phoneOffset = $editor.PhoneLan.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
    $editor.FormViewport.ScrollToVerticalOffset($phoneOffset - 76)
    Check-PanelLayout 'phone settings' 804 565 'phone'
    foreach ($id in 'PhoneLan','PhoneRemote','LanIp','LanTlsDir','AndroidCert','AndroidStatus') {
        Check-PanelBounds "Phone / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,804,498))
    }
    if ($editor.PhoneLan.Text -notlike '*未启用' -or $editor.PhoneRemote.Text -notlike '*https://home.example.com' -or
        $editor.LanIp.Text -or $editor.LanTlsDir.Text -or $editor.AndroidCert.Text -or
        $editor.AndroidStatus.Text -ne '未配置') { throw 'Unexpected phone settings' }
    $editor.LanIp.Text = '192.168.50.42'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing phone draft' }
    $editor.LanIp.Clear()
    $editor.FormViewport.ScrollToVerticalOffset($cameraOffset - 65)
    foreach ($size in @(@(710,460,393,'camera-compact'),@(804,565,498,'camera'))) {
        Check-PanelLayout 'PTZ reflow' $size[0] $size[1] $null
        $offset = $editor.CameraStatus.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
        $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 46)
        Check-PanelLayout 'camera settings' $size[0] $size[1] $size[3]
        foreach ($id in 'CameraLayout','TplinkAutoplay','TplinkPtz','KudoudingPtz','CameraStatus') {
            Check-PanelBounds "Camera / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
        }
    }
    if ($editor.CameraStatus.Text -notlike '*混合模式*需配置 TP-LINK 双摄*' -or
        $editor.CameraLayout.SelectedValue -ne 'tabs' -or $editor.TplinkPtz.SelectedValue -ne '1' -or
        $editor.KudoudingPtz.SelectedValue -ne '1' -or !$editor.KudoudingPtz.IsEnabled -or
        $editor.TplinkAutoplay.SelectedValue -ne '1' -or !$editor.TplinkAutoplay.IsEnabled -or
        !$editor.CameraLayout.IsEnabled -or !$editor.TplinkPtz.IsEnabled) { throw 'Wrong camera defaults' }
    $editor.CameraLayout.SelectedValue = 'all'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing draft for layout change' }
    $editor.CameraLayout.SelectedValue = 'tabs'
    $editor.TplinkAutoplay.SelectedValue = '0'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing draft for dual camera autoplay change' }
    $editor.TplinkAutoplay.SelectedValue = '1'
    $editor.KudoudingPtz.SelectedValue = '0'
    if ($ui.Draft.Visibility -ne 'Visible' -or $editor.TplinkPtz.SelectedValue -ne '1') { throw 'Kudouding PTZ not independent' }
    $editor.KudoudingPtz.SelectedValue = '1'
    $editor.TplinkPtz.SelectedValue = '0'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing draft for PTZ change' }
    foreach ($slug in 'haimababi','kudouding') {
        $current = $editor.Cameras[$slug]
        if ($current.Url -isnot [Windows.Controls.PasswordBox] -or $current.Status.Text -notlike '*尚未配置*' -or
            $current.Forget.Visibility -eq 'Visible' -or $current.Check.Content -ne '刷新状态') { throw "Wrong $slug defaults" }
        Press-PanelButton $current.Pair
        if ($current.Status.Text -notlike '*RTSP*') { throw 'Missing camera URL accepted' }
        $current.Url.Password = 'rtsp://127.0.0.1/' + 'x' * 1536
        Press-PanelButton $current.Pair
        if ($current.Url.Password -or $current.Status.Text -notlike '*1536*') { throw 'Long camera URL truncated' }
        $current.Url.Password = '00:00:00:00:00:00'
        Press-PanelButton $current.Pair
        if ($current.Url.Password -or $current.Status.Text -notlike '*IPv4*') { throw 'MAC accepted as stream' }
        $current.Url.Password = "rtsp://camera:test-mask@127.0.0.1:8554/$slug"
        Press-PanelButton $current.Pair
        if ($current.Status.Text -notlike '*两帧*H.264*' -or $current.Status.Text -like '*test-mask*' -or
            $current.Url.Password -or $current.Forget.Visibility -ne 'Visible' -or
            $current.Pair.Content -ne '检测并更换' -or $current.Check.Content -ne '重新检测') { throw "$slug pairing failed" }
        foreach ($size in @(@(710,460,393,"$slug-compact"),@(804,565,498,$slug))) {
            Check-PanelLayout 'camera reflow' $size[0] $size[1] $null
            $cameraOffset = $current.Panel.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
            $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $cameraOffset - 2)
            Check-PanelLayout 'camera paired' $size[0] $size[1] $size[3]
            foreach ($id in 'Status','Url','Pair','Check','Forget') {
                Check-PanelBounds "Camera / $slug / $id" $current[$id] $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
            }
        }
        $current.Url.Password = 'rtsp://127.0.0.1/denied'
        Press-PanelButton $current.Pair
        if ($current.Url.Password -or $current.Status.Text -notlike '*拒绝*') { throw 'Missing failed pairing feedback' }
        Press-PanelButton $current.Check
        if ($current.Status.Text -notlike '*H.265*') { throw 'Existing pairing unavailable after failed replacement' }
        $current.Url.Password = 'pending'
        Press-PanelButton $ui.NavModel
        if ($current.Url.Password) { throw 'Camera URL left in UI' }
        Press-PanelButton $ui.NavGeneral
        if ($current.Status.Text -notlike '*已保存*重新检测*') { throw "$slug pairing not reloaded" }
    }
    foreach ($slug in 'kudouding','haimababi') {
        $current = $editor.Cameras[$slug]
        $state.Confirm = 'No'
        Press-PanelButton $current.Forget
        if (!$current.Configured) { throw 'Cancelled camera removal' }
        $state.Confirm = 'Yes'
        Press-PanelButton $current.Forget
        if ($current.Status.Text -notlike '*尚未配置*' -or $current.Forget.Visibility -ne 'Collapsed' -or
            $editor.TplinkPtz.SelectedValue -ne '0' -or $ui.Draft.Visibility -ne 'Visible') { throw 'Camera removal lost unrelated settings' }
        if ($slug -eq 'kudouding') {
            Press-PanelButton $editor.Cameras.Haimababi.Check
            if ($editor.Cameras.Haimababi.Status.Text -notlike '*两帧*') { throw 'Kudouding removal affected Haimababi' }
        }
    }
    Check-PanelLayout 'camera removed' 804 565 $null
    $editor.TplinkPtz.SelectedValue = '1'
    $visionOffset = $editor.VisionStatus.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
    $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $visionOffset - 65)
    Check-PanelLayout 'agent camera tools' 804 565 'vision'
    foreach ($id in 'VisionMinutes','VisionStatus','AgentCamera','AgentCameraHint') {
        Check-PanelBounds "Vision / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,804,498))
    }
    if ($editor.VisionStatus.Text -notlike '*对话模型已配置*deepseek-flash*百炼已配置*' -or
        $editor.VisionMinutes.Text -ne '5' -or !$editor.VisionMinutes.IsEnabled) { throw 'Wrong vision defaults' }
    if ($view.FindName('HomePresence') -or $editor.AgentCamera.SelectedValue -ne 'off' -or
        !$editor.AgentCamera.IsEnabled -or $editor.AgentCameraHint.Text -notlike '*禁用*') { throw 'Legacy opt-out not respected' }
    $editor.AgentCamera.SelectedValue = 'ptz'
    if ($ui.Draft.Visibility -ne 'Visible' -or $editor.AgentCameraHint.Text -notlike '*TP-LINK*酷豆丁*不自动巡航*') { throw 'Missing PTZ scope' }
    $editor.TplinkPtz.SelectedValue = '0'
    if ($editor.AgentCameraHint.Text -notlike '*酷豆丁*' -or $editor.AgentCameraHint.Text -like '*TP-LINK*') { throw 'Wrong Kudouding scope' }
    $editor.KudoudingPtz.SelectedValue = '0'
    if ($editor.AgentCameraHint.Text -notlike '*总开关已关闭*只能看图*') { throw 'PTZ master switch ignored' }
    $editor.TplinkPtz.SelectedValue = '1'
    if ($editor.AgentCameraHint.Text -notlike '*TP-LINK*' -or $editor.AgentCameraHint.Text -like '*酷豆丁*') { throw 'Wrong TP-LINK scope' }
    $editor.KudoudingPtz.SelectedValue = '1'
    $editor.Mode.SelectedValue = 'compat'
    if ($editor.AgentCameraHint.Text -notlike '*兼容模式*只能看图*') { throw 'PTZ enabled in compatibility mode' }
    $editor.Mode.SelectedValue = 'hybrid'
    $editor.AgentCamera.SelectedValue = 'read'
    if ($editor.AgentCameraHint.Text -notlike '*不能转动*') { throw 'Missing read-only scope' }
    $editor.VisionMinutes.Text = '0'
    if ($editor.AgentCamera.SelectedValue -ne 'read' -or !$editor.ActivityMinutes.IsEnabled) { throw 'Summary setting changed tool permissions or reminders' }
    $editor.VisionMinutes.Text = '5'
    $editor.AgentCamera.SelectedValue = 'off'
    $editor.FormViewport.ScrollToBottom()
    Check-PanelLayout 'activity settings' 804 565 'activity'
    foreach ($id in 'ActivityMode','ActivityMinutes','ActivityStatus') {
        Check-PanelBounds "Activity / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,804,498))
    }
    if ($editor.ActivityStatus.Text -notlike '*混合模式*需配置 TP-LINK 双摄*百炼已配置*' -or
        $editor.ActivityMode.SelectedValue -ne 'ask-auto' -or !$editor.ActivityMinutes.IsEnabled -or
        $editor.ActivityMinutes.Text -ne '5') { throw 'Wrong child activity defaults' }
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
    $editor.VisionMinutes.Text = '31'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*看图摘要保留时间*') { throw 'Invalid vision minutes accepted' }
    $editor.VisionMinutes.Text = '0'
    $editor.LanIp.Text = '127.0.0.1'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*IPv4*') { throw 'Loopback accepted as LAN address' }
    $editor.LanIp.Text = '192.168.50.42'
    $editor.LanTlsDir.Text = Join-Path $Root 'missing-certs'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*HTTPS 证书目录*') { throw 'Missing certificates accepted' }
    $editor.LanTlsDir.Clear()
    $editor.AndroidCert.Text = '11:22'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*SHA-256*') { throw 'Bad APK fingerprint accepted' }
    $editor.AndroidCert.Text = 'AB' * 32
    $editor.CameraLayout.SelectedValue = 'all'
    $editor.TplinkAutoplay.SelectedValue = '0'
    $editor.TplinkPtz.SelectedValue = '0'
    $editor.KudoudingPtz.SelectedValue = '0'
    $editor.AgentCamera.SelectedValue = 'read'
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
    Press-PanelButton $ui.NavModel
    if ($editor.CameraIdle.Text -ne '25' -or $editor.City.Text -ne '南京') { throw 'Missing saved settings' }
    if ($editor.VoiceMicInfo.Text -notlike '*仅配置了 HTTP*录音*HTTPS*重启看板*') { throw 'Missing HTTP microphone warning' }
    if ($editor.LanIp.Text -ne '192.168.50.42' -or $editor.PhoneLan.Text -notlike '*http://192.168.50.42:12345' -or
        $editor.AndroidCert.Text -ne ('AB' * 32) -or $editor.AndroidStatus.Text -notlike '*已配置*') { throw 'Missing saved phone settings' }
    if ($editor.CameraLayout.SelectedValue -ne 'all' -or $editor.TplinkPtz.SelectedValue -ne '0' -or
        $editor.KudoudingPtz.SelectedValue -ne '0') { throw 'Missing camera settings' }
    if ($editor.TplinkAutoplay.SelectedValue -ne '0') { throw 'Missing manual playback preference' }
    if ($editor.AgentCamera.SelectedValue -ne 'read') { throw 'Missing camera permission' }
    if ($editor.VisionMinutes.Text -ne '0' -or $editor.VisionStatus.Text -notlike '*gpt-4.1-mini*百炼已配置*') { throw 'Missing summary setting' }
    if ($editor.ContextChars.Text -ne '24000') { throw 'Missing saved chat context' }
    $editor.ContextChars.Text = ''
    Press-PanelButton $editor.Save
    Press-PanelButton $ui.NavModel
    if ($editor.ContextChars.Text -ne '16000') { throw 'Cannot restore chat context default' }
    $editor.ContextChars.Text = '12000'
    if ($editor.ActivityMinutes.Text -ne '12') { throw 'Missing saved activity interval' }
    Press-PanelButton $ui.NavGeneral
    $editor.ActivityMode.SelectedValue = 'manual'
    $editor.LanIp.Clear()
    $editor.AndroidCert.Clear()
    if ($editor.AgentCamera.SelectedValue -ne 'read') { throw 'Child activity changed camera permission' }
    if ($editor.VisionMinutes.Text -ne '0') { throw 'Child activity changed vision minutes' }
    $editor.VisionMinutes.Text = '30'
    $editor.AgentCamera.SelectedValue = 'ptz'
    $editor.CameraLayout.SelectedValue = 'tabs'
    $editor.TplinkAutoplay.SelectedValue = '1'
    $editor.TplinkPtz.SelectedValue = '1'
    $editor.KudoudingPtz.SelectedValue = '1'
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
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_CAMERA_LAYOUT=tabs/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_TPLINK_AUTOPLAY=1/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_TPLINK_PTZ=1/)
  assert.deepEqual((await readFile(config, 'utf8')).split(/\r?\n/).filter(row => row.includes('KUDOUDING')),
    ['HOUSEHOLD_KUDOUDING_PTZ=1'])
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_HOME_PRESENCE=0/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_AGENT_CAMERA=ptz/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_VISION_CONTEXT_MINUTES=30/)
  assert.doesNotMatch(await readFile(config, 'utf8'), /HOUSEHOLD_(LAN_IPV4|LAN_TLS_DIR|ANDROID_CERT_SHA256)=/)
  assert.doesNotMatch(await readFile(config, 'utf8'), /10000000000|001234|PHILIPS|Demo轻轻松松|New password|Cancelled demo|HAIMABABI|rtsp:|test-mask/)
})
