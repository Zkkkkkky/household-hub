# 飞利浦水健康直连

Windows 主机直接访问飞利浦云端。净水器的数据和预设无需 Home Assistant 运行，也无需在 Home Assistant 中添加设备或授权。主机仍需联网，飞利浦账号失效后需要在管家配置重新登录。

## 登录与重新授权

1. 打开 Windows 控制窗口的「管家配置 → 基础设置 → 飞利浦净水器」。
2. 输入已绑定净水器的飞利浦水健康手机号，点击「发送验证码」。在同一窗口输入六位短信验证码并登录。新登录可能会让同一账号的其他客户端退出登录。
3. 首次登录只有一台设备时会自动选用。有多台设备时，核对设备名和型号，再点击「选用设备」。重新登录时会优先匹配原设备的厂商标识。
4. 点击「检查连接」核对授权和读数。显示授权失效时，在同一栏再次发送验证码并点击「重新登录」。暂停直连会保留本机授权，「解除授权」会删除本机保存的授权。上述操作立即生效，无需保存或重启。

账号授权和设备选择由运行管家的 Windows 账户使用 DPAPI 加密保存在 `runtime/philips-water.dpapi`。不需要修改 `runtime/dashboard.env`。不要把验证码或令牌放在命令行、日志、聊天或提交记录中。

## 主机依赖

如果面板提示直连环境不可用，在项目根目录使用 Windows PowerShell 和 Python 3.13 或更高版本安装或修复依赖。若已存在可用的虚拟环境，可跳过此步骤。

```powershell
python -m venv .\runtime\water-venv
$python = (Resolve-Path -LiteralPath .\runtime\water-venv\Scripts\python.exe).Path
& $python -m pip install -r .\adapters\requirements.txt
& $python -I -B -X utf8 -c "from aiohttp import ClientHandlerType, ClientWSTimeout"
```

## 读取与预设

`philips_water.py` 使用独立的 HTTPS 和 MQTT over WSS 协议代码，保留 TLS 验证。管家通过子进程的标准输入和输出传递单次请求及结果。只有登录成功时才向本机授权管理程序返回令牌。

- 累计用水量和平均 TDS 来自厂商统计接口。饮水机型号还可读取预设水温、预设水量、净水 TDS 和五合一滤芯剩余寿命。部分纯净水机型号仅提供统计数据。
- 两路读取中有一路暂时中断时，仍会显示另一路可用的数据。缺少设备上报时间时保留空值，数值为零时保留零。设备离线时可查看云端最后上报的读数。
- 只能修改当前型号支持的水温和水量预设。设置不会触发出水。请求前先核对设备、档位和当前状态。设备忙碌、离线或无法核实时停止写入。
- 同次调整水温和水量最多提交一次。管家分次读取设备上报值，核对版本、时间和档位。未确认时保留最近实测值，再通过独立连接只读复查一次。暂时无法读取的项目保留同一授权下的上次读数和时间，停用对应控制。
- 当云端目标与设备上报不同，且目标时间不早于上报时间、差异仍在云端待同步列表时，显示待同步目标。目标不会替代读数。重复选择该目标，或选择与待同步目标冲突的当前上报值时，整次请求都不会发送。请先核对机器面板。

## 从 V3.5 水量试点迁移

如已使用旧版水量试点，先停止可能冲突的自动化和预设操作，核对最后一次写入结果，再从管家配置登录。旧版 `philips.py` 保留原来的水量协议兼容接口。完整直连使用独立授权，不会自动导入旧的明文 `philips.token` 或 Home Assistant 凭据。

## 隔离测试

```powershell
python -B -X utf8 -m unittest discover -s adapters -p "test_philips*.py"
node --test web/devices/providers/philips.test.mjs web/devices/philips-water.test.mjs web/philips-settings.test.mjs web/philips-dashboard.test.mjs web/water-preset.test.mjs web/windows-panel.test.mjs
```

测试使用合成设备目录和上报记录，模拟短信接口、厂商云和网络故障，不会发送真实短信或修改实机设置。
