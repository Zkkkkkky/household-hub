import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

const file = new URL('../../runtime/gateway/remote.env', import.meta.url)
const fields = new Set(['HOUSEHOLD_REMOTE_ORIGIN', 'HOUSEHOLD_REMOTE_SECRET',
  'HOUSEHOLD_REMOTE_CONTROLS', 'HOUSEHOLD_REMOTE_MEDIA', 'HOUSEHOLD_REMOTE_VAULT'])

// Staging a private file must never enable the listener on the next reboot.
// Keep its secret out of process.env and never load the DNS credentials here.
export function remoteSettings(env, source = file) {
  if (!env.HOUSEHOLD_REMOTE_CONFIG) return env
  if (env.HOUSEHOLD_REMOTE_CONFIG !== 'gateway' || [...fields].some(key => env[key])) {
    throw new Error('请只选择一种远程配置来源，使用独立文件时只需设置 HOUSEHOLD_REMOTE_CONFIG=gateway。')
  }
  let settings
  try {
    settings = parseEnv(readFileSync(source, 'utf8'))
  } catch {
    throw new Error('无法读取 runtime/gateway/remote.env。')
  }
  if (!settings.HOUSEHOLD_REMOTE_ORIGIN || !settings.HOUSEHOLD_REMOTE_SECRET ||
      Object.keys(settings).some(key => !fields.has(key))) {
    throw new Error('请核对 runtime/gateway/remote.env 中的远程域名、密钥与配置项。')
  }
  return { ...env, ...settings }
}
