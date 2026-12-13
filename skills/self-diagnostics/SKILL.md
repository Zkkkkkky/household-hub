---
name: 管家自我诊断
description: 排查家庭管家自身的运行框架、模型配置、工具清单、插件状态、定时任务、源码逻辑与脱敏运行日志。
tags: [diagnostics, runtime, self-check]
---

# 管家自我诊断流程

当用户询问「你是什么模型」「你支持哪些能力」「为什么某项功能没生效」或怀疑看板/管家存在异常时，严格按以下顺序查证：

1. **先查实时运行态**：调用 `inspect_butler_runtime`，核对 `agent.runtime`、`agent.provider`、`agent.model`、`agent.baseUrlHost`、`daemon.state`、`scheduler`、`plugins`、`skills` 和 `activeTools`。严禁凭记忆猜测自身模型名。
2. **检查日志与审计记录**：如有异常行为或报错，调用 `read_runtime_logs` 查看近期脱敏服务日志、巡检事件和设备控制审计。
3. **按需查阅受控源码**：若需确认某条护栏规则或接口实现，先用 `list_project_files` 定位路径，再用 `read_project_file` 按行读取（仅读取白名单源码，绝不尝试访问密钥或 `.env`）。
4. **基于证据作答**：只报告工具返回证实的事实，并明确区分「已配置且生效」「未配置已降级」和「执行报错」。
