import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, q } from './api.js'
import { BoardFrame } from './board/BoardFrame.jsx'
import BoardPane from './board/BoardPane.jsx'
import { BoardDialog } from './BoardDialog.jsx'
import { Icon } from './icons.jsx'
import { hashFor, HOME, parseHash, saveTabs, savedTabs, useNav } from './nav.js'
import { canvasesIn, resolveBoard, specFor } from './note/boards.js'
import { Folder, Home } from './Pages.jsx'
import { excalidrawJson, pngBlob, svgString } from './render.js'
import { Search } from './Search.jsx'
import { Sidebar } from './Sidebar.jsx'
import { findBoard, noteName, parentOf, segsOf, topOf, walk } from './tree.js'
import { AskDialog, Dialog, Menu, WhoDialog } from './ui.jsx'

const NoteView = React.lazy(() => import('./note/NoteView.jsx'))

// ---------- helpers ----------

const mq = window.matchMedia('(prefers-color-scheme: dark)')
const small = window.matchMedia('(max-width: 760px)') // a phone: one thing on the screen at a time
const touch = window.matchMedia('(pointer: coarse)')
const useMatch = (m) => {
  const [on, setOn] = useState(m.matches)
  useEffect(() => {
    const f = () => setOn(m.matches)
    m.addEventListener('change', f)
    return () => m.removeEventListener('change', f)
  }, [])
  return on
}

const KINDS = { folder: 'folder', canvas: 'board', page: 'page', note: 'note' }
const download = (blob, name) => {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  document.body.appendChild(a)
  a.click()
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 1000)
}
const fileName = (s) => (s || 'page').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'page'

// Which note, board or folder an address names.
function locate(flat, route) {
  if (route.home) return { key: 'home', home: true }
  const path = route.segs.join('/')
  if (flat.notes.some((n) => n.path === path)) return { key: 'n:' + path, note: path }
  for (let i = route.segs.length; i > 0; i--) {
    const c = flat.canvases.find((c) => c.path === route.segs.slice(0, i).join('/'))
    if (!c) continue
    const p = c.pages.find((p) => p.id === route.segs[i]) || c.pages[0]
    return { key: `b:${c.path}/${p?.id || ''}`, canvas: c.path, page: p?.id || null }
  }
  if (flat.folders.some((f) => f.path === path)) return { key: 'f:' + path, folder: path }
  return { key: 'missing', missing: true }
}

// A tab is { path, page?, from? }: a note, or a board and the note it was opened from.
const tabKey = (t) => (t.page ? `b:${t.path}/${t.page}` : 'n:' + t.path)
const tabHash = (t) => hashFor(t.path, t.page, { from: t.from })

// ---------- the app ----------

export default function App() {
  const theme = useMatch(mq) ? 'dark' : 'light'
  const phone = useMatch(small)
  const nav = useNav()
  const { route, go } = nav
  const [data, setData] = useState(null)
  const [current, setCurrent] = useState(null) // what is on the screen: as `locate` gives it
  const [status, setStatus] = useState({ text: 'Loading…', warn: false })
  const [toast, setToast] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [menu, setMenu] = useState(null)
  const [finding, setFinding] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [side, setSide] = useState(() => localStorage.getItem('vcanvas:side') !== '0')
  const [expanded, setExpanded] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('vcanvas:expanded') || '[]')) } catch { return new Set() }
  })
  const [tabs, setTabs] = useState(() => savedTabs().tabs)
  const [plain, setPlain] = useState(() => localStorage.getItem('vcanvas:plain') === '1')

  const pane = useRef(null) // the open board, wherever it is; set by it
  const leaveNote = useRef(null) // saves the open note; set by it
  const listeners = useRef(new Set()) // the open note and boards, told of every event
  const dataRef = useRef(null)
  const flat = useMemo(() => walk(data?.tree), [data])

  // For the e2e tests: a read-only look at the editor and the save state.
  useEffect(() => { window.__vcanvas = { api: () => pane.current?.api(), state: () => pane.current?.state() } }, [])

  const tell = (ev) => { for (const f of [...listeners.current]) f(ev) }
  const listen = useCallback((f) => { listeners.current.add(f); return () => listeners.current.delete(f) }, [])
  const paneHost = useMemo(() => ({ status: setStatus, toast: setToast, listen }), [])

  // ---- the tree ----
  const loadTree = useCallback(async () => {
    try {
      dataRef.current = await api('GET', 'tree')
      setData(dataRef.current)
      tell({ type: 'tree-loaded' })
    } catch { setStatus({ text: 'Can’t reach the app', warn: true }) }
  }, [])
  useEffect(() => { loadTree() }, [loadTree])
  useEffect(() => { localStorage.setItem('vcanvas:expanded', JSON.stringify([...expanded])) }, [expanded])
  useEffect(() => { localStorage.setItem('vcanvas:side', side ? '1' : '0') }, [side])
  const toggle = (k) => setExpanded((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n })
  const reveal = (folder, canvas) => setExpanded((s) => {
    const n = new Set(s)
    const segs = segsOf(folder)
    for (let i = 1; i <= segs.length; i++) n.add('f:' + segs.slice(0, i).join('/'))
    if (canvas) n.add('c:' + canvas)
    return n
  })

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
        tell(ev)
      }
      es.onerror = () => { es.close(); setTimeout(connect, 3000) }
    }
    connect()
    return () => { es && es.close(); clearTimeout(treeT) }
  }, [loadTree])
  useEffect(() => { tell({ type: 'theme' }) }, [theme])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 4000); return () => clearTimeout(t) }, [toast])

  // ---- going somewhere ----
  const open = useCallback((path, page, more) => { setDrawer(false); go(hashFor(path, page, more)) }, [go])
  const target = useMemo(() => (data && (route.home || route.segs.length) ? locate(flat, route) : null), [data, flat, route])

  // An address that names nothing: what was open last, or the latest, or the first there is.
  useEffect(() => {
    if (!data || route.home || route.goal || route.segs.length) return
    const last = savedTabs()
    const t = last.tabs.find((t) => tabKey(t) === last.active)
    if (t && !locate(flat, parseHash(tabHash(t))).missing) { go(tabHash(t), { replace: true }); return }
    const r = data.recent?.[0]
    const c = flat.canvases.find((c) => c.pages.length)
    go(r ? hashFor(r.note || r.canvas, r.note ? null : r.page) : c ? hashFor(c.path, c.pages[0].id) : HOME, { replace: true })
  }, [data, route])

  // A goal's address, from Varys: its note's own address takes its place.
  const [goalError, setGoalError] = useState('')
  const openGoal = useCallback(async (goal) => {
    setGoalError('')
    try {
      const r = await api('POST', 'goal/note', { goal })
      await loadTree()
      if (parseHash().goal === goal) go(hashFor(r.path), { replace: true })
    } catch (e) { setGoalError(e.status ? e.message : 'Can’t reach the laptop') }
  }, [loadTree, go])
  useEffect(() => { if (route.goal) openGoal(route.goal); else setGoalError('') }, [route.goal])

  // Before anything else opens: what is on the screen is on disk, or kept beside what is there.
  // False when neither worked: then it has to stay on the screen.
  const leave = async () => {
    if (pane.current && !(await pane.current.leave())) return false
    if (leaveNote.current) await leaveNote.current()
    // Once more, for what was drawn while the note was saved.
    return !pane.current?.state().dirty || pane.current.leave()
  }
  const NOT_SAVED = 'This board isn’t saved: the app can’t reach the laptop. It stays open until it is.'

  useEffect(() => {
    if (!target || target.key === current?.key) return
    let stop = false
    ;(async () => {
      const left = await leave()
      if (stop) return
      if (!left) {
        setToast(NOT_SAVED)
        go(current.note ? hashFor(current.note) : hashFor(current.canvas, current.page), { replace: true })
        return
      }
      drawing(null)
      setReadyFor(null)
      setCurrent(target)
      setStatus({ text: target.missing ? 'That page is gone' : target.note || target.page ? 'Loading…' : '', warn: !!target.missing })
      if (target.note) {
        reveal(parentOf(target.note))
        api('POST', 'recent', { note: target.note }).catch(() => {})
      } else if (target.page) {
        reveal(parentOf(target.canvas), target.canvas)
        api('POST', 'recent', { canvas: target.canvas, page: target.page }).catch(() => {})
      }
    })()
    return () => { stop = true }
  }, [target?.key, current?.key])

  // ---- names for what is on the screen ----
  const board = current?.canvas ? findBoard(flat, current.canvas, current.page) : null
  const lastName = useRef('')
  if (board) lastName.current = board.name
  const hereName = current?.note ? noteName(current.note) : current?.canvas ? board?.name || lastName.current : current?.folder ? current.folder.split('/').pop() : ''
  const here = current?.note ? parentOf(current.note) : current?.canvas ? parentOf(current.canvas) : current?.folder || ''
  useEffect(() => { document.title = hereName ? `${hereName} — Varys Canvas` : 'Varys Canvas' }, [hereName])

  // ---- tabs ----
  const from = current?.canvas && route.from && flat.notes.some((n) => n.path === route.from) ? route.from : null
  useEffect(() => {
    if (!current?.note && !current?.page) return
    const t = current.note ? { path: current.note } : { path: current.canvas, page: current.page, ...(from ? { from } : {}) }
    setTabs((all) => {
      const i = all.findIndex((x) => tabKey(x) === tabKey(t))
      return i < 0 ? [...all, t] : all.map((x, n) => (n === i ? t : x))
    })
  }, [current?.key, from])
  // One that is gone from the disk goes from the strip too.
  useEffect(() => {
    if (!data) return
    const there = (t) => (t.page ? !!findBoard(flat, t.path, t.page) : flat.notes.some((n) => n.path === t.path))
    setTabs((all) => (all.every(there) ? all : all.filter((t) => there(t) || tabKey(t) === current?.key)))
  }, [data])
  useEffect(() => { if (current) saveTabs(tabs, current.key) }, [tabs, current?.key])
  const closeTab = (t) => {
    const i = tabs.findIndex((x) => tabKey(x) === tabKey(t))
    const next = tabs[i + 1] || tabs[i - 1]
    setTabs(tabs.filter((_, n) => n !== i))
    if (tabKey(t) === current?.key) go(next ? tabHash(next) : HOME)
  }

  // ---- drawing on a board in the note ----
  // One board at a time. The editor lies over the board's place in the text; full size is the same
  // editor in a larger frame, and an address of its own, so Back closes it.
  const [draw, setDraw] = useState(null) // { view, canvas, page, name, full, id }
  const drawRef = useRef(null)
  const layer = useRef(null) // where the note has room for the editor
  const [closing, setClosing] = useState(false)
  const embeds = useRef(new Set()) // the boards in the open note
  const wanted = useRef(null) // the one whose button was pressed, when a board is there twice
  const [readyFor, setReadyFor] = useState(null)
  const drawing = (d) => { drawRef.current = d; setDraw(d) }

  const endDraw = async (focus) => {
    const d = drawRef.current
    if (!d) return true
    setClosing(true)
    try {
      do {
        if (pane.current && !(await pane.current.leave())) { setToast(NOT_SAVED); return false }
        await d.view.redraw()
      } while (pane.current?.state().dirty)
      if (drawRef.current !== d) return true
      drawing(null)
      d.view.editing(false)
      setStatus((s) => (s.warn ? s : { text: 'Saved', warn: false }))
      if (focus && !touch.matches) d.view.after()
      return true
    } finally { setClosing(false) }
  }
  const beginDraw = async (view, full) => {
    const d = drawRef.current
    if (d?.view !== view) {
      if (!(await endDraw())) return
      const at = view.at()
      if (!at) return
      view.editing(true, full)
      drawing({ view, full, canvas: at.canvas, page: at.page, name: at.name, id: (d?.id || 0) + 1 + Date.now() })
    } else if (d.full !== full) {
      view.editing(true, full)
      drawing({ ...d, full })
    }
  }
  const askDraw = (view, full) => {
    if (!full && !small.matches) { beginDraw(view, false); return }
    wanted.current = view
    go(hashFor(noteRef.current, null, { board: view.spec() }))
  }
  const closeFull = () => (nav.within() ? nav.back() : go(hashFor(current.note), { replace: true }))

  useEffect(() => {
    if (!current?.note || target?.key !== current.key) return
    const d = drawRef.current
    if (route.board) {
      const fits = (v) => v && embeds.current.has(v) && v.spec() === route.board && v.at()
      const v = [d?.view, wanted.current, ...embeds.current].find(fits)
      if (v) beginDraw(v, true)
      else if (readyFor === current.note) go(hashFor(current.note), { replace: true })
    } else if (d?.full) {
      endDraw(true).then((ok) => { if (!ok) go(hashFor(current.note, null, { board: d.view.spec() }), { replace: true }) })
    }
  }, [route, target?.key, current?.key, readyFor])

  // Esc, or a click outside the board, goes back to writing.
  useEffect(() => {
    if (!draw) return
    const key = (e) => {
      if (e.key !== 'Escape' || document.querySelector('.menu, .scrim') || pane.current?.busy()) return
      e.preventDefault()
      e.stopPropagation()
      draw.full ? closeFull() : endDraw(true)
    }
    const down = (e) => {
      if (draw.full || draw.view.dom.contains(e.target) || e.target.closest?.('.board-frame, .excalidraw, .excalidraw-modal-container, .menu, .scrim, .toast')) return
      // The board may get smaller as it closes: not under a pointer that is still down.
      window.addEventListener('pointerup', () => endDraw(), { once: true, capture: true })
    }
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointerdown', down, true)
    return () => { window.removeEventListener('keydown', key, true); window.removeEventListener('pointerdown', down, true) }
  }, [draw])

  // ---- what a note asks of the app ----
  // For the note on the screen, not the one the address names: it must be left before it closes.
  const noteRef = useRef(null)
  noteRef.current = current?.note
  const at = (el) => { const r = el.getBoundingClientRect(); return { x: Math.min(r.left, window.innerWidth - 230), y: r.bottom + 4 } }
  const host = useMemo(() => current?.note && ({
    note: current.note,
    dark: () => mq.matches,
    toast: setToast,
    listen,
    ready: () => setReadyFor(current.note),
    board: (spec) => resolveBoard(dataRef.current?.tree, current.note, spec),
    addEmbed: (view) => {
      embeds.current.add(view)
      return () => {
        embeds.current.delete(view)
        // Its block went from the text while it was drawn on: what is on it is saved first.
        if (drawRef.current?.view === view) Promise.resolve(pane.current?.leave()).then(() => { if (drawRef.current?.view === view) drawing(null) })
      }
    },
    draw: askDraw,
    drawNew: (spec) => { const v = [...embeds.current].reverse().find((v) => v.spec() === spec); if (v) askDraw(v, false) },
    embedMenu: (el, view) => {
      const b = view.at()
      setMenu({ ...at(el), items: [
        ...(b ? [
          { label: 'Draw here', onClick: () => askDraw(view, false) },
          { label: 'Full size', onClick: () => askDraw(view, true) },
          { label: 'Open in its own tab', onClick: () => open(b.canvas, b.page, { from: noteRef.current }) },
          '-',
        ] : []),
        { label: 'Take out of this note', onClick: () => view.remove() },
        ...(b ? [{ note: 'The board itself stays in the sidebar.' }] : []),
      ] })
    },
    // Makes an empty board beside the note, named after it. Gives what to write in the note.
    newBoard: async () => {
      const folder = parentOf(current.note)
      const used = new Set(canvasesIn(dataRef.current?.tree).filter((c) => c.folder === folder).map((c) => c.title.toLowerCase()))
      const name = `${noteName(current.note).replace(/[/[\]|]/g, ' ').trim()} board`
      let title = name
      for (let n = 2; used.has(title.toLowerCase()); n++) title = `${name} ${n}`
      const r = await api('POST', 'canvas', { folder, title })
      await loadTree()
      return specFor(dataRef.current.tree, current.note, r.path, r.page)
    },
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

  // ---- making, renaming, moving, deleting ----
  const folderPlaces = (exclude) => [{ value: '', label: 'Top level' }, ...flat.folders
    .filter((f) => !exclude || (f.path !== exclude && !f.path.startsWith(exclude + '/')))
    .map((f) => ({ value: f.path, label: '\u00a0\u00a0'.repeat(f.depth) + f.name }))]
  const canvasPlaces = () => flat.canvases.map((c) => ({ value: c.path, label: [...segsOf(c.path).slice(0, -1), c.title].join(' / ') }))
  const after = async (p) => { const r = await p; await loadTree(); return r }
  const isPrivate = (path) => !!data?.tree.find((n) => n.path === topOf(path))?.private
  const whoReads = (folder) => (folder && !isPrivate(folder) ? null : 'Private: Varys can’t read it.')
  const inside = (path, top) => path === top || path?.startsWith(top + '/')
  // Tabs and the open page follow when one, or a folder above it, gets a new path.
  const follow = (was, now) => {
    const moved = (p) => (inside(p, was) ? now + p.slice(was.length) : p)
    setTabs((all) => all.map((t) => ({ ...t, path: moved(t.path), ...(t.from ? { from: moved(t.from) } : {}) })))
    const open = current?.note || current?.canvas || current?.folder
    if (inside(open, was) || inside(route.from, was)) go(hashFor(moved(open), current.page, { from: route.from && moved(route.from) }), { replace: true })
  }
  const settle = async (t) => {
    const open = current?.note || current?.canvas
    const drawn = drawRef.current?.canvas
    if ((inside(open, t.path) || inside(drawn, t.path)) && !(await leave())) throw new Error('This board isn’t saved yet: the app can’t reach the laptop.')
  }

  const actions = {
    home: () => { setDrawer(false); go(HOME) },
    newPage: (canvas) => setDialog({
      title: 'New page', label: 'Page title', initial: 'Page', okLabel: 'Make it',
      onOk: async (title) => { const pm = await after(api('POST', 'page', { canvas, title })); open(canvas, pm.id) },
    }),
    newBoard: (folder = here) => setDialog({
      title: 'New board', label: 'Title', okLabel: 'Make it', places: folderPlaces(), place: folder, hint: whoReads,
      onOk: async (title, folder) => { const r = await after(api('POST', 'canvas', { folder, title })); open(r.path, r.page) },
    }),
    newNote: (folder = here) => setDialog({
      title: 'New note', label: 'Title', okLabel: 'Make it', places: folderPlaces(), place: folder, hint: whoReads,
      onOk: async (title, folder) => { const r = await after(api('POST', 'note', { folder, title })); open(r.path) },
    }),
    newFolder: (parent = '') => setDialog({
      title: 'New folder', label: 'Folder name', okLabel: 'Make it', places: folderPlaces(), place: parent,
      hint: (parent) => (parent ? whoReads(parent) : 'New folders start private: Varys can’t read them until you say so in the folder’s ⋯ menu.'),
      onOk: async (name, parent) => { const r = await after(api('POST', 'folder', { parent, name })); reveal(r.path) },
    }),
    newMenu: (el, folder) => setMenu({ ...at(el), items: [
      { label: 'New note', onClick: () => actions.newNote(folder) },
      { label: 'New board', onClick: () => actions.newBoard(folder) },
      ...(folder === undefined && board?.many ? [{ label: 'New page', onClick: () => actions.newPage(current.canvas) }] : []),
      { label: 'New folder', onClick: () => actions.newFolder(folder) },
    ] }),
    pick: (h) => {
      setFinding(false)
      if (h.kind === 'folder') { reveal(h.path); open(h.path) } else open(h.path, h.page)
    },
    move: async (d, dest) => {
      try {
        await settle(d)
        const r = await after(api('POST', 'move', { ...d, dest }))
        if (d.kind !== 'page') follow(d.path, r.path)
        else {
          setTabs((all) => all.map((t) => (t.path === d.path && t.page === d.page ? { ...t, path: r.path, page: r.page } : t)))
          if (current?.canvas === d.path && current.page === d.page) go(hashFor(r.path, r.page), { replace: true })
        }
      } catch (e) { setToast(e.message) }
    },
    menu: (el, t, first = []) => {
      const what = KINDS[t.kind]
      const c = t.kind === 'canvas' && flat.canvases.find((c) => c.path === t.path)
      setMenu({ ...at(el), items: [
        ...first,
        { label: 'Rename', onClick: () => setDialog({ title: `Rename ${what}`, label: t.kind === 'folder' ? 'Name' : 'Title', initial: t.title, okLabel: 'Rename',
          onOk: async (title) => {
            await settle(t)
            const r = await after(api('POST', 'rename', { ...t, title }))
            if (t.kind === 'folder' || t.kind === 'note') follow(t.path, r.path)
          } }) },
        ...(c ? [{ label: 'Add a page', onClick: () => actions.newPage(t.path) }] : []),
        { label: 'Move to…', onClick: () => setDialog({ title: `Move “${t.title}”`, okLabel: 'Move',
          places: t.kind === 'page' ? canvasPlaces().filter((p) => p.value !== t.path) : folderPlaces(t.kind === 'folder' ? t.path : null),
          onOk: async (_, dest) => actions.move(t, dest) }) },
        { label: 'Duplicate', onClick: async () => {
          try {
            await settle(t)
            const r = await after(api('POST', 'duplicate', t))
            if (r.kind === 'page') open(r.path, r.page)
            if (r.kind === 'note') open(r.path)
          } catch (e) { setToast(e.message) }
        } },
        ...(t.kind === 'folder' ? [{ label: 'Who can read this…', onClick: () => setDialog({ who: t.path }) }] : []),
        '-',
        { label: 'Delete', danger: true, onClick: () => setDialog({ title: `Delete “${t.title}”?`, okLabel: 'Delete',
          body: t.kind === 'note' ? 'This note and its pictures go. They stay in the history and can be brought back.' : t.kind === 'page' || (c && c.pages.length < 2) ? `This ${what} goes. It stays in the history and can be brought back.` : `This ${what} and everything in it goes. It stays in the history and can be brought back.`,
          onOk: async () => {
            await settle(t)
            const goes = (x) => (t.kind === 'page' ? x.path === t.path && x.page === t.page : inside(x.path, t.path))
            const shown = current?.key !== 'home' && current && goes({ path: current.note || current.canvas || current.folder, page: current.page })
            const left = tabs.filter((x) => !goes(x))
            await api('POST', 'delete', t)
            setTabs(left)
            if (shown) go(left.length ? tabHash(left.at(-1)) : HOME, { replace: true })
            await loadTree()
          } }) },
      ] })
    },
  }

  const renameNote = async (title) => {
    const was = current.note
    await leave()
    const r = await after(api('POST', 'rename', { kind: 'note', path: was, title }))
    follow(was, r.path)
  }

  // ---- the ⋯ menu of what is open ----
  const exportAs = async (kind, name) => {
    if (!pane.current?.api()) return
    const doc = pane.current.scene()
    try {
      if (kind === 'png') download(await pngBlob(doc, false), fileName(name) + '.png')
      if (kind === 'svg') download(new Blob([await svgString(doc, false)], { type: 'image/svg+xml' }), fileName(name) + '.svg')
      if (kind === 'excalidraw') download(new Blob([excalidrawJson(doc)], { type: 'application/json' }), fileName(name) + '.excalidraw')
    } catch (e) { setToast('Export failed: ' + e.message) }
  }
  const exports = (name) => [
    { label: 'Save as PNG image', onClick: () => exportAs('png', name) },
    { label: 'Save as SVG image', onClick: () => exportAs('svg', name) },
    { label: 'Save as .excalidraw file', onClick: () => exportAs('excalidraw', name) },
  ]
  const who = here ? [{ label: 'Who can read this…', onClick: () => setDialog({ who: here }) }] : []
  const more = (el) => {
    if (draw?.full) {
      setMenu({ ...at(el), items: [...exports(draw.name), '-', { label: 'Open in its own tab', onClick: () => open(draw.canvas, draw.page, { from: current.note }) }] })
    } else if (current?.note) {
      actions.menu(el, { kind: 'note', path: current.note, title: hereName }, [
        { label: plain ? 'Rich editing' : 'Edit as plain Markdown', onClick: async () => { if (!(await endDraw())) return; await leave(); localStorage.setItem('vcanvas:plain', plain ? '0' : '1'); setPlain(!plain) } },
        { label: 'Save as .md file', onClick: async () => { await leave(); const r = await api('GET', 'note?' + q({ path: current.note })); download(new Blob([r.text], { type: 'text/markdown' }), hereName + '.md') } },
        ...who, '-',
      ])
    } else if (board) {
      actions.menu(el, board.many ? { kind: 'page', path: current.canvas, page: current.page, title: board.p.title } : { kind: 'canvas', path: current.canvas, title: board.c.title }, [...exports(hereName), ...who, '-'])
    } else if (current?.folder) actions.menu(el, { kind: 'folder', path: current.folder, title: hereName })
  }

  // ---- the path, and the way back ----
  const steps = (folder) => segsOf(folder).map((name, i, all) => ({ name, go: () => open(all.slice(0, i + 1).join('/')) }))
  // To the note a board was opened from: one step back when that is where it is, so it is found as it was left.
  const toNote = () => (draw?.full ? closeFull() : nav.within() ? nav.back() : open(from))
  let crumbs = steps(here)
  let last = hereName
  let origin = null
  if (draw?.full) { origin = hereName; crumbs.push({ name: hereName, go: toNote }); last = draw.name }
  else if (from) { origin = noteName(from); crumbs = [...steps(parentOf(from)), { name: origin, go: toNote }] }
  else if (current?.folder) crumbs = steps(parentOf(current.folder))
  else if (board?.many) crumbs.push({ name: board.c.title, go: () => open(current.canvas, board.c.pages[0].id) })

  const canBack = nav.i > 0
  const back = () => {
    if (canBack) nav.back()
    else if (origin) toNote()
    else setDrawer(true) // on a phone: the list everything was opened from
  }

  useEffect(() => {
    const f = (e) => {
      if (e.key.toLowerCase() !== 'k' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.target.closest?.('.excalidraw')) return
      e.preventDefault()
      setFinding(true)
    }
    window.addEventListener('keydown', f, true)
    return () => window.removeEventListener('keydown', f, true)
  }, [])

  // ---- render ----
  const place = current?.folder ? flat.folders.find((f) => f.path === current.folder) : null
  const passing = current?.home ? { icon: 'plus', name: 'New tab' } : current?.folder ? { icon: 'folder', name: hereName } : null
  const drawable = !!draw?.full || !!current?.page
  const label = (t) => (t.page ? findBoard(flat, t.path, t.page)?.name : noteName(t.path)) || '…'
  const tool = (icon, name, onClick, more = {}) => <button className="tool" aria-label={name} title={name} onClick={onClick} {...more}><Icon name={icon} /></button>

  return (
    <div className={'shell' + (drawer ? ' drawer-open' : '') + (side ? '' : ' no-side') + (draw?.full ? ' board-full' : '')}>
      <Sidebar data={data} current={current} expanded={expanded} toggle={toggle} open={open} actions={actions}
        saveState={status.warn ? status.text : 'All saved'} onHide={() => (phone ? setDrawer(false) : setSide(false))} />
      <div className="drawer-scrim" onClick={() => setDrawer(false)} />
      <main className="main">
        {!phone && <div className="tabs">
          {!side && tool('sidebar', 'Show the sidebar', () => setSide(true))}
          <div className="tab-list" role="tablist" aria-label="Open notes and boards">
            {tabs.map((t) => {
              const on = tabKey(t) === current?.key
              return (
                <div key={tabKey(t)} className={'tab' + (on ? ' on' : '')} title={label(t)} ref={on ? (el) => el?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) : undefined}
                  onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(t) } }}>
                  <button role="tab" aria-selected={on} className="tab-main" onClick={() => go(tabHash(t))}><Icon name={t.page ? 'board' : 'note'} size={16} /><span className="label">{label(t)}</span></button>
                  <button className="tab-x" aria-label={'Close ' + label(t)} title="Close" onClick={() => closeTab(t)}><Icon name="close" size={14} /></button>
                </div>
              )
            })}
            {passing && <div className="tab on"><button role="tab" aria-selected="true" className="tab-main"><Icon name={passing.icon} size={16} /><span className="label">{passing.name}</span></button></div>}
          </div>
          {!current?.home && tool('plus', 'New tab', () => go(HOME))}
        </div>}
        <header className="topbar">
          {phone ? <>{tool('sidebar', 'Folders', () => setDrawer(true))}{tool('back', 'Back', back)}</> : <>
            {tool('back', 'Back', back, { disabled: !canBack && !origin, title: 'Back (Alt+←)' })}
            {tool('forward', 'Forward', nav.forward, { disabled: nav.i >= nav.max, title: 'Forward (Alt+→)' })}
          </>}
          {origin && <button className="origin" onClick={toNote} aria-label={`Back to ${origin}`}>{!phone && <span aria-hidden="true">←</span>}<span className="label">{origin}</span></button>}
          <nav className="crumbs" aria-label="Path">
            {crumbs.map((c, i) => <React.Fragment key={i}><button className="crumb" onClick={c.go}>{c.name}</button><span className="sep"> › </span></React.Fragment>)}
            <b className="here">{last}</b>
          </nav>
          <span className={'status' + (status.warn ? ' warn' : '')} data-testid="status">{status.text}</span>
          {drawable && tool('sticky', 'Sticky note', () => pane.current?.sticky())}
          {!draw?.full && tool('plus', 'New', (e) => actions.newMenu(e.currentTarget))}
          {!(phone && draw?.full) && tool('search', 'Search', () => setFinding(true))}
          {(current?.note || current?.page || current?.folder) && tool('dots', draw?.full || current.page ? 'More for this board' : current.note ? 'More for this note' : 'More for this folder', (e) => more(e.currentTarget))}
          {draw?.full && <button className="btn primary small done-full" onClick={toNote}>Done</button>}
        </header>
        <div className="stage">
          {current?.note ? (
            <Suspense fallback={<div className="placeholder">Loading…</div>}>
              {host && <NoteView key={current.note + (plain ? '?plain' : '')} path={current.note} title={hereName} plain={plain} dark={theme === 'dark'} host={host}
                leaveRef={leaveNote} layerRef={layer} setStatus={setStatus} onRename={renameNote} />}
            </Suspense>
          ) : current?.page ? (
            <BoardPane key={current.key} canvas={current.canvas} page={current.page} title={hereName} theme={theme} host={paneHost} paneRef={pane} />
          ) : current?.home ? <Home data={data} open={open} actions={actions} />
            : place ? <Folder node={place} go={open} open={open} actions={actions} />
            : <div className="placeholder">{current?.canvas ? <button className="btn" onClick={() => actions.newPage(current.canvas)}>Add a page</button> : status.text}</div>}
        </div>
      </main>
      {draw && createPortal(
        <BoardFrame key={draw.id} view={draw.view} layer={layer.current} full={draw.full} closing={closing} onFull={() => askDraw(draw.view, true)} onDone={() => endDraw(true)}
          canvas={draw.canvas} page={draw.page} title={draw.name} theme={theme} host={paneHost} paneRef={pane} />, layer.current)}

      {menu && <Menu items={menu.items} style={{ left: Math.max(8, menu.x), top: menu.y }} onClose={() => setMenu(null)} />}
      {finding && <Search onPick={actions.pick} onClose={() => setFinding(false)} />}
      {dialog?.who !== undefined && <WhoDialog folder={dialog.who} top={topOf(dialog.who)} isPrivate={isPrivate(dialog.who)}
        onSet={async (priv) => { await leave(); await after(api('POST', 'private', { path: topOf(dialog.who), private: priv })) }} onClose={() => setDialog(null)} />}
      {dialog?.boards && <BoardDialog {...dialog} onClose={(v) => { setDialog(null); dialog.resolve(v ?? null) }} />}
      {dialog && dialog.who === undefined && !dialog.boards && (dialog.body ? (
        <Dialog title={dialog.title} onClose={() => setDialog(null)} actions={<>
          <button className="btn" onClick={() => setDialog(null)}>Cancel</button>
          <button className="btn danger" onClick={async () => { try { await dialog.onOk(); setDialog(null) } catch (e) { setToast(e.message); setDialog(null) } }}>{dialog.okLabel}</button>
        </>}><p>{dialog.body}</p></Dialog>
      ) : <AskDialog {...dialog} onClose={() => setDialog(null)} />)}
      {goalError && <Dialog title="This goal’s note didn’t open" onClose={() => go(HOME, { replace: true })} actions={<>
        <button className="btn" onClick={() => go(HOME, { replace: true })}>Close</button>
        <button className="btn primary" onClick={() => openGoal(route.goal)}>Try again</button>
      </>}><p>{goalError}.</p></Dialog>}
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  )
}
