const ecovacs = 'household_ecovacs'
const ecovacsLogger = `custom_components.${ecovacs}`
const ecovacsOperations = new Set(['GetWorkState', 'GetBatteryInfo'])
const ecovacsLog = /^Ecovacs diagnostic entry=([A-Za-z0-9_-]{1,64}) operation=(GetWorkState|GetBatteryInfo) code=(unknown|-?\d{1,10})$/
const integrationLogger = /^(?:homeassistant\.components|custom_components)\.([a-z0-9_]{1,64})(?:\.|$)/
const allowedLevels = new Set(['WARNING', 'ERROR', 'CRITICAL'])
const maximumLogAge = 24 * 60 * 60 * 1000

function validCode(value) {
  return Number.isInteger(value) && value !== 0 && value >= -2_147_483_648 && value <= 2_147_483_647
}

export function collectDeviceDiagnostics(diagnostics, entry, raw) {
  const integration = entry.platform
  if (typeof integration !== 'string' || !/^[a-z0-9_]{1,64}$/.test(integration)) return
  if (!diagnostics.integrations.includes(integration)) diagnostics.integrations.push(integration)
  if (integration !== ecovacs || !entry.entity_id.startsWith('vacuum.')) return

  const configEntry = entry.config_entry_id
  if (typeof configEntry !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(configEntry)) return
  if (!diagnostics.ecovacsEntries.includes(configEntry)) diagnostics.ecovacsEntries.push(configEntry)

  const errors = raw?.attributes?.vendor_api_errors
  if (!raw || raw.state === 'unavailable' || raw.attributes?.restored || !Array.isArray(errors)) return
  for (const error of errors.slice(0, ecovacsOperations.size)) {
    if (!ecovacsOperations.has(error?.operation) || !(error.code === null || validCode(error.code))) continue
    const { operation, code } = error
    if (!diagnostics.vendorErrors.some((item) => item.operation === operation && item.code === code)) {
      diagnostics.vendorErrors.push({ operation, code })
    }
  }
}

function integrationCategory(messages) {
  const matches = (pattern) => messages.some((message) => pattern.test(message))
  if (matches(/\b(?:timeout(?:error)?|timed out)\b/i)) return 'timeout'
  if (matches(/\b(?:unauthorized|authentication failed|invalid credentials|access key was rejected)\b/i)) return 'authentication_error'
  if (matches(/\b(?:connection (?:refused|reset|failed)|cannot connect|could not reach)\b/i)) return 'connection_error'
  if (matches(/\b(?:error setting up|failed to set up)\b/i)) return 'setup_error'
  return 'integration_log'
}

export function summarizeSystemLog(records, diagnostics, now = Date.now()) {
  const entries = []
  for (const record of records.slice(0, 100)) {
    if (!allowedLevels.has(record?.level)) continue
    const integration = typeof record.name === 'string' && integrationLogger.exec(record.name)?.[1]
    if (!diagnostics.integrations.includes(integration)) continue
    const time = record.timestamp * 1000
    if (typeof record.timestamp !== 'number' || !Number.isFinite(time) || time < now - maximumLogAge || time > now + 60_000) continue
    const messages = Array.isArray(record.message)
      ? record.message.filter((message) => typeof message === 'string').slice(0, 5)
      : []
    const shared = { integration, level: record.level, lastGroupTimestamp: new Date(time).toISOString() }

    if (integration === ecovacs) {
      if (record.name !== ecovacsLogger) continue
      const generalMessages = []
      for (const message of messages) {
        const match = ecovacsLog.exec(message)
        if (!match) {
          generalMessages.push(message)
          continue
        }
        const [, configEntry, operation, rawCode] = match
        if (!diagnostics.ecovacsEntries.includes(configEntry) || !ecovacsOperations.has(operation)) continue
        const code = rawCode === 'unknown' ? null : Number(rawCode)
        if (code !== null && !validCode(code)) continue
        entries.push({ ...shared, scope: 'device', category: 'vendor_command_rejected', operation, code })
      }
      const category = integrationCategory(generalMessages)
      if (category !== 'integration_log') entries.push({ ...shared, scope: 'integration', category })
    } else {
      entries.push({ ...shared, scope: 'integration', category: integrationCategory(messages) })
    }
    if (entries.length >= 12) break
  }
  return entries.slice(0, 12)
}
