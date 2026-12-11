import assert from 'node:assert/strict'
import test from 'node:test'
import { collectDeviceDiagnostics, summarizeSystemLog } from './diagnostics.mjs'

const now = Date.parse('2026-12-10T10:00:00Z')
const robot = { platform: 'household_ecovacs', entity_id: 'vacuum.test_robot', config_entry_id: 'robot-one' }

function diagnostics() {
  return { integrations: [], ecovacsEntries: [], vendorErrors: [] }
}

test('vendor codes come only from the current Ecovacs vacuum state', () => {
  const result = diagnostics()
  const attributes = { vendor_api_errors: [
    { operation: 'GetWorkState', code: 4200, detail: 'secret api key' },
    { operation: 'GetBatteryInfo', code: 'raw vendor error' },
  ] }
  collectDeviceDiagnostics(result, { ...robot, platform: 'other_integration' }, { state: 'unknown', attributes })
  collectDeviceDiagnostics(result, robot, { state: 'unavailable', attributes })
  collectDeviceDiagnostics(result, robot, { state: 'unknown', attributes: { ...attributes, restored: true } })
  assert.deepEqual(result.vendorErrors, [])

  collectDeviceDiagnostics(result, robot, { state: 'unknown', attributes })
  assert.deepEqual(result.vendorErrors, [{ operation: 'GetWorkState', code: 4200 }])
})

test('log summaries retain device attribution without forwarding raw logs', () => {
  const target = diagnostics()
  collectDeviceDiagnostics(target, robot)
  const report = {
    name: 'custom_components.household_ecovacs',
    level: 'WARNING',
    timestamp: now / 1000,
    message: [],
    exception: 'token in the traceback',
    count: 20,
  }
  const unrelated = 'Ecovacs diagnostic entry=robot-two operation=GetBatteryInfo code=9999'
  const relevant = 'Ecovacs diagnostic entry=robot-one operation=GetWorkState code=4200'
  const records = [
    { ...report, message: [unrelated] },
    { ...report, message: [relevant], timestamp: (now - 25 * 60 * 60 * 1000) / 1000 },
    { ...report, message: [unrelated, relevant, 'Could not reach the Ecovacs gateway, token=secret'] },
    { ...report, name: 'custom_components.unrelated', message: [relevant] },
  ]
  const timestamp = new Date(now).toISOString()
  assert.deepEqual(summarizeSystemLog(records, target, now), [
    { integration: 'household_ecovacs', level: 'WARNING', lastGroupTimestamp: timestamp, scope: 'device',
      category: 'vendor_command_rejected', operation: 'GetWorkState', code: 4200 },
    { integration: 'household_ecovacs', level: 'WARNING', lastGroupTimestamp: timestamp, scope: 'integration',
      category: 'connection_error' },
  ])
})
