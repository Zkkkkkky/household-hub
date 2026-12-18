import { HomeAssistantError } from './ha-client.mjs'

export function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

export function redirect(response, location, setCookies = []) {
  if (setCookies.length) response.setHeader('Set-Cookie', setCookies)
  response.writeHead(303, { Location: location })
  response.end()
}

export async function body(request, maxBytes = 8192) {
  const type = request.headers['content-type']?.split(';')[0].trim()
  if (type !== 'application/json') throw new HomeAssistantError('请求必须使用 JSON。', 415)
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) throw new HomeAssistantError('消息太长，请缩短后再试。', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HomeAssistantError('无法读取这条消息。', 400)
  }
}

export function errorResponse(error) {
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
  return { status, error: status === 500 ? '家庭管家暂时无法处理这个请求。' : error.message }
}


export function requestUrl(request, response, site) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  const wsOrigin = site ? site.origin.replace(/^http/, 'ws') : ''
  response.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self' ${wsOrigin}; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`)
  if (!site) throw new HomeAssistantError('请通过家庭管家配置的访问地址打开页面。', 421)
  if (!request.url?.startsWith('/') || !URL.canParse(request.url, site.origin)) {
    throw new HomeAssistantError('无效的家庭管家请求。', 400)
  }
  const url = new URL(request.url, site.origin)
  if (url.origin !== site.origin) throw new HomeAssistantError('无效的家庭管家请求。', 400)
  if ((request.method === 'POST' || (site.remote && request.headers.origin)) && request.headers.origin !== site.origin) {
    throw new HomeAssistantError('请求必须来自家庭管家页面。', 403)
  }
  if (site.remote && request.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(request.headers['sec-fetch-site']) && url.pathname !== '/') {
    throw new HomeAssistantError('请从家庭管家页面发起请求。', 403)
  }
  return url
}
