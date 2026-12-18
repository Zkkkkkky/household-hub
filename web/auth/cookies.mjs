import { randomBytes } from 'node:crypto'

export const loginLifetime = 600
export const sessionLifetime = 8 * 60 * 60
export const loginCookie = 'household_oauth'
export const sessionCookie = 'household_session'

export function nonce() {
  return randomBytes(32).toString('base64url')
}

export function cookies(request, site) {
  const values = new Map((request.headers.cookie ?? '').split(';').map((part) => part.trim().split('=', 2)))
  return { get: name => values.get((site.cookiePrefix ?? '') + name) }
}

export function cookie(site, name, value, maxAge) {
  return `${site.cookiePrefix ?? ''}${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${site.secure ? '; Secure' : ''}`
}
