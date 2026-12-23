// Menus and dialogs, shared by boards and notes.
import React, { useEffect, useRef, useState } from 'react'

export function Menu({ items, onClose, style, className }) {
  const ref = useRef(null)
  useEffect(() => {
    const f = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose() }
    const k = (e) => { if (e.key === 'Escape') onClose() }
    setTimeout(() => document.addEventListener('pointerdown', f), 0)
    document.addEventListener('keydown', k)
    return () => { document.removeEventListener('pointerdown', f); document.removeEventListener('keydown', k) }
  }, [onClose])
  return (
    <div className={'menu ' + (className || '')} ref={ref} style={style} role="menu">
      {items.map((it, i) => it === '-' ? <div key={i} className="menu-sep" /> :
        it.note ? <div key={i} className="menu-note">{it.note}</div> :
        <button key={i} role="menuitem" className={'menu-item' + (it.danger ? ' danger' : '')} style={it.depth ? { paddingLeft: 10 + it.depth * 14 } : undefined}
          onClick={() => { onClose(); it.onClick() }}>{it.label}</button>)}
    </div>
  )
}

const ICONS = '📌 📝 📚 📖 🎓 💼 🏠 🗺️ 🧭 🎯 ✅ ⭐ 💡 🔥 🌱 🌙 ☀️ ⏰ 📅 💰 📊 🧩 🛠️ ⚙️ 💻 📱 🎨 🎵 📷 ✈️ 🚗 🏃 🧠 ❤️ 🤝 👨‍👩‍👧 🕌 🍽️ ☕ 🌍'.split(' ')

/** A small picture for the top of a note: one of these, or any other emoji typed in. */
export function IconPicker({ has, style, onPick, onClose }) {
  const ref = useRef(null)
  const [v, setV] = useState('')
  useEffect(() => {
    const f = (e) => { if (!ref.current?.contains(e.target)) onClose() }
    const k = (e) => { if (e.key === 'Escape') onClose() }
    const t = setTimeout(() => document.addEventListener('pointerdown', f), 0)
    document.addEventListener('keydown', k)
    return () => { clearTimeout(t); document.removeEventListener('pointerdown', f); document.removeEventListener('keydown', k) }
  }, [onClose])
  const own = () => { const t = v.trim(); if (/[^\x00-\x7f]/.test(t)) onPick([...t].slice(0, 7).join('')) }
  return (
    <div className="menu icon-menu" ref={ref} style={{ left: Math.min(style.left, window.innerWidth - 308), top: style.top }} role="dialog" aria-label="Icon for this note">
      <div className="icon-grid">{ICONS.map((i) => <button key={i} onClick={() => onPick(i)}>{i}</button>)}</div>
      <div className="icon-own">
        <input value={v} onChange={(e) => setV(e.target.value)} placeholder="Or type an emoji" aria-label="Or type an emoji" onKeyDown={(e) => { if (e.key === 'Enter') own() }} />
        <button className="btn small" onClick={own}>Use</button>
        {has && <button className="btn small" onClick={() => onPick(null)}>Remove</button>}
      </div>
    </div>
  )
}

export function Dialog({ title, children, actions, onClose }) {
  useEffect(() => {
    const k = (e) => { if (e.key === 'Escape' && onClose) onClose() }
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [onClose])
  return (
    <div className="scrim" onPointerDown={(e) => { if (e.target === e.currentTarget && onClose) onClose() }}>
      <div className="dialog" role="dialog" aria-label={title}>
        <h2>{title}</h2>
        {children}
        <div className="dialog-actions">{actions}</div>
      </div>
    </div>
  )
}

// A dialog with a name field and, optionally, a place to put it.
export function AskDialog({ title, label, initial = '', places, place: place0, okLabel = 'OK', hint, onOk, onClose }) {
  const [v, setV] = useState(initial)
  const [place, setPlace] = useState(place0 ?? (places && places[0] ? places[0].value : ''))
  const [err, setErr] = useState('')
  const inp = useRef(null)
  useEffect(() => { inp.current?.focus(); inp.current?.select() }, [])
  const ok = async () => {
    if (label && !v.trim()) return
    try { await onOk(v.trim(), place); onClose() } catch (e) { setErr(e.message) }
  }
  return (
    <Dialog title={title} onClose={onClose} actions={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={ok}>{okLabel}</button>
    </>}>
      {label && <label className="field"><span>{label}</span>
        <input ref={inp} value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') ok() }} /></label>}
      {places && <label className="field"><span>{label ? 'In' : 'To'}</span>
        <select value={place} onChange={(e) => setPlace(e.target.value)}>
          {places.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
        </select></label>}
      {hint && <p className="hint">{typeof hint === 'function' ? hint(place) : hint}</p>}
      {err && <p className="err">{err}</p>}
    </Dialog>
  )
}

const WEB = 'Whatever Varys reads here is sent to Anthropic to get an answer. Turning it off later doesn’t take that back.'

// The folder switch. It moves the folder between the open and the private place, whole.
export function WhoDialog({ folder, top, isPrivate, onSet, onClose }) {
  const [on, setOn] = useState(!isPrivate)
  const [err, setErr] = useState('')
  const changed = on === isPrivate
  const label = on ? (changed ? 'Let Varys read it' : 'Keep it open') : changed ? 'Make it private' : 'Keep private'
  const ok = async () => {
    try { if (changed) await onSet(!on); onClose() } catch (e) { setErr(e.message) }
  }
  return (
    <Dialog title={`Who can read “${top}”?`} onClose={onClose} actions={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={ok}>{label}</button>
    </>}>
      {folder !== top && <p className="hint">“{folder.split('/').pop()}” is inside “{top}”, so it follows this switch.</p>}
      <div className="switch-row">
        <div>
          <b id="who-l">Varys can read this folder</b>
          <p>{on ? 'On. Varys can list and read what is in it.' : 'Off. Varys won’t list it, search it or mention it.'}</p>
        </div>
        <button className="switch" role="switch" aria-checked={on} aria-labelledby="who-l" onClick={() => setOn(!on)}><i /></button>
      </div>
      <div className="switch-row"><div>
        <b>{on ? 'While it’s on' : 'If you turn it on'}</b>
        <p>{WEB}</p>
      </div></div>
      {changed && !on && <p className="hint">Older versions stay in the open folders’ history on this laptop.</p>}
      <p className="hint">These files are not encrypted. Off keeps Varys out by rule; it does not lock the files against other programs on this laptop.</p>
      {err && <p className="err">{err}</p>}
    </Dialog>
  )
}
