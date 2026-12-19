// Native control panel only. Account credentials never travel via argv.
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createAssistantAccounts, passwordVerifier } from './auth/assistant-accounts.mjs'
import { createAppGrant } from './auth/app-grant.mjs'
import { HomeAssistantError } from './network/ha-client.mjs'
import { transaction } from './memory-manager.mjs'
import { erasePrivateAccountData } from './account-erasure.mjs'
import { readDashboardEnv } from './dashboard-env.mjs'

const fields = {
    list: [], authorize: [], disconnect: [], create: ['parent', 'name', 'password'],
    reset: ['owner', 'version', 'password'], delete: ['owner', 'version'],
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

export async function panelAccounts(db, request) {
    const op = request?.op
    requireInput(typeof op === 'string' && Object.hasOwn(fields, op) &&
        Object.keys(request).every(key => key === 'op' || fields[op].includes(key)) &&
        fields[op].every(key => Object.hasOwn(request, key)))
    const accounts = createAssistantAccounts(db)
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
            requireInput(data.length <= 8192)
        }
        const runtime = fileURLToPath(new URL('../runtime/', import.meta.url))
        const path = process.env.HOUSEHOLD_STATE_DB ?? readDashboardEnv(join(runtime, 'dashboard.env')).values.HOUSEHOLD_STATE_DB
        db = new DatabaseSync(path?.trim() || join(runtime, 'butler.sqlite'))
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
        process.stdout.write(JSON.stringify(await panelAccounts(db, JSON.parse(data))))
    } catch (error) {
        const message = error instanceof HomeAssistantError ? error.message : '无法管理管家账号，请检查本机数据库或稍后重试。'
        process.stdout.write(JSON.stringify({ error: message }))
        process.exitCode = 1
    } finally {
        db?.close()
    }
}
