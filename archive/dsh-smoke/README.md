# DSH 早期联调脚本（已归档）

> 本目录保留早期使用 DeepSeek Harness（DSH `0.1.0-rc.6`）+ 本地 `stdio` MCP 验证读取主卧除湿机状态的实验脚本，仅供历史参考。
>
> 当前家庭管家看板与常驻 Agent 已全面迁移至 Pi（`@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`），不再依赖本目录或 `runtime/dsh-smoke`。

## 历史复跑方式

在 Home Assistant 运行时，从项目根目录执行。首次运行前需在 `runtime/dsh-smoke-entity` 的第一行写入除湿机实体 ID 去掉 `humidifier.` 后的部分（例如 `example_dehumidifier`），或通过环境变量 `HOUSEHOLD_DEHUMIDIFIER_ENTITY_PREFIX` 指定。

```sh
npm install --prefix runtime/dsh-smoke --save-exact \
    @deepseek-ai/cordis@4.0.1 \
    @deepseek-ai/dsh-system-prompt@0.1.0-rc.6 \
    @deepseek-ai/dsh-tools@0.1.0-rc.6 \
    @deepseek-ai/dsh-mcp-client@0.1.0-rc.6 \
    @deepseek-ai/dsh-agent@0.1.0-rc.6 \
    @deepseek-ai/dsh-agent-loop@0.1.0-rc.6 \
    @deepseek-ai/dsh-session@0.1.0-rc.6 \
    @deepseek-ai/dsh-llm@0.1.0-rc.6 \
    @deepseek-ai/dsh-llm-deepseek@0.1.0-rc.6 \
    @modelcontextprotocol/sdk@1.30.0
python3 archive/dsh-smoke/authorize.py runtime/dsh-smoke
```

若家庭管家页面已占用 `8765`，可改用其他回调端口，例如：

```sh
HOUSEHOLD_AUTH_PORT=8766 python3 archive/dsh-smoke/authorize.py runtime/dsh-smoke
```
