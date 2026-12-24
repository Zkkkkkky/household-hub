import test from 'node:test'
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { parseEnv, promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createAssistantAccounts } from './auth/assistant-accounts.mjs'
import { createRemoteComputers } from './auth/remote-computers.mjs'
import { createTrustedPhones } from './auth/trusted-phones.mjs'
import { transferSettings } from './transfers/settings.mjs'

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
    'HOUSEHOLD_PAGE_PORT=12345', 'HOUSEHOLD_REMOTE_ORIGIN=https://home.example.com:8443',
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
    "import { existsSync as fixtureExists, readFileSync as fixtureRead } from 'node:fs'",
    // Never forward a fixture key over the network. Exercise the real desktop
    // CLI, provider selection and balance parsing with only a synthetic reply.
    "const balanceMode = fixtureExists('balance-mode') && fixtureRead('balance-mode', 'utf8')",
    "if (balanceMode === 'empty') Object.assign(process.env, { HOUSEHOLD_AGENT_API_KEY: '', DASHSCOPE_API_KEY: '' })",
    'globalThis.fetch = async (url, options) => {',
    "  if (url !== 'https://api.deepseek.com/user/balance' || options.headers.Authorization !== 'Bearer test-a01') throw new Error()",
    "  if (balanceMode === 'error') return new Response(null, {status: 401})",
    '  return Response.json({ is_available: true, balance_infos: [',
    "    {currency:'CNY', total_balance:'12.34', granted_balance:'2.34', topped_up_balance:'10.00'},",
    "    {currency:'USD', total_balance:'0.50', granted_balance:'0.50', topped_up_balance:'0.00'},",
    '  ]})',
    '}',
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
    const second = 'member:' + 'b'.repeat(64)
    accounts.rememberMember(first, 'A 家长')
    accounts.rememberMember(second, 'B 家人')
    const assistant = await accounts.provision(first, { name: '小绿', password: 'Original demo' })
    let time = Date.UTC(2026, 10, 8, 3, 14)
    const computers = createRemoteComputers(db, { now: () => time })
    const origin = 'https://example.test'
    const other = computers.issue({ origin, owner: second, credentialId: 'other-key', device: 'Safari · macOS' })
    time += 3600000
    computers.rotate(other.token, origin, other)
    time += 3600000
    computers.issue({ origin, owner: first, assistant, credentialId: 'test-key', device: 'Chrome · Windows' })
    const phones = createTrustedPhones(db, { now: () => time })
    for (const scope of ['home', 'remote']) {
      const registration = phones.issue({
        scope, origin: scope === 'home' ? 'https://192.168.50.100:8766' : origin,
        owner: first, assistant, binding: 'b'.repeat(64), device: '测试手机',
        publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      })
      time += 3600000
      if (scope === 'remote') phones.rotate(registration)
    }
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
  // Keep the browser grants in this fixture valid regardless of wall-clock
  // time. Exercise the real list and revoke operations, including read errors.
  await mkdir(join(root, 'web', 'auth'), { recursive: true })
  await writeFile(join(root, 'web', 'auth', 'remote-computers.mjs'), `
    import { existsSync } from 'node:fs'
    import { createRemoteComputers as create } from ${JSON.stringify(new URL('./auth/remote-computers.mjs', import.meta.url).href)}
    export function createRemoteComputers(db) {
      if (existsSync('unavailable-computers')) throw new Error('private-error')
      return create(db, { now: () => Date.UTC(2026, 10, 9) })
    }
  `)
  await writeFile(join(root, 'web', 'auth', 'trusted-phones.mjs'), `
    export { createTrustedPhones } from ${JSON.stringify(new URL('./auth/trusted-phones.mjs', import.meta.url).href)}
  `)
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
  // Exercise the masked local pairing form against a private mock. It never
  // contacts a console and stores only the test revision and access flags.
  await writeFile(join(root, 'web', 'ps5-settings.mjs'), `
    import assert from 'node:assert/strict'
    import { existsSync, readFileSync, writeFileSync } from 'node:fs'
    assert.equal(process.argv.length, 2)
    const file = 'test-ps5.json'
    let state = existsSync(file) ? JSON.parse(readFileSync(file)) : { paired: false, remote: false, revision: '0' }
    let data = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) data += chunk
    const req = JSON.parse(data)
    if (req.op === 'pair') {
      assert.deepEqual(req, { op: 'pair', revision: state.revision, host: '192.168.50.75',
        accountId: '12345678901234567', pin: req.pin, remote: state.revision !== '0',
        ...(state.revision !== '0' && { standby: true }) })
      if (req.pin !== '00124567') { console.log(JSON.stringify({ error: '配对码已失效' })); process.exit(0) }
      state = { paired: true, remote: req.remote, standby: req.standby, revision: String(+state.revision + 1) }
    } else if (req.op === 'upgrade') {
      assert.deepEqual(req, { op: 'upgrade', revision: state.revision, accountId: '12345678901234567', pin: '00124567' })
      state = { ...state, standby: true, revision: String(+state.revision + 1) }
    } else if (req.op === 'disableStandby') {
      assert.deepEqual(req, { op: 'disableStandby', revision: state.revision })
      state = { ...state, standby: false, revision: String(+state.revision + 1) }
    } else if (req.op === 'remove') {
      assert.deepEqual(req, { op: 'remove', revision: state.revision })
      state = { paired: false, remote: false, revision: String(+state.revision + 1) }
    } else assert.deepEqual(req, { op: 'status' })
    writeFileSync(file, JSON.stringify(state))
    console.log(JSON.stringify({ ...state, message: '测试状态' }))
  `)
  await writeFile(join(root, 'web', 'psn-settings.mjs'), `
    import assert from 'node:assert/strict'
    import { existsSync, readFileSync, writeFileSync } from 'node:fs'
    assert.equal(process.argv.length, 2)
    const file = 'test-psn.json'
    const state = existsSync(file) ? JSON.parse(readFileSync(file)) : { connected: false, revision: '0' }
    let data = ''
    for await (const chunk of process.stdin) data += chunk
    const req = JSON.parse(data)
    if (req.op === 'connect') {
      assert.deepEqual(req, { op: 'connect', revision: state.revision, npsso: req.npsso })
      if (req.npsso === 'synthetic-expired'.padEnd(64, '_')) { console.log(JSON.stringify({ error: '授权已失效' })); process.exit(0) }
      assert.equal(req.npsso, ('synthetic-token-' + state.revision).padEnd(64, '_'))
      state.connected = true
    } else if (req.op === 'remove') {
      assert.deepEqual(req, { op: 'remove', revision: state.revision })
      state.connected = false
    } else assert.deepEqual(req, { op: 'status' })
    if (req.op !== 'status') state.revision = String(+state.revision + 1)
    writeFileSync(file, JSON.stringify(state))
    console.log(JSON.stringify({ ...state, message: '测试授权状态' }))
  `)
  await writeFile(join(root, 'web', 'devices', 'lan-probes.mjs'), `
    import assert from 'node:assert/strict'
    export async function probeLanDevices(config) {
      assert.equal(process.argv.length, 2)
      assert.deepEqual(config, { ps5: true, uuSsid: '测试加速盒', gateways: ['192.168.50.1', '192.168.50.2'],
        gameMonitor: true, gamePsn: true })
      return [
        { kind: 'ps5', index: 0, status: '待机中' },
        { kind: 'uu', index: 0, status: '热点可见', detail: '无法确认加速状态。' },
        { kind: 'gateway', index: 0, status: '局域网可达', detail: '时延均值 1 毫秒。' },
        { kind: 'gateway', index: 1, status: '无响应' },
      ]
    }
  `)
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
    [pscustomobject]@{Dashboard=$values[0]; Assistant=$values[1]; Transfers=$values[2]; AndroidBrowserLogin=$values[3]}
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
    function Wait-PanelPs5Action {
        if (!$editor.Ps5Job -or $editor.Ps5Panel.IsEnabled -or !$editor.Ps5Timer.IsEnabled) { throw 'Missing PS5 busy state' }
        if ($editor.Ps5Account.Password -or $editor.Ps5Pin.Password) { throw 'PS5 credentials left after submission' }
        if (!$editor.Ps5Job.Process.WaitForExit(5000)) { throw 'PS5 action timed out' }
        Complete-PanelPs5Action
        if (!$editor.Ps5Panel.IsEnabled -or $editor.Ps5Timer.IsEnabled) { throw 'Stuck checking PS5' }
    }
    function Wait-PanelPsnAction {
        if (!$editor.PsnJob -or $editor.PsnPanel.IsEnabled -or !$editor.PsnTimer.IsEnabled) { throw 'Missing PSN busy state' }
        if ($editor.PsnToken.Password) { throw 'PSN token left after submission' }
        if (!$editor.PsnJob.Process.WaitForExit(5000)) { throw 'PSN action timed out' }
        Complete-PanelPsnAction
        if (!$editor.PsnPanel.IsEnabled -or $editor.PsnTimer.IsEnabled) { throw 'Stuck checking PSN' }
    }
    function Wait-PanelBalances {
        if (!$editor.BalanceJob -or $editor.BalanceRefresh.IsEnabled -or !$editor.BalanceTimer.IsEnabled) { throw 'Balance check did not start' }
        if (!$editor.BalanceJob.Process.WaitForExit(5000) -or !$editor.BalanceJob.Response.Wait(5000)) { throw 'Balance check timed out' }
        Complete-PanelBalances
        if (!$editor.BalanceRefresh.IsEnabled -or $editor.BalanceTimer.IsEnabled) { throw 'Stuck checking balance' }
    }
    function Press-PanelButton($button) {
        $button.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
        if ($editor.Ps5Job) { Wait-PanelPs5Action }
        if ($editor.PsnJob) { Wait-PanelPsnAction }
        if ($editor.LanJob) {
            if ($editor.LanPanel.IsEnabled -or !$editor.LanTimer.IsEnabled) { throw 'Missing LAN check busy state' }
            if (!$editor.LanJob.Process.WaitForExit(5000)) { throw 'LAN check timed out' }
            Complete-PanelLanCheck
            if (!$editor.LanPanel.IsEnabled -or $editor.LanTimer.IsEnabled) { throw 'Stuck checking LAN' }
        }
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
                'AccountAppStatus','AccountAuthorize','AccountDisconnect','AccountList','AccountRefresh','AccountNew','AccountReset','AccountDelete','AccountAccess','AccountPhones','AccountComputers'
            } elseif ($editor.AccountMode -in 'computers','phones') {
                'TrustPanel','TrustCount','TrustRefresh','TrustList','TrustHint','TrustEmpty','TrustRevoke'
            } elseif ($editor.AccountMode -eq 'access') {
                'GrantScope','GrantOwner','GrantMember','GrantSearch','GrantList','GrantDefault','GrantVisible','GrantPreview','GrantControl','GrantVision','AccountSubmit'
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
            $editor.SearchKey.Password -or $editor.DaemonKey.Password -or
            $editor.Ps5Account.Password -or $editor.Ps5Pin.Password -or $editor.Ps5Host.Text -or $editor.PsnToken.Password -or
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
        $file = [IO.File]::Create((Join-Path $env:HOUSEHOLD_PANEL_PREVIEW ($previewName + '.png')))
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
    if ($editor.AccountList.SelectedItem -or !$editor.AccountPhones.IsEnabled) { throw 'Phone list depends on selected account' }
    Press-PanelButton $editor.AccountPhones
    if ($ui.PageTitle.Text -ne '可信手机' -or $editor.TrustList.Items.Count -ne 2 -or
        $editor.AccountSubmit.Visibility -ne 'Collapsed' -or $editor.TrustRevoke.IsEnabled -or
        $editor.TrustHint.Text -notlike '*分别授权*长期有效*' -or $editor.AccountMessage.Text -notlike '*立即断开*') {
        throw "Incorrect trusted phone directory: $($editor.AccountMessage.Text)"
    }
    $remotePhone = $editor.TrustList.Items[0]
    $homePhone = $editor.TrustList.Items[1]
    if ($remotePhone.title -notlike '*小绿*测试手机*' -or $remotePhone.shortId -cne $remotePhone.id.Substring(0,8) -or
        $remotePhone.period -notlike '*公网*长期有效*添加*2026-11-*' -or $remotePhone.usage -notlike '*最近使用*2026-11-*' -or
        $homePhone.period -notlike '*家庭 HTTPS*' -or $homePhone.id -eq $remotePhone.id) { throw 'Missing phone metadata' }
    $editor.TrustList.SelectedIndex = 0
    if (!$editor.TrustRevoke.IsEnabled) { throw 'Cannot revoke a selected phone' }
    Check-PanelLayout 'trusted phones compact' 710 420 'phones-compact'
    Check-PanelLayout 'trusted phones' 804 565 'phones'
    $state.Confirm = 'No'
    Press-PanelButton $editor.TrustRevoke
    Press-PanelButton $editor.TrustRefresh
    if ($editor.TrustList.Items.Count -ne 2 -or $editor.TrustRevoke.IsEnabled) { throw 'Cancelled phone revocation changed trust' }
    $editor.TrustList.SelectedIndex = 0
    $state.Confirm = 'Yes'
    Press-PanelButton $editor.TrustRevoke
    if ($editor.TrustList.Items.Count -ne 1 -or $editor.TrustList.Items[0].id -ne $homePhone.id -or
        $editor.AccountMessage.Text -notlike '*已撤销*立即断开*' -or $editor.TrustRevoke.IsEnabled) { throw 'Wrong phone trust revoked' }
    Press-PanelButton $editor.AccountBack
    if ($editor.TrustList.Items.Count -or $editor.AccountMode -ne 'list' -or $ui.Draft.Visibility -eq 'Visible') {
        throw 'Phone trust remained after leaving its directory'
    }
    if ($editor.AccountList.SelectedItem -or !$editor.AccountComputers.IsEnabled) { throw 'Computer list depends on selected account' }
    Press-PanelButton $editor.AccountComputers
    if ($ui.PageTitle.Text -ne '公网可信电脑' -or $editor.TrustList.Items.Count -ne 2 -or
        $editor.AccountSubmit.Visibility -ne 'Collapsed' -or $editor.TrustRevoke.IsEnabled -or
        $editor.TrustHint.Text -notlike '*默认不记住*30 天*退出登录*锁定*' -or
        $editor.AccountMessage.Text -notlike '*立即断开*') {
        throw "Incorrect trusted computer directory: $($editor.AccountMessage.Text)"
    }
    $firstComputer = $editor.TrustList.Items[0]
    $secondComputer = $editor.TrustList.Items[1]
    if ($firstComputer.title -notlike '*小绿*Chrome*Windows*' -or $firstComputer.usage -notlike '*尚未恢复*' -or
        $secondComputer.title -notlike '*家庭成员*Safari*macOS*' -or $secondComputer.usage -notlike '*上次恢复*2026-11-*' -or
        $secondComputer.period -notlike '*开始*2026-11-*到期*2026-12-*') { throw 'Missing login metadata' }
    $editor.TrustList.SelectedIndex = 0
    if (!$editor.TrustRevoke.IsEnabled) { throw 'Cannot revoke a selected computer' }
    Check-PanelLayout 'trusted computers compact' 710 420 'computers-compact'
    Check-PanelLayout 'trusted computers' 804 565 'computers'
    $state.Confirm = 'No'
    Press-PanelButton $editor.TrustRevoke
    Press-PanelButton $editor.TrustRefresh
    if ($editor.TrustList.Items.Count -ne 2 -or $editor.TrustRevoke.IsEnabled) { throw 'Cancelled revocation changed a record' }
    $editor.TrustList.SelectedIndex = 1
    $state.Confirm = 'Yes'
    Press-PanelButton $editor.TrustRevoke
    if ($editor.TrustList.Items.Count -ne 1 -or $editor.TrustList.Items[0].id -ne $firstComputer.id -or
        $editor.AccountMessage.Text -notlike '*已撤销*' -or $editor.TrustRevoke.IsEnabled) { throw 'Revoked the wrong record' }
    $editor.TrustList.SelectedIndex = 0
    $fault = Join-Path $Root 'unavailable-computers'
    [IO.File]::WriteAllText($fault, 'unavailable')
    Press-PanelButton $editor.TrustRefresh
    if ($editor.TrustRevoke.IsEnabled -or $editor.TrustList.Items.Count -or $editor.AccountMessage.Text -like '*private-error*' -or
        $editor.TrustEmpty.Text -notlike '*刷新*') { throw 'Failed refresh left stale computer actions or exposed a raw error' }
    Remove-Item -LiteralPath $fault
    Press-PanelButton $editor.TrustRefresh
    $editor.TrustList.SelectedIndex = 0
    Press-PanelButton $editor.TrustRevoke
    if ($editor.TrustEmpty.Visibility -ne 'Visible' -or $editor.TrustList.Items.Count -or
        $editor.TrustEmpty.Text -ne '暂无可信电脑。') { throw 'Missing empty trusted computer list' }
    Press-PanelButton $editor.AccountBack
    if ($editor.AccountMode -ne 'list' -or $editor.AccountList.Items.Count -ne 1 -or $ui.Draft.Visibility -eq 'Visible') {
        throw 'Computer management altered an account or the configuration draft'
    }
    Press-PanelButton $editor.AccountPhones
    if ($editor.TrustList.Items.Count -ne 1 -or $editor.TrustList.Items[0].id -ne $homePhone.id) {
        throw 'Computer revocation changed trusted phones'
    }
    $editor.TrustList.SelectedIndex = 0
    Press-PanelButton $editor.TrustRevoke
    if ($editor.TrustEmpty.Visibility -ne 'Visible' -or $editor.TrustList.Items.Count -or
        $editor.TrustEmpty.Text -ne '暂无可信手机。') { throw 'Missing empty trusted phone list' }
    Press-PanelButton $editor.AccountBack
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
    if ($editor.Balances.IsExpanded -or $editor.BalanceJob -or $editor.BalanceList.Items.Count) { throw 'Balance check started without opt-in' }
    $balanceMode = Join-Path $Root 'balance-mode'
    [IO.File]::WriteAllText($balanceMode, 'rows')
    $editor.Balances.IsExpanded = $true
    Wait-PanelBalances
    if ($editor.BalanceList.Items.Count -ne 2 -or $editor.BalanceStatus.Text -or $ui.Draft.Visibility -eq 'Visible') {
        throw "Missing balances or dirty settings: $($editor.BalanceStatus.Text)"
    }
    Check-PanelLayout 'balances' 804 565 'balances'
    Check-PanelLayout 'compact balances' 710 460 'balances-compact'
    Check-PanelBounds 'Balance refresh' $editor.BalanceRefresh $window.Content ([Windows.Rect]::new(0,0,710,393))
    $firstRow = $editor.BalanceList.ItemContainerGenerator.ContainerFromIndex(0)
    $rowTemplate = $editor.BalanceList.ItemTemplate
    $billing = $rowTemplate.FindName('Billing', $firstRow)
    Check-PanelBounds 'Balance link' $billing $window.Content ([Windows.Rect]::new(0,0,710,393))
    if ($rowTemplate.FindName('BalanceValue', $firstRow).Text -notlike '*CNY 12.34*USD 0.50*' -or
        $rowTemplate.FindName('KeyName', $firstRow).Text -notlike '*DeepSeek*••••' -or
        $rowTemplate.FindName('EditBalance', $firstRow).Visibility -ne 'Collapsed' -or
        $rowTemplate.FindName('CreditGrants', $firstRow).Visibility -ne 'Collapsed' -or
        $editor.BalanceList.Items[1].amount -notlike '*不支持*' -or $editor.BalanceList.Items[1].title -notlike '*百炼*') {
        throw 'Missing amount, mask or service name'
    }
    Press-PanelButton $billing
    if ($state.LastCommand.Trim() -ne 'https://platform.deepseek.com/usage') { throw 'Wrong billing link' }
    $state.LastCommand = ''
    $savedRevision = $editor.Document.revision
    $editor.Document.revision = 'expired'
    Press-PanelButton $editor.BalanceRefresh
    Wait-PanelBalances
    if ($editor.BalanceList.Items.Count -or $editor.BalanceStatus.Text -notlike '*配置已被修改*') { throw 'Stale balances after refresh' }
    $editor.Document.revision = $savedRevision
    [IO.File]::WriteAllText($balanceMode, 'error')
    Press-PanelButton $editor.BalanceRefresh
    Wait-PanelBalances
    if ($editor.BalanceList.Items[0].amount -ne '查询失败' -or $editor.BalanceList.Items[1].title -notlike '*百炼*') {
        throw 'Missing partial balance query error'
    }
    [IO.File]::WriteAllText($balanceMode, 'empty')
    Press-PanelButton $editor.BalanceRefresh
    Wait-PanelBalances
    if ($editor.BalanceList.Items.Count -or $editor.BalanceStatus.Text -notlike '*暂无*') { throw 'Missing balance empty state' }
    [IO.File]::WriteAllText($balanceMode, 'rows')
    $editor.Balances.IsExpanded = $false
    $null = $editor.Model.ApplyTemplate()
    $inputModel = $editor.Model.Template.FindName('PART_EditableTextBox', $editor.Model)
    if (!$editor.Model.IsEditable -or !$inputModel -or $inputModel.Visibility -ne 'Visible' -or
        $editor.Model.Items -notcontains 'deepseek-flash') { throw 'Missing editable model selector' }
    $inputModel.Text = 'team/model@v2'
    if ($editor.Model.Text -ne 'team/model@v2' -or $ui.Draft.Visibility -ne 'Visible') { throw 'Custom ID did not update the draft' }
    $editor.Model.SelectedItem = 'deepseek-flash'
    if ($editor.Model.Text -ne 'deepseek-flash' -or $ui.Draft.Visibility -eq 'Visible') { throw 'Restoring a model left a draft' }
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
    $pairing = Join-Path $Root 'runtime/tplink-camera.dpapi'
    [IO.File]::WriteAllText($pairing, 'dummy-pairing')
    $nurseryPairing = Join-Path $Root 'runtime/kudouding.dpapi'
    [IO.File]::WriteAllText($nurseryPairing, 'dummy-nursery')
    if ($editor.AccountAccess.IsEnabled) { throw 'Device permissions require a selected account' }
    $editor.AccountList.SelectedIndex = 0
    Press-PanelButton $editor.AccountAccess
    if ($editor.AccountMode -ne 'access' -or $editor.GrantOwner.Text -ne '小绿' -or
        $editor.GrantScope.SelectedValue -ne 'remote' -or $editor.GrantList.Items.Count -ne 10 -or
        $editor.AccountMessage.Text -notlike '*酷豆丁*') {
        throw "Missing device authorization directory: $($editor.AccountMessage.Text)"
    }
    $editor.GrantSearch.Text = 'TP-LINK'
    if ($editor.GrantList.Items.Count -ne 1 -or $editor.GrantVisible.IsChecked -or $editor.GrantPreview.IsChecked -or
        !$editor.GrantPreview.IsEnabled -or $editor.GrantControl.IsEnabled -or $editor.GrantVision.IsEnabled -or
        $editor.GrantDefault.IsEnabled -or $editor.AccountSubmit.IsEnabled) { throw 'Wrong remote camera grant defaults' }
    $editor.GrantPreview.IsChecked = $true
    Press-PanelButton $editor.GrantPreview
    if (!$editor.GrantVisible.IsChecked -or !$editor.AccountSubmit.IsEnabled -or $editor.GrantScope.IsEnabled -or
        $editor.GrantList.SelectedItem.status -ne '未保存') { throw 'Missing preview draft' }
    Check-PanelLayout 'remote preview authorization' 710 420 'account-access-compact'
    Press-PanelButton $editor.AccountSubmit
    if (!$editor.GrantPreview.IsChecked -or !$editor.GrantDefault.IsEnabled -or $editor.AccountSubmit.IsEnabled -or
        $editor.GrantControl.IsEnabled -or $editor.GrantVision.IsEnabled -or $editor.AccountMessage.Text -notlike '*已保存*') {
        throw "Remote camera authorization failed: $($editor.AccountMessage.Text)"
    }
    $editor.GrantSearch.Text = '酷豆丁'
    if ($editor.GrantList.Items.Count -ne 1 -or $editor.GrantVisible.IsChecked -or $editor.GrantPreview.IsChecked -or
        !$editor.GrantPreview.IsEnabled -or $editor.GrantControl.IsEnabled -or $editor.GrantVision.IsEnabled) {
        throw 'Kudouding inherited dual camera access or has non-preview permissions'
    }
    $editor.GrantPreview.IsChecked = $true
    Press-PanelButton $editor.GrantPreview
    Press-PanelButton $editor.AccountSubmit
    if (!$editor.GrantVisible.IsChecked -or !$editor.GrantPreview.IsChecked -or !$editor.GrantDefault.IsEnabled -or
        $editor.GrantControl.IsEnabled -or $editor.GrantVision.IsEnabled -or $editor.AccountSubmit.IsEnabled) {
        throw 'Failed to save remote Kudouding preview'
    }
    $editor.GrantScope.SelectedValue = 'home'
    $editor.GrantSearch.Text = '双摄'
    if (!$editor.GrantControl.IsChecked -or !$editor.GrantVisible.IsChecked -or !$editor.GrantPreview.IsChecked -or
        $editor.GrantVision.IsEnabled -or $editor.GrantDefault.IsEnabled) { throw 'Home scope inherited remote permissions' }
    $editor.GrantVisible.IsChecked = $false
    Press-PanelButton $editor.GrantVisible
    if ($editor.GrantPreview.IsChecked -or $editor.GrantControl.IsChecked -or $editor.GrantControl.IsEnabled) {
        throw 'Hiding a camera kept control or preview enabled'
    }
    $editor.GrantSearch.Text = '台灯'
    $editor.GrantVisible.IsChecked = $false
    Press-PanelButton $editor.GrantVisible
    if ($editor.GrantChanges.Count -ne 2) { throw 'Search discarded permission edits' }
    Press-PanelButton $editor.AccountSubmit
    if ($editor.GrantVisible.IsChecked -or $editor.AccountSubmit.IsEnabled -or !$editor.GrantDefault.IsEnabled) {
        throw "Empty grants lost on save: $($editor.AccountMessage.Text)"
    }
    $editor.GrantScope.SelectedValue = 'remote'
    $editor.GrantSearch.Text = '酷豆丁'
    if (!$editor.GrantPreview.IsChecked) { throw 'Remote Kudouding permission not persisted' }
    $editor.GrantPreview.IsChecked = $false
    Press-PanelButton $editor.GrantPreview
    Press-PanelButton $editor.AccountSubmit
    if ($editor.GrantVisible.IsChecked -or $editor.GrantPreview.IsChecked -or $editor.AccountSubmit.IsEnabled) {
        throw 'Kudouding preview not revoked'
    }
    $editor.GrantSearch.Text = '双摄'
    if (!$editor.GrantPreview.IsChecked) { throw 'Remote permission not persisted' }
    Press-PanelButton $editor.GrantDefault
    if ($editor.GrantVisible.IsChecked -or $editor.GrantPreview.IsChecked -or !$editor.AccountSubmit.IsEnabled) {
        throw 'Restoring remote defaults did not hide dual camera'
    }
    Press-PanelButton $editor.AccountSubmit
    if ($editor.GrantDefault.IsEnabled -or $editor.GrantPreview.IsChecked) { throw 'Default grant not restored' }
    $editor.GrantSearch.Clear()
    Save-PanelPreview 'account-access'
    Press-PanelButton $editor.AccountBack
    if ($editor.GrantList.Items.Count -or $editor.GrantOwner.Text -or $editor.ContextChars.Text -ne '24500' -or
        $editor.AccountMode -ne 'list' -or $state.LastCommand) { throw 'Permissions interfered with settings or account navigation' }
    Remove-Item -LiteralPath $pairing
    Remove-Item -LiteralPath $nurseryPairing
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
    if ($editor.PhoneLan.Text -notlike '*未启用' -or $editor.PhoneRemote.Text -notlike '*https://home.example.com:8443' -or
        $editor.LanIp.Text -or $editor.LanTlsDir.Text -or $editor.AndroidCert.Text -or
        $editor.AndroidStatus.Text -ne '未配置') { throw 'Unexpected phone settings' }
    if ($editor.AndroidBrowserLogin.SelectedValue -ne '0' -or
        $editor.AndroidBrowserStatus.Text -notlike '*运行状态待确认*已保存为关闭*' -or
        $view.FindName('AndroidBrowserHint').Text -notlike '*重启看板*覆盖安装 1.2.1*返回本机 App*') {
        throw 'Missing Android browser login defaults or guidance'
    }
    $editor.AndroidBrowserLogin.SelectedValue = '1'
    if ($editor.AndroidBrowserStatus.Text -notlike '*需填写 APK 指纹*' -or $ui.Draft.Visibility -ne 'Visible') {
        throw 'Missing prerequisite in Android browser login draft'
    }
    foreach ($size in @(@(710,460,393,'-compact'),@(804,565,498,''))) {
        Check-PanelLayout 'Browser login reflow' $size[0] $size[1] $null
        $offset = $view.FindName('AndroidBrowserRow').TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
        $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 6)
        Check-PanelLayout 'Browser login settings' $size[0] $size[1] ('AndroidBrowserLogin' + $size[3])
        foreach ($id in 'AndroidBrowserLogin','AndroidBrowserStatus','AndroidBrowserHint') {
            Check-PanelBounds "Browser login / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
        }
    }
    $editor.AndroidBrowserLogin.SelectedValue = '0'
    if ($ui.Draft.Visibility -eq 'Visible') { throw 'Reverting browser login left a draft' }
    $editor.LanIp.Text = '192.168.50.42'
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing phone draft' }
    $editor.LanIp.Clear()
    if ($editor.TransferEnabled.SelectedValue -ne '1' -or $editor.TransferMaxFileMB.Text -ne '100' -or
        $editor.TransferQuotaMB.Text -ne '1024' -or $editor.TransferRetentionHours.Text -ne '72' -or
        $editor.TransferPage.IsEnabled -or $editor.TransferStatus.Text -notlike '*运行状态待确认*') { throw 'Wrong transfer defaults' }
    Check-PanelState 'ready,ready,0' '运行中' $true $false $true
    if ($editor.TransferPage.IsEnabled -or $editor.TransferStatus.Text -notlike '*当前已关闭*重启后开启*') {
        throw 'Confused live and saved transfer switches'
    }
    Check-PanelState 'ready,ready,1,0' '运行中' $true $false $true
    if ($editor.AndroidBrowserStatus.Text -notlike '*当前已关闭*已保存为关闭*') { throw 'Missing disabled browser login status' }
    if (!$editor.TransferPage.IsEnabled -or $editor.TransferStatus.Text -notlike '*当前已开启*需配置家庭 HTTPS*') {
        throw 'Missing transfer status'
    }
    foreach ($size in @(@(710,460,393,'-compact'),@(804,565,498,''))) {
        Check-PanelLayout 'Transfer reflow' $size[0] $size[1] $null
        $offset = $view.FindName('TransferPanel').TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
        $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 2)
        Check-PanelLayout 'Transfer settings' $size[0] $size[1] ('TransferPanel' + $size[3])
        foreach ($id in 'TransferPage','TransferStatus','TransferEnabled','TransferMaxFileMB','TransferQuotaMB','TransferRetentionHours') {
            Check-PanelBounds "Transfer / $id" $editor[$id] $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
        }
    }
    Press-PanelButton $editor.TransferPage
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#transfers' -or $ui.Draft.Visibility -eq 'Visible') {
        throw 'Transfer shortcut must open the local dashboard without editing settings'
    }
    $state.LastCommand = ''
    if ($editor.TaskAgent.SelectedValue -ne '1' -or $editor.TaskPush.SelectedValue -ne '1' -or
        $editor.TaskLimit.Text -ne '12' -or $editor.TaskTimeout.Text -ne '90' -or $editor.TaskSearch.SelectedValue -ne '0' -or
        $editor.TaskStatus.Text -notlike '*对话模型已配置*设备巡检需配置令牌*联网搜索已关闭*手机通知需家庭 HTTPS*' -or
        $editor.SearchKey -isnot [Windows.Controls.PasswordBox] -or $editor.DaemonKey -isnot [Windows.Controls.PasswordBox]) {
        throw 'Wrong task defaults'
    }
    foreach ($size in @(@(710,460,393,'-compact'),@(804,565,498,''))) {
        Check-PanelLayout 'Task reflow' $size[0] $size[1] $null
        foreach ($section in 'TaskPanel','TaskSources') {
            $offset = $view.FindName($section).TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
            $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 2)
            Check-PanelLayout 'Task settings' $size[0] $size[1] ($section + $size[3])
            $fields = if ($section -eq 'TaskPanel') { 'TaskPage','TaskStatus','TaskAgent','TaskPush','TaskPushHint','TaskLimit','TaskTimeout' }
                else { 'DaemonKey','DaemonClear','DaemonMask','TaskSearch','SearchKey','SearchClear','SearchMask' }
            foreach ($id in $fields) {
                Check-PanelBounds "Tasks / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
            }
        }
    }
    Press-PanelButton $view.FindName('TaskPage')
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#tasks' -or $ui.Draft.Visibility -eq 'Visible') {
        throw 'Task shortcut must open the local dashboard without editing settings'
    }
    $state.LastCommand = ''
    foreach ($name in 'TaskAgent','TaskPush','TaskSearch','TransferEnabled') {
        $old = $editor[$name].SelectedValue
        $editor[$name].SelectedValue = if ($old -eq '1') { '0' } else { '1' }
        if ($ui.Draft.Visibility -ne 'Visible') { throw "Missing draft for $name" }
        if ($name -eq 'TaskPush' -and $editor.TaskPushHint.Text -notlike '*撤销全家*') { throw 'No push revocation warning' }
        $editor[$name].SelectedValue = $old
        if ($ui.Draft.Visibility -eq 'Visible') { throw "Stuck draft for $name" }
    }
    $editor.SearchKey.Password = 'test-new'
    if ($ui.Draft.Visibility -ne 'Visible' -or $editor.SearchHint.Visibility -ne 'Collapsed') { throw 'Missing task key draft' }
    $editor.SearchKey.Clear()
    if ($ui.Draft.Visibility -eq 'Visible') { throw 'Stuck task key draft' }
    if ($editor.LanPs5.SelectedValue -ne '0' -or $editor.LanUuSsid.Text -or $editor.LanGateways.Text -or
        $editor.LanStatus.Visibility -eq 'Visible') { throw 'Unexpected LAN defaults' }
    if ($editor.GameMonitor.SelectedValue -ne '0' -or $editor.GamePsn.SelectedValue -ne '0' -or
        $editor.GameStatus.Text -notlike '*局域网发现*' -or $editor.PsnAccess.IsExpanded -or
        (Test-Path -LiteralPath (Join-Path $Root 'test-psn.json'))) { throw 'Unexpected game defaults' }
    foreach ($id in 'GameMonitor','GamePsn') {
        $editor[$id].SelectedValue = '1'
        if ($ui.Draft.Visibility -ne 'Visible') { throw "Missing game draft for $id" }
        $editor[$id].SelectedValue = '0'
        if ($ui.Draft.Visibility -eq 'Visible') { throw "Stuck game draft for $id" }
    }
    $editor.LanPs5.SelectedValue = '1'
    $editor.GameMonitor.SelectedValue = $editor.GamePsn.SelectedValue = '1'
    Press-PanelButton $editor.GamePage
    if ($state.LastCommand.Trim() -ne 'http://127.0.0.1:12345/#devices') { throw 'Missing game dashboard link' }
    if ($ui.Draft.Visibility -ne 'Visible') { throw 'Missing PS5 draft' }
    if ($editor.Ps5Wake.IsExpanded -or (Test-Path -LiteralPath (Join-Path $Root 'test-ps5.json'))) { throw 'PS5 status should be lazy' }
    $editor.Ps5Wake.IsExpanded = $true
    Wait-PanelPs5Action
    if ($editor.Ps5Form.Visibility -eq 'Visible' -or $editor.Ps5EnableHint.Visibility -ne 'Visible') {
        throw 'Unsaved discovery should not permit pairing'
    }
    $editor.Ps5Wake.IsExpanded = $false
    $editor.LanUuSsid.Text = '测试加速盒'
    $editor.LanGateways.Text = '127.0.0.1'
    Press-PanelButton $editor.LanCheck
    if ($editor.LanStatus.Text -notlike '*IPv4*') { throw 'Invalid LAN target accepted' }
    $editor.LanGateways.Text = '192.168.50.1,192.168.50.2'
    if ($editor.LanStatus.Text) { throw 'Stale LAN status after edit' }
    $editor.City.Text = '临时'
    Press-PanelButton $editor.LanCheck
    if ($editor.LanStatus.Text -notlike '*PS5*待机中*加速盒*无法确认加速状态*电信主网关*1 毫秒*电信子网关 1*无响应*' -or
        $editor.City.Text -ne '临时' -or $ui.Draft.Visibility -ne 'Visible') { throw 'LAN preview failed or lost draft' }
    $editor.City.Text = '杭州'
    foreach ($size in @(@(710,460,393,'lan-compact'),@(804,565,498,'lan'))) {
        Check-PanelLayout 'LAN reflow' $size[0] $size[1] $null
        $offset = $editor.LanPanel.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
        $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 2)
        Check-PanelLayout 'LAN settings' $size[0] $size[1] $size[3]
        foreach ($id in 'LanPs5','LanUuSsid','LanGateways','LanCheck') {
            Check-PanelBounds "LAN / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
        }
    }
    $editor.LanPs5.SelectedValue = '0'
    $editor.GameMonitor.SelectedValue = $editor.GamePsn.SelectedValue = '0'
    $editor.LanGateways.Clear()
    $editor.LanUuSsid.Clear()
    if ($editor.LanStatus.Text -or $ui.Draft.Visibility -eq 'Visible') { throw 'LAN check saved a draft or kept stale results' }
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
    $editor.Balances.IsExpanded = $true
    if ($editor.AgentVisible.Text -or $editor.AgentKey.Password -ne 'dummy' -or !$editor.BalanceJob) { throw 'Balance check changed draft' }
    Press-PanelButton $ui.NavOverview
    if ($editor.BalanceJob -or $editor.BalanceTimer.IsEnabled -or $editor.Balances.IsExpanded) { throw 'Balance query remained active' }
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
    $editor.TaskLimit.Text = '61'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*每小时自主执行次数*') { throw 'Out of range agent limit accepted' }
    $editor.TaskLimit.Text = '7'
    $editor.TaskTimeout.Text = '120'
    $editor.TaskSearch.SelectedValue = '1'
    $editor.SearchKey.Password = 'test-s01'
    $editor.DaemonKey.Password = 'test-d01'
    $editor.TaskPush.SelectedValue = '0'
    $editor.TransferMaxFileMB.Text = '128'
    $editor.TransferQuotaMB.Text = '64'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*容量不能小于*') { throw 'Transfer quota below the file limit accepted' }
    $editor.TransferQuotaMB.Text = '512'
    $editor.TransferRetentionHours.Text = '24'
    $editor.TransferEnabled.SelectedValue = '0'
    $editor.LanIp.Text = '127.0.0.1'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*IPv4*') { throw 'Loopback accepted as LAN address' }
    $editor.LanIp.Text = '192.168.50.42'
    $editor.LanTlsDir.Text = Join-Path $Root 'missing-certs'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*HTTPS 证书目录*') { throw 'Missing certificates accepted' }
    $editor.LanTlsDir.Clear()
    $editor.AndroidBrowserLogin.SelectedValue = '1'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*系统浏览器验证*APK*') { throw 'Browser login enabled without an APK fingerprint' }
    $editor.AndroidCert.Text = '11:22'
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*SHA-256*') { throw 'Bad APK fingerprint accepted' }
    $editor.AndroidCert.Text = 'AB' * 32
    $editor.LanPs5.SelectedValue = '1'
    $editor.GameMonitor.SelectedValue = $editor.GamePsn.SelectedValue = '1'
    $editor.LanUuSsid.Text = '测试加速盒'
    $editor.LanGateways.Text = '192.168.50.1,192.168.50.2'
    $editor.CameraLayout.SelectedValue = 'all'
    $editor.TplinkAutoplay.SelectedValue = '0'
    $editor.TplinkPtz.SelectedValue = '0'
    $editor.KudoudingPtz.SelectedValue = '0'
    $editor.AgentCamera.SelectedValue = 'read'
    $editor.City.Text = '南京'
    Press-PanelButton $ui.NavModel
    $editor.Provider.SelectedValue = 'custom'
    if ($editor.Model.Text -or $editor.BaseUrl.Text -or !$editor.Advanced.IsExpanded) { throw 'Missing blank custom profile' }
    $editor.Provider.SelectedValue = 'openai'
    if ($editor.BaseUrl.Text -notlike 'https://api.openai.com/*' -or $editor.AgentMask.Text -ne '未配置' -or
        $editor.Model.Text -ne 'gpt-5.4-mini' -or $editor.Model.Items -notcontains 'gpt-6.3-astra' -or
        $editor.Model.Items -notcontains 'gpt-4.1-mini') { throw 'Provider defaults not updated' }
    if ($editor.ProfileOptions.Visibility -ne 'Visible' -or $editor.ProfileOnly.IsChecked) { throw 'Missing profile-only option' }
    Press-PanelButton $editor.AgentShow
    if ($editor.AgentVisible.Text) { throw 'Another provider key was shown' }
    Press-PanelButton $editor.Save
    if ($editor.Feedback.Text -notlike '*API Key*') { throw 'Key reuse across providers' }
    $editor.AgentKey.Password = 'test-a03'
    $editor.Model.SelectedItem = 'gpt-4.1-mini'
    $editor.ProfileOnly.IsChecked = $true
    Press-PanelButton $editor.Save
    if ($ui.Settings.Visibility -ne 'Collapsed' -or $ui.ModelName.Text -notlike '*deepseek-flash*') { throw 'Alternate provider replaced default' }
    Press-PanelButton $ui.NavModel
    if ($editor.ProfileOptions.Visibility -ne 'Collapsed' -or $editor.ProfileOnly.IsChecked -or
        $editor.Provider.SelectedValue -ne 'deepseek' -or $editor.City.Text -ne '南京') { throw 'Alternate provider disturbed other settings' }
    $editor.Balances.IsExpanded = $true
    Wait-PanelBalances
    if ($editor.BalanceList.Items.Count -ne 4 -or $editor.BalanceList.Items[1].title -notlike '*OpenAI*' -or
        $editor.BalanceList.Items[1].scope -notlike '*备用对话*组织共享*' -or $editor.BalanceList.Items[3].title -notlike '*Brave Search*') {
        throw 'Missing alternate, voice or search balance'
    }
    Check-PanelLayout 'alternate balances' 804 565 'balances-alternate'
    $altRow = $editor.BalanceList.ItemContainerGenerator.ContainerFromIndex(1)
    $grants = $rowTemplate.FindName('CreditGrants', $altRow)
    if ($grants.Visibility -ne 'Visible') { throw 'OpenAI grants link missing' }
    Press-PanelButton $grants
    if ($state.LastCommand.Trim() -ne 'https://platform.openai.com/settings/organization/billing/credit-grants') { throw 'Wrong grants link' }
    $state.LastCommand = ''
    $editor.City.Text = '杭州'
    Press-PanelButton $rowTemplate.FindName('EditBalance', $altRow)
    $form = $editor.BalanceRecord
    if (!$form -or $form.Currency.SelectedValue -ne 'USD' -or $form.Value.Text -or $editor.BalanceRefresh.IsEnabled) {
        throw 'Missing blank manual record form'
    }
    $form.Value.Text = '10.123456789'
    Press-PanelButton $rowTemplate.FindName('RecordSave', $altRow)
    if ($editor.BalanceJob -or !$form.Status.Text) { throw 'Invalid manual amount was accepted' }
    $form.Currency.SelectedValue = 'CNY'
    $form.Value.Text = '-12.34'
    if ($form.Status.Text) { throw 'Stale manual balance validation message' }
    Check-PanelLayout 'balance editor' 710 460 $null
    $offset = $altRow.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
    $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 2)
    Check-PanelLayout 'balance editor' 710 460 'balance-editor'
    foreach ($id in 'CreditGrants','Billing','RecordSave','RecordCancel','RecordValue','RecordCurrency') {
        Check-PanelBounds $id $rowTemplate.FindName($id, $altRow) $window.Content ([Windows.Rect]::new(0,0,710,393))
    }
    Press-PanelButton $rowTemplate.FindName('RecordSave', $altRow)
    Wait-PanelBalances
    if ($editor.BalanceRecord -or $editor.BalanceList.Items[1].amount -notlike '*手动记录*CNY -12.34*' -or
        $editor.BalanceList.Items[1].time -notlike '*记录时间*' -or $editor.City.Text -ne '杭州' -or $ui.Draft.Visibility -ne 'Visible') {
        throw 'Manual balance did not update or changed unrelated draft'
    }
    Press-PanelButton $editor.BalanceRefresh
    Wait-PanelBalances
    Check-PanelLayout 'manual balance' 710 460 'balance-manual'
    $altRow = $editor.BalanceList.ItemContainerGenerator.ContainerFromIndex(1)
    Press-PanelButton $rowTemplate.FindName('EditBalance', $altRow)
    if ($editor.BalanceRecord.Value.Text -ne '-12.34' -or $editor.BalanceRecord.Currency.SelectedValue -ne 'CNY') {
        throw 'Saved manual balance did not survive refresh'
    }
    $state.Confirm = 'No'
    Press-PanelButton $rowTemplate.FindName('RecordClear', $altRow)
    if ($editor.BalanceJob -or !$editor.BalanceRecord) { throw 'Cancelled clearing a balance still made a change' }
    $state.Confirm = 'Yes'
    Press-PanelButton $rowTemplate.FindName('RecordClear', $altRow)
    Wait-PanelBalances
    if ($editor.BalanceRecord -or $editor.BalanceList.Items[1].value -or $editor.BalanceList.Items[1].timeVisibility -ne 'Collapsed') {
        throw 'Cleared balance still visible'
    }
    $editor.City.Text = '南京'
    if ($ui.Draft.Visibility -eq 'Visible') { throw 'Balance editor left dirty settings' }
    $editor.Provider.SelectedValue = 'openai'
    if ($editor.ProfileOnly.IsChecked -or $editor.Model.Text -ne 'gpt-4.1-mini' -or $editor.AgentMask.Text -ne '已配置') {
        throw 'Saved alternate provider unavailable'
    }
    Press-PanelButton $editor.Save
    if ($ui.Settings.Visibility -ne 'Collapsed' -or $editor.AgentKey.Password -or $editor.BalanceList.Items.Count -or
        $ui.ModelName.Text -notlike '*gpt-4.1-mini*') { throw 'Edited config not saved' }
    Press-PanelButton $ui.NavModel
    $editor.Provider.SelectedValue = 'deepseek'
    if ($editor.AgentKey.Password -or $editor.AgentMask.Text -ne '已配置' -or $editor.Model.Text -ne 'deepseek-flash') {
        throw 'DeepSeek was not preserved after switching to OpenAI'
    }
    Press-PanelButton $editor.AgentShow
    if ($editor.AgentVisible.Text -ne 'test-a01') { throw 'Incorrect saved provider key' }
    $editor.Provider.SelectedValue = 'openai'
    if ($editor.AgentVisible.Text -or $editor.Model.Text -ne 'gpt-4.1-mini') { throw 'Saved OpenAI profile was not restored' }
    if ($editor.CameraIdle.Text -ne '25' -or $editor.City.Text -ne '南京') { throw 'Missing saved settings' }
    if ($editor.TransferEnabled.SelectedValue -ne '0' -or $editor.TransferMaxFileMB.Text -ne '128' -or
        $editor.TransferQuotaMB.Text -ne '512' -or $editor.TransferRetentionHours.Text -ne '24' -or
        $editor.TransferStatus.Text -notlike '*当前已开启*重启后关闭*') { throw 'Missing saved transfer settings' }
    if ($editor.TaskLimit.Text -ne '7' -or $editor.TaskTimeout.Text -ne '120' -or $editor.TaskPush.SelectedValue -ne '0' -or
        $editor.TaskSearch.SelectedValue -ne '1' -or $editor.SearchMask.Text -ne '已配置' -or $editor.DaemonMask.Text -ne '已配置' -or
        $editor.SearchKey.Password -or $editor.DaemonKey.Password -or
        $editor.TaskStatus.Text -notlike '*巡检令牌已配置*搜索已配置*手机通知已关闭*') { throw 'Missing task settings' }
    if ($editor.LanPs5.SelectedValue -ne '1' -or $editor.LanUuSsid.Text -ne '测试加速盒' -or
        $editor.LanGateways.Text -ne '192.168.50.1,192.168.50.2') { throw 'Missing saved LAN settings' }
    if ($editor.GameMonitor.SelectedValue -ne '1' -or $editor.GamePsn.SelectedValue -ne '1' -or
        $editor.GameStatus.Text -notlike '*配对*PSN*重启看板*') { throw 'Missing game settings' }
    if ($editor.VoiceMicInfo.Text -notlike '*仅配置了 HTTP*录音*HTTPS*重启看板*') { throw 'Missing HTTP microphone warning' }
    if ($editor.LanIp.Text -ne '192.168.50.42' -or $editor.PhoneLan.Text -notlike '*http://192.168.50.42:12345' -or
        $editor.AndroidCert.Text -ne ('AB' * 32) -or $editor.AndroidStatus.Text -notlike '*已配置*') { throw 'Missing saved phone settings' }
    Check-PanelState 'ready,ready,1,0' '运行中' $true $false $true
    if ($editor.AndroidBrowserLogin.SelectedValue -ne '1' -or
        $editor.AndroidBrowserStatus.Text -notlike '*当前已关闭*已保存为开启*') { throw 'Confused saved and running browser login' }
    Check-PanelState 'ready,ready,1,1' '运行中' $true $false $true
    if ($editor.AndroidBrowserStatus.Text -notlike '*当前已开启*已保存为开启*') { throw 'Missing enabled browser login status' }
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
    $editor.PsnAccess.IsExpanded = $true
    Wait-PanelPsnAction
    if ($editor.PsnToken -isnot [Windows.Controls.PasswordBox] -or $editor.PsnRemove.Visibility -ne 'Collapsed' -or
        !$editor.PsnConnect.IsEnabled -or $editor.PsnStatus.Text -ne 'PSN 未连接') { throw 'Unexpected PSN defaults' }
    Press-PanelButton $editor.PsnOpen
    if ($state.LastCommand.Trim() -ne 'https://ca.account.sony.com/api/v1/ssocookie') { throw 'Unexpected Sony login URL' }
    foreach ($size in @(@(710,460,393,'-compact'),@(804,565,498,''))) {
        Check-PanelLayout 'Game reflow' $size[0] $size[1] $null
        foreach ($section in 'Game','Psn') {
            $offset = $editor[$section + 'Panel'].TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
            $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 2)
            Check-PanelLayout "$section settings" $size[0] $size[1] ($section + $size[3])
            $fields = if ($section -eq 'Game') { 'GamePage','GameMonitor','GamePsn','GameStatus' }
                else { 'PsnToken','PsnConnect','PsnOpen','PsnRefresh' }
            foreach ($id in $fields) {
                Check-PanelBounds "$section / $id" $editor[$id] $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
            }
        }
    }
    foreach ($bad in 'short','{"npsso":"synthetic-token"}',('!' * 64),('x' * 65)) {
        $editor.PsnToken.Password = $bad
        Press-PanelButton $editor.PsnConnect
        if ($editor.PsnToken.Password -or $editor.PsnMessage.Text -notlike '*64 位*JSON*') { throw 'Malformed NPSSO not rejected locally' }
    }
    $editor.PsnToken.Password = 'synthetic-token-0'.PadRight(64, '_')
    Press-PanelButton $editor.PsnConnect
    if ($editor.PsnStatus.Text -ne 'PSN 已连接' -or $editor.PsnConnect.Content -ne '更新连接' -or
        $editor.PsnRemove.Visibility -ne 'Visible' -or $editor.GameStatus.Text -notlike '*PSN 已连接*') { throw 'Failed PSN connect' }
    $editor.PsnToken.Password = 'synthetic-expired'.PadRight(64, '_')
    Press-PanelButton $editor.PsnConnect
    if ($editor.PsnMessage.Text -notlike '*失效*' -or !$editor.PsnConnected) { throw 'PSN error discarded previous access' }
    $editor.PsnToken.Password = 'synthetic-token-1'.PadRight(64, '_')
    Press-PanelButton $editor.PsnConnect
    Press-PanelButton $editor.PsnRefresh
    if (!$editor.PsnConnected -or $editor.PsnRevision -ne '2') { throw 'PSN update not saved' }
    $state.Confirm = 'No'
    Press-PanelButton $editor.PsnRemove
    if (!$editor.PsnConnected) { throw 'PSN removed without confirmation' }
    $state.Confirm = 'Yes'
    Press-PanelButton $editor.PsnRemove
    if ($editor.PsnConnected -or $editor.PsnRemove.Visibility -ne 'Collapsed' -or
        $editor.ContextChars.Text -ne '12000') { throw 'PSN removal failed or changed pending settings' }
    $editor.Ps5Wake.IsExpanded = $true
    Wait-PanelPs5Action
    if ($editor.Ps5Account -isnot [Windows.Controls.PasswordBox] -or $editor.Ps5Pin -isnot [Windows.Controls.PasswordBox] -or
        $editor.Ps5Remote.IsChecked -or $editor.Ps5Standby.IsChecked -or $editor.Ps5Status.Text -ne '未配对' -or $editor.Ps5Form.Visibility -ne 'Visible' -or
        $editor.Ps5Remove.Visibility -ne 'Collapsed') { throw 'Unexpected PS5 defaults' }
    foreach ($size in @(@(710,460,393,'ps5-compact'),@(804,565,498,'ps5'))) {
        Check-PanelLayout 'PS5 reflow' $size[0] $size[1] $null
        $offset = $editor.Ps5Panel.TransformToAncestor($editor.FormViewport).Transform([Windows.Point]::new(0,0)).Y
        $editor.FormViewport.ScrollToVerticalOffset($editor.FormViewport.VerticalOffset + $offset - 2)
        Check-PanelLayout 'PS5 settings' $size[0] $size[1] $size[3]
        foreach ($id in 'Ps5Host','Ps5Account','Ps5Pin','Ps5Remote','Ps5Standby','Ps5Pair','Ps5Refresh') {
            Check-PanelBounds "PS5 / $id" $view.FindName($id) $window.Content ([Windows.Rect]::new(0,0,$size[0],$size[2]))
        }
    }
    foreach ($code in '1234','99999999','00124567') {
        $editor.Ps5Host.Text = '192.168.50.75'
        $editor.Ps5Account.Password = '12345678901234567'
        $editor.Ps5Pin.Password = $code
        Press-PanelButton $editor.Ps5Pair
        if ($editor.Ps5Account.Password -or $editor.Ps5Pin.Password -or $editor.Ps5Host.Text) { throw 'PS5 inputs not cleared' }
        if ($code -eq '1234' -and $editor.Ps5Message.Text -notlike '*8 位*') { throw 'Short pairing code accepted' }
        if ($code -eq '99999999' -and $editor.Ps5Message.Text -notlike '*失效*') { throw 'Expired pairing code accepted' }
    }
    if ($editor.Ps5Form.Visibility -ne 'Collapsed' -or $editor.Ps5Status.Text -notlike '*已配对*仅家庭*' -or
        $editor.Ps5Remove.Visibility -ne 'Visible') { throw 'PS5 local pairing failed' }
    if ($editor.Ps5Upgrade.Visibility -ne 'Visible' -or $editor.Ps5Disable.Visibility -eq 'Visible') { throw 'Missing upgrade action' }
    Press-PanelButton $editor.Ps5Upgrade
    if ($editor.Ps5HostField.Visibility -ne 'Collapsed' -or $editor.Ps5Permissions.Visibility -ne 'Collapsed' -or
        $editor.Ps5Pair.Content -ne '授权待机') { throw 'Standby upgrade must target only the paired host' }
    $editor.Ps5Account.Password = '12345678901234567'
    $editor.Ps5Pin.Password = '00124567'
    Press-PanelButton $editor.Ps5Pair
    if ($editor.Ps5Disable.Visibility -ne 'Visible' -or $editor.Ps5StandbyStatus.Text -notlike '*每次需确认*') { throw 'No standby access' }
    $state.Confirm = 'No'
    Press-PanelButton $editor.Ps5Disable
    if (!$editor.Ps5HasStandby) { throw 'Standby removed without confirmation' }
    Press-PanelButton $editor.Ps5Remove
    if (!$editor.Ps5Paired) { throw 'Cancelled removal revoked PS5 pairing' }
    $state.Confirm = 'Yes'
    $editor.LanPs5.SelectedValue = '0'
    Press-PanelButton $editor.Ps5Disable
    if (!$editor.Ps5Paired -or $editor.Ps5HasStandby) { throw 'Standby revoke removed pairing or left standby enabled' }
    Press-PanelButton $editor.Ps5Remove
    if ($editor.Ps5Paired -or $editor.Ps5Form.Visibility -eq 'Visible') { throw 'PS5 revoke should work with discovery off' }
    $editor.LanPs5.SelectedValue = '1'
    $editor.Ps5Host.Text = '192.168.50.75'
    $editor.Ps5Account.Password = '12345678901234567'
    $editor.Ps5Pin.Password = '00124567'
    $editor.Ps5Remote.IsChecked = $true
    $editor.Ps5Standby.IsChecked = $true
    Press-PanelButton $editor.Ps5Pair
    Press-PanelButton $editor.Ps5Refresh
    if ($editor.Ps5Status.Text -notlike '*已配对*公网*' -or !$editor.Ps5HasStandby) { throw 'Missing explicit standby or remote wake permission' }
    Press-PanelButton $editor.Ps5Disable
    if ($editor.Ps5Status.Text -notlike '*公网*' -or $editor.Ps5HasStandby) { throw 'Standby changes affected remote wake access' }
    Press-PanelButton $editor.Ps5Remove
    if ($editor.Ps5Status.Text -ne '未配对' -or $editor.Ps5Remote.IsChecked -or $editor.ContextChars.Text -ne '12000') {
        throw 'PS5 removal retained permissions or lost unrelated draft'
    }
    $editor.Ps5Account.Password = 'demo-pending'
    $editor.Ps5Pin.Password = '00124567'
    $editor.PsnToken.Password = 'synthetic-pending'
    Press-PanelButton $ui.NavModel
    if ($editor.PsnToken.Password -or $editor.PsnAccess.IsExpanded) { throw 'PSN token retained on navigation' }
    if ($editor.Ps5Account.Password -or $editor.Ps5Pin.Password -or $editor.Ps5Wake.IsExpanded) { throw 'PS5 credentials retained on navigation' }
    Press-PanelButton $ui.NavGeneral
    $editor.ActivityMode.SelectedValue = 'manual'
    $editor.TaskAgent.SelectedValue = '0'
    $editor.TaskSearch.SelectedValue = '0'
    $editor.TaskPush.SelectedValue = '1'
    $editor.TransferEnabled.SelectedValue = '1'
    $editor.TransferRetentionHours.Text = '48'
    $editor.SearchClear.IsChecked = $true
    $editor.DaemonClear.IsChecked = $true
    $editor.LanGateways.Text = '192.168.50.1'
    $editor.LanIp.Clear()
    $editor.AndroidCert.Clear()
    $editor.AndroidBrowserLogin.SelectedValue = '0'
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
    [IO.File]::WriteAllText($pairing, 'new-dummy-pairing')
    Press-PanelButton $ui.NavAccounts
    $editor.AccountList.SelectedIndex = 0
    Press-PanelButton $editor.AccountAccess
    $editor.GrantScope.SelectedValue = 'home'
    $editor.GrantSearch.Text = '双摄'
    if ($editor.GrantTarget.Text -notlike '*TP-LINK*' -or $editor.AccountMessage.Text -notlike '*场景*家庭报告*') {
        throw 'Missing target or account restrictions'
    }
    foreach ($id in 'GrantVisible','GrantControl','GrantPreview','GrantVision') {
        if (!$editor[$id].IsChecked -or !$editor[$id].IsEnabled) { throw "Disabled home permission: $id" }
    }
    Check-PanelLayout 'all authorized modules' 710 420 'account-access-home'
    $editor.GrantVision.IsChecked = $false
    Press-PanelButton $editor.GrantVision
    if (!$editor.GrantPreview.IsChecked -or !$editor.GrantControl.IsChecked -or $editor.GrantVision.IsChecked) {
        throw 'Vision restriction changed the live preview or PTZ'
    }
    $editor.GrantPreview.IsChecked = $false
    Press-PanelButton $editor.GrantPreview
    if ($editor.GrantVisible.IsChecked -or $editor.GrantVision.IsEnabled -or $editor.GrantControl.IsEnabled) {
        throw 'Removing direct video left dependent permissions'
    }
    Press-PanelButton $ui.NavOverview
    if ($editor.GrantList.Items.Count -or $editor.GrantChanges.Count -or $editor.GrantOwner.Text) {
        throw 'Grant drafts survived navigation'
    }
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
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_LAN_PS5=1/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_GAME_MONITOR=1/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_GAME_PSN=1/)
  const afterApply = await readFile(config, 'utf8')
  assert.deepEqual(transferSettings(parseEnv(afterApply)), {
    enabled: true, maxFileMB: 128, quotaMB: 512, retentionHours: 48,
  })
  assert.match(afterApply, /HOUSEHOLD_TASK_HOURLY_LIMIT=7/)
  assert.match(afterApply, /HOUSEHOLD_TASK_TIMEOUT_SECONDS=120/)
  assert.match(afterApply, /HOUSEHOLD_TASK_AGENT_ENABLED=0/)
  assert.match(afterApply, /HOUSEHOLD_TASK_WEB_SEARCH_ENABLED=0/)
  assert.match(afterApply, /HOUSEHOLD_TASK_PUSH_ENABLED=1/)
  assert.match(afterApply, /^HOUSEHOLD_ANDROID_BROWSER_LOGIN=0\r?$/m)
  assert.doesNotMatch(afterApply, /HOUSEHOLD_TASK_SEARCH_KEY|HOUSEHOLD_HA_DAEMON_TOKEN|test-s01|test-d01/)
  assert.doesNotMatch(await readFile(config, 'utf8'), /synthetic-|npsso|standby/i)
  assert.doesNotMatch(await readFile(config, 'utf8'), /00124567|12345678901234567|192\.168\.50\.75|demo-pending/)
  assert.match(await readFile(config, 'utf8'), /HOUSEHOLD_LAN_UU_SSID=测试加速盒/)
  assert.match(await readFile(config, 'utf8'), /^HOUSEHOLD_LAN_GATEWAYS=192\.168\.50\.1\r?$/m)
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
