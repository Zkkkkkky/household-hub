# 家庭管家 Android 版

安装和配对步骤见[手机接入说明](../README.md#安装家庭管家-android-app)。应用包名为 `cn.household.hub`，支持 Android 9 及以上，使用系统 WebView 加载看板。看板界面和管家账号由家中主机提供，部署更新后重新打开页面即可。

## 连接和账号

- **按账号开放设备。** 在电脑「管家配置 → 账号中心」选中账号，打开[设备授权](../README.md#按账号分配设备权限)。App 和网页共用该账号的设置，家庭入口与公网登录分开管理。选「公网登录」，为酷豆丁或 TP-LINK 双摄分别勾选「预览」并保存。在 App 选择「外出 · 公网」，登录后到「全屋设备」查看已授权的静音画面。酷豆丁公网只提供「流畅」，不提供原画、云台和管家看图。切换账号或收回权限后检查原画面是否停止，回到前台不会恢复未授权的播放。此次预览更新随看板生效，无需升级 APK。
- **电脑首次设置。** 在「管家配置 → 账号中心」点「授权默认连接」，在电脑上完成一次 Home Assistant 授权。回到账号中心点「刷新」，在默认连接对应的成员下为家人创建管家账号。已经在该成员下建好的账号可以继续使用。
- **手机在家登录。** 安装家庭 CA 证书，连接家庭 Wi-Fi，在 App 中输入看板电脑的私网 IPv4。只填 IP 时默认使用 HTTPS 8766。进入登录页后，直接输入自己的管家账号和密码。设备授权由电脑保管，手机无需输入 Home Assistant 账号。尚未授权或没有账号时，按页面提示在电脑上完成设置，再点「重新加载」。HTTP 入口会提示切换到 HTTPS，不接受密码。
- **交接和撤销。** App 可以修改自己的密码。锁定或退出会结束手机当前的登录，下一位成员直接使用自己的管家账号登录。账号列表、新增、删除和忘记密码后的重置由电脑控制后台管理。重置后原有记录保留，删除后该账号的个人记录会清除。撤销默认连接会使使用该授权的 App 会话失效。普通手机浏览器保留原先的登录方式。
- 在外使用带端口的完整公网地址，例如 `https://home.example.com:8443`。重新保存外出地址后，重试和再次打开时应保留 `:8443`。APK 只启用[与本应用关联的通行密钥](https://developer.android.com/identity/passkeys/architecture)，需支持 WebAuthn 的 Android System WebView 和可用的系统凭据服务。在 `https://home.example.com:8443/.well-known/assetlinks.json` 直接提供关联声明。家中的 Caddy 和看板已支持此路径。打开「手机 App 连接」填入签名证书指纹后重启看板，更新 Caddyfile 后还需重启网关。[Android 关联文件说明](https://developer.android.com/identity/credential-manager/prerequisites)允许网址带端口，但 [Google Play 服务的 FIDO 接口](https://developers.google.com/android/reference/com/google/android/gms/fido/fido2/api/common/PublicKeyCredentialRequestOptions.Builder)按不带端口的 RP ID 检查应用签名。只使用 8443 时，请单独验证系统浏览器登录和 App 的首次配对。若手机报告域名关联失败，先核对签名、系统和 WebView 支持，保留用户指定的端口范围。
- 域名关联只授权此包名和签名使用该域名的登录凭据。首次仍需在家中发起配对并核对校验码。手机会将一次性链接交给看板处理，后续启动和断线重试仅使用根地址。
- 长按图标可进入「切换连接」或「管家账号」。账号入口只打开上次保存的 HTTPS 地址下的 `/#account`。WebView 保留看板设置的 Cookie，连接设置只记两个入口和最近的选择。App 不接收外部链接传来的账号、密码或会话。系统密码管理器受手机自己的设置控制。
- 切换管家账号时，看板轮换会话并重新加载。返回键优先退出全屏视频、关闭可取消的对话框或返回设备页。账号锁定时返回键不会绕过登录。需要把共用手机交给家人时，注意两个入口的独立会话，可直接清除本机登录状态。

## 长期保持登录

使用同签名的 [1.3.0 安装包](../docs/releases/V1.3.0升级与验收.md)覆盖安装，旧版可用的入口和通行密钥可继续使用。家庭 HTTPS 和公网 HTTPS 各自首次验证后，核对管家账号，点「信任并保持登录」。公网也支持先用系统浏览器验证，再回到 App 完成登录和确认。平时直接关掉 App，下次在同一入口自动恢复。主动退出、锁定会取消该入口的信任。

「管家账号」显示当前入口和授权编号。电脑可在「管家配置 → 账号中心 → 可信手机」按编号撤销，详见[可信手机](../README.md#可信手机)。若没有提示，请确认使用 HTTPS、最新版 App 和支持网页消息监听的系统 WebView。旧会话或错过 5 分钟确认时间时，请退出后再登录。密钥只在本机使用。更换手机或清除本机登录后，在电脑撤销旧记录。

## 排查公网登录

「信任此电脑，30 天内免重复验证」仅供公网电脑浏览器使用。手机浏览器沿用原登录流程，Android App 使用独立的可信手机授权。撤销某台电脑的信任不会解绑手机的通行密钥。详见[公网可信电脑](../README.md#公网可信电脑)。

1.2.1 起，可在电脑「管家配置 → 基础设置 → 手机 App 连接」启用「系统浏览器验证」，保存并重启看板。已有网页配对的手机可直接从 App 登录页点「用系统浏览器验证」。核对当前公网地址和六个字符，验证后点「返回家庭管家 App」。请只从本人手机上的 App 发起，勿打开他人发来的验证链接。操作和回退步骤见 [Android 1.2.1 升级与验收](../docs/releases/V1.2.1升级与验收.md)。

如果浏览器能登录，App 点「使用通行密钥登录」后立即报读取错误，先保留手机上的密钥和已有配对。通过「切换连接」重新进入保存的公网地址，确认端口仍在，再点一次登录。遇到凭据服务读取错误时，页面会显示 WebView 主版本和[本机验证器状态](https://developer.mozilla.org/en-US/docs/Web/API/PublicKeyCredential/isUserVerifyingPlatformAuthenticatorAvailable_static)。检查最多等一秒，结果只在本机显示。

- **可用** 表示 WebView 能找到本机验证能力。仍需核对实际安装包的签名、域名关联和保存密钥的服务。此结果无法证明 App 能读到特定密钥。
- **不可用** 时，检查系统是否向 App 提供通行密钥服务，并核对系统 WebView 是否有可用更新。
- **状态未知** 表示当前内核没有提供结果、检查超时或检查出错。可记录 WebView 版本和提示文本，无需发密码本列表、配对链接或校验码。

## 切换对话模型

在电脑[配置好模型厂商](../README.md#切换对话模型)并重启看板后，在家庭 HTTPS 入口登录 App。打开「管家对话 → 对话设置 → 对话模型」，选择厂商和版本，或手动填写模型 ID，再点「应用切换」。从下条消息和下次通话开始，必要的对话上下文会发给所选厂商。点「跟随电脑默认」可恢复。切换仅在本次登录有效，公网入口不提供此设置。无需升级 APK。

## 用文件中转站在手机和电脑之间传文件

使用 1.2.0 或更新的 APK，连接家庭 Wi-Fi，在家庭 HTTPS 看板登录与电脑相同的管家账号。打开「文件中转站」，用系统选择器一次选一个或多个文件。上传完成后，在电脑的中转站刷新列表即可下载。反向传输时，在手机上点「下载」并选择保存位置，等到提示「文件已保存」再退出。无需授予整个手机存储空间的访问权限。

公网和 HTTP 入口不提供中转站。大小上限、剩余空间和到期时间以页面为准。退出或切换账号会中断当前传输。中转站到期清理不会删除已经另存到手机上的副本。

## 开启定时任务通知

1. 在电脑「管家配置 → 基础设置 → 定时任务与手机通知」中允许 Android 订阅。若有修改，保存并重启看板。让电脑保持开机、看板保持运行。
2. 使用 1.1.0 或更新的 APK，连家庭 Wi-Fi，通过家庭 HTTPS 看板登录。点「管家对话 → 铃铛 → 定时任务 → 手机通知设置 → 开启通知」。在 [Android 13 及以上](https://developer.android.com/develop/ui/compose/notifications/notification-permission) 按系统提示允许通知。若之前拒绝过，请在系统设置中允许家庭管家的「定时任务结果」通知及锁屏显示。
3. 在「新建个人任务」设置原文提醒或自主查询。开启前已有的结果留在「我的任务结果」里。开启后，即使关闭看板界面，也能在系统通知栏接收新结果。锁屏时收到的通知只提示有新结果，解锁后点击即可打开「我的任务结果」。已在解锁时送达的结果按系统锁屏隐私设置显示。
4. 在「手机通知设置」可查看有效期、重新订阅或关闭通知。也可以在常驻通知上点「关闭通知」。通知有效期最长 30 天。短会话到期后，手机可自动恢复登录或由本人手动验证。撤销家庭入口的可信手机会停止关联的通知。切换入口或账号、主动退出、锁定账号、修改密码或清除本机登录后，须重新开启。手机丢失时，还可用同一账号在电脑看板「定时任务」中选「解绑我的全部手机」。

手机用[前台服务](https://developer.android.com/develop/background-work/services/fgs/service-types)直连家庭 HTTPS 入口，不依赖 Google 服务或外部中转。App 只在订阅和重新核对账号时使用看板登录 Cookie。后台用独立的限时令牌读取本人新结果，设备私有存储保存订阅入口、令牌、有效期、核对状态和接收进度，不保存任务正文。关闭时清除本机订阅和结果通知。若关闭时手机离线，服务器上的订阅可能保留到过期或手动解绑。

离开家庭网络后无法实时接收。自动重连后补收仍在服务端保留期内的结果。进程被系统回收或手机重启后，系统可通过[持久化后台任务](https://developer.android.com/reference/android/app/job/JobInfo.Builder#setPersisted(boolean))补收。系统[深度休眠](https://developer.android.com/training/monitoring-device-state/doze-standby)及厂商省电限制可能推迟送达。若在系统设置里强行停止应用，需重新打开 App 恢复。对准点性要求高的提醒，请同时使用系统闹钟。

## Windows 打包

准备 JDK 17、Android SDK Platform 35、Build Tools 35.0.0 和 Gradle 8.11.1。设置 `JAVA_HOME`、`ANDROID_HOME`，将 Gradle 的 `bin` 加入 PATH。在仓库根目录运行以下命令。

```powershell
.\android\build-apk.ps1
```

首次构建需下载依赖，已有缓存时可用 `-Offline`。如需指定 Gradle 可传入 `-Gradle` 和本机的 `gradle.bat` 路径。脚本对齐、签名并校验发行包，输出 `output/android/household-hub.apk` 和 `output/android/household-hub.sha256.txt`。文本中第一行校验安装包，第二行用于域名关联。

**请离线备份整个 `runtime/android-signing/` 目录**，保管好签名文件和随机口令。不要把它们发到手机、上传到网关或提交到 Git。后续升级请使用同一签名密钥并递增 `android/app/build.gradle` 的 `versionCode`。

## 验证

```powershell
gradle.bat -p android :app:testDebugUnitTest
javac --release 8 -encoding UTF-8 -d tmp/android-endpoint-test android/app/src/main/java/cn/household/hub/Endpoint.java android/tests/cn/household/hub/EndpointTest.java
java -cp tmp/android-endpoint-test cn.household.hub.EndpointTest
node --test web/android-shell.test.mjs web/assistant-accounts.test.mjs web/remote-access.test.mjs web/windows-settings.test.mjs web/windows-panel.test.mjs
$env:DASHBOARD_ACCOUNTS='1'
node web/check-dashboard-browser.cjs
```

最后两行需本机安装 Chrome 和可供 Node.js 加载的 Playwright。脚本在本机回环地址使用测试数据，覆盖桌面、手机浏览器和模拟 Android 壳的登录页面，检查未授权、未建号、明文连接、直接登录、错误密码重试、锁定和退出，以及后台重置和删除后的页面更新。

在中文路径下，如果 Gradle 测试进程报告找不到 `GradleWorkerMain`，可在中文 Windows 上使用 `gradle.bat -p android "-Dorg.gradle.jvmargs=-Xmx2g -Dfile.encoding=GBK" :app:testDebugUnitTest`。

真机验收时先在家庭 Wi-Fi 核对直接登录、语音录制、视频全屏、后台恢复和断网重试。用两个测试管家账号验证锁定、切换、返回键及重启后不会显示上一位成员的私有内容。公网入口启用后再使用移动数据测试配对、通行密钥登录和解绑后的拒绝访问。

中转站验收时，在手机上多选包含中文名和空文件的测试资料，电脑刷新列表后下载并比对内容。再从电脑上传，手机先取消保存再重新选择位置，核对另存文件。测试切换账号后原文件不可见，并确认 HTTP 和公网入口不能打开选文件或保存对话框。

通知验收时先拒绝授权，核对未建立订阅，再允许通知。创建两分钟后触发的个人任务，将界面从最近任务中划掉并锁屏，核对通知不含正文，点击后需解锁且进入本人的结果列表。再次测试断网后补收、重启后补收、同一条结果不重复提醒、解绑和切换成员后不再收到前一位成员的通知。
