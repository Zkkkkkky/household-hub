# 家庭管家 Android 版

安装和配对步骤见[手机接入说明](../README.md#安装家庭管家-android-app)。应用包名为 `cn.household.hub`，支持 Android 9 及以上，使用系统 WebView 加载看板。看板界面和管家账号由家中主机提供，部署更新后重新打开页面即可。

## 连接和账号

- **电脑首次设置。** 在「管家配置 → 账号中心」点「授权默认连接」，在电脑上完成一次 Home Assistant 授权。回到账号中心点「刷新」，在默认连接对应的成员下为家人创建管家账号。已经在该成员下建好的账号可以继续使用。
- **手机在家登录。** 安装家庭 CA 证书，连接家庭 Wi-Fi，在 App 中输入看板电脑的私网 IPv4。只填 IP 时默认使用 HTTPS 8766。进入登录页后，直接输入自己的管家账号和密码。设备授权由电脑保管，手机无需输入 Home Assistant 账号。尚未授权或没有账号时，按页面提示在电脑上完成设置，再点「重新加载」。HTTP 入口会提示切换到 HTTPS，不接受密码。
- **交接和撤销。** App 可以修改自己的密码。锁定或退出会结束手机当前的登录，下一位成员直接使用自己的管家账号登录。账号列表、新增、删除和忘记密码后的重置由电脑控制后台管理。重置后原有记录保留，删除后该账号的个人记录会清除。撤销默认连接会使使用该授权的 App 会话失效。普通手机浏览器保留原先的登录方式。
- 在外使用公网 HTTPS 域名。APK 只启用[与本应用关联的通行密钥](https://developer.android.com/identity/passkeys/architecture)，需支持 WebAuthn 的 Android System WebView 和可用的系统凭据服务。域名必须在 443 直接提供 `/.well-known/assetlinks.json`。家中的 Caddy 和看板已支持此路径。打开「手机 App 连接」填入签名证书指纹后重启看板，更新 Caddyfile 后还需重启网关。如果 443 由独立站点提供，请在该站点提供相同声明，保留原有的其他应用关联。
- 域名关联只授权此包名和签名使用该域名的登录凭据。首次仍需在家中发起配对并核对校验码。手机会将一次性链接交给看板处理，后续启动和断线重试仅使用根地址。
- 长按图标可进入「切换连接」或「管家账号」。账号入口只打开上次保存的 HTTPS 地址下的 `/#account`。WebView 保留看板设置的 Cookie，原生偏好只记两个入口和最近的选择。App 不接收外部链接传来的账号、密码或会话。系统密码管理器受手机自己的设置控制。
- 切换管家账号时，看板轮换会话并重新加载。返回键优先退出全屏视频、关闭可取消的对话框或返回设备页。账号锁定时返回键不会绕过登录。需要把共用手机交给家人时，注意两个入口的独立会话，可直接清除本机登录状态。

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
