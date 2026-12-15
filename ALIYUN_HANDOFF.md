# 家庭管家阿里云接入交接

**2026-12-15 · ICP 首次备案进行中，公网入口未启用。** 当前分支 `codex/aliyun-node-init` 只更新文档。在家接手时先核对备案和本地服务，保留现有的局域网或 Tailscale 私有访问方式。

## 先确认两件事

1. **备案进度。** 新域名已单独购买并完成实名，已在阿里云首次备案表单中选中北京轻量应用服务器。用户反馈正在备案。审核阶段、最终网站名称和备案结果以[阿里云 ICP 备案订单](https://beian.aliyun.com/pcContainer/myorder)为准。项目的网页标题和首页名称均为「家庭管家」，上线前按[浙江备案规则](https://help.aliyun.com/zh/icp-filing/icp-filing-regulations-for-zhejiang/)核对最终名称。保留原有域名和既有服务的解析。
2. **接入方式。** 原计划由云端 NGINX stream 将 HTTPS 流量经 SSH 反向隧道转给家中的 Windows 主机。[阿里云轻量应用服务器使用须知](https://help.aliyun.com/zh/simple-application-server/product-overview/usage-notes)禁止使用实例做流量穿透服务。尚未确认原方案是否允许。向阿里云说明实际流量路径和应用运行位置，确认产品限制及备案接入要求。若不允许，继续使用私有访问，重新评估部署方式。

在备案结果、接入方式和家庭端联调都确认前，保持 DNS 和云防火墙不变，不启动公网转发。备案通过后也要单独确认上线安排。

## 云端已完成的准备

以下是部署时的检查记录，未持续监测。实际域名和实例从同一份备案订单核对，公网 IPv4 从轻量应用服务器控制台获取。公开仓库不保存这些标识、备案材料、密钥或登录信息。

| 检查项 | 当时结果 |
| --- | --- |
| 实例 | 北京，Debian 12 系列镜像，2 核、2 GB 内存、40 GB 系统盘，峰值带宽 200 Mbps。已通过 Workbench 一键连接 |
| SSH 管理 | TCP 22。修改前已备份配置，保留原管理连接。已通过 `sshd -t` 和 `sshd -T -C` 检查后重载，管理员登录已验证 |
| 隧道账户 | 已创建非管理员账户并安装家庭主机的受限 Ed25519 公钥。仅允许反向 TCP 监听 `127.0.0.1:18443`，禁用密码登录、交互终端、命令执行、其他转发、Agent 和 X11 转发 |
| NGINX | 已安装 NGINX 和 stream 模块，服务停止且已禁用开机自启。未启用公网转发 |
| 端口 | 当时云防火墙允许 TCP 22、80、443 和 ICMP。主机上 SSH 正在监听 22，443 和 18443 均无监听。18443 应始终仅用于回环地址 |

SSH 限制已在服务器端检查。尚未用家庭主机的专用私钥验证连接和转发，也未完成公网 HTTPS 端到端测试。

## 在家接手

1. 在 Windows 的项目目录检查本地分支。若有未提交改动，可只读查看交接文档，无需切换分支或覆盖家里的配置。

   ```powershell
   git status --short --branch
   git fetch origin
   git show origin/codex/aliyun-node-init:ALIYUN_HANDOFF.md
   ```

2. 核对本机 Home Assistant 和看板的默认端口。如果设置了 `HOUSEHOLD_PAGE_PORT`，以实际端口为准。随后在浏览器登录看板，确认能读取一个已知设备的最新状态。未启动时按 [Windows 启动说明](README.md#windows)操作，已有运行环境无需重新恢复迁移快照。

   ```powershell
   Test-NetConnection 127.0.0.1 -Port 8123 -InformationLevel Quiet
   Test-NetConnection 127.0.0.1 -Port 8765 -InformationLevel Quiet
   ```

3. 通过控制台的 Workbench 管理连接复核云端状态。下面的命令只读，主机公钥只读取 `.pub` 文件。首次连接前通过该管理通道独立核对服务器指纹。另用 `ssh-keygen -lf` 比对家里专用公钥与服务端已授权公钥的指纹，两者应一致。私钥留在家庭主机。

   ```sh
   cat /etc/ssh/ssh_host_ed25519_key.pub
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
   systemctl is-active nginx
   systemctl is-enabled nginx
   ss -ltn '( sport = :22 or sport = :443 or sport = :18443 )'
   ```

4. 待接入方案确认允许后，再安排受限账户联调。先确认允许的监听只出现于回环地址，其他端口、交互终端和命令执行均被拒绝，连接断开后监听消失。记录检查结果，避免将 Home Assistant、看板端口或家庭设备直接暴露到公网。
