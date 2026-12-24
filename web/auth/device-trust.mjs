import { createHash } from 'node:crypto'

// The persisted phone and computer tables use hex for both credential IDs
// and opaque secrets. Keep the separate LAN WebAuthn bindingRef format intact.
export const trustDigest = value => createHash('sha256').update(value).digest('hex')

// Validate both stores against the same live passkey directory, including
// the owning HA member and exact gateway origin (port included).
export function currentRemoteBinding(origin, bindings) {
    const keys = new Set(bindings.map(key => key.owner + ':' + trustDigest(key.credentialId)))
    return row => row.origin === origin && keys.has(row.parent + ':' + row.binding)
}
