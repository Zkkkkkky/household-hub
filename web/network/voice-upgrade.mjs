import { selectedVoice } from '../omni-voices.mjs'
import { cookies, sessionCookie } from '../auth/cookies.mjs'

// A voice socket starts in the same scope as the serving HTTP listener.
// Every dial, including a local redial, needs a short-lived grant. A shared call must never
// consume a grant for private memories or vice versa.
export function voiceUpgrade(request, site, { origin, allowRemoteVoice, sessionFor, configured }) {
  const reject = status => ({ rejected: status })
  const [path, query] = request.url.split(/\?(.*)/s)
  if (path !== '/api/voice/realtime') return reject('404 Not Found')
  const params = new URLSearchParams(query)
  const personal = params.has('personal')
  if (personal) {
    if (params.getAll('personal').length !== 1 || params.get('personal') !== '1') return reject('404 Not Found')
    params.delete('personal')
  }
  const voice = query === undefined || (personal && !params.size) ? undefined : selectedVoice(params)
  if (voice === null) return reject('404 Not Found')
  if (!site || (site.remote && !allowRemoteVoice) || (!site.secure && site.origin !== origin) || request.headers.origin !== site.origin) {
    return reject('403 Forbidden')
  }
  const session = sessionFor(cookies(request, site).get(sessionCookie), site, true)
  if (!session) return reject('401 Unauthorized')
  if (!(typeof configured === 'function' ? configured(session) : configured)) return reject('503 Service Unavailable')
  if (session.omni) return reject('409 Conflict')
  const grant = session.voiceGrant
  if (!grant || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now() ||
      !grant.protocol || request.headers['sec-websocket-protocol'] !== grant.protocol ||
      Boolean(grant.memory) !== personal) return reject('403 Forbidden')
  delete session.voiceGrant
  if (personal && !grant.memory.preferences().voiceMemory) return reject('403 Forbidden')
  return { session, voice, personal, member: grant.memory }
}
