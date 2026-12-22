// Every URL is relative: the app works at / and under /canvas/ alike.
const HEADERS = { 'content-type': 'application/json', 'x-vcanvas': '1' }

export async function api(method, path, body) {
  const r = await fetch('api/' + path, { method, headers: HEADERS, body: body === undefined ? undefined : JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    const e = new Error(j.error || r.statusText)
    e.status = r.status
    e.body = j
    throw e
  }
  return j
}

export const q = (o) => new URLSearchParams(o).toString()
