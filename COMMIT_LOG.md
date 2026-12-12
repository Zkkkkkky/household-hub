# 提交记录

按提交时间从新到旧排列，每条记录包含提交日期、标题和改动摘要。

## 2026-12-12 · Add device controls, scheduled reminders, and LAN access

- 看板按 Home Assistant 上报的能力显示控件，管家支持全屋概览、设备控制和场景调用。敏感开关与批量操作需人工确认，执行结果写入审计日志。
- 管家按需加载技能，支持只读自检和脱敏日志查询。SQLite 保存一次性与周期任务，看板实时接收巡检和任务提醒。手机端更新设备卡片和筛选栏，在对话入口显示未读数量。
- 新增默认关闭的局域网入口，仅允许同网段访问，各入口分别登录。部署新版看板时运行 `npm ci --prefix web` 安装依赖。
- 科沃斯集成支持扫拖和回充，并区分充电中与已停靠。飞利浦饮水机按机型提供预设并回读设备状态。Mac 和 Windows 启动时自动安装或备份升级已知旧版，保留本地改动。
- 归档早期 DSH 验证脚本，更新安装和交接文档。补充设备控制、升级备份、登录隔离和管家功能的回归测试。

## 2026-12-12 · Add project handoff guide for continuation

- 新增 `HANDOFF.md`，梳理当前架构、关键文件地图、安全不变量、环境变量、测试基线与后续真机验收及清理清单，便于其他 Agent 接手继续推进。

## 2026-12-12 · Add resident butler, patrol daemon, and plugin host

- 引入基于 Node 内置 `node:sqlite` 的本地持久化存储与常驻 Pi 管家实例，支持重启恢复会话、家庭长期记忆管理及运行中插话纠偏（`steer`）。
- 新增 24×7 后台只读 Home Assistant 事件守护进程与异常巡检排障，按冷却期去重并设每小时自动诊断预算熔断，通过 SSE 向看板实时推送提醒。
- 新增受控轻插件外壳与自我扩展审批闭环，对插件草稿执行静态安全扫描和隔离测试，经页面人工批准后以只读能力加载，连续报错自动熔断停用；同步补充回归测试与文档说明。

## 2026-12-12 · Prepare encrypted Home Assistant migration

- 保存 Home Assistant 配置、设备授权与 SQLite 历史记录的加密快照，提供 Windows 恢复步骤及独立密钥用法。
- 将看板 Agent 切换到 Pi，更新依赖、已有设备与对话回归测试和跨平台安装说明。

## 2026-12-11 · Adapt dashboard for mobile access

- 调整桌面与手机看板布局，增加按房间筛选，并在手机端使用底部导航切换全屋设备与管家对话。
- 更新摄像头播放状态与控件，在切换页面时停止或恢复取流。
- 支持经 Tailscale Serve 访问 Windows 看板，为本机与私有 HTTPS 入口分别绑定 Home Assistant 授权会话，并补充配置步骤。

## 2026-12-11 · Expand household device integrations

- 接入中国大陆科沃斯扫地机器人和飞利浦水健康饮水机，在看板显示设备状态、用水统计及饮水机最后上报的四项读数。
- 支持 ONVIF 摄像头画面和 Mac 局域网转发，补充 Mac、Windows 的启动与停止脚本。
- 增加 DSH 湿度调整、饮水机预设、设备排障和思考模式，并补充回读、参数校验及回归测试。

## 2026-12-10 · Track project commit history

- 在 `AGENTS.md` 中明确每次提交都要更新提交记录，并随改动一并提交。
- 新增 `COMMIT_LOG.md`，补录项目初始化提交。

## 2026-12-10 · Initialize household hub

对应提交 `24942aa`。

- 添加 Home Assistant 本机启动脚本，支持恢复米家接入所需的小米云代理转发。
- 添加按房间查看设备状态的页面、DSH 只读对话和除湿机状态验证脚本。
- 整理安装说明和技术方案，将运行配置和本机设备标识保存在 Git 忽略的 `runtime/` 中。
