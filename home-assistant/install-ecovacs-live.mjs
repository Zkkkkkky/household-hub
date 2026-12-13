// Optional, manual installation only. No Home Assistant credentials are used.
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { adaptWatch } from './ecovacs-live/adapt.mjs'

const revision = 'd25e318102c13ed027c15e4842d0c0ebc795dcbc'
const base = `https://raw.githubusercontent.com/imcdo17-cyber/home-assistant-ecovacs-live/${revision}/`
const releaseHash = '39f71cb250345a20d4de514dc390925166462ac5e4966a9f159d577e36497a56'
const names = [
    'LICENSE', '__init__.py', 'button.py', 'camera.py', 'client.py', 'config_flow.py', 'const.py',
    'entity.py', 'live_view.py', 'manifest.json', 'pin.py', 'sensor.py', 'strings.json', 'translations/en.json',
]

class InstallError extends Error {}

// The pinned upstream version logs trickled remote candidates without applying
// them. Keep this adaptation local to each session, including on reconnection.
export function adaptRemoteIce(source) {
    const start = source.indexOf('        elif kind == "ICE_CANDIDATE":')
    const end = source.indexOf('        elif kind == "GO_AWAY":', start)
    if (start < 0 || end < start || !source.includes('        self.video_frames = 0')) {
        throw new InstallError('视频协商代码与预期不符，已停止。')
    }
    const handler = `            await self.remote_ice.flush(self.pc)
        elif kind == "ICE_CANDIDATE" and self.pc is not None:
            await self.remote_ice.receive(self.pc, payload)
`
    return (source.slice(0, start) + handler + source.slice(end))
        .replace('from homeassistant.core import HomeAssistant', 'from homeassistant.core import HomeAssistant\nfrom homeassistant.util.ssl import client_context')
        .replace('            signed,\n            ping_interval=', '            signed,\n            ssl=client_context(),\n            ping_interval=')
        .replace('from .pin import', 'from .remote_ice import RemoteIce\nfrom .pin import')
        .replace('        self.video_frames = 0', '        self.remote_ice = RemoteIce()\n        self.video_frames = 0')
        .replace('            self.status = "timeout_waiting_video"', `            self.status = "timeout_waiting_video"
            if self.pc is not None and not self.error:
                self.error = (f"signaling={self.pc.signalingState} ice={self.pc.iceConnectionState} "
                              f"connection={self.pc.connectionState} remote={self.remote_ice.added}")`)
}

// Kinesis uses a separate DNS suffix in the AWS China partition. Use the
// region returned by the authenticated service, not the account locale.
export function adaptKinesis(source) {
    const hostname = 'kinesisvideo.{info.region}.amazonaws.com'
    if (source.split(hostname).length !== 4 || !source.includes('    session_token: str\n')) {
        throw new InstallError('视频服务地址与预期不符，已停止。')
    }
    return source.replaceAll(hostname, '{info.kinesis_host}').replace('    session_token: str\n', `    session_token: str

    @property
    def kinesis_host(self) -> str:
        suffix = "amazonaws.com.cn" if self.region.startswith("cn-") else "amazonaws.com"
        return f"kinesisvideo.{self.region}.{suffix}"
`)
}

async function download(name) {
    const path = name === 'LICENSE' ? name : `custom_components/ecovacs_live/${name}`
    try {
        const response = await fetch(base + path, { signal: AbortSignal.timeout(30_000), redirect: 'error' })
        if (!response.ok) throw new Error()
        return [name, Buffer.from(await response.arrayBuffer())]
    } catch {
        throw new InstallError(`无法下载 ${name}，请检查到 GitHub 的网络连接。`)
    }
}

function destination(root) {
    let directory = root
    for (const name of ['', 'runtime', 'config', 'custom_components']) {
        directory = join(directory, name)
        const stat = lstatSync(directory, { throwIfNoEntry: false })
        if (!stat && name) mkdirSync(directory)
        else if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new InstallError('安装路径包含链接或非目录。')
    }
    const target = join(directory, 'ecovacs_live')
    if (lstatSync(target, { throwIfNoEntry: false })) throw new InstallError('ecovacs_live 已存在，未覆盖。')
    return target
}

export async function installEcovacsLive(root, checkOnly = false, expectedHash = releaseHash) {
    const files = await Promise.all(names.map(download))
    const hash = createHash('sha256')
    for (const [name, bytes] of files) hash.update(name).update('\0').update(bytes).update('\0')
    if (hash.digest('hex') !== expectedHash) throw new InstallError('ECOVACS Live View 文件校验失败，已停止。')

    // HA 2026.12 pins av 19. Upstream PR #7 updates aiortc to support it.
    const manifest = files.find(([name]) => name === 'manifest.json')
    const original = manifest[1].toString('utf8')
    if (!original.includes('"aiortc==1.15.0"')) throw new InstallError('上游依赖与预期不符，已停止。')
    manifest[1] = original.replace('"aiortc==1.15.0"', '"aiortc==1.17.2"')
    const live = files.find(([name]) => name === 'live_view.py')
    live[1] = adaptWatch(adaptRemoteIce(adaptKinesis(live[1].toString('utf8'))))
    for (const file of ['remote_ice.py', 'signaling.py', 'watch.py']) {
        files.push([file, readFileSync(new URL('./ecovacs-live/' + file, import.meta.url))])
    }
    // Adapt the pinned distribution for this household's login flow. All
    // sensitive inputs stay inside HA, including the optional device challenge.
    const constants = files.find(([name]) => name === 'const.py')
    constants[1] = constants[1].toString('utf8').replace('DEFAULT_COUNTRY = "AU"', 'DEFAULT_COUNTRY = "CN"')
    const config = files.find(([name]) => name === 'config_flow.py')
    config[1] = config[1].toString('utf8')
        .replace('from homeassistant import config_entries', 'from homeassistant import config_entries\nfrom homeassistant.helpers import selector')
        .replace(/vol\.Required\((CONF_PASSWORD|CONF_LIVE_VIEW_PIN|"verification_code")\): str/g,
            'vol.Required($1): selector.TextSelector(selector.TextSelectorConfig(type=selector.TextSelectorType.PASSWORD))')
    files.push(['translations/zh-Hans.json', JSON.stringify({
        config: {
            step: {
                user: {
                    title: 'ECOVACS Live View · 视频管家',
                    description: '使用科沃斯 App 账号和已设置的视频 PIN。凭据保存在本机 Home Assistant。中国大陆账号的国家代码为 CN。',
                    data: { account: '科沃斯账号', password: '账号密码', country: '国家代码', live_view_pin: '视频管家 PIN' },
                },
                verify: { title: '验证科沃斯账号', description: '请输入科沃斯发给 {account} 的验证码。', data: { verification_code: '验证码' } },
            },
            error: {
                invalid_country: '请输入两位国家代码。', invalid_pin: '请输入视频管家 PIN。',
                verification_request_failed: '未能发送验证码。', invalid_auth: '请核对账号和密码。',
                auth_error: '科沃斯账号验证失败。', cannot_connect: '无法连接科沃斯服务。',
                invalid_verification_code: '验证码不正确。', verification_failed: '设备验证失败。',
            },
            abort: {
                already_configured: '该账号已添加。', device_query_failed: '未找到可用的机器人。',
                verification_session_lost: '验证会话已失效，请重新添加。', auth_session_lost: '登录会话已失效，请重新添加。',
            },
        },
        options: { step: { init: { title: '视频管家', data: { auto_stop_minutes: '自动停止时间（分钟，0 表示关闭自动停止）' } } } },
    }, null, 2)])
    if (checkOnly) return

    const target = destination(root)
    const staging = mkdtempSync(join(root, 'runtime', '.ecovacs-live-'))
    try {
        mkdirSync(join(staging, 'translations'))
        for (const [name, bytes] of files) writeFileSync(join(staging, name), bytes, { flag: 'wx' })
        destination(root)
        renameSync(staging, target)
    } finally {
        rmSync(staging, { recursive: true, force: true })
    }
}

if (import.meta.main) {
    const args = process.argv.slice(2)
    try {
        if (args.length && (args.length !== 1 || args[0] !== '--check')) {
            throw new InstallError('用法：node home-assistant/install-ecovacs-live.mjs [--check]')
        }
        const checkOnly = args.includes('--check')
        await installEcovacsLive(resolve(import.meta.dirname, '..'), checkOnly)
        console.log(checkOnly ? 'ECOVACS Live View 0.8.4 下载校验通过，未安装。'
            : '已安装 ECOVACS Live View 0.8.4（aiortc 1.17.2）。请重启 Home Assistant 后在本机添加集成。')
    } catch (error) {
        console.error(error instanceof InstallError ? error.message : '安装失败，请检查本地配置目录及写入权限。')
        process.exitCode = 1
    }
}
