import { deviceNameKey } from '../devices/names.mjs'
import { supportsRemotePreview } from '../devices/camera-access.mjs'
import { transaction } from '../memory-manager.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'

const modules = ['visible', 'control', 'preview', 'vision']
const scopes = ['home', 'remote']
const sources = ['ha', 'lan', 'philips', 'tplink', 'kudouding', 'haimababi']
const deviceId = /^[a-f0-9]{64}$/
const denied = Object.freeze({ revision: -1, restricted: true, allows: () => false })

function check(value, message = '请核对设备、入口和授权模块。', status = 400) {
    if (!value) throw new HomeAssistantError(message, status)
}

function validModules(list, allowed) {
    return Array.isArray(list) && list.length <= modules.length && new Set(list).size === list.length &&
        list.every(name => modules.includes(name) && allowed.includes(name)) &&
        (!list.length || list.includes('visible')) && (!list.includes('vision') || list.includes('preview'))
}

// Device keys use the same stable identities as the Windows name editor.
// An explicit empty list means hidden. Removing a rule restores the entry's defaults.
export function createDeviceAccess(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS assistant_device_access (
        owner TEXT NOT NULL REFERENCES assistant_accounts(owner) ON DELETE CASCADE,
        scope TEXT NOT NULL CHECK(scope IN ('home','remote')),
        revision INTEGER NOT NULL, rules TEXT NOT NULL, PRIMARY KEY(owner,scope)
    )`)
    const find = db.prepare('SELECT revision, rules FROM assistant_device_access WHERE owner=? AND scope=?')
    const existing = db.prepare('SELECT 1 FROM assistant_accounts WHERE owner=?')
    const protectedMember = db.prepare('SELECT 1 FROM assistant_parents WHERE protected=1 LIMIT 1')
    const write = db.prepare(`INSERT INTO assistant_device_access (owner,scope,revision,rules) VALUES(?,?,?,?)
        ON CONFLICT(owner,scope) DO UPDATE SET revision=excluded.revision,rules=excluded.rules`)
    const version = db.prepare('SELECT revision FROM assistant_device_access WHERE owner=? AND scope=?')
    const cache = new Map()

    function read(owner, scope) {
        check(typeof owner === 'string' && owner && scopes.includes(scope))
        const row = find.get(owner, scope)
        if (!row) return { revision: 0, rules: {} }
        let rules
        try { rules = JSON.parse(row.rules) } catch { rules = null }
        check(Number.isSafeInteger(row.revision) && row.revision > 0 &&
            rules && typeof rules === 'object' && !Array.isArray(rules) &&
            Object.entries(rules).every(([id, list]) => deviceId.test(id) && validModules(list, modules)),
        '权限记录异常，请在账号中心核对。', 403)
        return { revision: row.revision, rules }
    }

    function save(owner, scope, revision, changes, inventory) {
        function apply() {
            const current = read(owner, scope)
            check(existing.get(owner) && revision === current.revision, '账号或权限已变化，请刷新后重试。', 409)
            check(changes && typeof changes === 'object' && !Array.isArray(changes) && Object.keys(changes).length)
            const available = new Map(inventory.map(item => [item.id, item]))
            for (const [id, list] of Object.entries(changes)) {
                const item = available.get(id)
                const allowed = item?.capabilities
                check(deviceId.test(id) && Array.isArray(allowed), '设备清单已变化，请刷新后重试。', 409)
                if (list === null) delete current.rules[id]
                else {
                    check(allowed.length && validModules(list, allowed))
                    check(!(item.directCamera || item.previewOnly) || !list.length || list.includes('preview'))
                    current.rules[id] = modules.filter(name => list.includes(name))
                }
            }
            write.run(owner, scope, revision + 1, JSON.stringify(current.rules))
            return read(owner, scope)
        }
        return db.isTransaction ? apply() : transaction(db, apply)
    }

    function forOwner(owner, scope) {
        if (!owner || !scopes.includes(scope)) return denied
        const key = owner + ':' + scope
        const previous = cache.get(key)
        if (previous && previous.revision === (version.get(owner, scope)?.revision ?? 0)) return previous
        // A damaged grant must neither restore inherited access nor interrupt
        // the periodic session checks for other accounts. The panel reports it.
        let record
        try { record = read(owner, scope) } catch (error) {
            if (error.status !== 403) throw error
            cache.delete(key)
            return denied
        }
        const { revision, rules } = record
        const access = {
            revision, restricted: Object.keys(rules).length > 0,
            allows(source, identity, permission) {
                if (!sources.includes(source) || !identity || !modules.includes(permission)) return false
                const list = rules[deviceNameKey(source, identity)]
                if (scope === 'remote' && supportsRemotePreview(source)) {
                    return ['visible', 'preview'].includes(permission) && Boolean(list?.includes(permission))
                }
                return !list || list.includes(permission)
            },
        }
        cache.set(key, access)
        return access
    }

    return { read, save, forOwner, requiresIdentity: () => Boolean(protectedMember.get()) }
}
