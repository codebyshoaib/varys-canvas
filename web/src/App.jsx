import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { convertToExcalidrawElements, Excalidraw, getSceneVersion, restoreElements } from '@excalidraw/excalidraw'
import { api, q } from './api.js'
import { excalidrawJson, fontsReady, pngBlob, svgString } from './render.js'
import { AskDialog, Dialog, Menu, WhoDialog } from './ui.jsx'
import { resolveBoard, specFor } from './note/boards.js'

const NoteView = React.lazy(() => import('./note/NoteView.jsx'))

const SAVE_AFTER_MS = 1000

// ---------- helpers ----------

const mq = window.matchMedia('(prefers-color-scheme: dark)')
const useTheme = () => {
  const [dark, setDark] = useState(mq.matches)
  useEffect(() => {
    const f = () => setDark(mq.matches)
    mq.addEventListener('change', f)
    return () => mq.removeEventListener('change', f)
  }, [])
  return dark ? 'dark' : 'light'
}

function ago(ms) {
  if (!ms) return ''
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  if (s < 172800) return 'yesterday'
  return `${Math.floor(s / 86400)} days`
}
const stampMs = (s) => (s ? Date.parse(s) || 0 : 0)

function parseHash() {
  const h = location.hash.replace(/^#\/?/, '')
  return h ? h.split('/').map((s) => { try { return decodeURIComponent(s) } catch { return s } }) : []
}
const enc = (s) => encodeURIComponent(s)
const hashFor = (canvas, page) => '#/' + [...canvas.split('/').filter(Boolean).map(enc), ...(page ? [enc(page)] : [])].join('/')

// All canvases, folders and notes in the tree, flattened.
function walk(nodes, out = { folders: [], canvases: [], notes: [] }, depth = 0) {
  for (const n of nodes || []) {
    if (n.type === 'folder') { out.folders.push({ ...n, depth }); walk(n.children, out, depth + 1) }
    else if (n.type === 'note') out.notes.push({ ...n, depth })
    else out.canvases.push({ ...n, depth })
  }
  return out
}

function folderNames(path) {
  return path.split('/').filter(Boolean)
}

const parentOf = (path) => path.split('/').slice(0, -1).join('/')
const topOf = (path) => path.split('/')[0]
const KINDS = { folder: 'folder', canvas: 'canvas', page: 'page', note: 'note' }

// The words found, marked.
function Marked({ text, words }) {
  if (!words.length) return text
  const re = new RegExp('(' + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi')
  return text.split(re).map((s, i) => (i % 2 ? <mark key={i}>{s}</mark> : s))
}

const download = (blob, name) => {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  document.body.appendChild(a)
  a.click()
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 1000)
}
const fileName = (s) => (s || 'page').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'page'

// ---------- the sidebar ----------

function Row({ depth, icon, label, active, open, onToggle, onClick, meta, tag, lock, onMenu, drag, drop, title, muted }) {
  const [over, setOver] = useState(false)
  return (
    <div
      className={'row' + (active ? ' active' : '') + (over ? ' over' : '') + (muted ? ' muted' : '')}
      style={{ paddingLeft: 8 + depth * 14 }}
      draggable={!!drag}
      onDragStart={drag ? (e) => { e.dataTransfer.setData('application/x-vcanvas', JSON.stringify(drag)); e.dataTransfer.effectAllowed = 'move' } : undefined}
      onDragOver={drop ? (e) => { if (e.dataTransfer.types.includes('application/x-vcanvas')) { e.preventDefault(); setOver(true) } } : undefined}
      onDragLeave={drop ? () => setOver(false) : undefined}
      onDrop={drop ? (e) => { e.preventDefault(); setOver(false); try { drop(JSON.parse(e.dataTransfer.getData('application/x-vcanvas'))) } catch {} } : undefined}
      onContextMenu={onMenu ? (e) => { e.preventDefault(); onMenu(e.currentTarget) } : undefined}
      title={title}
    >
      <span className={'caret' + (onToggle ? '' : ' none')} onClick={(e) => { e.stopPropagation(); onToggle && onToggle() }}>{onToggle ? (open ? '▾' : '▸') : ''}</span>
      <button className="row-main" onClick={onClick || onToggle}>
        <span className={'ico ico-' + icon} aria-hidden="true" />
        <span className="label">{label}</span>
        {tag && <span className="tag">{tag}</span>}
        {lock && <span className="lock" title="Varys can’t read this">private</span>}
        {meta && <span className="meta">{meta}</span>}
      </button>
      {onMenu && <button className="dots" aria-label={'More for ' + label} onClick={(e) => { e.stopPropagation(); onMenu(e.currentTarget) }}>⋯</button>}
    </div>
  )
}

// What the search found, asked again a moment after each key.
function useSearch(query, data) {
  const [found, setFound] = useState(null)
  const ql = query.trim()
  useEffect(() => {
    if (!ql) { setFound(null); return }
    let stop = false
    const t = setTimeout(async () => {
      const r = await api('GET', 'search?' + q({ q: ql })).catch(() => null)
      if (!stop && r) setFound(r)
    }, 150)
    return () => { stop = true; clearTimeout(t) }
  }, [ql, data])
  return found
}

function Results({ found, words, onPick }) {
  const groups = [['Notes', found?.notes], ['Text on boards', found?.boards], ['Names', found?.names]]
  const n = groups.reduce((a, [, l]) => a + (l?.length || 0), 0)
  if (!found) return <div className="row empty">Searching…</div>
  return <>
    <div className="found" role="status">{n ? `${n} found` : 'Nothing found'}</div>
    {groups.filter(([, l]) => l?.length).map(([name, list]) => (
      <div className="section" key={name}>
        <div className="section-h">{name}</div>
        {list.map((h) => (
          <button key={h.kind + h.path + (h.page || '')} className="hit" onClick={() => onPick(h)}>
            <span className="hit-title"><span className={'ico ico-' + h.kind} aria-hidden="true" /><span className="label"><Marked text={h.title} words={words} /></span></span>
            {h.snippet && <span className="hit-text"><Marked text={h.snippet} words={words} /></span>}
            {h.place && <span className="hit-place">{h.place}</span>}
          </button>
        ))}
      </div>
    ))}
  </>
}

function Sidebar({ data, current, expanded, toggle, open, openNote, actions, query, setQuery, saveState }) {
  const found = useSearch(query, data)
  const words = query.trim().split(/\s+/).filter(Boolean)

  const pageRows = (c, depth) => c.pages.map((p) => (
    <Row key={c.path + '/' + p.id} depth={depth} icon="page" label={p.title}
      active={current && current.canvas === c.path && current.page === p.id}
      tag={p.by === 'agent' ? 'agent' : null}
      onClick={() => open(c.path, p.id)}
      onMenu={(el) => actions.menu(el, { kind: 'page', path: c.path, page: p.id, title: p.title })}
      drag={{ kind: 'page', path: c.path, page: p.id }} />
  ))

  const nodeRows = (nodes, depth) => (nodes || []).map((n) => {
    if (n.type === 'folder') {
      const isOpen = expanded.has('f:' + n.path)
      return (
        <React.Fragment key={'f:' + n.path}>
          <Row depth={depth} icon="folder" label={n.name} open={isOpen} onToggle={() => toggle('f:' + n.path)}
            lock={n.private}
            onMenu={(el) => actions.menu(el, { kind: 'folder', path: n.path, title: n.name })}
            drag={{ kind: 'folder', path: n.path }}
            drop={(d) => d.kind !== 'page' && actions.move(d, n.path)} />
          {isOpen && nodeRows(n.children, depth + 1)}
          {isOpen && !(n.children || []).length && <div className="row empty" style={{ paddingLeft: 8 + (depth + 1) * 14 + 18 }}>Empty</div>}
        </React.Fragment>
      )
    }
    if (n.type === 'note') {
      return <Row key={'n:' + n.path} depth={depth} icon="note" label={n.title} lock={n.private} active={current?.note === n.path}
        onClick={() => openNote(n.path)}
        onMenu={(el) => actions.menu(el, { kind: 'note', path: n.path, title: n.title })}
        drag={{ kind: 'note', path: n.path }} />
    }
    const isOpen = expanded.has('c:' + n.path)
    return (
      <React.Fragment key={'c:' + n.path}>
        <Row depth={depth} icon="canvas" label={n.title} lock={n.private} open={isOpen} onToggle={() => toggle('c:' + n.path)}
          active={current && current.canvas === n.path && !isOpen}
          onClick={() => { if (!isOpen) toggle('c:' + n.path); if (n.pages[0]) open(n.path, n.pages[0].id) }}
          onMenu={(el) => actions.menu(el, { kind: 'canvas', path: n.path, title: n.title })}
          drag={{ kind: 'canvas', path: n.path }}
          drop={(d) => d.kind === 'page' && actions.move(d, n.path)} />
        {isOpen && pageRows(n, depth + 1)}
        {isOpen && <Row depth={depth + 1} icon="plus" label="New page" muted onClick={() => actions.newPage(n.path)} />}
      </React.Fragment>
    )
  })

  let body
  if (words.length) {
    body = <Results found={found} words={words} onPick={actions.pick} />
  } else {
    body = <>
      {data?.recent?.length > 0 && <div className="section">
        <div className="section-h">Recent</div>
        {data.recent.slice(0, 4).map((r) => (
          <Row key={'r' + (r.note || r.canvas)} depth={0} icon={r.note ? 'note' : 'canvas'} label={r.title} meta={ago(r.at)} title={r.page_title}
            active={false} onClick={() => (r.note ? openNote(r.note) : open(r.canvas, r.page))} />
        ))}
      </div>}
      <div className="section folders">
        <div className="section-h droppable"
          onDragOver={(e) => { if (e.dataTransfer.types.includes('application/x-vcanvas')) e.preventDefault() }}
          onDrop={(e) => { e.preventDefault(); try { const d = JSON.parse(e.dataTransfer.getData('application/x-vcanvas')); if (d.kind !== 'page') actions.move(d, '') } catch {} }}>Folders</div>
        {nodeRows(data?.tree, 0)}
      </div>
    </>
  }

  const last = data?.lastCommit ? ago(data.lastCommit * 1000) : null
  return (
    <aside className={'sidebar' + (words.length ? ' searching' : '')}>
      <div className="side-head">
        <span className="logo">V</span>
        <span className="brand">Varys Canvas</span>
        <button className="btn small" onClick={(e) => actions.newMenu(e.currentTarget)}>+ New</button>
      </div>
      <div className="search"><input type="search" placeholder="Search names and text…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search names and text" /></div>
      <nav className="tree">{body}</nav>
      <div className="side-foot">{saveState} · history: {last ? (last === 'now' ? 'last commit just now' : `last commit ${last} ago`) : 'no commits yet'}</div>
    </aside>
  )
}

// Which board goes in the note: one there is, or a new one.
function BoardDialog({ boards, make, spec, onClose }) {
  const [v, setV] = useState('')
  const [err, setErr] = useState('')
  const inp = useRef(null)
  useEffect(() => { inp.current?.focus() }, [])
  const words = v.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const place = (c) => folderNames(c.path).slice(0, -1).join(' / ')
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
            <span className="ico ico-page" aria-hidden="true" /><span className="label">{c.title} / {p.title}</span><span className="meta">{place(c)}</span>
          </button>
        ))}
        {!hits.length && <p className="hint">No board called that yet.</p>}
      </div>
      {err && <p className="err">{err}</p>}
    </Dialog>
  )
}

// ---------- the app ----------

export default function App() {
  const theme = useTheme()
  const [data, setData] = useState(null)
  const [route, setRoute] = useState(parseHash())
  const [current, setCurrent] = useState(null) // {canvas, page, doc, hash, key, title, canvasTitle, path}
  const [status, setStatus] = useState({ text: 'Loading…', warn: false })
  const [toast, setToast] = useState(null)
  const [conflict, setConflict] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [menu, setMenu] = useState(null)
  const [drawer, setDrawer] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('vcanvas:expanded') || '[]')) } catch { return new Set() }
  })

  const apiRef = useRef(null)
  const cur = useRef(null) // the open page, for callbacks: {canvas, page, title}
  const base = useRef(null) // the hash of the file the scene started from
  const savedVersion = useRef(null)
  const dirty = useRef(false)
  const saving = useRef(false)
  const failed = useRef(null) // why the last save of a board didn't work
  const timer = useRef(null)
  const paused = useRef(false) // while the conflict prompt is open
  const leaveNote = useRef(null) // saves the open note; set by it
  const listeners = useRef(new Set()) // the open note and the boards in it, told of every event
  const dataRef = useRef(null)
  const [plain, setPlain] = useState(() => localStorage.getItem('vcanvas:plain') === '1')

  // For the e2e tests: a read-only look at the editor and the save state.
  useEffect(() => { window.__vcanvas = { api: () => apiRef.current, state: () => ({ dirty: dirty.current, base: base.current, page: cur.current }) } }, [])

  const tell = (ev) => { for (const f of [...listeners.current]) f(ev) }

  // ---- tree ----
  const loadTree = useCallback(async () => {
    try {
      dataRef.current = await api('GET', 'tree')
      setData(dataRef.current)
      tell({ type: 'tree-loaded' })
    } catch (e) { setStatus({ text: 'Can\'t reach the app', warn: true }) }
  }, [])
  useEffect(() => { loadTree() }, [loadTree])
  useEffect(() => { localStorage.setItem('vcanvas:expanded', JSON.stringify([...expanded])) }, [expanded])
  const toggle = (k) => setExpanded((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  const expandTo = (canvasPath) => setExpanded((s) => {
    const n = new Set(s)
    const segs = canvasPath.split('/')
    for (let i = 1; i < segs.length; i++) n.add('f:' + segs.slice(0, i).join('/'))
    n.add('c:' + canvasPath)
    return n
  })
  const reveal = (folder) => setExpanded((s) => {
    const n = new Set(s)
    const segs = folder.split('/').filter(Boolean)
    for (let i = 1; i <= segs.length; i++) n.add('f:' + segs.slice(0, i).join('/'))
    return n
  })

  // ---- routing: #/<folder>/<canvas dir>/<page id>, or #/<folder>/<title>.md for a note ----
  useEffect(() => {
    const f = () => setRoute(parseHash())
    window.addEventListener('hashchange', f)
    return () => window.removeEventListener('hashchange', f)
  }, [])
  const open = useCallback((canvas, page) => {
    setDrawer(false)
    const h = hashFor(canvas, page)
    if (location.hash !== h) location.hash = h
    else setRoute(parseHash())
  }, [])

  const openNote = useCallback((path) => open(path), [open])

  // Which note, or canvas and page, the route names (or the most recent one, or the first one).
  const target = useMemo(() => {
    if (!data) return null
    const { canvases, notes } = walk(data.tree)
    const segs = route
    const n = notes.find((n) => n.path === segs.join('/'))
    if (n) return { note: n.path }
    for (let i = segs.length; i > 0; i--) {
      const c = canvases.find((c) => c.path === segs.slice(0, i).join('/'))
      if (c) {
        const pid = segs[i]
        const p = c.pages.find((p) => p.id === pid) || c.pages[0]
        return { canvas: c.path, page: p ? p.id : null }
      }
    }
    if (segs.length) return { missing: true }
    const r = data.recent?.[0]
    if (r) return r.note ? { note: r.note } : { canvas: r.canvas, page: r.page }
    const c = canvases.find((c) => c.pages.length)
    return c ? { canvas: c.path, page: c.pages[0].id } : { none: true }
  }, [data, route])

  // ---- saving ----
  const sceneVersion = () => (apiRef.current ? getSceneVersion(apiRef.current.getSceneElementsIncludingDeleted()) : 0)
  const sceneDoc = () => {
    const a = apiRef.current
    const st = a.getAppState()
    return { elements: a.getSceneElements(), appState: { viewBackgroundColor: st.viewBackgroundColor, gridSize: st.gridSize }, files: a.getFiles() }
  }

  const save = useCallback(async () => {
    clearTimeout(timer.current)
    const c = cur.current
    if (!c || !apiRef.current || !dirty.current || paused.current) return
    if (saving.current) { timer.current = setTimeout(save, 300); return }
    saving.current = true
    const v = sceneVersion()
    setStatus({ text: 'Saving…', warn: false })
    try {
      const r = await api('PUT', 'page?' + q({ canvas: c.canvas, page: c.page }), { doc: sceneDoc(), base: base.current })
      if (cur.current !== c) return
      failed.current = null
      base.current = r.hash
      savedVersion.current = v
      dirty.current = sceneVersion() !== v
      setStatus(dirty.current ? { text: 'Not saved yet', warn: true } : { text: 'Saved', warn: false })
      if (dirty.current) timer.current = setTimeout(save, SAVE_AFTER_MS)
    } catch (e) {
      failed.current = e
      if (cur.current !== c) return
      const theirs = e.status === 409 && await api('GET', 'page?' + q({ canvas: c.canvas, page: c.page })).catch(() => null)
      if (theirs) {
        showConflict(theirs)
      } else {
        setStatus({ text: 'Saving paused; retrying…', warn: true })
        timer.current = setTimeout(save, 3000)
      }
    } finally {
      saving.current = false
    }
  }, [])

  const onChange = useCallback(() => {
    if (!cur.current || !apiRef.current) return
    const v = sceneVersion()
    if (savedVersion.current === null) { savedVersion.current = v; return }
    if (v === savedVersion.current) return
    if (!dirty.current) { dirty.current = true; setStatus({ text: 'Not saved yet', warn: true }) }
    clearTimeout(timer.current)
    timer.current = setTimeout(save, SAVE_AFTER_MS)
  }, [save])

  // Save before leaving a page or the tab.
  useEffect(() => {
    const f = (e) => { if (dirty.current) { save(); e.preventDefault(); e.returnValue = '' } }
    window.addEventListener('beforeunload', f)
    return () => window.removeEventListener('beforeunload', f)
  }, [save])

  // Before anything else opens: what is on the screen is on disk, or kept beside what is there.
  // False when neither worked: then it has to stay on the screen.
  const leave = async () => {
    if (leaveNote.current) await leaveNote.current()
    const c = cur.current
    if (!c || !apiRef.current) return true
    failed.current = null
    for (let i = 0; i < 20 && dirty.current && !paused.current && !failed.current?.status; i++) {
      await save()
      if (dirty.current) await new Promise((r) => setTimeout(r, 100))
    }
    if (!dirty.current && !paused.current) return true
    if (!paused.current && !failed.current?.status) return false
    // It changed on disk, or it is gone from there: keep this version as a page of its own.
    const title = `${c.title} (mine)`
    const doc = sceneDoc()
    const pm = await api('POST', 'page', { canvas: c.canvas, title, doc }).catch(async (e) => {
      if (!e.status) return null
      const made = await api('POST', 'canvas', { folder: '', title })
      return api('POST', 'page', { canvas: made.path, title, doc })
    }).catch(() => null)
    if (!pm) return false
    setToast(`It changed on disk too. Your version is the page "${pm.title}".`)
    paused.current = false
    dirty.current = false
    setConflict(null)
    return true
  }
  // Back to the board that couldn't be saved.
  const stay = () => {
    setToast('This board isn’t saved: the app can’t reach the laptop. It stays open until it is.')
    const h = hashFor(cur.current.canvas, cur.current.page)
    if (location.hash !== h) { history.replaceState(null, '', h); setRoute(parseHash()) }
  }

  // ---- opening a note ----
  useEffect(() => {
    if (!target?.note || current?.note === target.note) return
    let stop = false
    ;(async () => {
      const left = await leave()
      if (stop) return
      if (!left) { stay(); return }
      cur.current = null
      apiRef.current = null
      dirty.current = false
      setCurrent({ note: target.note })
      setStatus({ text: 'Loading…', warn: false })
      reveal(parentOf(target.note))
      api('POST', 'recent', { note: target.note }).catch(() => {})
    })()
    return () => { stop = true }
  }, [target, current?.note])

  // ---- loading a page ----
  useEffect(() => {
    if (!target || target.note) return
    if (target.page && cur.current && cur.current.canvas === target.canvas && cur.current.page === target.page) return
    let stop = false
    ;(async () => {
      const left = await leave()
      if (stop) return
      if (!left) { stay(); return }
      if (!target.page) {
        cur.current = null
        apiRef.current = null
        dirty.current = false
        setCurrent(target.canvas ? { canvas: target.canvas, page: null, empty: true } : null)
        if (!target.canvas) setStatus({ text: target.missing ? 'That page is gone' : 'No pages yet', warn: !!target.missing })
        return
      }
      const r = await api('GET', 'page?' + q({ canvas: target.canvas, page: target.page })).catch(() => null)
      if (stop || !r) return
      await fontsReady()
      // Once more, for what was written or drawn while the page was fetched.
      const still = await leave()
      if (stop) return
      if (!still) { stay(); return }
      cur.current = { canvas: target.canvas, page: target.page, title: r.page?.title }
      base.current = r.hash
      savedVersion.current = null
      dirty.current = false
      apiRef.current = null
      setConflict(null)
      paused.current = false
      setCurrent({ canvas: target.canvas, page: target.page, doc: r.doc, key: target.canvas + '/' + target.page + '/' + r.hash, title: r.page?.title, canvasTitle: r.canvasTitle, path: r.path })
      setStatus({ text: 'Saved', warn: false })
      expandTo(target.canvas)
      api('POST', 'recent', { canvas: target.canvas, page: target.page }).catch(() => {})
      document.title = `${r.page?.title} · ${r.canvasTitle} — Varys Canvas`
    })()
    return () => { stop = true }
  }, [target, save])

  // ---- someone else changed the page ----
  const putScene = (doc) => {
    const a = apiRef.current
    if (!a) return
    const els = restoreElements(doc.elements || [], null)
    const files = Object.values(doc.files || {})
    if (files.length) a.addFiles(files)
    savedVersion.current = getSceneVersion(els)
    a.updateScene({ elements: els, commitToHistory: false })
    savedVersion.current = sceneVersion()
    dirty.current = false
  }

  const showConflict = (theirs) => {
    paused.current = true
    clearTimeout(timer.current)
    const mine = apiRef.current ? apiRef.current.getSceneElements().length : 0
    const disk = (theirs.doc.elements || []).filter((e) => !e.isDeleted).length
    setConflict({ theirs, mine, disk, by: theirs.page?.by || 'someone' })
  }

  const onPageChanged = useCallback(async (ev) => {
    const c = cur.current
    if (!c || ev.canvas !== c.canvas || ev.page !== c.page || ev.hash === base.current) return
    const theirs = await api('GET', 'page?' + q({ canvas: c.canvas, page: c.page })).catch(() => null)
    if (!theirs || cur.current !== c || theirs.hash === base.current) return
    if (dirty.current || saving.current) { showConflict(theirs); return }
    base.current = theirs.hash
    putScene(theirs.doc)
    setStatus({ text: 'Saved', warn: false })
    setToast(theirs.page?.by === 'agent' ? 'Updated by an agent' : 'Updated on disk')
  }, [])

  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 4000); return () => clearTimeout(t) }, [toast])

  // ---- live events ----
  useEffect(() => {
    let es, treeT
    let before = false
    const connect = () => {
      es = new EventSource('api/events')
      es.onopen = () => { if (before) { tell({ type: 'online' }); loadTree() } before = true }
      es.onmessage = (m) => {
        let ev
        try { ev = JSON.parse(m.data) } catch { return }
        if (ev.type === 'tree' || ev.type === 'status') { clearTimeout(treeT); treeT = setTimeout(loadTree, 150) }
        if (ev.type === 'page-changed') onPageChanged(ev)
        tell(ev)
      }
      es.onerror = () => { es.close(); setTimeout(connect, 3000) }
    }
    connect()
    return () => { es && es.close(); clearTimeout(treeT) }
  }, [loadTree, onPageChanged])

  const resolve = async (choice) => {
    const c = cur.current
    const theirs = conflict.theirs
    setConflict(null)
    paused.current = false
    if (choice === 'theirs') {
      base.current = theirs.hash
      putScene(theirs.doc)
      setStatus({ text: 'Saved', warn: false })
      return
    }
    if (choice === 'both') {
      const pm = await api('POST', 'page', { canvas: c.canvas, title: `${c.title} (theirs)`, doc: theirs.doc })
      setToast(`Their version is now the page "${pm.title}"`)
    }
    base.current = theirs.hash
    dirty.current = true
    await save()
    loadTree()
  }

  // ---- sidebar actions ----
  const flat = useMemo(() => walk(data?.tree), [data])
  const folderPlaces = (exclude) => [{ value: '', label: 'Top level' }, ...flat.folders
    .filter((f) => !exclude || (f.path !== exclude && !f.path.startsWith(exclude + '/')))
    .map((f) => ({ value: f.path, label: '\u00a0\u00a0'.repeat(f.depth) + f.name }))]
  const canvasPlaces = () => flat.canvases.map((c) => ({ value: c.path, label: [...folderNames(c.path).slice(0, -1), c.title].join(' / ') }))
  const after = async (p) => { const r = await p; await loadTree(); return r }
  const here = current?.note ? parentOf(current.note) : current?.canvas ? parentOf(current.canvas) : ''
  const isPrivate = (path) => !!data?.tree.find((n) => n.path === topOf(path))?.private
  const whoReads = (folder) => (folder && !isPrivate(folder) ? null : 'Private: Varys can’t read it.')
  // The open page or note follows when it, or a folder above it, gets a new path.
  const follow = (from, to) => {
    const at = current?.note || current?.canvas
    if (!at || (at !== from && !at.startsWith(from + '/'))) return
    open(to + at.slice(from.length), current.note ? undefined : current.page)
  }
  const settle = async (t) => {
    const at = current?.note || current?.canvas
    if (at && (at === t.path || at.startsWith(t.path + '/')) && !(await leave())) throw new Error('This board isn’t saved yet: the app can’t reach the laptop.')
  }

  const newPage = (canvas) => setDialog({
    title: 'New page', label: 'Page title', initial: 'Page', okLabel: 'Make it',
    onOk: async (title) => { const pm = await after(api('POST', 'page', { canvas, title })); open(canvas, pm.id) },
  })
  const newCanvas = () => setDialog({
    title: 'New canvas', label: 'Canvas title', okLabel: 'Make it', places: folderPlaces(), place: here, hint: whoReads,
    onOk: async (title, folder) => { const r = await after(api('POST', 'canvas', { folder, title })); open(r.path, r.page) },
  })
  const newNote = () => setDialog({
    title: 'New note', label: 'Title', okLabel: 'Make it', places: folderPlaces(), place: here, hint: whoReads,
    onOk: async (title, folder) => { const r = await after(api('POST', 'note', { folder, title })); openNote(r.path) },
  })
  const newFolder = () => setDialog({
    title: 'New folder', label: 'Folder name', okLabel: 'Make it', places: folderPlaces(), place: '',
    hint: (parent) => (parent ? whoReads(parent) : 'New folders start private: Varys can’t read them until you say so in the folder’s ⋯ menu.'),
    onOk: async (name, parent) => { const r = await after(api('POST', 'folder', { parent, name })); setExpanded((s) => new Set([...s, 'f:' + r.path])) },
  })

  const actions = {
    newPage,
    pick: (h) => {
      setQuery('')
      if (h.kind === 'folder') reveal(h.path)
      else if (h.kind === 'note') openNote(h.path)
      else if (h.page) open(h.path, h.page)
      else expandTo(h.path)
    },
    newMenu: (el) => {
      const r = el.getBoundingClientRect()
      setMenu({ x: r.left, y: r.bottom + 4, items: [
        { label: 'New note', onClick: newNote },
        ...(current?.canvas ? [{ label: 'New page', onClick: () => newPage(current.canvas) }] : []),
        { label: 'New canvas', onClick: newCanvas },
        { label: 'New folder', onClick: newFolder },
      ] })
    },
    move: async (d, dest) => {
      try {
        await settle(d)
        const r = await after(api('POST', 'move', { ...d, dest }))
        if (d.kind !== 'page') follow(d.path, r.path)
        if (d.kind === 'page' && current?.canvas === d.path && current?.page === d.page) open(r.path, r.page)
      } catch (e) { setToast(e.message) }
    },
    menu: (el, t, first = []) => {
      const r = el.getBoundingClientRect()
      const what = KINDS[t.kind]
      setMenu({ x: Math.min(r.left, window.innerWidth - 200), y: r.bottom + 2, items: [
        ...first,
        { label: 'Rename', onClick: () => setDialog({ title: `Rename ${what}`, label: t.kind === 'folder' ? 'Name' : 'Title', initial: t.title, okLabel: 'Rename',
          onOk: async (title) => {
            await settle(t)
            const r = await after(api('POST', 'rename', { ...t, title }))
            if (t.kind === 'folder' || t.kind === 'note') follow(t.path, r.path)
            if (t.kind === 'page' && current?.page === t.page && current?.canvas === t.path) setCurrent((c) => ({ ...c, title }))
            if (t.kind === 'canvas' && current?.canvas === t.path) setCurrent((c) => ({ ...c, canvasTitle: title }))
          } }) },
        { label: 'Move to…', onClick: () => setDialog({ title: `Move "${t.title}"`, okLabel: 'Move',
          places: t.kind === 'page' ? canvasPlaces().filter((p) => p.value !== t.path) : folderPlaces(t.kind === 'folder' ? t.path : null),
          onOk: async (_, dest) => actions.move(t, dest) }) },
        { label: 'Duplicate', onClick: async () => {
          try { await settle(t); const r = await after(api('POST', 'duplicate', t)); if (r.kind === 'page') open(r.path, r.page); if (r.kind === 'note') openNote(r.path) } catch (e) { setToast(e.message) }
        } },
        ...(t.kind === 'folder' ? [{ label: 'Who can read this…', onClick: () => setDialog({ who: t.path }) }] : []),
        '-',
        { label: 'Delete', danger: true, onClick: () => setDialog({ title: `Delete "${t.title}"?`, okLabel: 'Delete',
          body: t.kind === 'note' ? 'This note and its pictures go. They stay in the history and can be brought back.' : t.kind === 'page' ? 'This page goes. It stays in the history and can be brought back.' : `This ${what} and everything in it goes. It stays in the history and can be brought back.`,
          onOk: async () => {
            await settle(t)
            await after(api('POST', 'delete', t))
            if (current?.note && (current.note === t.path || current.note.startsWith(t.path + '/'))) location.hash = '#/'
            if (current?.canvas && (current.canvas === t.path || current.canvas.startsWith(t.path + '/')) && (t.kind !== 'page' || current.page === t.page)) {
              cur.current = null
              location.hash = t.kind === 'page' ? hashFor(t.path) : '#/'
            }
          } }) },
      ] })
    },
  }

  // ---- notes ----
  // For the note on the screen, not the one the address names: it must be left before it closes.
  const host = useMemo(() => current?.note && ({
    note: current.note,
    dark: () => mq.matches,
    toast: setToast,
    listen: (f) => { listeners.current.add(f); return () => listeners.current.delete(f) },
    board: (spec) => resolveBoard(dataRef.current?.tree, current.note, spec),
    openBoard: (canvas, page) => open(canvas, page),
    // Asks which board to put in the note, or makes one beside it. Gives its name, or null.
    pickBoard: () => new Promise((resolve) => {
      const tree = dataRef.current?.tree
      const folder = parentOf(current.note)
      const list = walk(tree).canvases.flatMap((c) => c.pages.map((p) => ({ c, p })))
      list.sort((a, b) => (parentOf(b.c.path) === folder) - (parentOf(a.c.path) === folder))
      setDialog({ boards: list, resolve, make: async (title) => {
        const r = await api('POST', 'canvas', { folder, title })
        await loadTree()
        return specFor(dataRef.current.tree, current.note, r.path, r.page)
      }, spec: (c, p) => specFor(tree, current.note, c, p) })
    }),
  }), [current?.note])
  useEffect(() => { tell({ type: 'theme' }) }, [theme])
  const noteTitle = current?.note ? current.note.split('/').pop().replace(/\.md$/, '') : ''
  useEffect(() => { if (current?.note) document.title = `${noteTitle} — Varys Canvas` }, [current?.note])
  const renameNote = async (title) => {
    const from = current.note
    await leave()
    const r = await after(api('POST', 'rename', { kind: 'note', path: from, title }))
    openNote(r.path)
  }
  const noteMenu = (el) => {
    const t = { kind: 'note', path: current.note, title: noteTitle }
    actions.menu(el, t, [
      { label: plain ? 'Rich editing' : 'Edit as plain Markdown', onClick: async () => { await leave(); localStorage.setItem('vcanvas:plain', plain ? '0' : '1'); setPlain(!plain) } },
      { label: 'Download .md', onClick: async () => { await leave(); const r = await api('GET', 'note?' + q({ path: t.path })); download(new Blob([r.text], { type: 'text/markdown' }), noteTitle + '.md') } },
      ...(here ? [{ label: 'Who can read this…', onClick: () => setDialog({ who: here }) }] : []),
      '-',
    ])
  }

  // ---- sticky notes on boards ----
  const sticky = () => {
    const a = apiRef.current
    if (!a) return
    const st = a.getAppState()
    const els = a.getSceneElementsIncludingDeleted()
    const [w, h] = [200, 150]
    let x = Math.round(st.width / 2 / st.zoom.value - st.scrollX - w / 2)
    let y = Math.round(st.height / 2 / st.zoom.value - st.scrollY - h / 2)
    while (els.some((e) => !e.isDeleted && Math.abs(e.x - x) < 8 && Math.abs(e.y - y) < 8)) { x += 24; y += 24 }
    const [el] = convertToExcalidrawElements([{ type: 'rectangle', x, y, width: w, height: h, backgroundColor: '#ffec99', strokeColor: '#1e1e1e', fillStyle: 'solid', strokeWidth: 1 }])
    a.setActiveTool({ type: 'selection' })
    a.updateScene({ elements: [...els, el], appState: { selectedElementIds: { [el.id]: true } }, commitToHistory: true })
    // Enter on a selected shape starts typing in it.
    setTimeout(() => document.querySelector('.excalidraw-container')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })), 60)
  }

  // ---- export ----
  const doExport = async (kind) => {
    const c = cur.current
    if (!c || !apiRef.current) return
    const doc = sceneDoc()
    const name = fileName(current?.title)
    try {
      if (kind === 'png') download(await pngBlob(doc, false), name + '.png')
      if (kind === 'svg') download(new Blob([await svgString(doc, false)], { type: 'image/svg+xml' }), name + '.svg')
      if (kind === 'excalidraw') download(new Blob([excalidrawJson(doc)], { type: 'application/json' }), name + '.excalidraw')
    } catch (e) { setToast('Export failed: ' + e.message) }
  }
  const exportMenu = (el) => {
    const r = el.getBoundingClientRect()
    setMenu({ x: r.right - 210, y: r.bottom + 4, className: 'export-menu', items: [
      { label: 'PNG image', onClick: () => doExport('png') },
      { label: 'SVG image', onClick: () => doExport('svg') },
      { label: '.excalidraw file', onClick: () => doExport('excalidraw') },
      '-',
      { note: 'This page · light background' },
    ] })
  }

  // ---- render ----
  const crumbs = current?.note ? folderNames(here) : current?.canvas ? [...folderNames(current.canvas).slice(0, -1), current.canvasTitle || flat.canvases.find((c) => c.path === current.canvas)?.title].filter(Boolean) : []
  const saveState = status.warn ? status.text : 'All saved'

  return (
    <div className={'shell' + (drawer ? ' drawer-open' : '')}>
      <Sidebar data={data} current={current} expanded={expanded} toggle={toggle} open={open} openNote={openNote} actions={actions}
        query={query} setQuery={setQuery} saveState={saveState} />
      <div className="drawer-scrim" onClick={() => setDrawer(false)} />
      <main className="main">
        <header className="topbar">
          <button className="hamburger" aria-label="Folders" onClick={() => setDrawer(true)}>☰</button>
          <div className="crumbs">
            {crumbs.map((c, i) => <span key={i} className="crumb">{c}<span className="sep"> / </span></span>)}
            <b className="here">{current?.note ? noteTitle : current?.title || (current?.empty ? 'No pages yet' : '')}</b>
          </div>
          <span className={'status' + (status.warn ? ' warn' : '')} data-testid="status">{status.text}</span>
          {current?.note ? <button className="btn small more" aria-label="More for this note" onClick={(e) => noteMenu(e.currentTarget)}>⋯</button> : <>
            <button className="btn small sticky" disabled={!current?.doc} onClick={sticky} aria-label="Sticky note"><span className="ico ico-sticky" aria-hidden="true" /><span className="words">Sticky note</span></button>
            <button className="btn small export" disabled={!current?.doc} onClick={(e) => exportMenu(e.currentTarget)}>Export ▾</button>
          </>}
        </header>
        <div className="stage">
          {current?.note ? (
            <Suspense fallback={<div className="placeholder">Loading…</div>}>
              {host && <NoteView key={current.note + (plain ? '?plain' : '')} path={current.note} title={noteTitle} plain={plain} dark={theme === 'dark'} host={host}
                leaveRef={leaveNote} setStatus={setStatus} onRename={renameNote} />}
            </Suspense>
          ) : current?.doc ? (
            <Excalidraw
              key={current.key}
              theme={theme}
              excalidrawAPI={(a) => {
                apiRef.current = a
                // Fit the board in view, as the artifact did, but never zoom in past 100%.
                setTimeout(() => {
                  a.scrollToContent(undefined, { fitToContent: true, animate: false })
                  if (a.getAppState().zoom.value > 1) { a.updateScene({ appState: { zoom: { value: 1 } } }); a.scrollToContent(undefined, { animate: false }) }
                }, 120)
              }}
              initialData={{ elements: current.doc.elements || [], appState: { viewBackgroundColor: current.doc.appState?.viewBackgroundColor || '#ffffff', gridSize: current.doc.appState?.gridSize ?? null }, files: current.doc.files || {}, scrollToContent: true }}
              onChange={onChange}
              UIOptions={{ canvasActions: { export: false, saveAsImage: false, saveToActiveFile: false, toggleTheme: false } }}
            />
          ) : (
            <div className="placeholder">
              {current?.empty ? <button className="btn" onClick={() => newPage(current.canvas)}>+ New page</button> : data && !data.tree.length ? 'No canvases yet. Use + New.' : status.text}
            </div>
          )}
        </div>
      </main>

      {menu && <Menu items={menu.items} className={menu.className} style={{ left: Math.max(8, menu.x), top: menu.y }} onClose={() => setMenu(null)} />}
      {dialog?.who !== undefined && <WhoDialog folder={dialog.who} top={topOf(dialog.who)} isPrivate={isPrivate(dialog.who)}
        onSet={async (priv) => { await leave(); await after(api('POST', 'private', { path: topOf(dialog.who), private: priv })) }} onClose={() => setDialog(null)} />}
      {dialog?.boards && <BoardDialog {...dialog} onClose={(v) => { setDialog(null); dialog.resolve(v ?? null) }} />}
      {dialog && dialog.who === undefined && !dialog.boards && (dialog.body ? (
        <Dialog title={dialog.title} onClose={() => setDialog(null)} actions={<>
          <button className="btn" onClick={() => setDialog(null)}>Cancel</button>
          <button className="btn danger" onClick={async () => { try { await dialog.onOk(); setDialog(null) } catch (e) { setToast(e.message); setDialog(null) } }}>{dialog.okLabel}</button>
        </>}><p>{dialog.body}</p></Dialog>
      ) : <AskDialog {...dialog} onClose={() => setDialog(null)} />)}
      {conflict && (
        <Dialog title="This page changed on disk" actions={<>
          <button className="btn" onClick={() => resolve('both')}>Keep both (theirs as a new page)</button>
          <button className="btn" onClick={() => resolve('theirs')}>Take theirs</button>
          <button className="btn primary" onClick={() => resolve('mine')}>Keep mine</button>
        </>}>
          <p>{conflict.by === 'agent' ? 'An agent' : 'Someone'} rewrote <b>{current?.title}</b> while you had edits that weren't saved yet.</p>
          <p className="facts">On disk: {conflict.disk} elements · Yours: {conflict.mine} elements</p>
        </Dialog>
      )}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  )
}
