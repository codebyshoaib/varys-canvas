// A small stand-in for Varys: one list of made-up goals, the key, and the rules a tick has there.
import { createServer } from 'node:http'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const KEY = 'a-made-up-key-for-the-tests-0123456789'
const day = (n) => { const d = new Date(Date.now() + n * 864e5); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

export async function startVarys(home) {
  const step = (n, text, due = null, more = {}) => ({ n, text, due: due === null ? null : day(due), milestone: false, closed: false, note: '', ...more })
  const v = {
    goals: {
      'goals/1': { text: 'Garden plot form', due: day(23), steps: [
        step(2, 'Shortlist the plots', -2, { closed: true }), step(3, 'Order the seed trays', -1), step(4, 'Measure the beds', 3, { under: 2 }),
        step(5, 'Beds ready', 6, { milestone: true }), step(6, 'Choose the seeds', 13, { note: 'waiting on a neighbour' }), step(7, 'Plant out', 23)] },
      'goals/10': { text: 'Model railway', due: day(52), steps: [] },
      'goals/20': { text: 'Learn the ukulele', due: null, steps: Array.from({ length: 13 }, (_, i) => step(21 + i, `Lesson ${i + 1}`, i)) },
    },
    asked: [], undo: new Map(), key: KEY, port: 0,
  }
  const view = (id) => {
    const g = v.goals[id]
    const done = g.steps.filter((s) => s.closed).length
    return { list: 'goals', n: Number(id.split('/')[1]), text: g.text, due: g.due, today: day(0), done, all: g.steps.length, top: g.steps.length > 0 && done === g.steps.length,
      steps: g.steps.map(({ under, ...s }) => s) }
  }
  const handle = (req, res, body) => {
    v.asked.push({ method: req.method, url: req.url, body })
    const say = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }
    if (req.headers['x-varys-canvas-key'] !== KEY) return say(403, { error: 'forbidden' })
    const id = req.url.replace('/api/canvas/goal/', '')
    const g = v.goals[id]
    if (!g) return say(404, { error: 'gone', gone: true })
    if (req.method === 'GET') return say(200, view(id))
    if (body.action === 'undo') { v.undo.get(body.undo)(); return say(200, { ok: true, goal: view(id) }) }
    const s = g.steps.find((s) => s.n === body.n)
    if (body.action === 'tick' && s.under && !body.all) return say(409, { error: 'open', open: Array.from({ length: s.under }, (_, i) => 90 + i) })
    const was = { ...s }
    Object.assign(s, { closed: body.action === 'tick', under: 0 })
    const undo = 'u' + v.undo.size
    v.undo.set(undo, () => Object.assign(s, was))
    say(200, { ok: true, undo, goal: view(id) })
  }
  let srv
  v.start = () => new Promise((ok) => {
    srv = createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d }); req.on('end', () => handle(req, res, b ? JSON.parse(b) : null)) })
    srv.listen(v.port, '127.0.0.1', () => { v.port = srv.address().port; ok() })
  })
  v.stop = () => new Promise((ok) => { srv.close(ok); srv.closeAllConnections() })
  const dir = join(home, '.config/varys')
  const file = join(dir, 'canvas-link.json')
  v.link = () => { mkdirSync(dir, { recursive: true }); writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${v.port}`, key: KEY }), { mode: 0o600 }) }
  v.unlink = () => rmSync(file, { force: true })
  await v.start()
  return v
}
