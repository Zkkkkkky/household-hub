import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { panelAccounts } from './windows-accounts.mjs'

// Exercise the real panel operations against a dashboard fixture's private
// :memory: database, without adding a test-only provisioning route.
export function testAccountPanel(t, loadInventory) {
    const exec = DatabaseSync.prototype.exec
    let db
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
        if (sql.includes('CREATE TABLE IF NOT EXISTS assistant_accounts')) {
            assert.equal(this.location(), null)
            db = this
            hook.mock.restore()
        }
        return exec.call(this, sql)
    })
    return async (request = { op: 'list' }) => {
        assert.ok(db, 'Start an in-memory test dashboard first')
        if (request.op === 'create' && !request.parent) {
            const { parents } = await panelAccounts(db, { op: 'list' })
            assert.equal(parents.length, 1)
            request = { ...request, parent: parents[0].parent }
        }
        return panelAccounts(db, request, loadInventory)
    }
}
