import React, { useEffect, useRef, useState } from 'react'
import { Icon } from './icons.jsx'
import { segsOf } from './tree.js'
import { Dialog } from './ui.jsx'

// Which board goes in the note: one there is, or a new one.
export function BoardDialog({ boards, make, spec, onClose }) {
  const [v, setV] = useState('')
  const [err, setErr] = useState('')
  const inp = useRef(null)
  useEffect(() => { inp.current?.focus() }, [])
  const words = v.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const place = (c) => segsOf(c.path).slice(0, -1).join(' / ')
  const hits = boards.filter(({ c, p }) => { const s = `${c.title} ${p.title} ${place(c)}`.toLowerCase(); return words.every((w) => s.includes(w)) })
  const fresh = async () => { if (!v.trim()) return; try { onClose(await make(v.trim())) } catch (e) { setErr(e.message) } }
  return (
    <Dialog title="Put a board in this note" onClose={() => onClose(null)} actions={<>
      <button className="btn" onClick={() => onClose(null)}>Cancel</button>
      <button className="btn primary" disabled={!v.trim()} onClick={fresh}>Make a new board</button>
    </>}>
      <label className="field"><span>Find a board, or name a new one</span>
        <input ref={inp} value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { if (hits.length === 1) onClose(spec(hits[0].c.path, hits[0].p.id)); else if (!hits.length) fresh() } }} /></label>
      <div className="pick">
        {hits.slice(0, 40).map(({ c, p }) => (
          <button key={c.path + '/' + p.id} onClick={() => onClose(spec(c.path, p.id))}>
            <Icon name="board" /><span className="label">{c.pages.length > 1 ? `${c.title} / ${p.title}` : c.title}</span><span className="meta">{place(c)}</span>
          </button>
        ))}
        {!hits.length && <p className="hint">No board called that yet.</p>}
      </div>
      {err && <p className="err">{err}</p>}
    </Dialog>
  )
}
