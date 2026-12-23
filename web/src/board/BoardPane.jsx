// One board, open for drawing: loading, autosave with the version it started from, changes from
// elsewhere, and leaving. The same pane is used for a board in its own tab, for one drawn on in the
// middle of a note, and for that one at full size. There is never more than one in a window.
import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { convertToExcalidrawElements, Excalidraw, getCommonBounds, getSceneVersion, restoreElements } from '@excalidraw/excalidraw'
import { api, CLIENT, q } from '../api.js'
import { fontsReady } from '../render.js'
import { Dialog } from '../ui.jsx'
import { BOARD_PAD } from './fit.js'

const SAVE_AFTER_MS = 1000
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// What is on the board, without the counters that change when nothing on it does.
const print = (doc) => JSON.stringify([
  doc.elements.map(({ version, versionNonce, updated, ...e }) => e),
  doc.appState.viewBackgroundColor, doc.appState.gridSize ?? null, Object.keys(doc.files || {}).sort(),
])

export default function BoardPane({ canvas, page, title, theme, host, paneRef, full, onReady }) {
  const [open, setOpen] = useState(null) // the document it started with
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(null)
  const box = useRef(null)
  const apiRef = useRef(null)
  const base = useRef(null) // the hash of the file the scene started from
  const seen = useRef(null) // the scene's mark when it was last the same as the file
  const same = useRef(null) // what was on it then
  const touched = useRef(false) // Excalidraw sets things right after loading; only a person's change is one
  const dirty = useRef(false)
  const saving = useRef(false)
  const failed = useRef(null)
  const paused = useRef(false) // while the question about a clash is open
  const timer = useRef(null)
  const gone = useRef(false)
  const url = 'page?' + q({ canvas, page })
  const say = (text, warn = false) => { if (!gone.current) host.status({ text, warn }) }

  const scene = () => {
    const a = apiRef.current
    const st = a.getAppState()
    return { elements: a.getSceneElements(), appState: { viewBackgroundColor: st.viewBackgroundColor, gridSize: st.gridSize }, files: a.getFiles() }
  }
  const mark = () => {
    const a = apiRef.current
    const st = a.getAppState()
    return [getSceneVersion(a.getSceneElementsIncludingDeleted()), st.viewBackgroundColor, st.gridSize].join(' ')
  }
  const settled = () => { seen.current = mark(); same.current = print(scene()); dirty.current = false }
  const touch = () => { if (!touched.current && apiRef.current) { touched.current = true; settled() } }

  const save = async () => {
    clearTimeout(timer.current)
    if (!apiRef.current || !dirty.current || paused.current) return
    if (saving.current) { timer.current = setTimeout(save, 300); return }
    const doc = scene()
    const at = mark()
    const now = print(doc)
    // Drawn and undone again, or only looked at: the file stays as it is.
    if (now === same.current) { seen.current = at; dirty.current = false; say('Saved'); return }
    saving.current = true
    say('Saving…')
    try {
      const r = await api('PUT', url, { doc, base: base.current, client: CLIENT })
      failed.current = null
      base.current = r.hash
      same.current = now
      seen.current = at
      dirty.current = mark() !== at
      say(dirty.current ? 'Not saved yet' : 'Saved', dirty.current)
      if (dirty.current) timer.current = setTimeout(save, SAVE_AFTER_MS)
    } catch (e) {
      failed.current = e
      const theirs = e.status === 409 && await api('GET', url).catch(() => null)
      if (theirs) clash(theirs)
      else {
        say('Not saved: can’t reach the laptop. Trying again…', true)
        if (!gone.current) timer.current = setTimeout(save, 3000)
      }
    } finally { saving.current = false }
  }

  const onChange = () => {
    if (!apiRef.current || !touched.current) return
    if (mark() === seen.current) return
    if (!dirty.current) { dirty.current = true; say('Not saved yet', true) }
    clearTimeout(timer.current)
    timer.current = setTimeout(save, SAVE_AFTER_MS)
  }

  const put = (doc) => {
    const a = apiRef.current
    const files = Object.values(doc.files || {})
    if (files.length) a.addFiles(files)
    a.updateScene({ elements: restoreElements(doc.elements || [], null), appState: { viewBackgroundColor: doc.appState?.viewBackgroundColor || '#ffffff' }, commitToHistory: false })
    settled()
  }

  const clash = (theirs) => {
    paused.current = true
    clearTimeout(timer.current)
    setConflict({ theirs, mine: apiRef.current.getSceneElements().length, disk: (theirs.doc.elements || []).filter((e) => !e.isDeleted).length, by: theirs.page?.by })
  }

  // The file has another version than the one here: take it, or ask if there is unsaved work.
  const look = async (from) => {
    while (saving.current) await wait(50)
    if (!apiRef.current || paused.current) return
    const theirs = await api('GET', url).catch(() => null)
    while (saving.current) await wait(50)
    if (!theirs || gone.current || paused.current || theirs.hash === base.current) return
    if (dirty.current) { clash(theirs); return }
    base.current = theirs.hash
    put(theirs.doc)
    say('Saved')
    host.toast(from || (theirs.page?.by === 'agent' ? 'Updated by an agent' : 'Updated on disk'))
  }

  const resolve = async (choice) => {
    const { theirs } = conflict
    setConflict(null)
    paused.current = false
    if (choice === 'theirs') {
      base.current = theirs.hash
      put(theirs.doc)
      say('Saved')
      return
    }
    if (choice === 'both') {
      const pm = await api('POST', 'page', { canvas, title: `${title} (theirs)`, doc: theirs.doc })
      host.toast(`Their version is now the page “${pm.title}”`)
    }
    base.current = theirs.hash
    same.current = null
    dirty.current = true
    await save()
  }

  // Before it closes: what is on it is on disk, or kept beside what is there. False when neither
  // worked: then it has to stay on the screen.
  const leaving = useRef(null)
  const leaveNow = async () => {
    if (!apiRef.current) return true
    failed.current = null
    for (let i = 0; i < 20 && (dirty.current || saving.current) && !paused.current && !failed.current?.status; i++) {
      await save()
      if (dirty.current || saving.current) await wait(100)
    }
    if (!dirty.current && !paused.current) return true
    if (!paused.current && !failed.current?.status) return false
    // It changed on disk, or it is gone from there: keep this version as a page of its own.
    const mine = `${title} (mine)`
    const doc = scene()
    const pm = await api('POST', 'page', { canvas, title: mine, doc }).catch(async (e) => {
      if (!e.status) return null
      const made = await api('POST', 'canvas', { folder: '', title: mine })
      return api('POST', 'page', { canvas: made.path, title: mine, doc })
    }).catch(() => null)
    if (!pm) return false
    host.toast(`It changed on disk too. Your version is the page “${pm.title}”.`)
    paused.current = false
    dirty.current = false
    setConflict(null)
    return true
  }
  const leave = () => (leaving.current ||= leaveNow().finally(() => { leaving.current = null }))

  // The whole board in view, as in its picture: never larger than life.
  const fit = () => {
    const a = apiRef.current
    const el = box.current
    if (!a || !el) return
    const els = a.getSceneElements()
    if (!els.length) return
    const [x1, y1, x2, y2] = getCommonBounds(els)
    const [w, h] = [el.clientWidth, el.clientHeight]
    // Excalidraw's tools lie over the top of the board, and in a low or narrow one over the bottom too.
    const top = 60
    const under = w < 730 || h < 500 ? 60 : 0
    const pad = BOARD_PAD
    const zoom = Math.min(1, Math.max(0.1, Math.min((w - 2 * pad) / Math.max(1, x2 - x1), (h - top - under - 2 * pad) / Math.max(1, y2 - y1))))
    a.updateScene({ appState: { zoom: { value: zoom }, scrollX: w / 2 / zoom - (x1 + x2) / 2, scrollY: (top + (h - top - under) / 2) / zoom - (y1 + y2) / 2 } })
  }

  // A yellow note in the middle of what shows, ready to type in.
  const sticky = () => {
    const a = apiRef.current
    if (!a) return
    touch()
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
    setTimeout(() => box.current?.querySelector('.excalidraw-container')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })), 60)
  }

  // What Esc would end on the board itself, before it can mean "back to the note".
  const busy = () => {
    const st = apiRef.current?.getAppState()
    if (!st) return false
    if (st.editingElement || st.multiElement || st.draggingElement || st.resizingElement || st.openDialog || st.openMenu || st.openPopup || st.contextMenu) return true
    return full && (Object.values(st.selectedElementIds).some(Boolean) || st.activeTool.type !== 'selection')
  }

  // ---- opening ----
  useEffect(() => {
    let stop = false
    gone.current = false
    ;(async () => {
      say('Loading…')
      const r = await api('GET', url)
      await fontsReady()
      if (stop) return
      base.current = r.hash
      setOpen(r.doc)
      say('Saved')
    })().catch((e) => { if (!stop) { setError(e.status ? 'This board is gone.' : 'Can’t reach the laptop.'); say('Can’t open this board', true) } })
    return () => { stop = true; gone.current = true; clearTimeout(timer.current) }
  }, [])

  useEffect(() => {
    paneRef.current = { canvas, page, title, leave, sticky, scene, busy, fit, api: () => apiRef.current, state: () => ({ dirty: dirty.current, base: base.current, page: { canvas, page } }) }
  })
  useEffect(() => () => { paneRef.current = null }, [])

  useEffect(() => host.listen((ev) => {
    if (ev.type === 'online') return look()
    if (ev.canvas !== canvas || ev.page !== page || ev.hash === base.current) return
    if (ev.type === 'page-changed') look()
    if (ev.type === 'page-saved' && ev.client !== CLIENT) look('Updated from your other screen')
  }), [])

  useEffect(() => {
    const kinds = ['pointerdown', 'keydown', 'paste', 'drop']
    for (const k of kinds) window.addEventListener(k, touch, true)
    const hidden = () => { if (document.visibilityState === 'hidden') save(); else look() }
    const closing = (e) => { if (dirty.current) { save(); e.preventDefault(); e.returnValue = '' } }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('beforeunload', closing)
    return () => {
      for (const k of kinds) window.removeEventListener(k, touch, true)
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('beforeunload', closing)
    }
  }, [])

  // The board gets the keyboard, unless something is being typed elsewhere by now.
  const takeKeys = () => {
    if (!document.activeElement?.closest('input, textarea, select, .scrim, .menu')) box.current?.querySelector('.excalidraw-container')?.focus({ preventScroll: true })
  }

  // Full size and back: the same board in another frame.
  const wasFull = useRef(full)
  useEffect(() => {
    if (wasFull.current === full) return
    wasFull.current = full
    // Nothing selected, so the whole board shows and not the panel for a shape's colours.
    if (full) apiRef.current?.updateScene({ appState: { selectedElementIds: {}, selectedGroupIds: {} } })
    const t = setTimeout(() => { apiRef.current?.refresh(); fit(); takeKeys() }, 60)
    return () => clearTimeout(t)
  }, [full])

  const begun = (a) => {
    apiRef.current = a
    setTimeout(() => {
      if (gone.current) return
      fit()
      takeKeys()
      onReady?.()
    }, 120)
  }

  return (
    <div className="board-pane" ref={box}>
      {error && <div className="placeholder">{error}</div>}
      {open && <Excalidraw
        theme={theme}
        excalidrawAPI={begun}
        initialData={{ elements: open.elements || [], appState: { viewBackgroundColor: open.appState?.viewBackgroundColor || '#ffffff', gridSize: open.appState?.gridSize ?? null }, files: open.files || {} }}
        onChange={onChange}
        UIOptions={{ canvasActions: { export: false, saveAsImage: false, saveToActiveFile: false, toggleTheme: false } }}
      />}
      {conflict && createPortal(
        <Dialog title="This page changed on disk" actions={<>
          <button className="btn" onClick={() => resolve('both')}>Keep both (theirs as a new page)</button>
          <button className="btn" onClick={() => resolve('theirs')}>Take theirs</button>
          <button className="btn primary" onClick={() => resolve('mine')}>Keep mine</button>
        </>}>
          <p>{conflict.by === 'agent' ? 'An agent' : 'Someone'} changed <b>{title}</b> while you had edits that weren’t saved yet.</p>
          <p className="facts">On disk: {conflict.disk} elements · Yours: {conflict.mine} elements</p>
        </Dialog>, document.body)}
    </div>
  )
}
