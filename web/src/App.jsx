import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Excalidraw, getSceneVersion, restoreElements } from '@excalidraw/excalidraw'
import { api, q } from './api.js'
import { excalidrawJson, fontsReady, pngBlob, svgString } from './render.js'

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

// All canvases and folders in the tree, flattened.
function walk(nodes, out = { folders: [], canvases: [] }, depth = 0) {
  for (const n of nodes || []) {
    if (n.type === 'folder') { out.folders.push({ ...n, depth }); walk(n.children, out, depth + 1) }
    else out.canvases.push({ ...n, depth })
  }
  return out
}

function folderNames(path) {
  return path.split('/').filter(Boolean)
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

// ---------- small pieces ----------

function Menu({ items, onClose, style, className }) {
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
        <button key={i} role="menuitem" className={'menu-item' + (it.danger ? ' danger' : '')} onClick={() => { onClose(); it.onClick() }}>{it.label}</button>)}
    </div>
  )
}

function Dialog({ title, children, actions, onClose }) {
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
function AskDialog({ title, label, initial = '', places, place: place0, okLabel = 'OK', onOk, onClose }) {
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
      {err && <p className="err">{err}</p>}
    </Dialog>
  )
}

// ---------- the sidebar ----------

function Row({ depth, icon, label, active, open, onToggle, onClick, meta, tag, onMenu, drag, drop, title, muted }) {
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
        {meta && <span className="meta">{meta}</span>}
      </button>
      {onMenu && <button className="dots" aria-label={'More for ' + label} onClick={(e) => { e.stopPropagation(); onMenu(e.currentTarget) }}>⋯</button>}
    </div>
  )
}

function Sidebar({ data, current, expanded, toggle, open, actions, query, setQuery, saveState }) {
  const flat = useMemo(() => walk(data?.tree), [data])
  const ql = query.trim().toLowerCase()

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
            onMenu={(el) => actions.menu(el, { kind: 'folder', path: n.path, title: n.name })}
            drag={{ kind: 'folder', path: n.path }}
            drop={(d) => (d.kind === 'folder' || d.kind === 'canvas') && actions.move(d, n.path)} />
          {isOpen && nodeRows(n.children, depth + 1)}
          {isOpen && !(n.children || []).length && <div className="row empty" style={{ paddingLeft: 8 + (depth + 1) * 14 + 18 }}>Empty</div>}
        </React.Fragment>
      )
    }
    const isOpen = expanded.has('c:' + n.path)
    return (
      <React.Fragment key={'c:' + n.path}>
        <Row depth={depth} icon="canvas" label={n.title} open={isOpen} onToggle={() => toggle('c:' + n.path)}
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
  if (ql) {
    const hits = []
    for (const f of flat.folders) if (f.name.toLowerCase().includes(ql)) hits.push(
      <Row key={'sf' + f.path} depth={0} icon="folder" label={f.name} meta={folderNames(f.path).slice(0, -1).join(' / ')}
        onClick={() => { setQuery(''); actions.reveal(f.path) }} />)
    for (const c of flat.canvases) {
      const cHit = c.title.toLowerCase().includes(ql)
      if (cHit) hits.push(<Row key={'sc' + c.path} depth={0} icon="canvas" label={c.title} meta={folderNames(c.path).slice(0, -1).join(' / ')}
        onClick={() => { setQuery(''); c.pages[0] && open(c.path, c.pages[0].id) }} />)
      for (const p of c.pages) if (p.title.toLowerCase().includes(ql)) hits.push(
        <Row key={'sp' + c.path + p.id} depth={0} icon="page" label={p.title} meta={c.title}
          onClick={() => { setQuery(''); open(c.path, p.id) }} />)
    }
    body = <div className="section"><div className="section-h">Results</div>{hits.length ? hits : <div className="row empty">Nothing called that</div>}</div>
  } else {
    body = <>
      {data?.recent?.length > 0 && <div className="section">
        <div className="section-h">Recent</div>
        {data.recent.slice(0, 4).map((r) => (
          <Row key={'r' + r.canvas} depth={0} icon="canvas" label={r.title} meta={ago(r.at)} title={r.page_title}
            active={false} onClick={() => open(r.canvas, r.page)} />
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
    <aside className="sidebar">
      <div className="side-head">
        <span className="logo">V</span>
        <span className="brand">Varys Canvas</span>
        <button className="btn small" onClick={(e) => actions.newMenu(e.currentTarget)}>+ New</button>
      </div>
      <div className="search"><input type="search" placeholder="⌕ Search by name…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search by name" /></div>
      <nav className="tree">{body}</nav>
      <div className="side-foot">{saveState} · history: {last ? (last === 'now' ? 'last commit just now' : `last commit ${last} ago`) : 'no commits yet'}</div>
    </aside>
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
  const timer = useRef(null)
  const paused = useRef(false) // while the conflict prompt is open

  // For the e2e tests: a read-only look at the editor and the save state.
  useEffect(() => { window.__vcanvas = { api: () => apiRef.current, state: () => ({ dirty: dirty.current, base: base.current, page: cur.current }) } }, [])

  // ---- tree ----
  const loadTree = useCallback(async () => {
    try { setData(await api('GET', 'tree')) } catch (e) { setStatus({ text: 'Can\'t reach the app', warn: true }) }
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

  // ---- routing: #/<folder>/<canvas dir>/<page id> ----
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

  // Which canvas and page the route names (or the most recent one, or the first one).
  const target = useMemo(() => {
    if (!data) return null
    const { canvases } = walk(data.tree)
    const segs = route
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
    if (r) return { canvas: r.canvas, page: r.page }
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
      base.current = r.hash
      savedVersion.current = v
      dirty.current = sceneVersion() !== v
      setStatus(dirty.current ? { text: 'Not saved yet', warn: true } : { text: 'Saved', warn: false })
      if (dirty.current) timer.current = setTimeout(save, SAVE_AFTER_MS)
    } catch (e) {
      if (e.status === 409) {
        const theirs = await api('GET', 'page?' + q({ canvas: c.canvas, page: c.page }))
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

  // ---- loading a page ----
  useEffect(() => {
    if (!target || !target.canvas || !target.page) {
      if (target && (target.none || target.missing)) { cur.current = null; setCurrent(null); setStatus({ text: target.missing ? 'That page is gone' : 'No pages yet', warn: !!target.missing }) }
      if (target && target.canvas && !target.page) {
        cur.current = null
        setCurrent({ canvas: target.canvas, page: null, empty: true })
      }
      return
    }
    if (cur.current && cur.current.canvas === target.canvas && cur.current.page === target.page) return
    let stop = false
    ;(async () => {
      if (dirty.current) await save()
      const r = await api('GET', 'page?' + q({ canvas: target.canvas, page: target.page })).catch(() => null)
      if (stop || !r) return
      await fontsReady()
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
    const connect = () => {
      es = new EventSource('api/events')
      es.onmessage = (m) => {
        let ev
        try { ev = JSON.parse(m.data) } catch { return }
        if (ev.type === 'tree' || ev.type === 'status') { clearTimeout(treeT); treeT = setTimeout(loadTree, 150) }
        if (ev.type === 'page-changed') onPageChanged(ev)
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

  const newPage = (canvas) => setDialog({
    title: 'New page', label: 'Page title', initial: 'Page', okLabel: 'Make it',
    onOk: async (title) => { const pm = await after(api('POST', 'page', { canvas, title })); open(canvas, pm.id) },
  })
  const newCanvas = () => setDialog({
    title: 'New canvas', label: 'Canvas title', okLabel: 'Make it', places: folderPlaces(),
    place: current?.canvas ? folderNames(current.canvas).slice(0, -1).join('/') : '',
    onOk: async (title, folder) => { const r = await after(api('POST', 'canvas', { folder, title })); open(r.path, r.page) },
  })
  const newFolder = () => setDialog({
    title: 'New folder', label: 'Folder name', okLabel: 'Make it', places: folderPlaces(),
    onOk: async (name, parent) => { const r = await after(api('POST', 'folder', { parent, name })); setExpanded((s) => new Set([...s, 'f:' + r.path])) },
  })

  const actions = {
    newPage,
    reveal: (path) => setExpanded((s) => { const n = new Set(s); const segs = path.split('/'); for (let i = 1; i <= segs.length; i++) n.add('f:' + segs.slice(0, i).join('/')); return n }),
    newMenu: (el) => {
      const r = el.getBoundingClientRect()
      setMenu({ x: r.left, y: r.bottom + 4, items: [
        ...(current?.canvas ? [{ label: 'New page', onClick: () => newPage(current.canvas) }] : []),
        { label: 'New canvas', onClick: newCanvas },
        { label: 'New folder', onClick: newFolder },
      ] })
    },
    move: async (d, dest) => {
      try {
        const r = await after(api('POST', 'move', { ...d, dest }))
        if (d.kind === 'canvas' && current?.canvas === d.path) open(r.path, current.page)
        if (d.kind === 'folder' && current?.canvas?.startsWith(d.path + '/')) open(r.path + current.canvas.slice(d.path.length), current.page)
        if (d.kind === 'page' && current?.canvas === d.path && current?.page === d.page) open(r.path, r.page)
      } catch (e) { setToast(e.message) }
    },
    menu: (el, t) => {
      const r = el.getBoundingClientRect()
      const what = t.kind === 'folder' ? 'folder' : t.kind
      setMenu({ x: Math.min(r.left, window.innerWidth - 200), y: r.bottom + 2, items: [
        { label: 'Rename', onClick: () => setDialog({ title: `Rename ${what}`, label: t.kind === 'folder' ? 'Name' : 'Title', initial: t.title, okLabel: 'Rename',
          onOk: async (title) => {
            const r = await after(api('POST', 'rename', { ...t, title }))
            if (t.kind === 'folder' && current?.canvas?.startsWith(t.path + '/')) open(r.path + current.canvas.slice(t.path.length), current.page)
            if (t.kind === 'page' && current?.page === t.page && current?.canvas === t.path) setCurrent((c) => ({ ...c, title }))
            if (t.kind === 'canvas' && current?.canvas === t.path) setCurrent((c) => ({ ...c, canvasTitle: title }))
          } }) },
        { label: 'Move to…', onClick: () => setDialog({ title: `Move "${t.title}"`, okLabel: 'Move',
          places: t.kind === 'page' ? canvasPlaces().filter((p) => p.value !== t.path) : folderPlaces(t.kind === 'folder' ? t.path : null),
          onOk: async (_, dest) => actions.move(t, dest) }) },
        { label: 'Duplicate', onClick: async () => {
          try { const r = await after(api('POST', 'duplicate', t)); if (r.kind === 'page') open(r.path, r.page) } catch (e) { setToast(e.message) }
        } },
        '-',
        { label: 'Delete', danger: true, onClick: () => setDialog({ title: `Delete "${t.title}"?`, okLabel: 'Delete',
          body: t.kind === 'page' ? 'This page goes. It stays in the history and can be brought back.' : `This ${what} and everything in it goes. It stays in the history and can be brought back.`,
          onOk: async () => {
            await after(api('POST', 'delete', t))
            if (current?.canvas && (current.canvas === t.path || current.canvas.startsWith(t.path + '/')) && (t.kind !== 'page' || current.page === t.page)) {
              cur.current = null
              location.hash = t.kind === 'page' ? hashFor(t.path) : '#/'
            }
          } }) },
      ] })
    },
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
  const crumbs = current?.canvas ? [...folderNames(current.canvas).slice(0, -1), current.canvasTitle || flat.canvases.find((c) => c.path === current.canvas)?.title].filter(Boolean) : []
  const saveState = status.warn ? status.text : 'All saved'

  return (
    <div className={'shell' + (drawer ? ' drawer-open' : '')}>
      <Sidebar data={data} current={current} expanded={expanded} toggle={toggle} open={open} actions={actions}
        query={query} setQuery={setQuery} saveState={saveState} />
      <div className="drawer-scrim" onClick={() => setDrawer(false)} />
      <main className="main">
        <header className="topbar">
          <button className="hamburger" aria-label="Folders" onClick={() => setDrawer(true)}>☰</button>
          <div className="crumbs">
            {crumbs.map((c, i) => <span key={i} className="crumb">{c}<span className="sep"> / </span></span>)}
            <b className="here">{current?.title || (current?.empty ? 'No pages yet' : '')}</b>
          </div>
          <span className={'status' + (status.warn ? ' warn' : '')} data-testid="status">{status.text}</span>
          <button className="btn small export" disabled={!current?.doc} onClick={(e) => exportMenu(e.currentTarget)}>Export ▾</button>
        </header>
        <div className="stage">
          {current?.doc ? (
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
      {dialog && (dialog.body ? (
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
