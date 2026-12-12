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

### 在「全屋设备」直接操作

点击带「可控制」标记的设备卡片。开关和遥控按键点按即提交，数值可拖动滑杆或直接输入，模式和档位用下拉菜单选择，最后点「设置」。设备详情里的「刷新」可重新获取状态。手动操作使用当前 Home Assistant 账号的权限，不需要配置 AI 模型。

- 除湿机可调目标湿度和运行模式。灯光按实际能力显示开关、亮度、色温或效果。米家电视按设备提供的实体显示遥控按键、音量、静音和输入源。
- 敏感开关会在详情中弹出确认卡片。点「批准执行」后才会提交，也可以取消。摄像头、门锁和安防设备只供查看。
- 提示「已提交」表示尚未读到目标状态。请先刷新核对，不要反复点击。设备不可用时会隐藏对应控件，连接恢复后重新刷新。

### 查看摄像头实时画面

家庭管家只有一台通过 Home Assistant 接入的摄像头时，授权后会在「全屋设备」顶部直接显示摄像头模块并静音播放。点击「停止播放」可暂停取流，点击「播放」可继续。如果摄像头提供多路码流，可以在模块中切换。视频由本机家庭管家通过已有的 Home Assistant 授权转发。

### 从手机访问家里的 Windows 实例

手机浏览器打开家庭管家后，可以用底部页签切换「全屋设备」和「管家对话」。切到对话时会暂停摄像头取流，返回设备页时会重新打开画面。手机上的设备操作继续使用当前 Home Assistant 账号的权限。

在家中 Windows 电脑运行本项目的看板和 Home Assistant。以下两种入口可以同时开启，本机仍可用 `http://127.0.0.1:8765/`。各入口分别登录，沿用同一套设备与管家记录。

#### 在家通过 Wi-Fi 直连

默认关闭局域网入口。首次启用前用 `npm ci --prefix web` 安装包含 `httpxy` 的看板依赖。用 `ipconfig` 找到这台电脑连接家庭路由器的以太网或无线网卡，将它的 IPv4 地址写到 `runtime/dashboard.env`。保留已有的 Tailscale 和模型配置。下面的地址仅为示例。

```dotenv
HOUSEHOLD_LAN_IPV4=192.168.1.100
```

看板会在指定地址提供看板端口（默认 TCP 8765）和 Home Assistant 登录入口（TCP 8123），两者都只接受该网卡所在子网的客户端。Docker 仍只发布到回环地址。Home Assistant 需按下文配置反向代理，已有可用的 Tailscale 入口时可沿用同一直接代理 IP。若 Windows 防火墙拦截连接，只允许家中网卡上这两个端口来自家庭子网的连接。

重启看板后，手机连到同一家庭网段，打开 `start-windows.ps1` 输出的 `LAN dashboard` 地址，例如 `http://192.168.1.100:8765/`，点击「连接 Home Assistant」。直连使用明文 HTTP，仅适用于可信家庭网络，请勿将这两个端口映射至公网。建议在路由器为电脑保留 IP。地址变动时更新配置并重启看板。删除该配置并重启即可关闭直连。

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

「管家对话」右上角的「思考模式」默认关闭，切换后对下一条发送的消息生效。开启后，在回复中点「思考过程」即可展开或折叠模型实时返回的内容。使用 DeepSeek 或兼容服务时自动启用 DeepSeek `thinking` 协议并流式展示思考过程。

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
