// Keep the dashboard's effective limits and the Windows editor in sync.
export function validTransferMaxFile(value) {
    return /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 1024
}

export function validTransferQuota(value) {
    return /^[1-9]\d{0,4}$/.test(value) && Number(value) <= 10240
}

export function validTransferRetention(value) {
    return /^[1-9]\d{0,2}$/.test(value) && Number(value) <= 720
}

export function transferSettings(env = process.env) {
    const size = String(env.HOUSEHOLD_TRANSFER_MAX_FILE_MB ?? '').trim()
    const quota = String(env.HOUSEHOLD_TRANSFER_QUOTA_MB ?? '').trim()
    const hours = String(env.HOUSEHOLD_TRANSFER_RETENTION_HOURS ?? '').trim()
    const quotaMB = validTransferQuota(quota) ? Number(quota) : 1024
    return {
        enabled: env.HOUSEHOLD_TRANSFER_ENABLED === undefined || String(env.HOUSEHOLD_TRANSFER_ENABLED).trim() === '1',
        maxFileMB: Math.min(quotaMB, validTransferMaxFile(size) ? Number(size) : 100),
        quotaMB,
        retentionHours: validTransferRetention(hours) ? Number(hours) : 72,
    }
}
