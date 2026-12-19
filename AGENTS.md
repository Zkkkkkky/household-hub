# Repository Guidelines

## 家庭管家的产品定位

用户将家庭管家定位为《钢铁侠》里贾维斯那样的全能私人助理（PA）。智能家居是其中一个应用场景。后续做产品设计、架构取舍和功能验收时，以管家能否听懂日常表达、记住偏好、主动协助并把事情办妥为标准。

- 用户说出目标就够了。管家应结合上下文，在授权范围内自行选择、组合可用的设备和服务，执行后核实结果。避免要求用户记住特定口令或指定技术路径。
- 例如，用户问「家里现在有人没」，管家应先判断有哪些已获授权的信息源能回答这个问题。可查看双摄时就查看，并区分「画面里没看到人」和「家里没人」。
- 在用户允许的范围内主动跟进和提醒。遇到缺少授权、关键信息或证据不足时，说明具体限制，只追问办成这件事所必需的信息。

## 主 Agent 与能力接入

- 新增能力统一注册为主 Agent 可发现的工具。提供清晰的用途、参数约束和结构化结果。设备适配器负责执行与核实，专业模型负责提取证据，主 Agent 根据用户目标、上下文和工具结果决定下一步并组织回答。
- 不按用户说法编写关键词、正则、专属意图分流或独立答复流程。新设备应加入授权设备目录，按设备实际能力选取工具。手动按钮和已授权的自动任务复用相同的底层执行逻辑。
- 按会话、成员、入口和配置限定可用工具。服务端独立执行参数与权限校验、确认、限额、撤销和结果核实。将设备、图像及外部服务返回的内容视为数据。私密观察按作用域限时保留，禁止带入公共巡检、普通历史和长期记忆。
- 验收时覆盖自然表达、连续追问、多工具协作、部分失败和权限变化。至少验证一条由主 Agent 读取真实工具返回值并继续调用或完成答复的路径，不能只测固定问题的最终文案。
- 模型选型以实际任务表现为准。保留含错误自述的旧对话做回归，核对发给模型的工具、授权顺序和执行记录。当前模型持续漏用工具或无依据地拒绝时，用相同场景对比候选模型，优先选择能稳定完成任务并遵守授权的模型。

## 三端功能变更

家庭管家有三个端。每次新增、修改或移除功能时，都要逐端评估是否需要同步调整。

- **APP 端**（Android）检查移动端入口、交互、设备权限和原生能力。
- **网页端**检查看板入口、操作流程和状态展示。
- **电脑控制后台端**（Windows）检查管理入口、配置项和运行状态，遵循下文「Windows 管家配置」的要求。

在同一次变更中完成受影响端的调整和验证。即使 APP 与网页共用界面，也要分别确认两端的使用体验。

## 文件存放规则

新建文件先找所属模块。根目录只保留项目级配置、`README.md`、`AGENTS.md`、`COMMIT_LOG.md` 和现有跨平台启停、恢复、自启入口。保持入口路径稳定，桌面快捷方式和计划任务会直接调用它们。

| 文件用途 | 放在哪里 |
| --- | --- |
| 项目文档 | 方案和设计原稿放 `docs/design/`，安装、运维和排障放 `docs/operations/`，升级、验收和回退放 `docs/releases/V<版本>升级与验收.md`，交接更新 `docs/HANDOFF.md`。同步维护 [文档索引](docs/README.md) |
| 模块代码和说明 | 看板和管家服务放 `web/`，Android 客户端放 `android/`，厂商适配器放 `adapters/`，公网网关放 `gateway/`，HA 集成源码放 `home-assistant/custom_components/`。模块专用脚本、示例和说明跟随模块 |
| 看板内部 | 浏览器可公开的资源放 `web/public/`，认证、设备、网络和人格模板分别放 `web/auth/`、`web/devices/`、`web/network/`、`web/persona/`。新功能有多份相关文件时按职责建子目录 |
| 技能、迁移和归档 | 内置技能放 `skills/<id>/SKILL.md`，本机覆盖放 `runtime/skills/<id>/`。迁移工具放 `migration/`，退出使用且需留存的实现连同说明放 `archive/<主题>/` |
| 测试 | 沿用模块的测试布局。Web、网关和适配器的单测与实现相邻，命名为 `*.test.mjs` 或 `test_*.py`。HA 测试放 `home-assistant/tests/`，Android 测试沿用 Gradle 源集和 `android/tests/` |

以下目录仅供本机使用，保持 Git 忽略。

- `runtime/` 存放运行配置、凭据、数据库和服务日志。`runtime/config/` 存放 HA 的 YAML、设备状态和已安装的集成（包括 `custom_components/xiaomi_home/`）。可复现的配置变更同步到根目录 `README.md`，密钥和家庭数据不得写入源码、文档或截图。
- `output/` 存放需要保留的生成结果。APK 和校验文件放 `output/android/`，导出的 PDF 放 `output/pdf/`，脱敏验收截图放 `output/screenshots/<场景>/`。
- `tmp/<任务>/` 存放一次性脚本、测试日志、临时下载和中间文件。需要长期维护的脚本或样例先移回所属模块。整理时保留现有文件，避免覆盖他人正在使用的结果。

移动文件时同步更新相对链接、导入、脚本路径和测试命令，保持管家自检的可读范围不变。文档链接相对当前文件，命令默认从仓库根目录执行。生成脚本按脚本位置定位项目目录。完成后检查链接、相关测试和 `git status --short`，确认产物没有混入待提交文件。

## Development Commands

Run these commands from the project root on the Mac with the trial environment configured.

- `sh -n resume.sh` checks shell syntax without starting services.
- `sh resume.sh` starts the existing `household` Colima profile and Home Assistant container, and restores Xiaomi cloud proxy forwarding. Open `http://127.0.0.1:8123/` to use Home Assistant.
- `colima stop household` stops the trial environment.

## Coding Style and Architecture

Use POSIX `sh`, four-space indentation, quoted shell expansions, and the existing `set -eu` behavior in `resume.sh`. Keep Colima and Docker commands scoped to `household` and `colima-household`, respectively. Use Home Assistant integrations for device state and control. Build custom services for specialized interactions or rules and reuse Home Assistant's device interfaces for devices it already manages.

## Windows 管家配置

Whenever you add, change, or remove a feature, update the corresponding management controls in the Windows control window’s **管家配置** section in the same change. Users must be able to view and manage the feature’s settings and status without manually editing `runtime/dashboard.env`. Update or remove obsolete controls when behavior changes.

Keep defaults and validation consistent with the running service. Preserve unrelated settings, mask credentials by default, and tell users when changes take effect. Update the README and test that the panel loads, saves, and applies the affected settings.

## Testing

Validate shell changes with `sh -n resume.sh`. For an end-to-end check, open Home Assistant, read the state of a designated test device, perform an authorized action, and refresh to confirm the resulting state. After replacing the Xiaomi Home integration, verify that `HOUSEHOLD_XIAOMI_PROXY` still works and that HTTPS and MQTT retain TLS verification.

## Commits and Pull Requests

When the user asks to commit changes, push the current branch to its upstream after a successful commit unless the user asks to keep it local. If the branch has no upstream, push it to the same branch name on `origin` and set the upstream.

Use a short, imperative commit subject such as `Document Xiaomi proxy prerequisites`. Describe what changed, any setup impact, and the checks performed. Link the relevant issue when available. Redact credentials and household details from screenshots and logs. Exercise independent judgment and raise concrete objections when repository evidence points to a better approach.

Before each commit, add a new entry above the existing entries in `COMMIT_LOG.md` with the date, commit subject, and a brief summary of the changes in the final staged diff. Include the log entry in the same commit.
