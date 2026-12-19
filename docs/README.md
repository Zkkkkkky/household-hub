# 家庭管家文档索引

首次搭建请从[项目说明](../README.md)开始。下列文档里的命令默认在仓库根目录运行。

## 安装与维护

| 要做的事 | 参考文档 |
| --- | --- |
| 启动、停止或恢复服务 | [Mac 和 Windows 操作说明](../README.md#打开与停止) |
| 修改设备显示名或恢复原名 | [Windows 管家配置 → 设备名称](../README.md#在电脑上修改设备名称) |
| 从手机访问看板 | [家庭 Wi-Fi 下的 HTTPS](operations/LAN_HTTPS.md) · [Android 安装与配对](../README.md#安装家庭管家-android-app) · [Android 构建与验证](../android/README.md) |
| 配置公网访问 | [网关部署、验证与回退](../gateway/README.md) |
| 接入设备、核对历史数据 | [厂商适配器](../adapters/README.md) · [设备历史核对](../web/devices/HISTORY.md) |
| 配置家庭摄像头 | [TP-LINK 双摄](../README.md#windows-直连-tp-link-tl-ipc44aw-双摄版) · [海马爸比智慧的授权视频源](../README.md#海马爸比智慧-sc-ai28) |
| 升级与验收 | [V3.5 设备目录与直连试点](releases/V3.5升级与验收.md) · [V3.0 运行模式与升级](releases/V3.0升级与验收.md) |

## 设计与交接

方案记录了各阶段的设计取舍。部署时请以项目说明和对应模块的使用指南为准。

- [家庭管家自主化重构与实施方案](design/家庭管家自主化重构与实施方案.md)
- [小朋友行为监控实施方案](design/小朋友行为监控实施方案.md)
- [网络架构与重构初稿](design/家庭管家网络架构与重构方案.md) · [阿里云远程接入方案原稿（HTML）](design/家庭管家阿里云远程接入方案.html)
- [早期技术方案](design/家庭管家技术方案.md) · [已归档的 DSH 联调说明](../archive/dsh-smoke/README.md)
- [项目交接记录](HANDOFF.md) · [提交记录](../COMMIT_LOG.md) · [文件存放规则](../AGENTS.md#文件存放规则)
