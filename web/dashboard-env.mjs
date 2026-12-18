import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseEnv } from 'node:util'

const conflict = '配置文件已被修改，请重新打开设置后再保存。'
const invalid = '配置中存在无法安全写入的内容，请检查输入或文件格式。'
const writeFailure = '无法保存配置，请检查文件权限或是否有其他程序正在编辑。'

function revisionOf(bytes) {
    return createHash('sha256').update(bytes).digest('base64')
}

function snapshot(file) {
    try {
        const stat = lstatSync(file, { throwIfNoEntry: false })
        if (!stat) return { source: '', revision: 'missing', values: {} }
        if (!stat.isFile()) throw new Error()
        const bytes = readFileSync(file)
        const source = bytes.toString('utf8')
        if (source.includes('\0') || !Buffer.from(source).equals(bytes)) throw new Error()
        return { source, revision: revisionOf(bytes), values: parseEnv(source.replace(/^\uFEFF/, '')) }
    } catch {
        throw new Error('无法读取配置，请检查文件权限和 UTF-8 编码。')
    }
}

export function readDashboardEnv(file) {
    const { values, revision } = snapshot(file)
    return { values, revision }
}

function encode(value, old = '') {
    // Node expands literal backslash-n inside double quotes only, and a
    // backslash does not escape a closing quote. Test the actual parser.
    const quotes = ['"', "'", '`']
    const preferred = quotes.includes(old[0]) ? old[0] : ''
    for (const quote of new Set([preferred, '', ...quotes])) {
        if (quote ? value.includes(quote) : quotes.includes(value[0])) continue
        const encoded = quote + value + quote
        if (parseEnv('KEY=' + encoded).KEY === value) return encoded
    }
    throw new Error(invalid)
}

function edit({ source, values }, changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error(invalid)
    const expected = { ...values }
    const pending = new Map(Object.entries(changes))
    for (const [key, value] of pending) {
        if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(invalid)
        if (value === null) delete expected[key]
        else {
            if (typeof value !== 'string' || /[\0\r\n\u0085\u2028\u2029]/.test(value)) throw new Error(invalid)
            expected[key] = value
        }
    }
    const bom = source.startsWith('\uFEFF') ? '\uFEFF' : ''
    const newline = source.match(/\r?\n/)?.[0] ?? (process.platform === 'win32' ? '\r\n' : '\n')
    // Match entire quoted assignments, including unrelated multiline values,
    // so an assignment-looking line inside a quoted string stays untouched.
    const assignment = /^([ \t]*(?:export[ \t]+)?([a-zA-Z_][\w.-]*)[ \t]*=[ \t]*)("[^"]*"|'[^']*'|`[^`]*`|[^#\r\n]*?)([ \t]*(?:#[^\r\n]*)?)(\r?\n|$)/gm
    let result = source.slice(bom.length).replace(assignment, (line, prefix, key, old, comment, end) => {
        if (!Object.hasOwn(changes, key.toUpperCase())) return line
        if (!pending.has(key)) throw new Error('配置项重复或大小写冲突，请先检查配置文件。')
        const value = pending.get(key)
        pending.delete(key)
        if (value === values[key]) return line
        if (value === null) return comment.includes('#') ? comment.trimStart() + end : ''
        return prefix + encode(value, old) + comment + end
    })
    const extra = []
    for (const [key, value] of pending) {
        if (Object.hasOwn(values, key)) throw new Error(invalid)
        if (value !== null) extra.push(key + '=' + encode(value))
    }
    if (extra.length) {
        const terminated = !result || result.endsWith('\n')
        result += (terminated ? '' : newline) + extra.join(newline) + (terminated ? newline : '')
    }
    if (result === source.slice(bom.length)) return source
    // Node --env-file treats a leading BOM as part of the first key.
    if (bom && /^[^#\r\n]*=/.test(result)) result = newline + result
    if (!isDeepStrictEqual(parseEnv(result), expected)) throw new Error(invalid)
    return bom + result
}

// On Windows, mode 0600 does not restrict the ACL. Create the temporary
// file with a private DACL before writing any bytes. File.Replace retains
// the existing file's DACL. Neither paths nor settings enter the command line.
const windowsWrite = `
$ErrorActionPreference = 'Stop'
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$request = $reader.ReadToEnd() | ConvertFrom-Json
$file = $request.file
$temp = $file + '.saving'
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
$stream = [IO.FileStream]::new($temp, 'CreateNew', 'Write', 'None', 4096, 'WriteThrough', $acl)
$moved = $false
try {
    try {
        $bytes = [Convert]::FromBase64String($request.data)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    if ($request.revision -ceq 'missing') {
        [IO.File]::Move($temp, $file)
    } else {
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $revision = [Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($file))) }
        finally { $sha.Dispose() }
        if ($revision -cne $request.revision) { exit 2 }
        [IO.File]::Replace($temp, $file, [NullString]::Value)
    }
    $moved = $true
} finally { if (!$moved) { [IO.File]::Delete($temp) } }
`

function replace(file, revision, bytes) {
    if (process.platform === 'win32') {
        const system = process.env.SystemRoot
        const executable = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', windowsWrite], {
            windowsHide: true, timeout: 15000, stdio: ['pipe', 'ignore', 'ignore'],
            input: JSON.stringify({ file, revision, data: bytes.toString('base64') }),
            env: { SystemRoot: system, USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP },
        })
        if (result.status === 2) throw new Error(conflict)
        if (result.status !== 0) throw new Error(writeFailure)
        return
    }
    const temp = file + '.saving'
    const fd = openSync(temp, 'wx', 0o600)
    let moved = false
    try {
        writeFileSync(fd, bytes)
        fsyncSync(fd)
        if (snapshot(file).revision !== revision) throw new Error(conflict)
        renameSync(temp, file)
        moved = true
    } finally {
        closeSync(fd)
        if (!moved) unlinkSync(temp)
    }
}

export function updateDashboardEnv(file, revision, changes) {
    const path = resolve(file)
    const current = snapshot(path)
    if (current.revision !== revision) throw new Error(conflict)
    const source = edit(current, changes)
    if (source === current.source) return { values: current.values, revision }
    const bytes = Buffer.from(source)
    if (bytes.toString('utf8') !== source) throw new Error(invalid)
    try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        replace(path, revision, bytes)
    } catch (error) {
        throw new Error(error.message === conflict ? conflict : writeFailure)
    }
    const saved = readDashboardEnv(path)
    if (saved.revision !== revisionOf(bytes)) throw new Error(conflict)
    return saved
}
