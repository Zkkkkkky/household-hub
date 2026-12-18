# 飞利浦水健康直连试点

只迁移一台饮水机的**预设水量**。管家通过厂商 HTTPS 和 MQTT over WSS 获取 `SetOutlet` 的可选档位及设备上报值。写入只修改预设，不触发出水。温度、滤芯、水质等能力继续走原来的 HA 路径。设备在线并且厂商云可用时，直连适配器可在 HA 关闭的情况下运行。

## 主机准备

试点默认关闭。普通用户不需要安装 Python 依赖。参加试点的管理员应在家中主机为本次授权准备单独的受保护目录，避开 HA 挂载目录、共享盘、云同步和 Git 跟踪范围。Windows 使用 Python 3.13 及以上，其他平台使用 Python 3.12 及以上。整个安装目录应只允许受信任用户写入。

在项目根目录创建虚拟环境。以下为 Windows PowerShell 示例。

```powershell
python -m venv .\runtime\water-venv
$python = (Resolve-Path -LiteralPath .\runtime\water-venv\Scripts\python.exe).Path
& $python -m pip install -r .\adapters\requirements.txt
& $python -I -B -X utf8 -c "from aiohttp import ClientHandlerType, ClientWSTimeout"
```

## 厂商独立授权

新登录可能影响其他客户端的厂商会话。在可验证原 HA 授权和执行回退的时段操作。不要复制 HA 账号库、刷新令牌或设备配置。厂商禁止同时登录时，先用脱敏测试数据演练。

下列命令需要本人在主机终端执行。目标为一个尚不存在的新目录，已有目录不会被覆盖。手机号和验证码隐藏输入，只有输入 `YES` 确认时才请求一条短信。失败后检查原授权与网络，再指定新的目录重试。

```powershell
$grant = Join-Path (Resolve-Path -LiteralPath .\runtime).Path 'philips-grant-1'
& $python -I -B -X utf8 .\adapters\authorize_philips.py $grant
$python
Join-Path $grant 'philips.token'
```

最后两行仅显示文件路径。核实权限后将这两个绝对路径分别放进本机 `runtime/dashboard.env`。以下是假设的路径。

```dotenv
HOUSEHOLD_PHILIPS_WATER_PYTHON='D:\household\runtime\water-venv\Scripts\python.exe'
HOUSEHOLD_PHILIPS_WATER_TOKEN_FILE='D:\household\runtime\philips-grant-1\philips.token'
```

`philips.token` 是明文厂商令牌，文件内容为单行 ASCII，不带 `Bearer` 前缀。Windows 限制目录和文件 ACL，仅允许运行账户和必要的系统管理账户读取。POSIX 下目录用 0700，文件归管家运行账户所有且权限为 0600。不要把令牌写入环境变量、日志、聊天或提交记录。更新授权时使用新的独立目录。失效后先在厂商侧核查与撤销，核对 HA 是否也需重新授权。

重启管家使路径生效。配置两个路径只表示已选择适配器，不证明令牌有效，也不会自动授权或切换设备。适配器使用专用子进程，只通过标准输入传递其所需令牌与单次请求，保持 TLS 校验。直连进程不继承 HA 代理和其他服务的环境变量。若主机无法直达厂商云，继续使用 HA。

## 核对与回退

1. 管理员在设备目录确认同一台饮水机及其水量传感器。按厂商标识摘要唯一匹配，重名、型号相同都不能替代此核对。只读对照期间仍由 HA 执行。核对单位、档位、采样窗口、断网恢复与授权更新，建议至少观察 7 天。
2. 先停止冲突的 HA 自动化和其他写入入口。核实无未决操作，再切换该设备的预设水量并单独授权。没有明确测试许可时只读。获准后记录原值，选一个该设备支持的不同档位，发一次命令并核对实机。
3. 一次更新最多发送一次。设备忙碌、缺少版本、档位变化时不发。只有影子版本递增、字段时间不早于提交前的影子时间且设备上报的档位一致，才确认变更。厂商的请求接收回执不能替代设备上报。未收到字段时间的普通读取保留空值。
4. 结果无法确认时停止后续写入，读实机和两端状态，避免重复发送。恢复 HA 时先冻结直连，核实未决操作，完成回退后再恢复旧规则。不要先移除凭据来代替回退。

适配器支持选用只读轮询。首次订阅立即读取，同一设备共用一次轮询，成功后每 5 分钟读取，连续失败按 10、20、40、60 分钟退避，超过 10 分钟未同步的状态应标为待更新。最后一个订阅取消时即停止。手工读取和写入核验按需单独执行。

## 隔离测试

```powershell
python -B -X utf8 -m unittest discover -s adapters -p "test_*.py"
node --test web/devices/providers/philips.test.mjs
```

测试用合成设备目录、上报记录和临时授权文件，模拟短信接口及网络层，不需要连接 HA 或真实厂商。它们不构成实机验收。
