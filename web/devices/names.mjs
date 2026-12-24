import { createHash } from 'node:crypto'
import { sensitiveSwitchPattern } from '../control-options.mjs'

// Keep provider identities out of the panel protocol. Camera pairings do not
// have hardware IDs, so a replacement pairing starts with its own default name.
export function deviceNameKey(source, identity) {
    return createHash('sha256').update(JSON.stringify([source, identity])).digest('hex')
}

function renamed(device, name) {
    if (!name) return device
    const result = { ...device, originalName: device.name, name }
    // HA controls already reflect the original name. A new name can add a
    // confirmation requirement, never remove one or enable a blocked control.
    if (sensitiveSwitchPattern.test(name)) {
        result.entities = device.entities.map(entity => entity.domain === 'switch' && entity.controls?.length
            ? { ...entity, controls: entity.controls.map(control => ({ ...control, confirm: true })) }
            : entity)
    }
    return result
}

export function createDeviceNames(db) {
    db.exec('CREATE TABLE IF NOT EXISTS device_names (id TEXT PRIMARY KEY, name TEXT NOT NULL)')
    const list = db.prepare('SELECT id, name FROM device_names')
    const one = db.prepare('SELECT name FROM device_names WHERE id=?')
    // The panel writes through a different SQLite connection. data_version
    // changes on external commits, not on the dashboard's own routine writes.
    const version = db.prepare('PRAGMA data_version')
    const write = db.prepare('INSERT INTO device_names VALUES (?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name')
    const clear = db.prepare('DELETE FROM device_names WHERE id=?')
    const all = () => new Map(list.all().map(row => [row.id, row.name]))

    function project(snapshot) {
        const names = all()
        if (!names.size) return snapshot
        const devices = snapshot.devices.map(device => renamed(device, names.get(deviceNameKey('ha', device.id))))
        devices.sort((a, b) => a.room.localeCompare(b.room, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN'))
        return { ...snapshot, devices }
    }

    return {
        all, project,
        externalVersion: () => version.get().data_version,
        lookup: (source, identity) => one.get(deviceNameKey(source, identity))?.name,
        set(id, name) {
            if (name === null) clear.run(id)
            else write.run(id, name)
        },
    }
}
