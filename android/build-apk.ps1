#Requires -Version 5.1
param(
    [string]$Gradle = 'gradle.bat',
    [ValidatePattern('^household-hub(?:-[0-9]+\.[0-9]+\.[0-9]+)?$')]
    [string]$OutputName = 'household-hub',
    [switch]$Offline
)
$ErrorActionPreference = 'Stop'

# Build before loading any signing material. Gradle never receives the password.
if (-not $env:JAVA_HOME -or -not $env:ANDROID_HOME) {
    throw '请设置 JAVA_HOME 和 ANDROID_HOME，使用 JDK 17 和 Android SDK 35。'
}
$gradleExe = (Get-Command -Name $Gradle -CommandType Application).Source
$keytool = Join-Path $env:JAVA_HOME 'bin\keytool.exe'
$tools = Join-Path $env:ANDROID_HOME 'build-tools\35.0.0'
$zipalign = Join-Path $tools 'zipalign.exe'
$apksigner = Join-Path $tools 'apksigner.bat'
foreach ($tool in $keytool, $zipalign, $apksigner) {
    if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) { throw "找不到构建工具 $tool" }
}
$version = & $gradleExe --version
if ($LASTEXITCODE -ne 0 -or $version -notcontains 'Gradle 8.11.1') {
    throw '请用 -Gradle 指定 Gradle 8.11.1 的 bin\gradle.bat。'
}
$gradleArgs = @('-p', $PSScriptRoot, '--no-daemon', '--console=plain')
if ($Offline) { $gradleArgs += '--offline' }
& $gradleExe @gradleArgs :app:assembleRelease
if ($LASTEXITCODE -ne 0) { throw 'Gradle 未能构建发行版。' }

$root = Split-Path -Parent $PSScriptRoot
$release = Join-Path $PSScriptRoot 'app\build\outputs\apk\release'
$unsigned = Join-Path $release 'app-release-unsigned.apk'
if (-not (Test-Path -LiteralPath $unsigned -PathType Leaf)) { throw '找不到未签名的发行版 APK。' }
$staging = Join-Path $PSScriptRoot 'app\build\intermediates\household-signing'
$null = [IO.Directory]::CreateDirectory($staging)
$aligned = Join-Path $staging 'aligned.apk'
$signed = Join-Path $staging 'signed.apk'
& $zipalign -f -P 16 4 $unsigned $aligned
if ($LASTEXITCODE -ne 0) { throw 'APK 对齐失败。' }

$signing = Join-Path $root 'runtime\android-signing'
$store = Join-Path $signing 'household-hub.p12'
$passwordFile = Join-Path $signing 'password.txt'
$output = Join-Path $root 'output\android'
$apk = Join-Path $output "$OutputName.apk"
$receipt = Join-Path $output "$OutputName.sha256.txt"
$firstBuild = -not (Test-Path -LiteralPath $signing)

if ($firstBuild) {
    if ((Test-Path -LiteralPath $output) -and (Get-ChildItem -LiteralPath $output -File |
            Where-Object { $_.Name -match '^household-hub(?:-[0-9.]+)?\.(apk|sha256\.txt)$' })) {
        throw '检测到已发行的 APK 或校验文件。请先从备份恢复 runtime\android-signing，以保留升级能力。'
    }
    # Never recreate a missing half of an existing pair, even after a failed run.
    $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $signing))
    $null = New-Item -ItemType Directory -Path $signing
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & "$env:SystemRoot\System32\icacls.exe" $signing /inheritance:r /grant:r ("*" + $sid + ":(OI)(CI)F") /q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw '无法限制签名目录的访问权限，已停止生成密钥。' }
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    $bytes = New-Object byte[] 32
    try { $random.GetBytes($bytes) } finally { $random.Dispose() }
    $password = [BitConverter]::ToString($bytes).Replace('-', '')
    $stream = [IO.File]::Open($passwordFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write([Text.Encoding]::ASCII.GetBytes($password), 0, $password.Length) }
    finally { $stream.Dispose() }
} else {
    if (-not (Test-Path -LiteralPath $store -PathType Leaf) -or
        -not (Test-Path -LiteralPath $passwordFile -PathType Leaf)) {
        throw '签名材料不完整。已保留现有文件，请检查或从备份恢复 runtime\android-signing。'
    }
    $password = [IO.File]::ReadAllText($passwordFile).Trim()
    if ($password -cnotmatch '^[A-F0-9]{64}$') { throw '签名口令文件与首次构建时的格式不符，请核对备份。' }
}

# Pass only an ephemeral environment variable name on the command line.
$variable = 'HOUSEHOLD_SIGN_' + [Guid]::NewGuid().ToString('N')
try {
    [Environment]::SetEnvironmentVariable($variable, $password, 'Process')
    if ($firstBuild) {
        if (Test-Path -LiteralPath $store) { throw '签名文件已存在，已停止生成密钥。' }
        $today = [DateTime]::Today
        $keyArgs = @(
            '-genkeypair', '-noprompt', '-alias', 'household-hub', '-dname', 'CN=Household Hub',
            '-storetype', 'PKCS12', '-keystore', $store, '-keyalg', 'RSA', '-keysize', '3072',
            '-sigalg', 'SHA256withRSA', '-validity', ($today.AddYears(30) - $today).Days,
            '-storepass:env', $variable, '-keypass:env', $variable
        )
        & $keytool @keyArgs
        if ($LASTEXITCODE -ne 0) { throw '生成签名密钥失败，已保留签名目录供检查。' }
        Write-Warning '请立即离线备份整个 runtime\android-signing 目录，妥善保管密钥和口令。后续升级必须使用同一密钥。'
    }
    $signArgs = @(
        'sign', '--ks', $store, '--ks-key-alias', 'household-hub',
        '--ks-pass', "env:$variable", '--key-pass', "env:$variable",
        '--v4-signing-enabled', 'false', '--out', $signed, $aligned
    )
    & $apksigner @signArgs
    if ($LASTEXITCODE -ne 0) { throw 'APK 签名失败，未发布新文件。' }
} finally {
    [Environment]::SetEnvironmentVariable($variable, $null, 'Process')
    $password = $null
}

$report = & $apksigner verify --print-certs $signed
if ($LASTEXITCODE -ne 0) { throw 'APK 验签失败，未发布新文件。' }
$certs = [regex]::Matches(($report -join [Environment]::NewLine),
    '(?im)^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})\s*$')
if ($certs.Count -ne 1) { throw '无法确认唯一的 APK 签名证书指纹。' }
$fingerprint = $certs[0].Groups[1].Value.ToUpperInvariant() -replace '(..)(?=.)', '$1:'
& $zipalign -c -P 16 4 $signed
if ($LASTEXITCODE -ne 0) { throw '已签名 APK 的对齐检查失败。' }

$null = [IO.Directory]::CreateDirectory($output)
Copy-Item -LiteralPath $signed -Destination $apk -Force
$hash = (Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash
[IO.File]::WriteAllLines($receipt, [string[]]@("APK SHA-256: $hash", "Certificate SHA-256: $fingerprint"), [Text.Encoding]::ASCII)
Write-Output "APK  $apk"
Write-Output "SHA-256  $hash"
Write-Output "请将以下证书指纹复制到管家配置中的 APK 签名证书 SHA-256 指纹栏。"
Write-Output $fingerprint
