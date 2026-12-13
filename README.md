# 家庭管家

## 接入方案

- **基础能力用 Home Assistant。** 通过已有集成接入设备，使用它读取状态、执行控制和配置常规自动化。
- **特殊场景按需自建。** 自定义交互、专门的规则或厂商适配可用 DSH 或独立服务实现。场景涉及已经接入 Home Assistant 的设备时，优先调用 Home Assistant 的设备接口；需要补充的设备能力再单独接入。

## 本机试用环境

这台 Mac 上的试用环境使用独立的 `household` Colima 配置。Home Assistant 界面通过本机回环地址访问。米家设备通过小米官方集成授权接入。

## 打开与停止

### Mac

在已经配置好 `household` Colima 和 Home Assistant 容器的 Mac 上，从项目目录用 `sh start-mac.sh` 启动，用 `sh stop-mac.sh` 关闭。启动脚本复用 `resume.sh` 恢复 Home Assistant 和米家代理，再启动家庭管家看板。关闭脚本停止看板和 `household` Colima。

### Windows

先启动 Docker Desktop，选择 Linux 容器，安装 Node.js 24 或更新版本。在 Windows PowerShell 中进入项目目录，运行 `npm ci --prefix web` 安装看板依赖，然后用 `.\start-windows.ps1` 启动，用 `.\stop-windows.ps1` 关闭。已有加密快照时，先按下节恢复配置再启动。

首次启动会创建 Home Assistant 容器，配置保存在本机 `runtime/config/`，并自动安装项目自带的科沃斯与飞利浦水健康集成。关闭脚本停止项目的看板进程和 Home Assistant 容器。全新安装时，在 Windows 完成 Home Assistant 初始化和设备授权。使用 Agent 对话还需配置模型密钥。 [Docker Desktop 的 Windows 安装说明](https://docs.docker.com/desktop/setup/install/windows-install/)

Windows 的科沃斯与飞利浦水健康集成默认直连。如果需使用代理，在首次创建容器前，从当前 PowerShell 会话按需设置 `HOUSEHOLD_ECOVACS_PROXY`、`HOUSEHOLD_PHILIPS_WATER_PROXY` 或（安装了带代理适配的小米集成时）`HOUSEHOLD_XIAOMI_PROXY` 为容器可访问的代理地址。Docker Desktop 的容器可以用 `host.docker.internal` 访问宿主机。 [Docker Desktop 容器网络说明](https://docs.docker.com/desktop/features/networking/networking-how-tos/)

启动后可打开 [家庭管家看板](http://127.0.0.1:8765/) 或 [Home Assistant](http://127.0.0.1:8123/)。

### 在 Windows 恢复 Home Assistant 快照

迁移分支里的 `migration/home-assistant-config.tar.gz.gpg` 是 Home Assistant 2026.12.1 的加密配置快照，包含设备授权、实体和设备注册表、自定义集成以及 SQLite 历史记录。把恢复密钥文件通过私密渠道单独传到 Windows。先安装 Gpg4win 并确认 PowerShell 能运行 `gpg --version`。 [Gpg4win 下载](https://www.gpg4win.org/download.html)

如已有 Windows 实例，先用 `.\stop-windows.ps1` 停止，然后把旧 `runtime/config` 移到一个独立的备份目录。准备把 Windows 作为常开实例时，先停止 Mac 上使用同一份配置的 Home Assistant。

在 Windows 的项目目录执行以下命令。将示例密钥路径改为实际路径。

```powershell
node .\migration\restore-home-assistant.mjs 'C:\Users\你的用户名\windows-ha-migration.key'
if ($LASTEXITCODE -ne 0) { throw '迁移失败，请先检查上方的错误。' }
npm ci --prefix web
if ($LASTEXITCODE -ne 0) { throw '看板依赖安装失败。' }
.\start-windows.ps1
```

启动后用已有的 Home Assistant 账号登录 Windows 本机，依次检查设备和摄像头。摄像头由 Windows 上的 Docker 直接访问家里的局域网，云端集成按 Windows 的网络状况配置。模型密钥和 Tailscale HTTPS 地址填到 Windows 自己的 `runtime/dashboard.env`。

## 首台设备

在 Home Assistant 完成初始设置后，打开「设置 → 设备与服务 → 添加集成」，搜索 `Xiaomi Home`。如果有两个同名结果，选打开后先显示「风险告知」的米家官方集成。查看告知后，选择米家账号所在地区，在小米官方页面登录并授权。

如果授权后的浏览器地址以 `http://homeassistant.local:8123` 开头且页面打不开，只在地址栏把 `homeassistant.local` 替换为 `127.0.0.1`，保留端口和后面的完整地址，然后回车。 [小米官方回调说明](https://github.com/XiaoMi/ha_xiaomi_home/wiki/OAuth-2.0-login-when-Home-Assistant-URL-is-not-homeassistant.local%3A8123)

回到 Home Assistant 后，选择家庭和一台测试设备。先在设备页读取状态。若测试的是灯，再执行指定的开关操作并刷新状态。

运行配置、设备资料和授权数据保存在 `runtime/config/`，已纳入 Git 忽略规则。当前使用 Home Assistant `2026.12.1` 和小米官方集成 `v0.5.0`。 [小米官方接入说明](https://github.com/XiaoMi/ha_xiaomi_home/blob/v0.5.0/doc/README_zh.md)

这台 Mac 上的虚拟机直连小米云会超时。试用实例给米家集成增加了 `HOUSEHOLD_XIAOMI_PROXY` 本机转发选项，复用 Mac 已有的 `127.0.0.1:7890` 代理。转发入口位于独立虚拟机的 Docker 网桥，HTTPS 和 MQTT 均保留 TLS 验证。替换小米集成文件时，需要重新检查这一适配。

## 恢复酷豆丁摄像头的局域网连接

在这台 Mac 上，先在酷豆丁 App 开启 ONVIF，再用摄像头的局域网地址和 ONVIF 端口添加 Home Assistant 的 ONVIF 集成。若 Colima 无法直连摄像头，将摄像头 IPv4 地址、ONVIF 端口、RTSP 端口按顺序各写一行到本机 `runtime/onvif-camera`。`sh start-mac.sh` 会经 Mac 恢复从 Home Assistant 到这台摄像头的 TCP 转发。摄像头凭据直接填在 Home Assistant 的集成配置里。摄像头的地址或端口有变更时，关闭 `household` 后再启动，以重新建立转发。 [Home Assistant ONVIF 文档](https://www.home-assistant.io/integrations/onvif/)

## 安装和升级项目自带的集成

Windows 和 Mac 的启动脚本都会运行 `node home-assistant/sync-components.mjs`，安装项目自带的科沃斯与飞利浦水健康集成。升级前先停止本项目的看板和 Home Assistant，再运行启动脚本，以加载新版服务和集成。

脚本会核对整个集成目录，只自动升级未改动的科沃斯 `0.1.0`、`0.2.0` 和飞利浦水健康 `0.1.0`，原版保存在 `runtime/component-backup-*/`。如果提示有本地改动，请先比较安装目录与 `home-assistant/custom_components/` 的差异并保留自己的修改。已运行的 Home Assistant 需要重启才能加载更换后的集成。

## 接入科沃斯扫地机器人

「家庭管家 · 科沃斯」集成通过中国大陆科沃斯官方接口读取工作状态和电量。从 `0.2.0` 起，设备详情可根据当前状态显示全屋扫拖、暂停、继续、停止和回充。开始扫拖会启动全屋任务，暂停时只能继续当前任务。回充途中按「停止」会取消回充。每次操作前会核对昵称是否唯一，状态未知时请先检查设备和厂商返回的错误码。[科沃斯开放平台控制说明](https://github.com/ecovacs-ai/ecovacs-skills-deebot-control/blob/main/references/api.md)

从 `0.2.1` 起，机器人明确上报正在充电时，集成按 [Home Assistant 的扫地机器人状态定义](https://contributors.home-assistant.io/core/entities/vacuum/) 上报 `docked`，并附带 `charging: true`。家庭管家看板据此显示「充电中」和电量。仅上报停靠或已充满时显示「已停靠」。

在这台 Mac 上，集成通过现有的 Colima 代理转发访问 `open.ecovacs.cn`，保留 HTTPS 证书验证。

用绑定机器人的科沃斯账号在「获取 AK」页面取得访问密钥。在 Home Assistant 的「设置 → 设备与服务 → 添加集成」搜索「家庭管家 · 科沃斯」，在本机配置页填入 AK 并选择机器人。添加后在 Home Assistant 设备页核对状态，再刷新家庭管家看板。AK 保存在本机 Home Assistant 的运行配置中。更换密钥后，在 Home Assistant 的集成页面更新密钥。 [科沃斯开放平台](https://open.ecovacs.cn/)

### 在看板查看机器人实时画面

先在科沃斯 App 确认该型号支持「视频管家」并设置视频 PIN。清扫集成的 AK 只用于设备状态和操控。实时视频另用社区组件 [ECOVACS Live View](https://github.com/imcdo17-cyber/home-assistant-ecovacs-live/tree/d25e318102c13ed027c15e4842d0c0ebc795dcbc)，通过科沃斯账号登录。上游验证过 T90 OMNI 等机型，其他 OMNI 机型和大陆账号能否取流要以实际连接为准。

1. 首次安装时从项目根目录运行 `node home-assistant/install-ecovacs-live.mjs`，然后重启本项目的 Home Assistant。已安装时可跳过这步。安装器核对固定版本的文件摘要，保留上游许可证，适配本机的 AV 19 依赖、中文表单和密码遮挡，不会覆盖已有目录。加上 `--check` 可只校验下载。视频组件按云端实际返回的区域选择域名，中国区使用 [AWS 中国区端点](https://docs.amazonaws.cn/general/latest/gr/endpoints-Beijing.html)，保持 TLS 证书校验。
2. 在运行看板的电脑打开 [Home Assistant 授权页](http://127.0.0.1:8123/config/integrations/dashboard/add?domain=ecovacs_live)，也可以从「设置 → 设备与服务 → 添加集成」选择「ECOVACS Live View」。大陆账号选择 `CN`。账号、密码、视频 PIN 和可能需要的验证码只在 Home Assistant 输入。组件会在本机保存登录凭据和视频 PIN，请保护好运行配置和备份。建议保留组件自带的自动停止功能。
3. 刷新家庭管家看板，打开扫地机器人详情，等机器人空闲或已停靠后，在「视频管家」点「查看实时画面」。看板只匹配同一台机器的唯一设备编号，不会用其他摄像头替代。匹配失败时请在 Home Assistant 核对两个集成是否连接了同一台机器人。

若看板提示「没有收到机器人的视频应答」，表示已接通视频服务，但在超时前未收到 WebRTC 应答。此时无需反复输入 PIN。先关闭看板里的视频，再用科沃斯 App 的「视频管家」单独验证。若 App 也无法播放，先按 App 的提示检查设备连接和视频权限。若 App 可以播放，请退出 App 里的视频会话，排查社区组件对该型号和区域的兼容性。排查时只需记录机型、状态和帧数，请勿分享带凭据的链接、配置文件或家庭画面。

X1 OMNI 按产品型号启用本机 WebRTC 编解码器协商，支持 H.264 的两种配置和 VP8。发出唤醒请求后，组件会用至少 4 秒准备连接，再发送一次视频协商请求。若 12 秒仍未收到应答，组件会退出。若已收到应答，则保留总计 30 秒等待首帧。其他机型沿用上游的协商方式。每次关闭时清除组件缓存的最后一帧，向科沃斯请求结束本次云端会话。若云端未确认关闭，Home Assistant 会记录原因，例如超时或请求被拒。连接失败后不会自动重开镜头。

安装后可在项目根目录用 PowerShell 运行以下离线检查。脚本以本地模拟服务和合成视频验证编码协商、服务拒绝、单次连接及停止清理，不读取家庭账号或访问机器人。

```powershell
Get-Content -LiteralPath home-assistant/tests/simulate_ecovacs_video.py -Raw -Encoding UTF8 | docker --context desktop-linux exec -i household-home-assistant python -B -
```

看板仅在用户手动开启后通过当前 Home Assistant 会话接收图像，不自动播放、录制或上传给管家模型。点「停止查看」、关闭详情、切到后台或达到 5 分钟时，看板会断开取流并请求组件停止视频。连接异常时，可在 Home Assistant 查看 Live View 状态并用「Stop live view」停止。聊天、定时任务和后台巡检都不能打开镜头。

如果状态为 `timeout_waiting_video`，说明视频服务已响应，但还没有收到画面。安装器会补上 WebRTC 远端 ICE 候选地址的处理，兼容地址早于或晚于协商响应到达的情况。排查时先在 Home Assistant 检查 Live View 状态、连接阶段和帧数。不要分享原始日志、设备编号、账号或视频内容。

## 接入飞利浦水健康饮水机

「家庭管家 · 飞利浦水健康」适用于已绑定飞利浦水健康 App 的饮水机。集成每五分钟读取累计用水量、平均 TDS，以及设备最后上报的预设水温、预设水量、净水 TDS 和五合一滤芯剩余寿命。看板为后四项显示设备上报时间。Mac 试用实例复用 `HOUSEHOLD_XIAOMI_PROXY` 指向的转发入口，HTTPS 保留证书验证。也可用 `HOUSEHOLD_PHILIPS_WATER_PROXY` 指定容器可访问的代理地址。接口参考自 [飞利浦水健康社区集成](https://github.com/hlhk2017/deerma_water/tree/109c541e777b69e1566acd09e62ffe3a572e081f)。

从 `0.2.0` 起，饮水机详情可直接选择设备支持的水温或水量档位，再点「设置」。提交后显示实际回读结果。预设不会触发出水，仍需在饮水机上按键。暂时没有可选档位时，请检查集成版本和饮水机连接。

打开 Home Assistant 的「设置 → 设备与服务 → 添加集成」，搜索「家庭管家 · 飞利浦水健康」。在本机页面用已绑定设备的手机号接收验证码，完成授权并选择饮水机。在设备页核对用水统计，再刷新家庭管家看板。访问令牌保存在本机 Home Assistant 运行配置中，失效时可在集成卡片重新授权。

启用下文的管家对话后，可以说「把飞利浦饮水机的水温设为 45 度、水量设为 200 毫升」，也可以指定常温或冰水。`set_water_dispenser_preset` 通过当前 Home Assistant 会话设置用户明确指定的预设档位，档位以该设备返回的选项为准。饮水机的出水键仍由人操作。设备回报设定值后，工具才确认设置成功。

## 早期 DSH 验证脚本（已归档）

看板 Agent 已全面迁移至 Pi，早期使用 DeepSeek Harness（DSH）通过本地 `stdio` MCP 读取主卧除湿机的联调脚本已归档至 `archive/dsh-smoke/`，历史复跑说明见 [archive/dsh-smoke/README.md](archive/dsh-smoke/README.md)。

## 自建家庭管家页面

在本机 Home Assistant 运行时，用 Node.js 启动家庭管家。首次启动先安装看板依赖。已在这台 Mac 的 Node.js 25 上验证。

```sh
npm ci --prefix web
sh web/dashboard.sh start
```

打开 [家庭管家](http://127.0.0.1:8765/)，点「连接 Home Assistant」，在 Home Assistant 完成授权。回来后按房间浏览设备，点击设备查看底层实体，或手动刷新。页面显示 Home Assistant 设备注册表里的设备与启用实体。飞利浦饮水机的四项设备读数使用设备最后上报时间，其余时间通常来自 Home Assistant 的状态更新时间。

默认使用运行服务的电脑上的本机地址。在 Mac 上，`sh web/dashboard.sh status` 可查看页面服务状态，`sh web/dashboard.sh stop` 可单独停止页面。页面授权存于服务内存，会话最长八小时，退出时请求 Home Assistant 撤销授权。重新启动页面服务后需重新连接。

### 查看「管家能力」

连接 Home Assistant 后，打开主导航的[管家能力](http://127.0.0.1:8765/#capabilities)。每类都显示数量，可按名称、标识、用途或来源搜索。打开页面、点击「刷新」或收到插件变更通知时，看板会重新读取清单。页面在前台时每 30 秒自动刷新。

- **工具**显示管家对话实际注册的内置工具和已加载的插件工具。插件草稿、停用插件和只监听事件的插件不计入。实时通话和后台巡检只使用其中一部分。
- **Skill** 显示内置和本机技能的名称、用途、标识和标签。本机同名 ID 覆盖内置版本。
- **CLI** 仅统计管家可以直接调用的命令行工具。当前没有注册 CLI。看板不会扫描系统中安装的命令或执行命令。

清单通过已登录会话的 `GET /api/capabilities` 读取。查看清单无需配置对话模型，也不会调用模型或操作设备。

### 在「全屋设备」直接操作

点击带「可控制」标记的设备卡片。开关和遥控按键点按即提交，数值可拖动滑杆或直接输入，模式和档位用下拉菜单选择，最后点「设置」。设备详情里的「刷新」可重新获取状态。手动操作使用当前 Home Assistant 账号的权限，不需要配置 AI 模型。

- 除湿机可调目标湿度和运行模式。灯光按实际能力显示开关、亮度、色温或效果。米家电视按设备提供的实体显示遥控按键、音量、静音和输入源。
- 敏感开关会在详情中弹出确认卡片。点「批准执行」后才会提交，也可以取消。摄像头、门锁和安防设备只供查看。
- 提示「已提交」表示尚未读到目标状态。请先刷新核对，不要反复点击。设备不可用时会隐藏对应控件，连接恢复后重新刷新。

### 查看摄像头实时画面

家庭管家只有一台通过 Home Assistant 接入的摄像头时，授权后会在「全屋设备」顶部直接显示摄像头模块并静音播放。点击「停止播放」可暂停取流，点击「播放」可继续。如果摄像头提供多路码流，可以在模块中切换。视频由本机家庭管家通过已有的 Home Assistant 授权转发。

摄像头的 ONVIF 配置可能标称 H.264，实际输出 H.265。要启用手机兼容播放，在项目根目录运行 `node home-assistant/sync-components.mjs`，在 `runtime/config/configuration.yaml` 顶层添加 `household_camera:` 并重启 Home Assistant 和看板。看板根据 Home Assistant 已加载的组件，只给 ONVIF 摄像头提供「兼容」和「原画」两个选项。切换后播放的是同一视频源。

- 「兼容」默认启用。Home Assistant 根据当前账号的摄像头读取权限获取视频，通过 TCP 连接现有 RTSP 视频源并在本机解码，以最高每秒 8 帧、宽高不超过 960×720 的静音 MJPEG 发送给看板。多人看同一路时共用解码器，最后一人关闭后释放连接。没有落盘录像。
- 「原画」沿用 Home Assistant 的 HLS 视频，保留原始分辨率，声音取决于视频源及浏览器支持。若手机无法解码 H.265，切回同一视频源的「兼容」即可。

离线验证使用 `home-assistant/tests/simulate_onvif_video.py`。在隔离的 Home Assistant 测试容器中只读挂载 `household_camera` 组件，将脚本通过标准输入传给 Python 即可。它使用合成 H.265 视频和模拟授权，不需要挂载家庭配置或连接真实摄像头。

### 从手机访问家里的 Windows 实例

手机浏览器打开家庭管家后，可以用底部页签切换「全屋设备」「管家对话」「管家能力」和「记忆中心」。离开设备页时会暂停摄像头取流，返回设备页时会重新打开画面。手机上的设备操作继续使用当前 Home Assistant 账号的权限。

在家中 Windows 电脑运行本项目的看板和 Home Assistant。以下两种入口可以同时开启，本机仍可用 `http://127.0.0.1:8765/`。各入口分别登录，沿用同一套设备与管家记录。

#### 在家通过 Wi-Fi 直连

默认关闭局域网入口。首次启用前用 `npm ci --prefix web` 安装包含 `httpxy` 的看板依赖。用 `ipconfig` 找到这台电脑连接家庭路由器的以太网或无线网卡，将它的 IPv4 地址写到 `runtime/dashboard.env`。保留已有的 Tailscale 和模型配置。下面的地址仅为示例。

```dotenv
HOUSEHOLD_LAN_IPV4=192.168.1.100
```

看板会在指定地址提供看板端口（默认 TCP 8765）和 Home Assistant 登录入口（TCP 8123），两者都只接受该网卡所在子网的客户端。Docker 仍只发布到回环地址。Home Assistant 需按下文配置反向代理，已有可用的 Tailscale 入口时可沿用同一直接代理 IP。若 Windows 防火墙拦截连接，只允许家中网卡上这两个端口来自家庭子网的连接。

重启看板后，手机连到同一家庭网段，打开 `start-windows.ps1` 输出的 `LAN dashboard` 地址，例如 `http://192.168.1.100:8765/`，点击「连接 Home Assistant」。直连使用明文 HTTP，仅适用于可信家庭网络，请勿将这两个端口映射至公网。建议在路由器为电脑保留 IP。地址变动时更新配置并重启看板。删除该配置并重启即可关闭直连。

#### 在家通过 Wi-Fi 使用 HTTPS

按[局域网 HTTPS 配置说明](LAN_HTTPS.md)签发证书并配置 `HOUSEHOLD_LAN_TLS_DIR`。手机信任本机签发的 CA 后，在家庭网段直接访问 HTTPS 看板（8766）和登录入口（8124），可使用麦克风和实时通话。

#### 通过 Tailscale 私有 HTTPS 访问

让手机与 Windows 加入同一个 Tailscale 网络。将访问权限限定在获准的家庭设备与两个 HTTPS 端口。Tailscale 继续转发到本机回环地址。

在 Windows 上先用 `tailscale serve status` 核对端口，再为两个本机服务分别配置私有 HTTPS 入口。若更改过看板的本机端口，将示例中的 `8765` 替换为实际端口。 [Tailscale Serve 文档](https://tailscale.com/docs/reference/tailscale-cli/serve)

```powershell
tailscale serve --bg --https=443 http://127.0.0.1:8765
tailscale serve --bg --https=8443 http://127.0.0.1:8123
```

从 `tailscale serve status` 取两个 HTTPS 来源，将它们分别写入 Windows 项目的 `runtime/dashboard.env`。下方主机名为示例。

```dotenv
HOUSEHOLD_PAGE_HTTPS_ORIGIN=https://home-pc.example.ts.net
HOUSEHOLD_HA_HTTPS_ORIGIN=https://home-pc.example.ts.net:8443
```

在 Windows 本机打开 Home Assistant 的「设置 → 系统 → 网络」，为反向代理开启 `Trust X-Forwarded-For`，在 `Trusted proxies` 仅填写 Home Assistant 实际收到的直接代理 IP。Docker 有端口转发时，以 Home Assistant 日志显示的来源 IP 为准。然后重启看板服务，在手机用第一个 HTTPS 地址访问并按提示完成 Home Assistant 授权。手机使用移动数据时可在「全屋设备」验证实时画面。 [Home Assistant 反向代理说明](https://www.home-assistant.io/integrations/http/#reverse-proxies)

### 启用 Agent 对话

管家对话使用随看板安装的 Pi 依赖（`@earendil-works/pi-ai` 与 `@earendil-works/pi-agent-core`），只需在项目根目录运行一次 `npm ci --prefix web`。将模型凭据配置在本机 `runtime/dashboard.env`，文件权限设为仅自己可读。

```dotenv
HOUSEHOLD_AGENT_API_KEY=填入自己的模型密钥
HOUSEHOLD_AGENT_MODEL=deepseek-v4-flash
```

默认模型提供方为 `deepseek`（地址 `https://api.deepseek.com`）。可按需在 `runtime/dashboard.env` 指定 `HOUSEHOLD_AGENT_PROVIDER`（支持 `deepseek`、`openai`、`openai-responses`、`anthropic`、`google`、`ollama`、`custom`）、`HOUSEHOLD_AGENT_API` 及 `HOUSEHOLD_AGENT_BASE_URL`（HTTPS 或本机回环 HTTP）。保存后重启页面服务。Mac 可单独运行 `sh web/dashboard.sh stop` 和 `sh web/dashboard.sh start`，Windows 可用上面的关闭和启动脚本。

管家在页面后端以常驻实例运行，对话历史、家庭偏好记忆与巡检记录保存在本机 `runtime/butler.sqlite`（已纳入 Git 忽略），重启服务后可自动恢复。管家正在处理请求时，输入框保持可用，点击「插话」可将纠偏消息安全注入下一轮工具调用前（`steer`）。

「管家对话」顶部的灯泡打开管家建议，铃铛打开提醒与工具，右侧调节图标打开对话设置。设置里可以切换思考模式、自动朗读和退出连接。思考模式默认关闭，切换后对下一条文字对话生效。开启后，在回复中点「思考过程」即可展开或折叠模型实时返回的内容。使用 DeepSeek 或兼容服务时自动启用 DeepSeek `thinking` 协议并流式展示思考过程。

#### 小满与人格中心

默认昵称是「小满」。闲聊时小满爱接梗，遇到有趣的事可以多聊几句。查状态、发指令时先说结果，发生故障或涉及隐私时收起玩笑。随时可以说「说重点」或「展开讲讲」调整这次回答。

登录后点击[管家对话](http://127.0.0.1:8765/#agent)顶部的管家名字，打开「人格中心」。家庭管理员可以修改昵称、欢迎语和 `SOUL.md` 正文，其他成员可以查看。点击「填入俏皮预设」可预览初始设定，点「保存到全家」才会生效。下次文字提问、开始新通话或请求看图时会读取新设定，已有对话历史和正在进行的通话会保留。每个人仍可单独调整建议频率。

首次启动会从 `web/persona/` 补齐 `runtime/butler/` 下缺少的文件。可在 `runtime/dashboard.env` 里用 `HOUSEHOLD_PERSONA_DIR` 指定独立目录。文件采用 UTF-8，手工修改后无需重启看板。

| 文件 | 内容与范围 |
|---|---|
| `IDENTITY.md` | 首行用一级标题写昵称（最多 16 字），下方写一行欢迎语（最多 80 字）。欢迎语只在看板显示 |
| `SOUL.md` | 全家共用的性格和说话方式，最多 1,500 字。文字、实时语音和单帧看图使用同一份人设 |
| `USER.md` | 登录成员文字对话通用的称呼习惯。个人信息仍由记忆中心按成员管理 |
| `HEARTBEAT.md` | 后台只读巡检的报告口吻。实际巡检和提醒时间由看板设置决定 |
| `AGENTS.md` | 家庭管家的表达边界。设备权限、操作确认和工具限制由服务端代码执行 |

**人格文件全家共用，相关内容会随请求发给对应的模型。** 请勿填写家庭隐私、成员档案、密码或密钥。后三份文件各限 500 字。读取失败或内容校验不通过时，管家会使用内置人设并在人格中心提示。备份人设请单独保存该目录，记忆中心导出的 JSON 不包含这些文件。

#### 记忆中心与个人对话

连接 Home Assistant 后打开[记忆中心](http://127.0.0.1:8765/#memory)。每位家庭成员使用独立的 Home Assistant 账号，才能分开对话和个人记忆。同一账号在电脑和手机上共享记录。管家按 Home Assistant 返回的用户 ID 区分成员，无法确认身份时只保留本次登录的临时对话，暂停读写个人和共享记忆。

| 在文字对话里说 | 管家的处理 |
| --- | --- |
| 我平时喜欢喝 45 度的水 | 记录个人饮水偏好 |
| 今天给我调到 60 度 | 不改动长期偏好，设备操作仍按原有权限校验 |
| 我以后改喝 50 度的水了 | 更新自动提取的偏好。与手动添加、导入或固定的内容冲突时先请你确认 |
| 这周家里有客人 | 作为临时记忆，按北京时间在下周一零点失效 |
| 忘掉我的饮水偏好 | 按主题清理自己的对应记忆。标题无法匹配时请在记忆中心选择具体条目 |

- **个人与共享。** 自动提取的记录仅自己可见。家庭管理员可以在「添加记忆」时选择家庭共享。其他成员可查看已确认的共享条目，后台巡检和插件的记忆读取接口也仅能读取这部分内容。记忆不会授权设备操作、创建定时任务或启动自动化。
- **确认与修改。** 打开「待确认」检查候选，确认后才参与记忆检索。可按内容、分类和范围查找，修改重要程度和到期时间，固定常用记录或删除。固定的已确认记录即使与本轮问题无关也可能提供给模型。关闭「自动记忆」会停止自动提取和生成摘要，仍可手动添加、明确要求记住，以及使用已有记忆和最近对话。
- **本地处理。** 中文规则从用户发出的文字提取常见偏好、家庭关系、设备别名、临时安排和用户验证的排障经验。每累计 12 条可用消息生成一次话题摘要，最多保留 8 条未固定的自动摘要。SQLite FTS5 全文检索结合家居概念词表、匹配程度和时间等因素排序，不额外调用云端模型。自动提取和同义词识别有覆盖范围，重要事实建议在页面核对。语音转文字后点发送同样生效。
- **隐私。** 文字对话时，近期上下文和召回的记录会随请求发给所配置的对话模型。系统会过滤常见凭据格式，请勿输入密码、密钥或其他敏感资料。每个账号保留最近 24 条聊天消息。修改内容、忽略或删除记忆会清理关联的来源对话、自动摘要和检索索引，并阻止模型重新载入变更前的历史。页面上其他聊天、单独保存的副本和已导出的备份不会一并清空。
- **备份与恢复。** 「导出」生成可编辑记忆的明文 JSON 备份，含候选，不含聊天历史、登录信息或模型密钥配置。请妥善保管。每次可导入最多 2,000 条、4 MiB。已有同范围同标题的条目和已过期条目会跳过。含家庭共享记录的备份请使用管理员账号导入。

首次启动新版看板时会自动升级本机 SQLite 数据库。升级前可在看板停止时备份 `runtime/butler.sqlite` 和同名的 `-wal`、`-shm` 文件（若存在）。旧版家庭记忆保持家庭共享。旧聊天没有成员标识，原记录留在库中，不会分配给新登录的成员。重新启动看板后需重新连接 Home Assistant。

在项目根目录执行 `node --test "web/memory-*.test.mjs" "web/habit-*.test.mjs" web/learning-store.test.mjs web/voice-memory.test.mjs web/aliyun-voice.test.mjs "web/omni-*.test.mjs" web/resident-butler.test.mjs web/thinking-mode.test.mjs` 可验证迁移、成员权限、提取、召回、遗忘、记忆中心、实时通话和习惯学习。测试使用临时数据库、模拟的 Home Assistant 和模型响应。

#### 实时通话记忆

普通通话只会把相关的、已确认的家庭共享记忆提供给百炼，无法读写个人记忆。管家按登录账号区分成员，无法辨认实际说话人。只有本人独自通话时，才建议使用个人记忆。

1. 在[记忆中心](http://127.0.0.1:8765/#memory)展开「语音与习惯设置」，打开「通话使用个人记忆」。默认关闭。
2. 回到[管家对话](http://127.0.0.1:8765/#agent)，每次拨打前单独勾选「本次仅本人通话」。通话会把近期文字对话的话题和相关已确认记忆发给百炼。授权失败时会停止连接。关闭授权会结束同账号正在使用个人记忆的通话。
3. 可以问「我平时喜欢喝几度的水」，或说「请记住，我喜欢喝 45 度的水」。明确要求保存时，管家按本轮最终识别的原话核对，遇到受保护的旧记录会先请你确认。

开启「自动记忆」后，挂断时会从已完成的话轮提取个人候选，并用预设词汇概括最近一次通话的话题。该摘要最多保留 24 小时，可以在文字对话中问「刚才通话聊了什么」。关闭「自动记忆」后仍可主动要求保存。看板不会把通话音频或整段字幕写入记忆库。语音识别可能有误，请在记忆中心核对条目。

#### 生活习惯学习

「语音与习惯设置」有两个独立的学习开关，均与「自动记忆」分开。学习从启用后的新操作开始，旧审计日志没有可靠的成员归属，不会用于补算习惯。

- **个人习惯学习**默认开启。看板、文字对话和已授权的本人通话中，只有通过设备回读核实的人工操作才会计入。普通通话、定时任务、失败和未核实的指令不计入。
- **家庭习惯学习**默认关闭。管理员可在配置后台巡检 `HOUSEHOLD_HA_DAEMON_TOKEN` 并重启看板后开启。后台需连接 Home Assistant 并取得设备清单。只采纳带直接用户标识、没有上级调用的支持设备变化，过滤看板回报、已标识的自动化和来源不明的变化。实体按键等无用户标识的操作会漏记。家庭候选仅管理员可见，确认后才向全家共享。
- **判断标准**按北京时间分工作日（周一至周五）、周末和两小时时段。同一设置按当天最后一次调整计票。至少 3 个不同日期重复出现，且占相关操作日的三分之二以上，才会在「待确认」中显示。还会识别 15 分钟内连续操作两台设备的规律。置信度随时间衰减，30 天没有重现的候选会移除。
- **检查与清理**可筛选「生活习惯」并查看出现天数。确认后用于回答问题，不会自动执行操作。忽略会暂停同一建议 30 天，之后需要新证据。每个范围最多保留 90 天、2,000 条学习样本，使用散列设备标识、简化的房间和设备名称、分钟时间和支持的设置值。关闭对应开关会清除该范围的样本和待确认习惯，保留已确认记忆和原有操作审计。关闭个人学习后，该账号后续的直接 HA 操作也不参与家庭学习。

#### 管家建议与家庭报告（V2.0）

登录后打开[管家对话](http://127.0.0.1:8765/#agent)，点击「管家建议」。页面可见时约每分钟更新一次，也可点「刷新」。建议只在当前成员的看板内提示。判断、统计和反馈都在本机完成，不调用云端模型。

| 页面内容 | 判断依据与操作 |
|---|---|
| 设备设置 | 对比已确认的偏好和 Home Assistant 当前状态。支持湿度、空调温度、灯光、风速和饮水机预设。比如设定值符合偏好但房间湿度高出至少 5 个百分点，管家可以建议开启已关闭的除湿机。可核对设备和数值后确认执行 |
| 故障预警 | 检查近 7 天内可用的操作和巡检记录。重复失败、离线或曾有排障经验的设备再次异常时给出检查建议。相隔不足 10 分钟的连续异常合并计算。预警只作参考 |
| 习惯变化 | 把当前设备状态与本人或家庭已确认的同一时段习惯比对。该时段已有相同操作的成功回读时，跳过重复建议 |
| 定时建议 | 对有至少 3 天证据、最近 30 天出现过的已确认单设备习惯，建议按工作日或周末发起定时确认。可修改北京时间和星期。创建后规则和到点的待确认操作全家可见，每次仍需有人批准才执行，15 分钟未批准即过期 |
| 今日简报 | 按北京时间展示当天的设备状态快照、已核实操作、失败或未核实次数和后台设备告警。快照超过 30 分钟或跨日会提示已过期 |
| 每周使用 | 汇总上一个完整自然周（周一至周日）的看板操作日、已回读确认次数、常用设备类别和异常情况。只统计已有记录，不推算使用时长或能耗 |

建议默认「正常提醒」。北京时间 08:00 至 22:00 最多每小时新提示一条，同一条通常间隔一天，定时建议间隔一周。其余时段仍可查看。选择「减少提醒」后，提示间隔变为三倍。选择「关闭建议」后仍可看报告。对单条建议点「今天忽略」将隐藏到次日，点「有用」可提高后续提醒优先级，点「少提醒」会暂停 7 天，重复选择可延长至 14 天或 28 天。

个人建议依据当前登录账号可读取的设备和已确认记忆生成。确认操作时重新读取设备并核对建议，目标变化或建议失效时不会执行。**关闭建议或删除记忆不会取消已单独创建的家庭定时任务**。请到「提醒与工具」的「定时任务」中停用或删除。管家不会因记忆内容而自动执行设备操作。

家庭简报和周报只保留汇总数据，不含个人记忆、设备名称或原始消息。服务启动时和每 5 分钟自动更新，读取设备清单和后台巡检也会刷新快照。报告与按日汇总保留 28 天。升级时从尚存的日志补算，首周数据可能不完整。预警最多检查最近 100 条操作和 100 条巡检记录。未配置 `HOUSEHOLD_HA_DAEMON_TOKEN` 时，设备状态依赖看板刷新，期间发生的离线等变化可能漏报。

#### Qwen-Omni-Realtime 实时通话

打开[管家对话](http://127.0.0.1:8765/#agent)，登录 Home Assistant，点击输入框里的「通话」，选择音色后点「实时通话」并允许使用麦克风。看到「已接通」后即可连续交谈，管家说话时可以直接插话。「静音」暂停发送麦克风音频，「挂断」结束通话。手机请使用上文配置的局域网或 Tailscale 私有 HTTPS 地址。

通话前点「实时通话」旁的音色名称，可以按名字、风格或方言搜索。点「试听」播放[阿里云官方样音](https://help.aliyun.com/zh/model-studio/omni-voice-list)，再点「停止」即可结束。试听不打开麦克风、不建立模型会话，也不会修改选择。点名称或「使用」后，下次通话就会使用该音色，无需重启。看板提供 55 个有官方样音的音色，首次试听时从阿里云下载所选片段并缓存在看板进程内。

选择只保存在当前浏览器的当前看板地址下。其他设备和新浏览器继续用 `HOUSEHOLD_OMNI_VOICE` 配置的默认音色，例如 `Sunny`（四川晴儿）。选择列表里的「看板默认」即可恢复默认设置。实时通话音色与文字回复的本地朗读相互独立。

实时通话直接使用 [Qwen-Omni-Realtime](https://help.aliyun.com/zh/model-studio/realtime) 的 `qwen3.8-omni-flash-realtime`，不依赖文字模型或本地语音包。看板后端通过百炼业务空间专属 WebSocket 与模型双向传输音频，密钥仅在后端使用。首次部署或升级看板时执行 `npm ci --prefix web`。在[百炼控制台](https://bailian.console.aliyun.com/)获取同一[地域和业务空间](https://help.aliyun.com/zh/model-studio/regions)的空间 ID 与 [API Key](https://help.aliyun.com/zh/model-studio/get-api-key)，添加到看板电脑上已被 Git 忽略的 `runtime/dashboard.env`，然后重启看板并重新登录。保留已有的 `HOUSEHOLD_AGENT_*` 配置。

```dotenv
DASHSCOPE_WORKSPACE_ID=替换为业务空间ID
DASHSCOPE_API_KEY=替换为该空间的百炼密钥
DASHSCOPE_REGION=cn-beijing
HOUSEHOLD_OMNI_VOICE=Tina
```

后两项可省略，示例值即默认值。新加坡空间用 `ap-southeast-1`。不要把密钥发到聊天或写入前端代码。

- 只有主动接通后才会向百炼发送麦克风音频，可能产生费用。看板不保存通话音频，实时字幕仅留在当前页面。每个登录会话同时只允许一路通话，单次上限 30 分钟。挂断、退出登录、页面转入后台或在手机切回设备页时停止通话。
- 通话期间可直接说「请帮我打开客厅的主灯」「把主卧除湿机调到 55%」，或问「哪些设备离线」。Omni 使用当前登录用户的 Home Assistant 授权，可查询全屋和设备状态、控制常规家电、调整目标湿度及饮水机预设。相关查询和操作结果会发给百炼。通话不会验证说话人的身份，附近的人也可能发出指令，不使用时请静音或挂断。
- 每次说清一个操作及对应的设备和参数。全屋只有一台除湿机时，可以直接说「关除湿机」。看板会匹配整机电源，排除加湿器、童锁、提示音和指示灯。若有多台除湿机，请补充房间并重说完整指令，例如「关闭主卧的除湿机」。看板会核对本轮最终转写和工具参数。插话或挂断会取消尚未提交的操作。已发给 Home Assistant 的请求可能已经生效，请先检查状态再重试。
- 普通单台设备可直接执行。通话中会单独显示「设备操作」结果，「已提交」表示还未回读到目标状态。批量控制和敏感开关需在「待确认操作」中点击「批准执行」。看板按现有规则保存操作审计与待确认记录。语音不执行场景或脚本，不直接控制门锁、摄像头、安防设备，也不能让饮水机出水。

#### 用千问看摄像头画面

在[管家对话](http://127.0.0.1:8765/#agent)直接发「帮我看看摄像头，猫在干嘛」，或在实时通话中说同样的话。只有一台可用摄像头时默认用它的第一路，也可以说「看看客厅摄像头的视频源 2」。有多台且目标不明确时，管家先追问，在一分钟内回复房间或设备名即可。仅打开看板、接通通话或查询设备在线状态不会发图。

- **按需查看**。明确的文字请求直接走千问。其他现场问题由文字管家判断是否调用 `inspect_camera`，通话中根据本轮最终语音转写核对请求。服务端只按用户原话选镜头，向阿里云百炼发送一帧新画面、本次问题和管家的人格设定，不附带聊天历史。观察结果不交给文字模型，不写入文字历史或自动记忆。通话会把回答交给千问转述，此后本次通话停止自动提取记忆。
- **通话中持续共享**。需要连续看时，在通话中选择镜头并点「持续共享」，等「画面已就绪」再开口。共享期间看板在本机取帧，千问检测到说话时才会收到图片，每秒最多一张。带图的提问不执行设备或记忆工具。第一张图片发出后，本次通话不再自动提取记忆。
- **停止共享**。点「停止共享」即可继续纯语音通话。静音、切走页面、挂断、退出登录或共享满 5 分钟也会停止共享，取消静音不会自动重开。停止后不再发送新画面，先前发出的图片仍可能在本次通话上下文中。需要清空通话上下文时请挂断。

两个入口都复用上面的百炼配置和 `qwen3.8-omni-flash-realtime`，按模型用量计费。升级时运行 `npm ci --prefix web` 安装含 `sharp` 的依赖，重启看板后重新登录。本机使用 `127.0.0.1`，手机使用 HTTPS。若看不到入口，请确认当前 Home Assistant 账号有权查看已启用且在线的 ONVIF 摄像头。扫地机器人镜头仍限手动播放。

取图时后端优先复用 `household_camera` 的局域网解码流，未加载该组件时请求 Home Assistant 的 JPEG 快照。若摄像头不提供快照，按「查看摄像头实时画面」一节启用兼容播放。后端在内存中清除图片元数据并压缩到最大 960×720、190 KiB，不保存图像或外发摄像头地址和凭据。按[百炼图片输入要求](https://help.aliyun.com/zh/model-studio/client-events)，单次查看使用程序生成的短静音和图片一起提交，不会打开麦克风。后台巡检和定时任务没有取图入口。

离线验证可运行 `node --test "web/*vision*.test.mjs" "web/camera-*.test.mjs" web/resident-butler.test.mjs web/aliyun-voice.test.mjs "web/omni-*.test.mjs"`。测试使用合成图片和模拟服务，无需真实摄像头或百炼密钥。

#### 可选的本地听写与回复朗读

「管家对话」支持点一下麦克风说话，再点停止，把识别结果追加到输入框。每次最多录 30 秒。核对房间、设备、数值和开关方向后点「发送」或「插话」。点击「取消」、切到手机设备页或把页面切到后台都会停止录音。管家仍使用原有对话模型、Home Assistant 会话和设备审批流程。

首次启用本地识别时，在运行看板的电脑上从项目根目录执行下面两条命令，然后启动或重启看板。已安装最新看板依赖时只需执行第二条。

```sh
npm ci --prefix web
node web/install-voice.mjs
```

安装脚本使用系统的 `curl` 和 `tar`，从 [sherpa-onnx](https://k2-fsa.github.io/sherpa/onnx/sense-voice/index.html) 下载约 163 MB 的 SenseVoice INT8 压缩包，校验 SHA-256 后安装到 Git 忽略的 `runtime/voice/`。重复执行会校验已有文件。模型首次识别时才载入，使用 CPU，无需额外 API 密钥。未安装时仍可打字。

本机用 [管家对话](http://127.0.0.1:8765/#agent)，手机用上文的局域网或 Tailscale 私有 HTTPS 地址。首次点击麦克风时请允许录音。[浏览器麦克风需要安全上下文](https://developer.mozilla.org/zh-CN/docs/Web/API/MediaDevices/getUserMedia)，局域网明文 HTTP 入口仅支持文字输入。

本地模式下，录音由浏览器发送给看板所在电脑，在内存中识别，不保存音频。点「发送」后，文字和必要的设备信息按现有配置交给对话模型。点击管家回复旁的「朗读」可播放或停止。右上角的扬声器可自动朗读新回复，默认关闭。本地朗读只使用浏览器提供的[本地中文语音](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisVoice/localService)，缺少时可在手机或电脑的系统设置里安装中文语音包。

#### 后台 24×7 只读巡检与受控轻插件

如需在关闭浏览器后继续保持 24×7 设备异常巡检与只读排障，可在 Home Assistant 创建一个最小权限专用账号，将其长期访问令牌写入 `runtime/dashboard.env`：

```dotenv
HOUSEHOLD_HA_DAEMON_TOKEN=填入只读巡检用长期令牌
```

后台守护进程仅使用该令牌订阅状态变化与执行只读排障（带事件去重冷却与每小时自动诊断预算熔断），严禁执行任何设备写操作；网页与手机端的设备控制仍严格使用当前登录用户的 OAuth 会话权限。未配置该令牌时，仅关闭后台巡检，看板与常驻对话不受影响。

家庭管家支持通过对话生成受控的只读扩展插件草稿（`diagnostic`、`watcher`、`tool`，保存在 `runtime/plugins/`）。草稿会自动执行静态安全扫描（禁止访问文件系统、子进程、环境变量或直接发起网络请求）和隔离单元测试，必须在页面「扩展插件」面板中由人工点击「批准启用」才会生效；已启用插件仅能使用声明的只读能力，连续异常 3 次将自动熔断停用。

#### 自我内省、Skill 技能、定时提醒与全屋分级控制

- **自我内省与只读诊断**：管家可通过 `inspect_butler_runtime` 核对当前运行框架、实际模型配置、工具列表、插件与定时任务状态，并通过 `list_project_files` / `read_project_file` / `read_runtime_logs` 只读查阅白名单内的项目源码与脱敏运行日志（严格拦截 `runtime/dashboard.env`、密钥、数据库和 HA 配置目录）。
- **Skill 技能目录**：内置技能存放在 `skills/<id>/SKILL.md`，本机自定义或覆盖技能可放在 Git 忽略的 `runtime/skills/<id>/SKILL.md`，由管家按需通过 `list_skills` / `load_skill` 加载。
- **定时任务与站内主动提醒**：支持在对话中创建一次性或 5 段 Cron（默认 `Asia/Shanghai`）的站内主动提醒、定时只读巡检及到期确认任务，状态持久化在 `runtime/butler.sqlite`，到期后经 SSE 实时推送到看板顶部提醒条和「巡检与主动提醒」抽屉。
- **全屋设备分级控制**：支持通过 `list_home_overview` 扫描全屋异常与停更设备，通过 `control_home_device` / `run_home_scene_or_script` 控制常规家电或触发 HA 场景脚本（禁止 `toggle`；门锁/安防/摄像头控制与系统服务硬拒绝；批量控制或路由器/冰箱/总闸等敏感开关自动进入页面「待确认操作」卡片，经人工批准后以当前 OAuth 会话执行并写入审计日志）。

启动对话后，消息和技能查询到的必要设备状态会发送给所配置的模型。Home Assistant 授权和模型密钥由本机后端处理。状态查询和设备排障均为只读。

可以问「客厅扫地机器人为什么状态未知？查一下 Home Assistant 日志和厂商错误码。」排障工具先匹配一台设备，再读取状态和它关联的近期警告、错误摘要。读取 Home Assistant 系统日志需要通过已有的管理员会话授权；非管理员仍可读取有权限的设备状态。科沃斯集成提供状态、电量请求的厂商错误码。送给模型的排障证据只包含筛选后的日志类别、时间、接口名和错误码，原始日志和凭据保存在本机。

可以说「把主卧除湿机调到 55%」。湿度工具使用当前 Home Assistant 会话的控制权限，匹配一台加湿器或除湿机，并校验设备的目标湿度范围。目标值已经一致时直接返回。提交后先回读 Home Assistant 记录的目标值。结果仍待确认时，工具按当前会话的权限查询相关日志摘要，并在对话里展示回读和日志检查结果。提交结果不明时仅继续只读排查。设备侧是否生效可在米家 App 或设备面板上核对。
