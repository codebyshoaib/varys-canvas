// Search over names, note text and the text on boards, in a box over the page.
import React, { useEffect, useRef, useState } from 'react'
import { api, q } from './api.js'
import { Icon } from './icons.jsx'

const ICON = { folder: 'folder', canvas: 'board', page: 'board', note: 'note' }

// The words found, marked.
function Marked({ text, words }) {
  if (!words.length) return text
  const re = new RegExp('(' + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi')
  return text.split(re).map((s, i) => (i % 2 ? <mark key={i}>{s}</mark> : s))
}

export function Search({ onPick, onClose }) {
  const [text, setText] = useState('')
  const [found, setFound] = useState(null)
  const [at, setAt] = useState(0)
  const inp = useRef(null)
  const list = useRef(null)
  const words = text.trim().split(/\s+/).filter(Boolean)
  useEffect(() => {
    inp.current?.focus()
    const f = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() } }
    window.addEventListener('keydown', f, true)
    return () => window.removeEventListener('keydown', f, true)
  }, [])
  // Asked again a moment after each key.
  useEffect(() => {
    if (!text.trim()) { setFound(null); return }
    let stop = false
    const t = setTimeout(async () => {
      const r = await api('GET', 'search?' + q({ q: text.trim() })).catch(() => null)
      if (!stop && r) { setFound(r); setAt(0) }
    }, 150)
    return () => { stop = true; clearTimeout(t) }
  }, [text])
  const groups = [['Notes', found?.notes], ['Text on boards', found?.boards], ['Names', found?.names]].filter(([, l]) => l?.length)
  const all = groups.flatMap(([, l]) => l)
  useEffect(() => { list.current?.querySelector('.hit.at')?.scrollIntoView({ block: 'nearest' }) }, [at])
  const key = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(i + 1, all.length - 1)) }
    if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)) }
    if (e.key === 'Enter' && all[at]) onPick(all[at])
  }
  let n = -1
  return (
    <div className="scrim top" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="finder" role="dialog" aria-label="Search" onKeyDown={key}>
        <div className="finder-in"><Icon name="search" />
          <input ref={inp} type="search" placeholder="Search names and text" aria-label="Search names and text" value={text} onChange={(e) => setText(e.target.value)} />
          <button className="tool" aria-label="Close search" onClick={onClose}><Icon name="close" /></button>
        </div>
        {words.length > 0 && <div className="finder-list" ref={list}>
          <div className="found" role="status">{!found ? 'Searching…' : all.length ? `${all.length} found` : 'Nothing found'}</div>
          {groups.map(([name, hits]) => (
            <div className="section" key={name}>
              <div className="section-h">{name}</div>
              {hits.map((h) => { n++; return (
                <button key={h.kind + h.path + (h.page || '')} className={'hit' + (n === at ? ' at' : '')} onClick={() => onPick(h)}>
                  <Icon name={ICON[h.kind]} />
                  <span className="hit-words">
                    <span className="hit-title"><Marked text={h.title} words={words} /></span>
                    {h.snippet && <span className="hit-text"><Marked text={h.snippet} words={words} /></span>}
                    {h.place && <span className="hit-place">{h.place}</span>}
                  </span>
                </button>
              ) })}
            </div>
          ))}
        </div>}
      </div>
    </div>
  )
}
