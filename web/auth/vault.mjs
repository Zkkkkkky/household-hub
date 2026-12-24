import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultPath = fileURLToPath(new URL('../../runtime/remote-access.dpapi', import.meta.url))

// Only the fixed program is passed on the command line. Both pipes carry raw
// bytes so neither PowerShell text encoding nor verbose errors can alter the data.
function dpapi(method, input, purpose) {
  const system = process.env.SystemRoot
  const executable = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $stream = [IO.MemoryStream]::new()
    [Console]::OpenStandardInput().CopyTo($stream)
    $entropy = [Text.Encoding]::ASCII.GetBytes('${purpose}')
    $outputBytes = [Security.Cryptography.ProtectedData]::${method}(
      $stream.ToArray(), $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::OpenStandardOutput().Write($outputBytes, 0, $outputBytes.Length)
  `
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 15_000, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: system, USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP },
    })
    const chunks = []
    const fail = () => reject(new Error('Windows DPAPI 操作失败，请检查家庭管家运行账户。'))
    child.once('error', fail)
    child.stdin.once('error', fail)
    child.stdout.once('error', fail)
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.once('close', code => {
      if (code !== 0 || !chunks.length) return fail()
      resolve(Buffer.concat(chunks))
    })
    child.stdin.end(input)
  })
}

// Only encrypted envelopes leave this module for storage. Each use has
// its own fixed DPAPI purpose, even under the same Windows account.
function grantCipher(purpose) {
  return {
    async seal(value) {
      const bytes = Buffer.from(JSON.stringify(value))
      try { return await dpapi('Protect', bytes, purpose) }
      finally { bytes.fill(0) }
    },
    async open(envelope) {
      const bytes = await dpapi('Unprotect', envelope, purpose)
      try { return JSON.parse(bytes.toString('utf8')) }
      finally { bytes.fill(0) }
    },
  }
}

export const appGrantCipher = grantCipher('household.app-login.v1')
export const psnGrantCipher = grantCipher('household.psn-direct.v1')

export function createVault(file = defaultPath, { household = false, camera = false, philips = false, haimababi = false, kudouding = false, ps5 = false } = {}) {
  if (process.platform !== 'win32') throw new Error('远程委托保管需要 Windows DPAPI。')
  const purpose = ps5 ? 'household.ps5-wake.v1' : kudouding ? 'household.kudouding.v1' : haimababi ? 'household.haimababi.v1' :
    philips ? 'household.philips-water.v1' : camera ? 'household.tplink-camera.v1' :
    household ? 'household.trusted-access.v1' : 'household.remote-access.v1'
  return {
    async load() {
      let encrypted
      try {
        encrypted = await readFile(file)
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
      const bytes = await dpapi('Unprotect', encrypted, purpose)
      try {
        return JSON.parse(bytes.toString('utf8'))
      } catch {
        throw new Error('无法读取远程委托文件。')
      } finally {
        bytes.fill(0)
      }
    },
    async save(snapshot) {
      const bytes = Buffer.from(JSON.stringify(snapshot))
      const encrypted = await dpapi('Protect', bytes, purpose).finally(() => bytes.fill(0))
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600, flush: true })
        await rename(temporary, file)
      } finally {
        await unlink(temporary).catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
      }
    },
  }
}
