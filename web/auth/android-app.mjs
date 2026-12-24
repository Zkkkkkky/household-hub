export const ANDROID_PACKAGE = 'cn.household.hub'
export const ANDROID_LINKS_PATH = '/.well-known/assetlinks.json'

export function androidFingerprint(value = '') {
  if (value === '') return ''
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(value)) {
    throw new Error('Android 签名证书 SHA-256 指纹应为 64 位十六进制字符，可每两位用冒号分隔。')
  }
  return value.replaceAll(':', '').toUpperCase().match(/../g).join(':')
}

// Both the public statement and WebAuthn must use exactly the same certificate.
// Android encodes the 32 digest bytes directly, without hashing the hex string.
export function androidApp(value) {
  const fingerprint = androidFingerprint(value)
  if (!fingerprint) return null
  const digest = Buffer.from(fingerprint.replaceAll(':', ''), 'hex')
  return {
    origin: 'android:apk-key-hash:' + digest.toString('base64url'),
    assetLinks: JSON.stringify([{
      relation: ['delegate_permission/common.get_login_creds'],
      target: {
        namespace: 'android_app',
        package_name: ANDROID_PACKAGE,
        sha256_cert_fingerprints: [fingerprint],
      },
    }]),
  }
}
