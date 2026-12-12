# 项目交接与现状记录（Agent Handoff）

更新日期：2026-12-12  
当前工作分支：`codex/ha-windows-migration`（最新功能提交：`0256769`）

本文件用于帮助接手本仓库的下一个 Agent 快速掌握当前架构、已完成进度、必须遵守的安全不变量以及接下来的实测与待办事项。

---

## 1. 当前状态总览

项目「家庭管家」已完成以下核心里程碑：

1. **Home Assistant 底座与设备集成**
   - Mac 试用环境使用独立 `household` Colima + Home Assistant `2026.12.1` + Xiaomi Home `v0.5.0`（保留 `HOUSEHOLD_XIAOMI_PROXY` 代理转发及 TLS 校验）。
   - 自研并接入 **科沃斯扫地机器人**（`home-assistant/custom_components/household_ecovacs/`，中国大陆开放平台 AK 只读状态/电量 + 脱敏厂商错误码）与 **飞利浦水健康饮水机**（`home-assistant/custom_components/household_philips_water/`，短信验证码授权、5 分钟用水统计 + AWS IoT WebSocket/MQTT 3.1.1 影子读数与 `set_preset` 预设服务）。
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
- `dsh-smoke/`：早期 DSH + stdio MCP 验证脚本（历史参考，看板已不再依赖）。

### Web 看板与常驻 Pi 管家（`web/`）
- `web/server.mjs`：HTTP/SSE 入口、HA OAuth2 + PKCE 会话管理（8 小时内存会话）、摄像头 HLS 代理，并装配 `memoryStore`、`pluginHost`、`butler`、`daemon`。
  - 关键 API：`/api/session`、`/api/devices`、`/api/chat`（支持普通 JSON、思考模式 NDJSON、运行中 `mode: 'steer' | 'followUp'` 返回 202）、`/api/chat/history`、`/api/events`（SSE）、`/api/patrol`、`/api/patrol/ack`、`/api/plugins`、`/api/plugins/action`。
- `web/agent.mjs`：Pi 模型配置解析（多 provider 路由 + DeepSeek `thinkingFormat` 兼容）、核心工具构造与确定性护栏（`read_home_device`、`diagnose_home_device`、`set_home_target_humidity`、`set_water_dispenser_preset`）。
- `web/memory-store.mjs`：基于 Node 24/25 内置 `node:sqlite`（`DatabaseSync`），默认落盘 `runtime/butler.sqlite`（测试支持 `:memory:`），维护 `conversation_turns`、`household_memory`、`patrol_events` 三张表。
- `web/resident-butler.mjs`：常驻 Pi `Agent` 管理器，支持历史恢复、滑动窗口裁剪、记忆注入、`remember_household_fact` / `recall_household_memory` 工具、`steer`/`followUp` 双队列，以及严格只读 + 每小时上限（默认 12 次）的 `runBackgroundDiagnosis()`。
- `web/ha-daemon.mjs`：后台 24×7 只读 HA WebSocket 守护进程（`HOUSEHOLD_HA_DAEMON_TOKEN`），支持指数退避重连、内置异常状态/低滤芯检测、冷却期去重、定时巡检与只读自动排障。
- `web/plugin-host.mjs`：受控轻插件外壳（目录 `runtime/plugins/{drafts,enabled,disabled}`），提供清单校验、静态安全扫描、剥离环境变量的隔离 `--check`/`--test`、只读 Capability 白名单注入、独立 `AbortController` 生命周期及连续失败 3 次自动熔断停用。
- `web/home-assistant.mjs`、`web/diagnostics.mjs`、`web/humidity-recovery.mjs`：HA WebSocket/REST 适配、系统日志与科沃斯错误码脱敏、湿度写后回读与自动排障。
- `web/public/index.html`、`web/public/app.js`、`web/public/styles.css`：零框架前端（支持刷新恢复历史、处理中插话、SSE 巡检提醒条、插件草稿审核与启停）。

---

## 3. 必须守住的架构与安全不变量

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

当前已验证通过（Node `v25.0.0`，项目要求 Node `>= 24`）：

```sh
sh -n resume.sh
node --test web/*.test.mjs
```

- 8 个测试文件共 **29 项单元测试全部通过**（`diagnostics`、`humidity-recovery`、`humidity-target`、`thinking-mode`、`water-preset`、`resident-butler`、`ha-daemon`、`plugin-host`）。

---

## 6. 接手后的建议下一步（待实测与待整理项）

1. **端到端真机实测（最高优先级）**
   - 在本机（Mac 或迁移后的 Windows）运行 `npm ci --prefix web` 并重启看板，使用真实 `deepseek-v4-flash` 端到端验证：
     - 普通对话、思考模式流式展开、刷新页面恢复 `runtime/butler.sqlite` 历史；
     - 慢查询/工具执行期间使用「插话」（`steer`）；
     - 配置 `HOUSEHOLD_HA_DAEMON_TOKEN` 后验证 24×7 只读订阅、异常状态触发巡检提醒与 SSE 推送；
     - 对话触发 `propose_plugin` 生成一只读插件草稿 → 在页面审核代码 → 点击「批准启用」→ 在对话中调用 `ext_*` 工具 → 停用/删除。
2. **Windows 迁移与开箱即用补齐**
   - 在 Windows 上按 `README.md` 验证 `migration/restore-home-assistant.mjs` 恢复快照、摄像头直连及 Tailscale 手机访问。
   - **已知小缺口**：`start-windows.ps1` 首次启动目前只自动复制 `household_ecovacs`，未同步复制 `household_philips_water`（非快照全新安装 Windows 时需补齐）。
3. **合入 `main` 分支前的清理决策**
   - `migration/home-assistant-config.tar.gz.gpg`（约 3 MB）属于迁移分支临时加密快照，合入 `main` 前建议向用户确认是否从主干移除并仅留迁移脚本。
   - 向用户确认历史目录 `dsh-smoke/` 是否继续保留或移除，以及是否同步更新早期设计文档 `家庭管家技术方案.md`（部分段落仍停留在早期只读 DSH 阶段）。
