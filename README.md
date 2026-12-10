# 家庭管家

## 接入方案

- **基础能力用 Home Assistant。** 通过已有集成接入设备，使用它读取状态、执行控制和配置常规自动化。
- **特殊场景按需自建。** 自定义交互、专门的规则或厂商适配可用 DSH 或独立服务实现。场景涉及已经接入 Home Assistant 的设备时，优先调用 Home Assistant 的设备接口；需要补充的设备能力再单独接入。

## 本机试用环境

这台 Mac 上的试用环境使用独立的 `household` Colima 配置。Home Assistant 界面通过本机回环地址访问。米家设备通过小米官方集成授权接入。

## 打开与停止

在项目目录运行以下命令后，打开 [Home Assistant](http://127.0.0.1:8123/)。脚本启动 Colima 和 Home Assistant，并恢复米家到小米云的本机网络转发。

```sh
sh resume.sh
```

停止试用环境时运行 `colima stop household`。

## 首台设备

在 Home Assistant 完成初始设置后，打开「设置 → 设备与服务 → 添加集成」，搜索 `Xiaomi Home`。如果有两个同名结果，选打开后先显示「风险告知」的米家官方集成。查看告知后，选择米家账号所在地区，在小米官方页面登录并授权。

如果授权后的浏览器地址以 `http://homeassistant.local:8123` 开头且页面打不开，只在地址栏把 `homeassistant.local` 替换为 `127.0.0.1`，保留端口和后面的完整地址，然后回车。 [小米官方回调说明](https://github.com/XiaoMi/ha_xiaomi_home/wiki/OAuth-2.0-login-when-Home-Assistant-URL-is-not-homeassistant.local%3A8123)

回到 Home Assistant 后，选择家庭和一台测试设备。先在设备页读取状态。若测试的是灯，再执行指定的开关操作并刷新状态。

运行配置、设备资料和授权数据保存在 `runtime/config/`，已纳入 Git 忽略规则。当前使用 Home Assistant `2026.12.1` 和小米官方集成 `v0.5.0`。 [小米官方接入说明](https://github.com/XiaoMi/ha_xiaomi_home/blob/v0.5.0/doc/README_zh.md)

这台 Mac 上的虚拟机直连小米云会超时。试用实例给米家集成增加了 `HOUSEHOLD_XIAOMI_PROXY` 本机转发选项，复用 Mac 已有的 `127.0.0.1:7890` 代理。转发入口位于独立虚拟机的 Docker 网桥，HTTPS 和 MQTT 均保留 TLS 验证。替换小米集成文件时，需要重新检查这一适配。

## 验证 DSH 读取主卧除湿机

在现有 Home Assistant 运行时，从项目根目录执行。以下依赖用于读取试验和页面中的 DSH 对话。可以复用包含同版本依赖的 npm 安装目录，也可以将依赖安装到 `runtime/`。

首次运行时，在 Home Assistant 的实体页找到米家除湿机的实体 ID。将去掉 `humidifier.` 后的部分写入 `runtime/dsh-smoke-entity` 的第一行，例如 `example_dehumidifier`，也可通过 `HOUSEHOLD_DEHUMIDIFIER_ENTITY_PREFIX` 指定。脚本按米家集成的命名读取对应的 `sensor.example_dehumidifier_temperature_p_3_2` 温度实体。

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
python3 dsh-smoke/authorize.py runtime/dsh-smoke
```

在本机浏览器打开终端打印的地址，用 Home Assistant 账号完成临时授权。脚本通过公开版 DeepSeek Harness 的工具运行时调用 `mcp__household__read_bedroom_dehumidifier`，读取两个预设实体并输出结果。读取结束后撤销授权，并检查访问是否返回 HTTP 401。验证由脚本直接指定工具，无需配置模型账号。

若家庭管家页面已使用 `8765`，复跑时可为授权回调设置另一个可用端口，例如 `HOUSEHOLD_AUTH_PORT=8766 python3 dsh-smoke/authorize.py runtime/dsh-smoke`。

## 自建家庭管家页面

在本机 Home Assistant 运行时，用 Node.js 启动家庭管家。已在这台 Mac 的 Node.js 25 上验证。

```sh
sh web/dashboard.sh start
```

打开 [家庭管家](http://127.0.0.1:8765/)，点「连接 Home Assistant」，在 Home Assistant 完成授权。回来后按房间浏览设备，点击设备查看底层实体，或手动刷新。页面显示 Home Assistant 设备注册表里的设备与启用实体，状态取自 Home Assistant。设备时间表示 Home Assistant 的上报或更新时间。

服务仅在 Mac 本机访问，由当前 Mac 登录会话托管。`sh web/dashboard.sh status` 查看是否运行，`sh web/dashboard.sh stop` 停止页面。页面授权存于服务内存，会话最长八小时，退出时请求 Home Assistant 撤销授权。重新启动页面服务后需重新连接。

### 启用 Agent 对话

设备看板可直接使用。Agent 需要前一节的 DSH 依赖，以及配置在本机 `runtime/dashboard.env` 的模型凭据。将该文件权限设为仅自己可读。

```dotenv
HOUSEHOLD_AGENT_API_KEY=填入自己的模型密钥
HOUSEHOLD_AGENT_MODEL=deepseek-v4-flash
```

默认模型服务为 `https://api.deepseek.com`，可用 `HOUSEHOLD_AGENT_BASE_URL` 指定兼容的 HTTPS 或本机回环 HTTP 服务。DSH 安装在其他目录时，用绝对路径设置 `HOUSEHOLD_DSH_PREFIX`。保存后用 `sh web/dashboard.sh stop` 和 `sh web/dashboard.sh start` 重启页面服务。

启动对话后，消息和技能查询到的必要设备状态会发送给所配置的模型。Home Assistant 授权和模型密钥由本机后端处理。当前 Agent 只读，可先用「主卧现在湿度多少，除湿机开着吗？」验证。
