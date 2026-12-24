import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { isoCBOR } from '@simplewebauthn/server/helpers'

const sha = value => createHash('sha256').update(value).digest()
const encode = value => Buffer.from(value).toString('base64url')

// Match Android Keystore's SPKI public key and SHA256withECDSA DER signature.
export function phoneKey() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const publicKey = encode(pair.publicKey.export({ type: 'spki', format: 'der' }))
  const answer = challenge => ({ challenge, signature: encode(sign('sha256', Buffer.from(challenge), pair.privateKey)) })
  return { publicKey, answer }
}

export const phoneHeaders = {
  'user-agent': 'Mobile HouseholdAndroid/1 HouseholdPhone/1', 'sec-fetch-site': 'same-origin',
}

// Produce a real ES256 discoverable credential and signed assertions. No mocks
// of the WebAuthn server, authenticator data parser, counters or verifier.
export function authenticator(origin = 'https://hub.example.com') {
  const id = randomBytes(32)
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const { x, y } = keys.publicKey.export({ format: 'jwk' })
  const publicKey = isoCBOR.encode(new Map([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')],
  ]))
  let userHandle
  const credential = { type: 'public-key', id: encode(id), rawId: encode(id), clientExtensionResults: {} }
  function response(options, overrides = {}) {
    const create = !!options.user
    const { rp = new URL(origin).hostname, flags = create ? 0x45 : 0x05, counter = create ? 0 : 1,
      client = {}, badSignature = false } = overrides
    const clientData = Buffer.from(JSON.stringify({
      type: create ? 'webauthn.create' : 'webauthn.get', origin, challenge: options.challenge, ...client,
    }))
    const authData = Buffer.alloc(37)
    sha(rp).copy(authData)
    authData[32] = flags
    authData.writeUInt32BE(counter, 33)
    const response = { clientDataJSON: encode(clientData) }
    if (create) {
      userHandle = options.user.id
      const attested = Buffer.concat([authData, Buffer.alloc(17), Buffer.from([id.length]), id, publicKey])
      response.attestationObject = encode(isoCBOR.encode(new Map([
        ['fmt', 'none'], ['authData', attested], ['attStmt', new Map()],
      ])))
    } else {
      const sig = sign('sha256', Buffer.concat([authData, sha(clientData)]), keys.privateKey)
      if (badSignature) sig[sig.length - 1] ^= 1
      Object.assign(response, { userHandle, authenticatorData: encode(authData), signature: encode(sig) })
    }
    return { ...credential, response }
  }
  return { credentialId: credential.id, response }
}
