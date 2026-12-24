# 开发交接与回归

更新于 2026-12-24，工作分支为 `codex/app-shell`。

[项目架构与模块划分](design/项目架构.md) · [日常操作](operations/使用手册.md) · [文档索引](README.md)

## 1. 当前状态总览

[Android 1.3.0 可信手机](releases/V1.3.0升级与验收.md)支持首次验证后按入口长期登录。看板与家中 Caddy 需同步升级，Windows 重新打开「管家配置 → 账号中心 → 可信手机」可按授权编号撤销。手机端需要覆盖安装并由本人首次确认。验收时区分签名测试、模拟 WebView 和真机，重点检查断网恢复、后台切换、撤销时的相机停流及关联任务通知。账号的设备授权仍按入口独立生效。

### 本次整理后的代码入口

| 维护任务 | 主要文件和约束 |
| --- | --- |
| 检查看板启动、页面路由或公网资源 | [看板装配](../web/server.mjs)保留启动路径。[静态资源表](../web/network/assets.mjs)区分家庭侧资源与网关共享资源。更新公开清单后运行[资源一致性测试](../web/network/assets.test.mjs) |
| 核对持续登录 | [设备信任](../web/auth/device-trust.mjs)统一手机和电脑的授权摘要及成员、入口校验。手机与电脑仍各用各的表、恢复方式和撤销入口。详细流程见[访问控制设计](design/客户端与访问控制.md) |
| 修改计划、对话或语音 | [任务接口](../web/tasks/routes.mjs)负责登录上下文、可见范围、创建和操作。[调度器](../web/scheduler.mjs)执行计划。互动工具和后台只读诊断分开组装。共享与个人通话都先取一次性授权。详见[管家与数据服务](design/管家与数据服务.md) |
| 排查摄像头播放、配对或云台 | 三个品牌的公共进程管理、单摄访问和 ONVIF 操作在 [providers](../web/devices/providers/)。[单摄会话](../web/devices/single-camera.mjs)与[云台操作](../web/devices/camera-ptz.mjs)负责上层权限和会话。详见[设备设计](design/设备与适配器.md) |
| 清理工作区 | 先核对 `git status --short` 和文件引用。运行数据和签名仅存本机，保留迁移快照与独有产物。模拟上传在独立临时目录执行，测试后仓库根目录不应再出现 `undefined/temp` |

本项目在 Windows 上使用 Docker Desktop 与本机看板，Mac 试用环境使用独立的 `household` Colima。Windows 迁移工具和加密快照见[恢复说明](../README.md#在-windows-恢复-home-assistant-快照)。保留小米集成的代理与 TLS 校验。巡检和主 Agent 使用 Pi，早期 DSH 工具只作历史参考。

---

## 2. 仓库关键文件地图

### 根目录与运维脚本
- `AGENTS.md`：仓库开发规范（**硬性要求：每次提交前必须在 `COMMIT_LOG.md` 顶部补充对应条目并同提交入库；日志和文档中严禁泄露凭据与家庭隐私**）。
- `README.md`：Mac / Windows 启停、快照恢复、各设备接入、多模型与常驻守护/插件说明。
- `COMMIT_LOG.md`：按时间倒序维护的提交记录。
- `start-mac.sh` / `stop-mac.sh` / `resume.sh` / `resume-onvif-camera.sh`：Mac 侧启停与代理/ONVIF 转发脚本。
- `start-windows.ps1` / `stop-windows.ps1`：Windows Docker Desktop + Node 看板启停脚本。
- `migration/restore-home-assistant.mjs`：Windows 解密恢复 HA 配置快照脚本。
- `archive/dsh-smoke/`：早期 DSH + stdio MCP 验证脚本（已归档，看板已不再依赖）。

### Web 看板与常驻 Pi 管家（`web/`）
- [文件中转站](../README.md#文件中转站)由 `web/transfers/`、`web/public/transfers.js` 和 Android 1.2.0 的 `TransferPicker` 实现。`/api/transfers` 只接受本机或家庭 HTTPS 的本人会话。SQLite 预留容量并记录清理队列，文件单独存放。主 Agent 的 `read_transfer_status` 只读汇总数据。Windows 在「基础设置」管理开关和限额。
- `web/server.mjs`：HTTP/SSE 入口、HA OAuth2 + PKCE 会话管理（8 小时内存会话）、摄像头 HLS 代理，并装配 `memoryStore`、`pluginHost`、`skillRegistry`、`butler`、`daemon`、`scheduler`。
- [公网可信电脑](../README.md#公网可信电脑)由 `web/auth/remote-computers.mjs` 维护 30 天固定有效期和撤销记录，`web/auth/remote-computer-login.mjs` 负责浏览器凭据。恢复时通过现有公网登录接口核对原通行密钥绑定、HA 成员与管家账号版本。Windows 账号中心在独立数据库连接中撤销，在线会话会复核授权并断开。验收覆盖 `web/auth/remote-computers.test.mjs`、`web/remote-access.test.mjs`、`web/remote-ui.test.mjs` 和 Windows 面板测试。
- [按账号分配设备权限](../README.md#按账号分配设备权限)在 Windows 账号中心管理。由 `web/windows-devices.mjs` 按入口列出能力，`web/auth/device-access.mjs` 保存账号授权，`web/devices/device-scope.mjs` 过滤 HA 设备。看板会在授权变化时终止旧会话中的取流、待确认操作和对话。双摄与酷豆丁公网直连预览各自默认关闭，按账号和当前配对分别授权。升级需同步加载 `gateway/Caddyfile` 和看板代码。分别验证只授权一台、两台同时授权和撤权停流，公网酷豆丁仅开放静音 MJPEG，原画、云台和管家看图保持关闭。
  - 关键 API：`/api/session`、`/api/devices`、`/api/chat`（支持普通 JSON、思考模式 NDJSON、运行中 `mode: 'steer' | 'followUp'` 返回 202）、`/api/chat/history`、`/api/events`（SSE）、`/api/patrol`、`/api/patrol/ack`、`/api/plugins`、`/api/plugins/action`、`/api/skills`、`/api/schedules`、`/api/schedules/action`、`/api/actions/pending`、`/api/actions/decision`。
- `web/agent.mjs`：Pi 模型配置解析（多 provider 路由 + DeepSeek `thinkingFormat` 兼容）、全屋总览（`list_home_overview`）、核心查询/排障与分级设备控制工具（`read_home_device`、`diagnose_home_device`、`set_home_target_humidity`、`set_water_dispenser_preset`、`control_home_device`、`run_home_scene_or_script`）。
- `web/self-inspect.mjs`：管家运行时自检与脱敏只读代码/日志诊断工具（`inspect_butler_runtime`、`list_project_files`、`read_project_file`、`read_runtime_logs`），通过路径白名单 + `realpath` 防符号链接穿透 + 敏感内容掩码严格隔离凭据。
- `web/skill-loader.mjs` + `skills/*/SKILL.md`：标准 `SKILL.md` 渐进式技能发现与按需加载（支持 `runtime/skills/` 本机覆盖）。
- `web/scheduler.mjs` 按一次性延迟、ISO 时间和五段 Cron 调度，默认北京时间。`web/tasks/` 实现独立的只读主 Agent、个人结果、限额与手机订阅。新个人任务按管家账号隔离，旧提醒和全家巡检保留原范围。Android 1.1.0 在家庭 HTTPS 入口订阅，使用前台服务接收和系统作业补收。配置、保留期及验收见[定时自主任务与手机通知](../README.md#定时自主任务与手机通知)。
- `web/memory-store.mjs` 使用 Node 内置 `node:sqlite`，默认落盘 `runtime/butler.sqlite`，测试支持 `:memory:`。除对话、巡检、定时任务、待审批操作和审计日志外，还通过 `web/memory-manager.mjs` 管理记忆、成员设置、来源和摘要关联。旧版家庭记忆保留为共享记录，旧对话不分配给新成员。
- `web/memory-extractor.mjs` 负责本地中文规则提取、敏感信息过滤和话题摘要。`web/memory-retriever.mjs` 通过 SQLite FTS5 和本地概念词表召回。插入、更新和删除需使用注册了检索函数的连接，以同步索引。
- `web/public/memory.js` 和 `web/public/memory.css` 实现 `/#memory`。登录后调用 `GET /api/memories` 查看本人和家庭共享记忆。`POST /api/memories` 需携带本次登录的 `sessionStamp`。服务端通过 HA `auth/current_user` 确认成员身份和管理员权限，每个成员使用独立的常驻对话实例。后台进程只能读取已确认的共享记忆。
- V1.2 的 `web/voice-memory.mjs` 为普通通话提供只读共享记忆。本人通话要求打开 `voiceMemory`，每次拨打前通过 `POST /api/voice/memory-access` 核对登录并申请一次性授权。WebSocket 升级时必须同时匹配当前会话、30 秒有效的随机子协议和 `personal=1`。授权串不放入 URL。转发帧与工具结果前核对会话和记忆有效性。只传近期文字话题和限长的已确认记忆。通话结束后按 `autoRemember` 直接保存明确的个人偏好及 24 小时话题摘要，不落盘音频或完整字幕。语音和文字共用写入规则，跳过不确定的表述和受保护的冲突项，不产生待确认记忆。
- V1.3 的 `web/habit-events.mjs` 对 HA 人工变化做来源核验，并按实体抑制 60 秒内的看板回报。`web/habit-learner.mjs` 统计北京时间的不同操作日、参数和相邻动作，`web/learning-store.mjs` 在记忆列表查询时同步候选，确认前再次验证证据。个人学习默认开启，家庭学习由管理员主动开启，依赖后台巡检。样本与反馈按范围隔离。升级自动建立 `learning_settings`、`habit_observations`、`habit_evidence` 和 `habit_feedback`，无需回填旧审计日志。
- V2.0 的 `web/proactive-rules.mjs` 用实时快照、已确认记忆和近期异常判断偏好差异、故障、习惯偏差和定时建议。`web/proactive-butler.mjs` 管理按成员隔离的频率与反馈。登录后 `GET /api/proactive` 只向当前会话返回建议和家庭简报，个人建议不经全家 SSE 广播。`POST /api/proactive` 核对 `sessionStamp` 和当前会话最近 10 分钟展示过的建议，执行前按新快照重新计算，拒绝前端提供设备或参数。定时建议只建 `action_confirm`，批准时再用看板权限、设备能力和确认文案复核。建议执行和定时批准均排除在习惯学习之外。
- `web/household-reports.mjs` 通过 SQLite 触发器对审计与后台巡检做按日汇总，原始日志轮转后仍能发布今日简报和上周报告。仅统计允许的设备类型与结果。报告、快照及计数保留 28 天。运行 `node --test "web/proactive-*.test.mjs" web/household-reports.test.mjs web/thinking-mode.test.mjs` 验证规则、反馈、简报、前端和模拟审批全流程。
- `web/resident-butler.mjs`：常驻 Pi `Agent` 管理器（`maxSteps = 8`），支持历史恢复、滑动窗口裁剪、记忆与技能目录注入、`remember_household_fact` / `recall_household_memory` 工具、`steer`/`followUp` 双队列，以及严格只读 + 每小时上限（默认 12 次）的 `runBackgroundDiagnosis()`。
- `web/ha-daemon.mjs`：后台 24×7 只读 HA WebSocket 守护进程（`HOUSEHOLD_HA_DAEMON_TOKEN`），支持指数退避重连、内置异常状态/低滤芯检测、冷却期去重、定时巡检与只读自动排障。
- `web/plugin-host.mjs`：受控轻插件外壳（目录 `runtime/plugins/{drafts,enabled,disabled}`），提供清单校验、静态安全扫描、剥离环境变量的隔离 `--check`/`--test`、只读 Capability 白名单注入、独立 `AbortController` 生命周期及连续失败 3 次自动熔断停用。
- `web/home-assistant.mjs`、`web/diagnostics.mjs`、`web/humidity-recovery.mjs`：HA WebSocket/REST 适配、系统日志与科沃斯错误码脱敏、湿度写后回读与自动排障。
- `web/control-options.mjs` 和 `web/dashboard-control.mjs` 根据 HA 上报能力生成详情控件。`POST /api/devices/control` 使用当前登录会话复核设备、实体、动作和参数。敏感开关走待确认队列，批准时重新核对目标。手动操作无需模型。
- `web/public/index.html`、`web/public/app.js`、`web/public/styles.css`：零框架前端（支持刷新恢复历史、处理中插话、SSE 巡检提醒条、插件草稿审核与启停）。

---

## 3. 必须守住的架构与安全不变量

人格系统由 `web/persona.mjs` 读取 `runtime/butler/` 下的五份 Markdown，模板位于 `web/persona/`。人格中心的 `GET /api/persona` 面向已确认身份的成员，`POST` 复核 Home Assistant 管理员身份、会话标识与文件版本，只可修改昵称、欢迎语和性格。常驻对话每轮读取一次人设，模型调用前组合风格和固定行为规则，不重建会话。实时通话在发起时读取，看图按请求读取，后台诊断只用巡检口吻。修改人设不改变工具、成员隔离或操作审批。可用 `node --test "web/persona*.test.mjs" web/thinking-mode.test.mjs web/resident-butler.test.mjs web/aliyun-voice.test.mjs web/aliyun-vision.test.mjs` 验证。

接手工作时，**严禁破坏以下红线**：

1. **静态安全内核不可自我修改**：HA 凭据、模型 API Key、设备写操作护栏、日志脱敏和预算熔断必须留在受保护的静态代码中，绝不暴露给插件或模型。
2. **写操作强确定性护栏**：
   - `set_home_target_humidity` 和 `set_water_dispenser_preset` 必须继续校验本轮用户原话意图、唯一目标消歧、参数范围、单次防重入锁和写后回读；
   - 后台巡检（`runBackgroundDiagnosis`）和扩展插件严禁持有任何设备写操作工具或权限。
3. **鉴权拆层原则**：
   - 网页/手机端的设备控制与高敏感日志访问继续走当前登录用户的 HA OAuth 会话；
   - `HOUSEHOLD_HA_DAEMON_TOKEN` 仅用于后台只读状态订阅与巡检；未配置时系统必须能降级正常运行。
4. **轻插件安全边界**：
   - 仅允许 `diagnostic`、`watcher`、`tool` 三类只读插件，工具名强制 `ext_` 前缀以防遮蔽核心工具；
   - 草稿不得自动启用，必须通过静态扫描 + 隔离检查并由人工批准后才迁入 `enabled/`。
5. **Home Assistant 自动化边界**：高频/固定阈值规则仍归 Home Assistant 自动化，常驻 Agent 仅处理跨设备综合判断、异常排障与自然语言交互。

---

## 4. 本机运行环境变量参考（`runtime/dashboard.env`）

> 本表只列常用选项。Windows 优先在「管家配置」管理，公网独立配置和受保护凭据另存于本机。实际值、家庭数据和签名材料不要放入仓库。

| 变量名 | 是否必填 | 默认值 / 说明 |
| --- | --- | --- |
| `HOUSEHOLD_AGENT_API_KEY` | 启用对话必填 | 模型服务 API Key |
| `HOUSEHOLD_AGENT_PROVIDER` | 可选 | `deepseek`（支持 `deepseek` / `openai` / `openai-responses` / `anthropic` / `google` / `ollama` / `custom`） |
| `HOUSEHOLD_AGENT_API` | 可选 | 按 provider 自动推断（如 `openai-completions`、`anthropic-messages`、`google-generative-ai`） |
| `HOUSEHOLD_AGENT_MODEL` | 可选 | `deepseek-v4-flash`（按 provider 给出默认模型） |
| `HOUSEHOLD_AGENT_BASE_URL` | 可选 | `https://api.deepseek.com`（仅允许 HTTPS 或本机回环 HTTP） |
| `HOUSEHOLD_HA_DAEMON_TOKEN` | 可选 | 后台 24×7 只读巡检用 HA 长期访问令牌（最小权限账号） |
| `HOUSEHOLD_PAGE_PORT` | 可选 | `8765` |
| `HOUSEHOLD_PAGE_HTTPS_ORIGIN` / `HOUSEHOLD_HA_HTTPS_ORIGIN` | 手机访问可选 | Tailscale Serve 两个不同的 HTTPS 来源 |
| `HOUSEHOLD_STATE_DB` / `HOUSEHOLD_PLUGINS_DIR` | 可选 | 默认分别为 `runtime/butler.sqlite` 与 `runtime/plugins`（测试可覆写为 `:memory:` 与临时目录） |

---

## 验证方法

在仓库根目录使用 Node.js 24 或更新版本。首次安装运行 `npm ci --prefix web`。以下命令覆盖根模块和各子目录，启动预检在打开数据库与启动监听前退出。

```powershell
node --no-warnings web/server.mjs --check-dashboard-startup
node --test --test-concurrency=5 "web/**/*.test.mjs" "gateway/*.test.mjs" "home-assistant/tests/*.test.mjs"
python -B -m unittest discover -s home-assistant/tests -p "test_*.py"
```

- 已有 Caddy 时，在测试进程中设置 `HOUSEHOLD_TEST_CADDY` 为可执行文件的绝对路径，`HOUSEHOLD_TEST_REMOTE_ORIGIN` 可使用测试来源 `https://home.example.test:8443`。真实 NGINX 双向中继测试需设置支持 stream 的 `HOUSEHOLD_TEST_NGINX`。查看测试摘要中的跳过项。
- [设备测试](design/设备与适配器.md#维护和验证)使用各自的 Python 环境。局域网证书测试另需安装 `cryptography`，执行 `python -B -m unittest discover -s web -p "test_*.py"`。修改 Mac 脚本还需 `sh -n resume.sh`。
- [Android 验证](../android/README.md#验证)包括原生单测、入口检查和可选浏览器测试。Windows 面板测试在 Windows 上运行。修改会话后要核对普通网页、Android 和控制窗口三处行为。
- [中转站连续对话测试](../web/omni-dashboard.test.mjs)让主 Agent 先从真实中转站读取汇总，再通过计算工具处理返回值。模型与 HA 使用模拟回复。验收时同时检查跨账号、部分失败、权限撤销、输出内容和工具调用顺序。
- 修改文档后检查相对链接、标题锚点、启动命令和源码路径。交付前运行 `git diff --check` 和 `git status --short`，不要将临时产物、配置或凭据提交。

## 真机和部署验收

1. 在授权测试环境中打开看板，核对 HA 的指定测试设备状态。执行一次允许的操作，刷新后对照实际读数。HA 离线时再核对混合模式的降级提示。
2. 按[管理与撤销](../README.md#可信手机)核对实际手机首次验证、App 关闭重开、重启、家庭与公网入口隔离、撤权停流。真实公网可达性需要从移动网络确认。
3. 有明确的模型和设备授权时再做真实对话、实时通话、语音切换、摄像头识别与任务通知。只读后台的令牌独立配置，插件草稿经人工批准后才运行。模拟测试无法证明外部账号、网络、实际设备或模型服务当前可用。
4. 维护运行主机前先保存窗口草稿和必要备份。检查[网关](../gateway/README.md)与主机分别是否需要更新，避免在正在播放或通话时中断会话。
