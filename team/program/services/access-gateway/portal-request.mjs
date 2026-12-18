export const cookie = (req) =>
  req.headers.cookie
    ?.split(/; */)
    .find((x) => x.startsWith('__Host-session='))
    ?.slice(15)
export const setCookie = (value) => '__Host-session=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict'

export async function form(req, origin, max = 4096, strict = false) {
  if (
    req.headers.origin !== origin ||
    req.headers['content-type'] !== 'application/x-www-form-urlencoded'
  )
    throw Error('origin')
  let data = ''
  for await (const bytes of req) {
    data += bytes
    if (data.length > max) throw Error('size')
  }
  if (strict) {
    try {
      if (/[^\x20-\x7e]/.test(data)) throw Error()
      decodeURIComponent(data)
    } catch { throw Error('size') }
  }
  return new URLSearchParams(data)
}
