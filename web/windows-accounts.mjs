// Native control panel only. Account credentials never travel via argv.
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { createAssistantAccounts, passwordVerifier } from './auth/assistant-accounts.mjs'
import { createAppGrant } from './auth/app-grant.mjs'
import { createDeviceAccess } from './auth/device-access.mjs'
import { waterStore } from './devices/philips-cloud.mjs'
import { panelDevices, panelInventory } from './windows-devices.mjs'
import { HomeAssistantError } from './network/ha-client.mjs'
import { transaction } from './memory-manager.mjs'
import { erasePrivateAccountData } from './account-erasure.mjs'
import { readDashboardEnv } from './dashboard-env.mjs'

const fields = {
    list: [], authorize: [], disconnect: [], create: ['parent', 'name', 'password'],
    reset: ['owner', 'version', 'password'], delete: ['owner', 'version'],
    deviceAccess: ['owner', 'version', 'scope'],
    saveDeviceAccess: ['owner', 'version', 'scope', 'revision', 'changes'],
    listComputers: [], revokeComputer: ['id'],
    listPhones: [], revokePhone: ['id'],
}

function requireInput(condition, message = '无效的账号管理请求。') {
    if (!condition) throw new HomeAssistantError(message, 400)
}

// Older databases have only hashed HA user IDs. Never infer a login from
// shared content, a device user ID, or another assistant account's UUID.
function discoverMembers(db, accounts) {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
    for (const table of ['identity_links', 'assistant_preferences', 'memory_settings', 'household_memory', 'conversation_turns']) {
        if (!tables.has(table)) continue
        const column = table === 'conversation_turns' ? 'session_key' : 'owner'
        const parents = db.prepare(`SELECT DISTINCT ${column} AS parent FROM ${table}
            WHERE ${column} LIKE 'member:%' AND length(${column})=71`).all()
        for (const { parent } of parents) accounts.rememberMember(parent)
    }
}

async function deviceAccess(db, request, loadInventory) {
    const { owner, version, scope, revision, changes } = request
    requireInput(['home', 'remote'].includes(scope) && typeof loadInventory === 'function')
    const active = db.prepare('SELECT 1 FROM assistant_accounts WHERE owner=? AND version=?')
    const check = () => requireInput(active.get(owner, version), '账号已变更，请刷新列表后重试。')
    check()
    // Never accept names or capabilities from the UI. Check the current
    // registry and pairing again on save, outside the database write lock.
    const inventory = await loadInventory(scope)
    const access = createDeviceAccess(db)
    const editing = request.op === 'saveDeviceAccess'
    return transaction(db, () => {
        check()
        const { devices, warning } = panelDevices(db, { op: 'list' }, inventory)
        const result = editing ? access.save(owner, scope, revision, changes, devices) : access.read(owner, scope)
        const priority = device => !device.capabilities.length ? 2 : device.defaults.length ? 1 : 0
        return {
            scope, revision: result.revision, warning,
            devices: devices.sort((a, b) => priority(a) - priority(b)).map(device => {
                const rule = result.rules[device.id]
                return { ...device, inherited: !rule, granted: rule ? device.capabilities.filter(key => rule.includes(key)) : device.defaults }
            }),
            message: editing ? '授权已保存。请刷新网页或 App 查看。' : '',
        }
    })
}

export async function panelAccounts(db, request, loadInventory) {
    const op = request?.op
    requireInput(typeof op === 'string' && Object.hasOwn(fields, op) &&
        Object.keys(request).every(key => key === 'op' || fields[op].includes(key)) &&
        fields[op].every(key => Object.hasOwn(request, key)))
    const accounts = createAssistantAccounts(db)
    if (op === 'listPhones' || op === 'revokePhone') {
        const revoke = op === 'revokePhone'
        if (revoke) requireInput(typeof request.id === 'string' && /^[a-f0-9]{32}$/.test(request.id), '请选择要撤销信任的手机。')
        const { createTrustedPhones } = await import('./auth/trusted-phones.mjs')
        const store = createTrustedPhones(db)
        const revoked = revoke && store.revoke(request.id)
        // Only the selected phone and entrance are affected. Keep the public
        // key, origin, member identifiers and underlying grants out of the UI.
        const phones = store.list().map(({ id, name, device, scope, createdAt, lastUsedAt }) =>
            ({ id, name, device, scope, createdAt, lastUsedAt }))
        const message = !revoke ? '' : revoked ? '已撤销信任，手机在该入口的登录将立即断开。' : '该授权已失效或已撤销，列表已刷新。'
        return { phones, message }
    }
    if (op === 'listComputers' || op === 'revokeComputer') {
        const revoke = op === 'revokeComputer'
        if (revoke) requireInput(typeof request.id === 'string' && /^[a-f0-9]{32}$/.test(request.id), '请选择要撤销信任的电脑。')
        const { createRemoteComputers } = await import('./auth/remote-computers.mjs')
        const store = createRemoteComputers(db)
        const revoked = revoke && store.revoke(request.id)
        // Keep the local panel protocol limited to display metadata and the
        // non-secret record ID, even if the store gains more fields later.
        const computers = store.list().map(({ id, name, device, createdAt, lastUsedAt, expiresAt }) =>
            ({ id, name, device, createdAt, lastUsedAt, expiresAt }))
        const message = !revoke ? '' : revoked ? '已撤销信任，对应的公网登录将立即断开。' : '该授权已失效或已撤销，列表已刷新。'
        return { computers, message }
    }
    const grant = createAppGrant(db)
    let ticket
    let message = ''
    if (op === 'list') {
        discoverMembers(db, accounts)
    } else if (op === 'authorize') {
        ticket = grant.begin()
        message = '请在浏览器中授权 Home Assistant，完成后回到这里点「刷新」。'
    } else if (op === 'disconnect') {
        grant.disconnect()
        message = '已解除 App 默认连接，管家账号和个人记录均已保留。'
    } else if (op === 'create') {
        requireInput(typeof request.parent === 'string' && /^member:[a-f0-9]{64}$/.test(request.parent))
        const result = await accounts.provision(request.parent, request)
        message = result.first ? '首个账号已创建，原有记录已保留。请在设备上登录。' : '独立账号已创建，可以登录了。'
    } else {
        const { owner, version } = request
        requireInput(typeof owner === 'string' && owner.startsWith('member:') &&
            Number.isSafeInteger(version) && version > 0)
        if (op === 'deviceAccess' || op === 'saveDeviceAccess') return deviceAccess(db, request, loadInventory)
        const stale = '账号已变更，请刷新列表后重试。'
        if (op === 'reset') {
            const { salt, verifier } = await passwordVerifier(request.password)
            const result = db.prepare(`UPDATE assistant_accounts SET salt=?, verifier=?, version=version+1
                WHERE owner=? AND version=?`).run(salt, verifier, owner, version)
            requireInput(result.changes === 1, stale)
            message = '已重置密码，原有记录已保留。该账号的所有设备都需要重新登录。'
        } else {
            transaction(db, () => {
                const result = db.prepare('DELETE FROM assistant_accounts WHERE owner=? AND version=?').run(owner, version)
                requireInput(result.changes === 1, stale)
                erasePrivateAccountData(db, owner)
            })
            message = '已删除账号及其私人记录，家庭共享数据已保留。'
        }
    }
    return transaction(db, () => ({
        app: grant.status(),
        ...(ticket && { ticket }),
        parents: db.prepare('SELECT parent,label,protected FROM assistant_parents ORDER BY label,parent').all()
            .map(row => ({ parent: row.parent, protected: Boolean(row.protected),
                label: (row.label || '家庭成员') + ' · ' + row.parent.slice(7, 15) })),
        accounts: db.prepare('SELECT parent,owner,name,version FROM assistant_accounts ORDER BY parent,name COLLATE NOCASE').all(),
        message,
    }))
}

if (import.meta.main) {
    let db
    try {
        if (process.stdin.isTTY || process.stdout.isTTY) throw new Error()
        process.stdin.setEncoding('utf8')
        let data = ''
        for await (const chunk of process.stdin) {
            data += chunk
            requireInput(data.length <= 128 * 1024)
        }
        const request = JSON.parse(data)
        requireInput(data.length <= 8192 || request?.op === 'saveDeviceAccess')
        const runtime = fileURLToPath(new URL('../runtime/', import.meta.url))
        const settings = () => readDashboardEnv(join(runtime, 'dashboard.env')).values
        const configured = process.env.HOUSEHOLD_STATE_DB ?? settings().HOUSEHOLD_STATE_DB
        const path = configured?.trim() || join(runtime, 'butler.sqlite')
        db = new DatabaseSync(path)
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
        process.stdout.write(JSON.stringify(await panelAccounts(db, request, scope => {
            const env = { ...settings(), ...process.env }
            return panelInventory(runtime, {
                hybrid: env.HOUSEHOLD_RUNTIME_MODE === 'hybrid', scope, env, water: waterStore(dirname(resolve(path))),
            })
        })))
    } catch (error) {
        const message = error instanceof HomeAssistantError ? error.message : '无法管理管家账号，请检查本机数据库或稍后重试。'
        process.stdout.write(JSON.stringify({ error: message }))
        process.exitCode = 1
    } finally {
        db?.close()
    }
}
