# 家庭管家文档索引

第一次使用请从[使用手册](operations/使用手册.md)开始，配置细节见[项目首页](../README.md)。下列命令默认在仓库根目录运行。

## 项目说明

| 阅读顺序 | 适合解决的问题 |
| --- | --- |
| [一、使用手册](operations/使用手册.md) | 主机怎么启动，家人如何登录，手机怎样保持登录、看设备和接收提醒 |
| [二、项目架构与模块划分](design/项目架构.md) | 三端如何连接，哪些服务在主机运行，代码和数据存在哪里 |
| [三、客户端与访问控制](design/客户端与访问控制.md) | Windows、Web、Android 的入口，公网网关、登录、授权、撤销与排障 |
| [四、管家与数据服务](design/管家与数据服务.md) | 主 Agent 如何选工具，模型、语音、记忆、巡检、任务、文件与插件如何配合 |
| [五、设备与适配器](design/设备与适配器.md) | HA、直连设备、摄像头、云台、净水器、机器人与游戏网络的接入和验证 |
| [六、开发交接与回归](HANDOFF.md) | 改动边界、验证命令和仍需真机确认的场景 |

## 安装与维护

| 要做的事 | 参考文档 |
| --- | --- |
| 启动、停止或恢复服务 | [Mac 和 Windows 操作说明](../README.md#打开与停止) |
| 分配设备权限、开放或撤回双摄和酷豆丁公网预览 | [按账号分配设备权限](../README.md#按账号分配设备权限) |
| Android 首次验证后长期保持登录、按入口撤销 | [可信手机](../README.md#可信手机) · [Android 1.3.0 升级与验收](releases/V1.3.0升级与验收.md) |
| 让个人电脑 30 天内自动登录、撤销单台电脑 | [公网可信电脑](../README.md#公网可信电脑) |
| 配置 OpenAI 或切换厂商和模型版本 | [Windows 配置与网页切换](../README.md#切换对话模型) · [Android 对话设置](../android/README.md#切换对话模型) |
| 修改设备显示名或恢复原名 | [Windows 管家配置 → 设备名称](../README.md#在电脑上修改设备名称) |
| 从手机访问看板 | [家庭 Wi-Fi 下的 HTTPS](operations/LAN_HTTPS.md) · [Android 安装与配对](../README.md#安装家庭管家-android-app) · [Android 构建与验证](../android/README.md) |
| 在手机与电脑之间传文件 | [文件中转站和容量设置](../README.md#文件中转站) · [Android 选择文件与另存](../android/README.md#用文件中转站在手机和电脑之间传文件) |
| 定时执行并接收结果 | [设置定时自主任务](../README.md#定时自主任务与手机通知) · [开启 Android 通知](../android/README.md#开启定时任务通知) |
| 配置公网访问 | [网关部署、验证与回退](../gateway/README.md) |
| 接入设备、核对历史数据 | [厂商适配器](../adapters/README.md) · [设备历史核对](../web/devices/HISTORY.md) |
| 配置家庭摄像头 | [TP-LINK 双摄](../README.md#windows-直连-tp-link-tl-ipc44aw-双摄版) · [海马爸比智慧的授权视频源](../README.md#海马爸比智慧-sc-ai28) |
| 升级与验收 | [Android 1.3.0 可信手机](releases/V1.3.0升级与验收.md) · [Android 1.2.1 系统浏览器验证](releases/V1.2.1升级与验收.md) · [V3.5 设备目录与直连试点](releases/V3.5升级与验收.md) · [V3.0 运行模式与升级](releases/V3.0升级与验收.md) |

## 历史设计与交接

以下原稿记录各阶段的设计取舍。当前实现见[项目架构](design/项目架构.md)，部署时请以对应模块的使用指南为准。

- [家庭管家自主化重构与实施方案](design/家庭管家自主化重构与实施方案.md)
- [小朋友行为监控实施方案](design/小朋友行为监控实施方案.md)
- [网络架构与重构初稿](design/家庭管家网络架构与重构方案.md) · [阿里云远程接入方案原稿（HTML）](design/家庭管家阿里云远程接入方案.html)
- [早期技术方案](design/家庭管家技术方案.md) · [已归档的 DSH 联调说明](../archive/dsh-smoke/README.md)
- [项目交接记录](HANDOFF.md) · [提交记录](../COMMIT_LOG.md) · [文件存放规则](../AGENTS.md#文件存放规则)
