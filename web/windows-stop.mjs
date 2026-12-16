import { readFile, unlink } from 'node:fs/promises'
import { watchFile, unwatchFile } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Windows PowerShell cannot deliver SIGTERM to a detached Node process.
// Only the launcher holding the matching local process handle requests a stop.
export function watchWindowsStop(stop) {
  if (process.platform !== 'win32' || !process.argv.includes('--household-dashboard-windows')) return
  const path = fileURLToPath(new URL('../runtime/dashboard-stop-' + process.pid, import.meta.url))
  const since = Date.now() - process.uptime() * 1000
  watchFile(path, { persistent: false, interval: 500 }, async stat => {
    if (!stat.isFile() || stat.mtimeMs < since || stat.size > 24) return
    const marker = await readFile(path, 'ascii').catch(() => '')
    if (marker.trim() !== String(process.pid)) return
    unwatchFile(path)
    await unlink(path).catch(() => {})
    stop()
  })
}
