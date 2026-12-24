// The steps of the goal a note belongs to, under its title. They live in Varys and are only shown
// here: nothing of this is in the note's text or its file, which names the goal and no more.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api, q } from '../api.js'

export const GOAL = /^[a-z0-9-]{1,60}\/\d{1,9}$/

const EVERY_MS = 3000
const NO_VARYS_MS = 30000
const NEXT = 5 // open steps on the page before "Show more"
const LOCAL = ['localhost', '127.0.0.1', '[::1]']
const last = new Map() // goal: what it was, so a tab that is opened again doesn't jump

const at = (iso) => new Date(iso + 'T12:00:00')
/** A day in words, against the day it is where Varys runs. */
export function dayWords(iso, today) {
  const d = Math.round((at(iso) - at(today)) / 864e5)
  if (d === 0) return 'Today'
  if (d === 1) return 'Tomorrow'
  return at(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(Math.abs(d) < 300 ? {} : { year: 'numeric' }) })
}
function progress(g) {
  if (!g.all) return g.top ? 'Done' : 'None yet'
  const end = g.top ? ', at the top' : g.due ? `, ${g.due < g.today ? 'was due' : 'by'} ${dayWords(g.due, g.today).replace(/^To/, 'to')}` : ''
  return `${g.done} of ${g.all}${end}`
}
// The dashboard: on this computer at its own port, through the phone link at the top of this address.
const climb = (port, g) => (LOCAL.includes(location.hostname) ? `http://localhost:${port}` : location.origin) + `/#/lists/${g.list}/${g.n}`

const Camp = () => <svg className="camp" viewBox="0 0 16 12" role="img" aria-label="Milestone"><path d="M1 11 8 1l7 10z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /><path d="M8 5l2.6 6H5.4z" fill="currentColor" /></svg>

export function GoalSteps({ goal, listen }) {
  const [now, setNow] = useState(() => last.get(goal) || null) // { varys: on | off | gone | none, port, goal }
  const [more, setMore] = useState(false)
  const [done, setDone] = useState(false)
  const [ask, setAsk] = useState(null) // { n, open }: a step with open items under it
  const [said, setSaid] = useState(null) // { text, undo }: what the last tick did
  const [busy, setBusy] = useState(null) // the step on its way to Varys
  const alive = useRef(true)
  const turn = useRef(0) // an answer from before the last tick is old news
  const box = useRef(null)
  const undo = useRef(null)
  const toUndo = useRef(false)

  const take = (v) => { last.set(goal, v); setNow(v) }
  const load = useCallback(async () => {
    const t = turn.current
    try {
      const v = await api('GET', 'goal?' + q({ goal }))
      if (alive.current && t === turn.current) take(v)
      return v.varys
    } catch { return 'on' } // the app itself can't be reached: the note says so already
  }, [goal])

  // Read again all the while the page shows, one at a time.
  useEffect(() => {
    alive.current = true
    let timer
    let running = false
    const go = async () => {
      clearTimeout(timer)
      if (running || document.hidden) return
      running = true
      const v = await load()
      running = false
      if (alive.current) timer = setTimeout(go, v === 'none' ? NO_VARYS_MS : EVERY_MS)
    }
    go()
    const quiet = listen((ev) => { if (ev.type === 'online') go() })
    document.addEventListener('visibilitychange', go)
    return () => { alive.current = false; clearTimeout(timer); quiet(); document.removeEventListener('visibilitychange', go) }
  }, [load])

  const send = async (body, words) => {
    if (busy !== null) return
    turn.current++
    setBusy(body.n ?? 0)
    toUndo.current = !!box.current?.contains(document.activeElement)
    try {
      const { undo, ...v } = await api('POST', 'goal/step', { goal, ...body })
      if (!alive.current) return
      take(v)
      setAsk(null)
      setSaid({ text: words, undo: undo || null })
    } catch (e) {
      if (!alive.current) return
      toUndo.current = false
      if (e.status === 409) { setAsk({ n: body.n, open: e.body.open }); setSaid(null) }
      else setSaid({ text: e.status ? e.message : 'Can’t reach the laptop, so nothing changed', undo: null })
    } finally {
      turn.current++
      if (alive.current) { setBusy(null); load() }
    }
  }
  // The row that had the keyboard has moved: the next thing to press is Undo.
  useEffect(() => {
    if (!toUndo.current || busy !== null) return
    toUndo.current = false
    undo.current?.focus({ preventScroll: true })
  }, [said, busy])

  if (!now || now.varys === 'none') return null
  if (now.varys === 'off') return (
    <section className="goal" aria-label="Steps">
      <p>Your steps are in Varys, and it isn’t answering.</p>
      <p className="quiet">The note and its board work as usual. The steps come back by themselves. <button className="link" onClick={load}>Try now</button></p>
    </section>
  )
  if (now.varys === 'gone') return (
    <section className="goal" aria-label="Steps">
      <p>This goal isn’t in The Climb any more.</p>
      <p className="quiet">The note and its board stay as they are.</p>
    </section>
  )

  const g = now.goal
  const open = g.steps.filter((s) => !s.closed)
  const closed = g.steps.filter((s) => s.closed)
  const shown = more ? open : open.slice(0, NEXT)
  const tick = (s, all) => send({ action: 'tick', n: s.n, ...(all ? { all: true } : {}) }, `Ticked “${s.text}”.`)
  const reopen = (s) => send({ action: 'reopen', n: s.n }, `Open again: “${s.text}”.`)

  const row = (s) => (
    <li key={s.n} className={s.closed ? 'closed' : undefined}>
      <label>
        <input type="checkbox" checked={busy === s.n ? !s.closed : s.closed} onChange={() => (s.closed ? reopen(s) : tick(s))} />
        <span className="step">{s.milestone && <Camp />}<span dir="auto">{s.text}</span>{s.note && <small>{s.note}</small>}</span>
        {s.due && !s.closed && <span className={'day' + (s.due < g.today ? ' late' : '')}>{dayWords(s.due, g.today)}{s.due < g.today ? ', late' : ''}</span>}
      </label>
      {ask?.n === s.n && !s.closed && <div className="goal-ask">
        <span>{ask.open === 1 ? '1 item under it is still open.' : `${ask.open} items under it are still open.`}</span>
        <button className="btn primary small" onClick={() => tick(s, true)}>{ask.open === 1 ? 'Tick it too' : 'Tick them too'}</button>
        <button className="link" onClick={() => setAsk(null)}>Cancel</button>
      </div>}
    </li>
  )
  return (
    <section className="goal" aria-label="Steps" ref={box}>
      <header>
        <b>Steps</b><span className="quiet">{progress(g)}</span>
        <a className="link" href={climb(now.port, g)} target="_blank" rel="noopener">Open in The Climb</a>
      </header>
      {g.all > 0 ? <div className="goal-line" aria-hidden="true"><i style={{ width: `${(100 * g.done) / g.all}%` }} /></div>
        : <p className="quiet">{g.top ? 'This goal is ticked.' : 'Add the first one in The Climb. It shows here by itself.'}</p>}
      {shown.length > 0 && <ul>{shown.map(row)}</ul>}
      {(open.length > NEXT || closed.length > 0) && <div className="goal-foot">
        {open.length > NEXT && <button className="link" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Show fewer' : `Show ${open.length - NEXT} more`}</button>}
        {closed.length > 0 && <button className="link" aria-expanded={done} onClick={() => setDone(!done)}>{done ? 'Hide' : 'Show'} {closed.length} done</button>}
      </div>}
      {done && closed.length > 0 && <ul>{closed.map(row)}</ul>}
      <div className="goal-said" role="status">{said && <><span>{said.text}</span>{said.undo && <button ref={undo} className="link" onClick={() => send({ action: 'undo', undo: said.undo }, 'Undone.')}>Undo</button>}</>}</div>
    </section>
  )
}
