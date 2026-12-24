# 家庭管家远程网关

**单独购买一台阿里云轻量应用服务器，专用 HTTPS 入口为 `https://home.example.com:8443`。** 示例中的域名需要替换。现有 VPN 主机不参与转发，保持原有主机、解析、证书和端口不变。首次试用建议仅限本人，设备只读。请在开通前核对远程媒体清单和账号中心的设备授权。家中连接器不会随 `start-windows.ps1` 自动启动。

```text
手机浏览器 https://home.example.com:8443  HTTPS / WSS
  → 轻量服务器 TCP 8443           NGINX stream 透传 TLS
  → 轻量服务器 127.0.0.1:18443    SSH 反向监听
  → 家中 Windows 127.0.0.1:19443  Caddy 终止 TLS
  → 家中 Windows 127.0.0.1:18765  Node 远程入口，校验来源和成员权限
  → 家中 Windows 127.0.0.1:8123   通过该成员的委托访问 HA

隧道建立方向   家中 Windows → 轻量服务器 SSH TCP 22
```

保留家庭网络和原 Tailscale 入口作回退，路由器无需映射入站端口。远程站点不能复用本地看板或 HA 的主机名。轻量服务器能观察连接地址、时间、流量及未加密的 SNI。业务证书私钥、会话和 HA 凭据均留在家中。

## 1. 购买前核对

在[阿里云轻量应用服务器](https://www.aliyun.com/product/swas)选择「创建服务器」，按[官方创建说明](https://help.aliyun.com/zh/simple-application-server/user-guide/create-a-server)选择系统镜像和套餐。旧版方案中 ECS 的报价、按流量带宽、网络安全组配置均不适用于这个购买页。核对购买价与续费价，地域和活动资格以本账号购买页为准。

| 选项 | 家庭管家建议 |
| --- | --- |
| 地域 | 家庭宽带和手机主要在中国内地且可以办理 ICP 备案时，选离家近的内地节点。华东可选杭州或上海，华北可选北京。购买后不可直接更换地域 |
| 实例 | [通用型 Linux](https://help.aliyun.com/zh/simple-application-server/product-overview/instance-families)，1 台，2 vCPU、2 GiB 内存，40 GiB 系统盘，规格 `swas.s.c2m2s40b1.linux` |
| 镜像 | [系统镜像](https://help.aliyun.com/zh/simple-application-server/product-overview/images) → Debian 12.x 64 位。无需预装网站、面板或 Home Assistant |
| 网络 | BGP，含 1 个固定公网 IPv4，最高 200 Mbps，选「无固定流量」。本套配置无需另买公网 IP、数据盘、负载均衡或数据库 |
| 时长 | 内地首次备案建议先选 3 个月。若一年活动价更低，可按年购买。选择前先看续费价格 |

**地域和备案。** 内地网页入口需先完成 ICP 备案或接入。按[阿里云备案条件](https://help.aliyun.com/zh/icp-filing/basic-icp-service/user-guide/icp-filing-server-access-information-check)，用于备案的内地轻量服务器须包年包月累计购买至少 3 个月（含续费）。域名实名不等于备案。若属地要求[暂停域名解析](https://help.aliyun.com/zh/icp-filing/basic-icp-service/support/for-the-record-domain-faq)，不要中断 VPN 的现有记录，可另备独立域名。

中国香港节点无需 ICP 备案，但[香港轻量与内地网络非直连](https://help.aliyun.com/zh/simple-application-server/product-overview/regions-and-network-connectivity)，语音与视频可能受延迟和丢包影响。若仅考虑香港试用，先选 1 个月，实测家庭宽带和移动网络晚高峰表现。按[公安联网备案说明](https://help.aliyun.com/zh/icp-filing/basic-icp-service/user-guide/icp-filing-application-overview)，在内地可访问的网站或 App 还涉及开通后 30 天内的公安联网备案要求，家庭登录入口的适用情况在开放前向属地网安核实。

**带宽和费用。** 200 Mbps 是峰值上限，体验还受家庭宽带上行、移动网络和并发观看影响。按[轻量计费规则](https://help.aliyun.com/zh/simple-application-server/product-overview/billable-items)，「无固定流量」套餐没有超额流量费。若页面显示每月流量额度，则另核对超额单价。2 Mbps 单向视频每天一小时，30 天约消耗 27 GB 云端出网流量，另计协议开销和其他业务。

## 2. 购买后准备

等[实例状态](https://help.aliyun.com/zh/simple-application-server/user-guide/create-a-server)从「准备中」切换到「运行中」，核对实例 ID 和公网 IPv4。首次管理可在轻量控制台使用「远程连接」→ [Workbench 一键连接](https://help.aliyun.com/zh/simple-application-server/user-guide/connect-to-linux-server-remotely) →「立即登录」。先核对系统与 SSH 主机公钥。隧道公钥只用于下文的受限账户，不通过实例的「绑定密钥」授予管理员权限。备案完成前保留本机测试，不发布内地 Web 入口。

1. 通过轻量控制台核对实例地域、公网 IPv4 和 SSH 主机身份。Linux 的[轻量防火墙](https://help.aliyun.com/zh/simple-application-server/user-guide/manage-the-firewall-of-a-server)默认开放 TCP 22、80 和 443。先确认备用管理通道可用，再将 22 的来源限制为家庭公网出口和可信管理地址，避免留下允许任意来源的重复规则。家庭出口变化时更新白名单。网关用 DNS 验证证书，无需用 80 或 443 转发看板。部署前保持 8443 关闭。试点时只对测试来源放行 TCP 8443，正式开放范围按实际授权设置。主机内防火墙按同样范围核对，不开放 18443、19443、18765、8123、8124、8765、8766 或 TURN 端口。
2. 在[阿里云解析](https://help.aliyun.com/zh/dns/pubz-add-parsing-record/)确认能新增独立的 `home` 子域名。核对现有记录、通配符和委派。部署准备好后仅为 `home` 新增指向新轻量服务器公网 IPv4 的 A 记录，保留其他记录。暂不添加 AAAA。
3. 使用专用 Windows 账户运行看板和网关。将 Git 忽略的 `runtime/gateway/` 目录 ACL 限制到运行账户与必要管理员。不要把凭据传到云端、聊天或日志中。

## 3. 家中配置

- 按[主说明](../README.md)在受限目录中准备 `runtime/gateway/remote.env`。只把远程来源、共享密钥、设备与媒体清单和可选的 DPAPI 文件路径放入此文件。备案期间保持 `runtime/dashboard.env` 不变。看板与网关只有在设置 `HOUSEHOLD_REMOTE_CONFIG=gateway` 后才读取该文件。原有直接配置方式仍可用，切换前须移除原有同类变量，保留已绑定的 DPAPI 文件位置。
- 在混合模式下配对摄像头后，进入 Windows「管家配置 → 账号中心」，选中账号，打开「设备授权 → 公网登录」。为酷豆丁或 TP-LINK 双摄勾选「预览」并保存。两台设备默认都不开放公网预览，授权相互独立。已经能看双摄的账号也需单独授权才能看酷豆丁。
- 获授权的成员通过公网登录后可在「全屋设备」查看静音直播。直连摄像头仅转发酷豆丁一路和双摄两路的流畅预览 GET 请求，必须带看板会话头且不能有查询参数。看板会核对登录、设备配对和账号权限。公网不提供这些设备的原画、云台、管家看图或小朋友提醒。
- 公网来源用 `https://home.example.com:8443` 的形式，小写、无尾斜杠、无路径，保留端口。证书、SNI 和 WebAuthn RP ID 用裸域名，Host、Origin、WSS 和配对链接保留公网端口。密钥只在家中由看板与 Caddy 共享。
- 将 [gateway.env.example](gateway.env.example) 的配置填写到 `runtime/gateway/gateway.env`。`HOUSEHOLD_RELAY_IPV4` 只填新轻量服务器的公网 IPv4。清理旧文件和环境中的 `HOUSEHOLD_VPS_IPV4` 和 `HOUSEHOLD_ECS_IPV4`。旧版独立 ECS 部署可以单独沿用原变量，新旧地址同时设置会拒绝启动。配置可信 Caddy 可执行文件绝对路径。正式网关的环境变量优先于文件。不要把云端 DNS 凭据放入看板环境。
- 若 Windows 的默认路由经过虚拟网卡，确认家庭物理网卡对应的路由后，可在网关文件设置 `HOUSEHOLD_SSH_BIND_IPV4` 为该网卡的局域网 IPv4。它仅绑定 SSH 客户端的出站源地址，不改系统路由和远端回环监听。留空时使用系统选路。网卡地址变化时需更新该值并重启连接器。
- `HOUSEHOLD_TLS_MODE=alidns` 需要包含 [dns.providers.alidns 模块](https://github.com/caddy-dns/alidns)的 Caddy。可在 [Caddy 官方下载页](https://caddyserver.com/download)选 Windows amd64 和 `github.com/caddy-dns/alidns`，将程序放在 `runtime/gateway/caddy.exe`，用 `caddy.exe list-modules` 核对 `dns.providers.alidns`。使用仅满足目标 DNS 验证需要的 RAM 身份配置 [DNS-01](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge)，核实授权范围和证书续签。若现有 DNS 权限过大，先评估单独委派验证记录或使用下方 PEM 方式，避免授予修改整个 VPN 域名的权限。此模式由 Caddy 管理证书，管理端口及 HTTP 跳转关闭。
- `HOUSEHOLD_TLS_MODE=pem` 可用标准 Caddy。将匹配域名的受信证书链和私钥分别保管到 `runtime/gateway/fullchain.pem` 与 `runtime/gateway/privkey.pem`。外部自动续签完成后重启网关。临时测试证书不能用于正式接入。
- 在已限制访问权限的 `runtime/gateway/` 目录准备好后，以实际运行网关的 Windows 账户从项目根目录执行 `node gateway/gateway.mjs init-key`。它使用 [Windows OpenSSH](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_keymanagement) 生成并校验专用 Ed25519 密钥。连接器非交互运行，不依赖 SSH agent，私钥无口令，需保护目录 ACL。命令不覆盖已有文件。私钥 `runtime/gateway/tunnel_key` 留在本地，仅将 `tunnel_key.pub` 的公钥用于下方隧道授权。使用可信控制台核实服务器 SSH 主机密钥，将已验证的记录按公网 IPv4 写入 `runtime/gateway/known_hosts`。主机身份有变动时先重新核对。

## 4. 轻量服务器配置

- 新建专用非管理员账户 `hub-tunnel`。在其 `.ssh/authorized_keys` 安装 [受限公钥](relay/authorized_keys.example)，将占位符替换成专用公钥的 Base64 部分，保留选项。核对文件权限和所有者。不与管理账户共用密钥。
- 检查已有 SSH 配置的 Match 顺序，将 [用户限制](relay/sshd_config.homehub) 放在合适的末尾。保持现有管理连接和云控制台可用，先执行 `sshd -t` 并用 `sshd -T -C` 核对该账户的生效配置，再重载并验证管理连接。仅授权指定回环反向监听，关闭交互、命令和本地转发。参见 [OpenSSH 转发约束](https://man.openbsd.org/sshd_config#PermitListen)。
- 在轻量服务器核对 [NGINX stream](https://nginx.org/en/docs/stream/ngx_stream_proxy_module.html) 与 [Debian 12 动态模块](https://packages.debian.org/bookworm/amd64/libnginx-mod-stream/filelist) 版本匹配，避免系统默认的 nginx.service 额外监听 80。用 [preflight.sh](relay/preflight.sh) 只读检查监听和模块。首次部署前 443、8443 和 18443 均应无监听，脚本不检查轻量防火墙。若正式 SSH 隧道已建立，则单独核对 18443 仅监听回环。
- 将 [NGINX 完整配置](relay/homehub.stream.conf) 放到 `/etc/homehub/homehub.stream.conf`，将 [systemd 服务](relay/homehub-stream.service) 放到 `/etc/systemd/system/homehub-stream.service`。文件由 root 管理，动态服务账户只读。该配置独立运行，不要包含进现有 nginx.conf。
- 用 `systemd-analyze verify /etc/systemd/system/homehub-stream.service` 核对服务单元。此时保持默认 NGINX 和 `homehub-stream.service` 停止，暂不开机自启。第 5 节的回环验证只需要 SSH 和家中测试程序，无需启动云端转发，也无需配置正式域名和 DNS 凭据。

## 5. 开放公网之前验证回环隧道

首次部署后，先保持云端公网转发关闭。家中已配置受限公钥、核实服务器身份并写好 `known_hosts` 后，可从仓库根目录运行 `node gateway/relay-trial.mjs`。测试使用 `runtime/gateway/gateway.env` 中的地址、可选出站源地址及 Caddy 程序，另需 Python 3 和 cryptography。确保 18765、19443 及服务器回环 18443 都可用。不要同时运行正式网关。

测试只在回环端口使用临时证书、随机内部凭据和模拟会话，不读取 `dashboard.env`、家庭数据或正式证书。等日志显示 `SSH confirmed loopback forwarding`，把本次的 `sha256//...` 公钥摘要完整替换到下方命令。在可信的服务器管理终端执行。请使用 Bash，保留 [curl 的证书公钥校验](https://curl.se/docs/manpage.html#--pinnedpubkey) 和 `--connect-to`。首个连接提取临时公开证书，第二个连接同时核验主机名与家中给出的独立摘要。无需对外开放 18443，也不会修改系统信任库。

```bash
(
set -eu
h=trial.homehub.test
dst=127.0.0.1:18443
cert=$(mktemp)
trap 'rm -f "$cert"' EXIT
timeout 8 openssl s_client -connect "$dst" -servername "$h" </dev/null 2>/dev/null | openssl x509 -out "$cert"
curl -q -fsS --noproxy '*' --max-time 12 --cacert "$cert" \
  --pinnedpubkey 'sha256//REPLACE_WITH_TRIAL_PIN' \
  --connect-to "$h:443:$dst" -H 'X-Trial: relay' "https://$h/api/session"
)
```

云端应收到 `remote: true`、`authenticated: false` 和 `receipt`。对照家庭端日志中的随机回执，确认 HTTPS 实际往返。只看到 SSH 成功日志还不够。测试在发送回执 60 秒后关闭，最迟在启动 90 分钟时关闭。也可用 Ctrl+C 停止。再次测试会生成新证书和摘要。测试完成后确认服务端 18443 回环监听已释放。

**2026-12-15 回环验收记录（北京时间）**　云端从回环端口发起请求，家庭端于 16:27:13 发出模拟会话响应。两端回执一致。16:28:13 家庭端关闭 SSH 并删除临时证书，已核对本地 19443 和 18765 监听均释放，原看板会话接口返回 HTTP 200。本次未经过云端公网 443，未使用正式证书或真实成员数据。

## 6. 检查、启动、回退

先确认测试隧道已退出，云端 18443 已释放。核对正式域名及适用的 ICP 备案和接入状态，按第 3 节配齐正式来源、网关密钥和证书签发方式。使用独立文件时，在 `runtime/dashboard.env` 中加入 `HOUSEHOLD_REMOTE_CONFIG=gateway` 并重启看板。`start-windows.ps1` 会复用已运行的看板进程，重复运行不会重新加载配置。确认看板进程已在 `127.0.0.1:18765` 监听。仅有本地 8765 健康检查通过还不足以确认远程入口正常。

从仓库根目录运行以下命令。检查通过后再启动网关，用第二个终端执行 probe。

```powershell
node gateway/gateway.mjs check
node gateway/gateway.mjs run
```

```powershell
node gateway/gateway.mjs probe
```

`check` 验证本地文件、密钥格式、固定的 SSH 目标和 Caddy 配置。`run` 在本机启动 Caddy，使用目标域名检查真实证书链，确认匿名 `/api/session` 返回 `remote: true` 和 `authenticated: false` 后才建立隧道。健康检查失败会关闭隧道。SSH 退出后逐步延长重连间隔，Caddy 退出时监督进程停止。`probe` 只检查家中回环的 TLS 和远程站点，仍需从外网核实公网链路。

已有网关升级酷豆丁或双摄预览时，需同时更新家中看板和 [Caddyfile](Caddyfile)，已开通双摄预览的网关也需更新。重启看板，在原网关终端按 Ctrl+C 停止连接器，再按上文执行 `check`、`run` 和 `probe`。无需改动云端 NGINX、SSH 或防火墙。以后在账号中心调整设备授权无需重启网关。

启用 [Android 1.3.0 可信手机](../docs/releases/V1.3.0升级与验收.md)时同样更新家中看板和 Caddyfile，按上述步骤重启。网关提供 `/phone.js`，手机登录只新增同源 POST `/api/phone/options` 和 `/api/phone/verify`。可信手机列表和撤销操作保留在 Windows 本机账号中心。沿用原来的公网域名和端口，无需修改云端转发。

确认正式隧道只监听云端 `127.0.0.1:18443`。在云端用 `curl -q -fsS --noproxy '*' --max-time 12 --connect-to home.example.com:8443:127.0.0.1:18443 https://home.example.com:8443/api/session` 验证受信证书与匿名响应，命令中的两处域名都要替换。此时不再使用测试证书或回执。

在云端备份原有的管家配置和服务单元，确认只替换本项目的两个文件。按第 4 节校验后执行 `systemctl daemon-reload`，再启动 `homehub-stream.service`。启动前会自动执行 `nginx -t`。服务使用动态用户，清空能力集合，仅监听 TCP 8443，限制每来源 32 个、总计 48 个 TCP 连接，空闲超时 5 分钟。先在服务器本机将上面的回环目标改成 `127.0.0.1:8443` 验证转发，再按已批准范围放行 TCP 8443。正式部署可用 `systemctl enable homehub-stream.service` 设置自启，家庭端连接器需另行启动。

外网验收使用完整网址 `https://home.example.com:8443/api/session`，不覆盖 Host。预期未登录时返回 HTTP 200、`remote=true`、`authenticated=false`。若返回 421，请核对看板、网关和客户端的来源都包含 `:8443`，保留 Host 和 Origin 校验。旧地址与新地址的配对库不可混用。Android 原生通行密钥另见[签名与域名关联](../android/README.md)。

| 检查 | 通过条件 |
| --- | --- |
| 未登录 | 手机关闭 Wi-Fi、VPN 和 Tailscale，打开 HTTPS 域名看到通行密钥登录。HA 授权页、本地证书、插件和管理接口不可达 |
| [可信手机](../README.md#可信手机) | Android 首次验证并确认后，短会话过期应能恢复原账号。Windows 撤销公网记录后预览停止，需重新验证。普通手机网页不显示 App 授权提示 |
| [公网可信电脑](../README.md#公网可信电脑) | 在个人电脑勾选信任并完成账号登录。普通会话过期后应能恢复原账号。Windows 账号中心撤销该电脑后无法恢复。复用现有登录路径，网关需保留响应中的多条 Set-Cookie，禁止记录 Cookie 值 |
| 绑定与角色 | 家中完成同一成员的独立授权，手机注册并核对校验码。只读试点能看本人设备和对话，不能写入。手机退出不影响本地登录 |
| 受限写入 | 仅对已授权的测试实体执行一次操作并回读。敏感操作需要本人会话确认。撤销后原会话和审批失效 |
| 音视频 | 分别开启语音、单台固定摄像头、机器人直播。检查语音打断、首帧、分片、切换网络和退出停流。用实际流量判断是否需要试点直连 |
| TP-LINK 双摄 | 确认未登录和未授权账号看不到视频。获授权账号登录后在「全屋设备」核对两个镜头均有画面，无云台和提醒控制。退出或撤销授权后确认两路停流 |
| 酷豆丁 | 使用仅有双摄预览权限的账号确认看不到酷豆丁。再给该账号单独授权，刷新后在「全屋设备」核对酷豆丁静音画面，无原画、云台或管家看图入口。撤销酷豆丁授权后确认其停流，双摄仍可预览 |
| 回退 | 在网关终端按 Ctrl+C，确认 Caddy 及隧道子进程已退出，服务器回环监听消失，公网不可用，原本机及家庭 Wi-Fi 入口仍能使用 |

临时停用可直接关网关。在轻量服务器上可单独停止 `homehub-stream.service` 并收回新增入站规则，核对原 VPN 正常，按需撤销新增的 `home` 记录。遇到安全事件先限制管家入站并停用隧道公钥，使用家庭看板解绑并核对 HA 授权。永久停用时保留加密撤销记录直至清理完成。只有公网和回退都通过实测后，才考虑停用原 Tailscale 入口。

更换域名、端口或主机前，先在旧来源下解绑所有成员，确认待撤销授权已清空，再停看板，将已清空的 DPAPI 文件安全归档到受限目录。按 `HOUSEHOLD_REMOTE_VAULT` 确认文件位置，默认在 `runtime/remote-access.dpapi`。新来源不能沿用旧文件，必须重新配对。不要丢弃尚未完成撤销的文件。

## 本机验证隧道

在 Windows 上可用下面的命令预演真实 Caddy 与看板间的登录流程。测试使用随机回环端口、临时自签证书、模拟成员和模拟设备，覆盖通行密钥注册、登录、设备授权及解绑。可将示例来源替换成计划使用的 HTTPS 地址。测试直接连接回环地址，不改 DNS，不签发公网证书，也不加载正式配置。需要 Python 3 和 cryptography。

```powershell
$env:HOUSEHOLD_TEST_CADDY = (Resolve-Path -LiteralPath 'runtime/gateway/caddy.exe').Path
$env:HOUSEHOLD_TEST_REMOTE_ORIGIN = 'https://home.example.test:8443'
node --test gateway/proxy.test.mjs web/remote-access.test.mjs
```

`node --test gateway/gateway.test.mjs` 检查配置、密钥覆盖保护、SSH 参数与监督进程。若本机测试 Python 已安装 `asyncssh`，还可执行 `py -3 -B gateway/test_tunnel.py`。该测试使用临时密钥和随机回环端口运行真实 OpenSSH 客户端，验证错误主机密钥被拒绝、双向数据可通过反向转发、断开后监听消失。未安装可选依赖时会显示跳过。测试不会读取生产配置或连接真实云主机。目标主机上的 NGINX、OpenSSH、路由和防火墙仍需实际验收。若家庭 Windows 启用了代理或 TUN，还要确认隧道出站不依赖现有 VPN。
