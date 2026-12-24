# 家庭 Wi-Fi 下的 HTTPS 和按住说话

先按 [README](../../README.md) 配置 `HOUSEHOLD_LAN_IPV4`，在路由器上为电脑保留这个地址。为同一个家庭网段额外开启看板 HTTPS 端口 8766 和 Home Assistant 登录端口 8124。两者只绑定配置的网卡地址，无需在路由器做端口转发。原有 HTTP 入口继续工作，HTTPS 使用独立的安全登录 Cookie。首次切换入口时需要重新登录。

## 签发证书

在 Windows 项目根目录运行下列 PowerShell。使用本机的 Home Assistant 镜像，无需挂载家庭配置或联网。证书目录应仅本人可访问。把示例地址改为实际的局域网 IPv4 地址。

```powershell
$parent = Join-Path $env:LOCALAPPDATA 'HouseholdDashboard'
if (!(Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent | Out-Null }
$issuer = (Resolve-Path -LiteralPath 'web/generate-lan-cert.py').Path
docker --context desktop-linux run --rm --pull never --network none --entrypoint python `
    --mount "type=bind,source=$issuer,target=/issue.py,readonly" `
    --mount "type=bind,source=$parent,target=/out" `
    ghcr.io/home-assistant/home-assistant:2026.12.1 -B /issue.py --ip 192.168.1.100 --out /out/lan-tls
Join-Path $parent 'lan-tls'
```

将最后一行输出的绝对路径填入 `runtime/dashboard.env` 的 `HOUSEHOLD_LAN_TLS_DIR`，路径用单引号包围。重启看板后运行 `node --env-file-if-exists=runtime/dashboard.env web/check-lan-https.mjs --login` 核对证书、登录跳转和 WebSocket 访问限制。该检查不登录账号，不调用麦克风。Windows 自带的 curl 可能无法取得本地 CA 的吊销信息，检查脚本使用 Node.js 并指定本次签发的 CA。

## 在手机上启用

1. 只向手机传输公开的 `household-lan.cer`。可使用 Tailscale 私有 HTTPS 看板地址的 `/household-lan.cer` 下载，或通过 USB 从电脑复制。核对证书名称和 SHA-256 指纹。
2. 在 Android 设置里搜索「安装证书」，选择「CA 证书」。在 iOS 上安装描述文件后，还需在「设置 → 通用 → 关于本机 → 证书信任设置」中[启用完全信任](https://support.apple.com/zh-cn/102390)。
3. 手机连接家庭 Wi-Fi，用系统浏览器访问 `https://192.168.1.100:8766/`，登录会自动跳转到 8124。遇到证书警告请先核对 IP、设备时间和证书。

不要分享 `server-key.pem`。根私钥在签发后即销毁，服务器证书有效期约一年。换 IP 或续期时，请签发到新目录，更新配置，替换手机上信任的证书并删除旧的信任。移除 `HOUSEHOLD_LAN_TLS_DIR` 并重启看板即可关闭局域网 HTTPS。
