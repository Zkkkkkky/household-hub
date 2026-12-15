# 项目交接与现状记录（Agent Handoff）

**2026-12-15 · 在家接手请先读[阿里云接入交接](ALIYUN_HANDOFF.md)。** 分支 `codex/aliyun-node-init`。ICP 首次备案进行中，公网转发尚未开启。

下文保留 Windows 迁移和应用功能的交接记录。云端状态和后续检查步骤见上方链接。

本文件用于帮助接手本仓库的下一个 Agent 快速掌握当前架构、已完成进度、必须遵守的安全不变量以及接下来的实测与待办事项。

---

## 1. 当前状态总览

项目「家庭管家」已完成以下核心里程碑：

1. **Home Assistant 底座与设备集成**
   - Mac 试用环境使用独立 `household` Colima + Home Assistant `2026.12.1` + Xiaomi Home `v0.5.0`（保留 `HOUSEHOLD_XIAOMI_PROXY` 代理转发及 TLS 校验）。
   - 自研并接入 **科沃斯扫地机器人**（`home-assistant/custom_components/household_ecovacs/`，`0.2.1`，区分充电中与已停靠，支持电量、脱敏错误码、全屋扫拖、暂停、继续、停止和回充）与 **飞利浦水健康饮水机**（`home-assistant/custom_components/household_philips_water/`，`0.2.0`，短信验证码授权、5 分钟用水统计、型号档位与 `set_preset` 实际回读）。启动脚本通过 `home-assistant/sync-components.mjs` 备份并升级未改动的旧版。
   - 支持酷豆丁 ONVIF 摄像头实时 HLS 画面与 Mac 局域网端口转发（`resume-onvif-camera.sh`）。
   - 支持桌面/手机双布局（手机端单栏页签、切页暂停摄像头取流）与 Windows + Tailscale Serve 私有 HTTPS 访问。
2. **Windows 迁移准备**
   - 已在 `migration/home-assistant-config.tar.gz.gpg` 保存 Home Assistant 加密配置快照，配套恢复脚本 `migration/restore-home-assistant.mjs`（密钥文件独立保存于仓库外）。
3. **Agent 框架已从 DSH 全面迁移至 Pi，并落地常驻化 + 轻插件平台（Phase 1–4 全部完成）**
   - 依赖收敛至 `web/package.json`：`@earendil-works/pi-ai@1.9.1`、`@earendil-works/pi-agent-core@1.9.1`、`hls.js@1.7.5`（不再依赖 `runtime/dsh-smoke`）。
   - 实现常驻会话、Node 原生 `node:sqlite` 持久化记忆、运行中插话纠偏（`steer`）、24×7 后台只读 HA 事件巡检守护进程、以及受控只读轻插件外壳与人工审批闭环。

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
- `web/server.mjs`：HTTP/SSE 入口、HA OAuth2 + PKCE 会话管理（8 小时内存会话）、摄像头 HLS 代理，并装配 `memoryStore`、`pluginHost`、`skillRegistry`、`butler`、`daemon`、`scheduler`。
  - 关键 API：`/api/session`、`/api/devices`、`/api/chat`（支持普通 JSON、思考模式 NDJSON、运行中 `mode: 'steer' | 'followUp'` 返回 202）、`/api/chat/history`、`/api/events`（SSE）、`/api/patrol`、`/api/patrol/ack`、`/api/plugins`、`/api/plugins/action`、`/api/skills`、`/api/schedules`、`/api/schedules/action`、`/api/actions/pending`、`/api/actions/decision`。
- `web/agent.mjs`：Pi 模型配置解析（多 provider 路由 + DeepSeek `thinkingFormat` 兼容）、全屋总览（`list_home_overview`）、核心查询/排障与分级设备控制工具（`read_home_device`、`diagnose_home_device`、`set_home_target_humidity`、`set_water_dispenser_preset`、`control_home_device`、`run_home_scene_or_script`）。
- `web/self-inspect.mjs`：管家运行时自检与脱敏只读代码/日志诊断工具（`inspect_butler_runtime`、`list_project_files`、`read_project_file`、`read_runtime_logs`），通过路径白名单 + `realpath` 防符号链接穿透 + 敏感内容掩码严格隔离凭据。
- `web/skill-loader.mjs` + `skills/*/SKILL.md`：标准 `SKILL.md` 渐进式技能发现与按需加载（支持 `runtime/skills/` 本机覆盖）。
- `web/scheduler.mjs`：零依赖定时任务引擎（支持一次性延迟/ISO 时间与 5 段 Cron、`Asia/Shanghai` 默认时区），驱动站内 SSE 主动提醒、定时只读巡检与到期确认卡片。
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

> 所有实际值仅存放在 Git 忽略的 `runtime/dashboard.env` 中，绝不提交进仓库。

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

## 5. 验证命令与基线结果

Windows 迁移阶段的历史验证记录（Node `v25.0.0`，项目要求 Node `>= 24`）：

```sh
sh -n resume.sh
node --test web/*.test.mjs
```

- 12 个测试文件共 **38 项单元测试全部通过**（`diagnostics`、`humidity-recovery`、`humidity-target`、`thinking-mode`、`water-preset`、`resident-butler`、`ha-daemon`、`plugin-host`、`self-inspect`、`device-control`、`scheduler`、`skill-loader`）。

---

## 6. 接手后的建议下一步（待实测与待整理项）

1. **端到端真机实测（最高优先级）**
   - 在本机（Mac 或迁移后的 Windows）运行 `npm ci --prefix web` 并重启看板，使用真实 `deepseek-v4-flash` 端到端验证：
     - 普通对话、思考模式流式展开、刷新页面恢复 `runtime/butler.sqlite` 历史；
     - 慢查询/工具执行期间使用「插话」（`steer`）；
     - 配置 `HOUSEHOLD_HA_DAEMON_TOKEN` 后验证 24×7 只读订阅、异常状态触发巡检提醒与 SSE 推送；
     - 对话触发 `propose_plugin` 生成一只读插件草稿 → 在页面审核代码 → 点击「批准启用」→ 在对话中调用 `ext_*` 工具 → 停用/删除。
2. **Windows 迁移与开箱即用验收**
   - 在 Windows 上按 `README.md` 验证 `migration/restore-home-assistant.mjs` 恢复快照、摄像头直连及 Tailscale 手机访问。
   - `start-windows.ps1` 已补齐首次启动自动复制 `household_philips_water` 与 `HOUSEHOLD_PHILIPS_WATER_PROXY` 透传。
3. **合入 `main` 分支前的清理决策**
   - `migration/home-assistant-config.tar.gz.gpg`（约 3 MB）属于迁移分支临时加密快照，合入 `main` 前建议向用户确认是否从主干移除并仅留迁移脚本。
   - `dsh-smoke/` 已归档至 `archive/dsh-smoke/`；合入前确认是否同步更新早期设计文档 `家庭管家技术方案.md`（部分段落仍停留在早期只读 DSH 阶段）。
