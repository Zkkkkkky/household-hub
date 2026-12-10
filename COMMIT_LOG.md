# 提交记录

按提交时间从新到旧排列，每条记录包含提交日期、标题和改动摘要。

## 2026-12-10 · Track project commit history

- 在 `AGENTS.md` 中明确每次提交都要更新提交记录，并随改动一并提交。
- 新增 `COMMIT_LOG.md`，补录项目初始化提交。

## 2026-12-10 · Initialize household hub

对应提交 `24942aa`。

- 添加 Home Assistant 本机启动脚本，支持恢复米家接入所需的小米云代理转发。
- 添加按房间查看设备状态的页面、DSH 只读对话和除湿机状态验证脚本。
- 整理安装说明和技术方案，将运行配置和本机设备标识保存在 Git 忽略的 `runtime/` 中。
