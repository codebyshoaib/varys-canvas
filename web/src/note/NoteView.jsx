// One open note: loading, autosave with the version it started from, changes from elsewhere, and
// the bar above the phone's keyboard. The text itself is in rich.js or plain.js.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api, CLIENT, q } from '../api.js'
import { Icon } from '../icons.jsx'
import { holdScroll, readTo, setReadTo } from '../nav.js'
import { Dialog, IconPicker, Menu } from '../ui.jsx'
import { frontValue, pictureUrl, setFrontValue, splitFrontMatter } from './markdown.js'
import { GOAL, GoalSteps } from './GoalSteps.jsx'
import { choosePicture, uploadPicture } from './pictures.js'

const SAVE_AFTER_MS = 800
const SAVE_AT_LEAST_MS = 4000 // while typing without a pause

const parent = (p) => p.split('/').slice(0, -1).join('/')
const draftKey = (path) => 'vcanvas:draft:' + path
const store = {
  get: (k) => { try { return JSON.parse(localStorage.getItem(k)) } catch { return null } },
  set: (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)) } catch { /* full or off */ } },
}

const BAR = [
  ['check', 'Checklist', 'M4 4h16v16H4zM8 12l3 3 5-6'], ['heading', 'Heading', 'M7 5v14M17 5v14M7 12h10'],
  ['bold', 'Bold', 'M8 5h5.5a3.25 3.25 0 0 1 0 6.5H8zM8 11.5h6.5a3.75 3.75 0 0 1 0 7.5H8z'], ['table', 'Table', 'M4 5h16v14H4zM4 10h16M4 14.5h16M12 10v9'],
  ['board', 'Board', 'M4 20l1-4L16.5 4.5l3 3L8 19zM14 7l3 3'], ['picture', 'Picture', 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 8.5h.01'],
  ['undo', 'Undo', 'M8 5L4 9l4 4M4 9h10a5 5 0 0 1 0 10h-4'],
]

export default function NoteView({ path, title, plain, dark, host, leaveRef, layerRef, setStatus, onRename }) {
  const root = useRef(null)
  const scroll = useRef(null)
  const ed = useRef(null)
  const disk = useRef(null) // { text, hash }: the file as this editor last saw it
  const timer = useRef(null)
  const firstEdit = useRef(0)
  const edits = useRef(0)
  const saving = useRef(null)
  const paused = useRef(false) // while the question about a clash is open
  const asked = useRef('') // the words it is about
  const alive = useRef(true)
  const [front, setFront] = useState('')
  const nowFront = useRef('')
  const [ownTitle, setOwnTitle] = useState(false)
  const [conflict, setConflict] = useState(null)
  const [focused, setFocused] = useState(false)
  const [error, setError] = useState('')
  const [name, setName] = useState(title)
  const [menu, setMenu] = useState(null) // the outline, or the icons to choose from
  useEffect(() => setName(title), [title])

  const url = 'note?' + q({ path })
  const theirsNow = () => api('GET', url).catch((e) => (e.status ? null : Promise.reject(e)))

  const keepDraft = (text) => store.set(draftKey(path), { text, base: disk.current.hash })
  const took = (text, hash) => {
    disk.current = { text, hash }
    // A draft left behind on closing may hold later words than the save that is only now done.
    if (alive.current || store.get(draftKey(path))?.text === text) store.set(draftKey(path), null)
  }
  // One save at a time; the others wait for it.
  const alone = async (f) => {
    while (saving.current) await saving.current
    let free
    saving.current = new Promise((r) => { free = r })
    try { return await f() } finally { saving.current = null; free() }
  }
  // Asks which version to keep. The words are kept as a draft too, should the page be dropped now.
  const clash = (theirs, mine) => {
    clearTimeout(timer.current)
    paused.current = true
    asked.current = mine
    keepDraft(mine)
    setConflict({ theirs, mine })
  }
  // The note is about to close, so the question can't be asked: the words become a note of their own.
  const keepMine = async (text) => {
    const make = (folder) => api('POST', 'note', { folder, title: `${title} (mine)`, text })
    try {
      const r = await make(parent(path)).catch((e) => { if (e.status && parent(path)) return make(''); throw e })
      paused.current = false
      setConflict(null)
      took(ed.current ? ed.current.read() : text, disk.current.hash)
      host.toast(`It changed on disk too. Your version is the note “${r.path.split('/').pop().replace(/\.md$/, '')}”.`)
    } catch { keepDraft(text) }
  }

  // Saves what is in the editor. `leaving`: true when the note is about to close, 'hidden' when the
  // page may be dropped any moment.
  const save = useCallback((leaving = false) => {
    clearTimeout(timer.current)
    return alone(async () => {
      if (!ed.current || !disk.current) return
      if (paused.current) { if (leaving === true) await keepMine(asked.current); return }
      const text = ed.current.read()
      const at = edits.current
      firstEdit.current = 0
      if (text === disk.current.text) { setStatus({ text: 'Saved', warn: false }); return }
      if (leaving) keepDraft(text)
      setStatus({ text: 'Saving…', warn: false })
      try {
        const r = await api('PUT', url, { text, base: disk.current.hash, client: CLIENT }, { keepalive: !!leaving && text.length < 20000 })
        took(text, r.hash)
        if (alive.current) setStatus(edits.current === at ? { text: 'Saved', warn: false } : { text: 'Not saved yet', warn: true })
      } catch (e) {
        if (e.status === 409) {
          const theirs = await theirsNow().catch(() => null)
          if (theirs && theirs.text === text) took(text, theirs.hash)
          else if (leaving === true) await keepMine(text)
          else clash(theirs, text)
        } else {
          // The laptop is off or out of reach: keep the words here until it answers.
          keepDraft(text)
          setStatus({ text: 'Not saved: can’t reach the laptop. Trying again…', warn: true })
          if (alive.current && leaving !== true) timer.current = setTimeout(save, 3000)
        }
      }
    })
  }, [path, title])

  const onChange = useCallback(() => {
    // Lists number themselves just after a note is drawn. That changes no text, so it isn't an edit.
    if (!firstEdit.current && !saving.current && ed.current && ed.current.read() === disk.current?.text) return
    setStatus({ text: 'Not saved yet', warn: true })
    edits.current++
    const now = Date.now()
    if (!firstEdit.current) firstEdit.current = now
    clearTimeout(timer.current)
    timer.current = setTimeout(save, Math.min(SAVE_AFTER_MS, Math.max(0, firstEdit.current + SAVE_AT_LEAST_MS - now)))
  }, [save])

  const show = (text) => {
    const s = splitFrontMatter(text)
    nowFront.current = s.front
    setFront(s.front)
    // The title above the text would only repeat a first heading that says the same.
    setOwnTitle(/^#[ \t]+(.+?)[ \t#]*(?:\r?\n|$)/.exec(s.body.trimStart())?.[1].trim() === title)
  }

  // ---- opening ----
  useEffect(() => {
    let stop = false
    let letGo = () => {}
    alive.current = true
    setError('')
    ;(async () => {
      const r = await api('GET', url)
      if (stop) return
      disk.current = { text: r.text, hash: r.hash }
      let draft = store.get(draftKey(path))
      if (draft?.text === r.text) { store.set(draftKey(path), null); draft = null }
      const text = draft && draft.base === r.hash ? draft.text : r.text
      show(text)
      const { open } = plain ? { open: (await import('./plain.js')).openPlain } : { open: (await import('./rich.js')).openRich }
      if (stop) return
      const el = document.createElement('div')
      root.current.replaceChildren(el)
      const e = await open({ root: el, text, host, onChange })
      if (stop) { e.destroy(); return }
      ed.current = e
      setStatus({ text: 'Saved', warn: false })
      letGo = holdScroll(scroll.current, readTo(path))
      host.ready()
      if (text !== r.text) save()
      else if (draft) { paused.current = true; asked.current = draft.text; setConflict({ theirs: r, mine: draft.text }) }
    })().catch((e) => { if (!stop) { setError(e.message); setStatus({ text: 'Can’t open this note', warn: true }) } })
    leaveRef.current = () => save(true)
    window.__vcanvasNote = { text: () => ed.current?.read(), disk: () => disk.current, run: (n) => ed.current?.run(n) }
    return () => {
      stop = true
      letGo()
      alive.current = false
      clearTimeout(timer.current)
      leaveRef.current = null
      delete window.__vcanvasNote
      // Words typed since the last save, if the note was closed without leaving it first.
      if (ed.current && disk.current && !paused.current && ed.current.read() !== disk.current.text) keepDraft(ed.current.read())
      ed.current?.destroy()
      ed.current = null
    }
  }, [path, plain])

  useEffect(() => { ed.current?.setDark(dark) }, [dark])

  // ---- changes from elsewhere ----
  const check = useCallback(async (from) => {
    if (!ed.current || paused.current) return
    while (saving.current) await saving.current
    const theirs = await theirsNow().catch(() => undefined)
    if (theirs === undefined || !ed.current || !disk.current || paused.current || theirs?.hash === disk.current.hash) return
    const mine = ed.current.read()
    if (theirs?.text === mine) { took(mine, theirs.hash); return }
    if (mine !== disk.current.text) { clash(theirs, mine); return }
    if (!theirs) return // deleted or moved: the sidebar says so
    took(theirs.text, theirs.hash)
    show(theirs.text)
    ed.current.set(theirs.text)
    host.toast(from || 'Updated on disk')
  }, [path])

  useEffect(() => host.listen((ev) => {
    if (ev.type === 'online') return check()
    if (ev.path !== path || ev.hash === disk.current?.hash) return
    if (ev.type === 'note-changed') check('Updated on disk')
    if (ev.type === 'note-saved' && ev.client !== CLIENT) check('Updated from your other screen')
  }), [path, check])

  // A phone may drop the page at any time once it's hidden: save first. On return, look again.
  useEffect(() => {
    const f = () => { if (document.visibilityState === 'hidden') save('hidden'); else check() }
    const g = (e) => { if (ed.current && disk.current && ed.current.read() !== disk.current.text) { save(); e.preventDefault(); e.returnValue = '' } }
    document.addEventListener('visibilitychange', f)
    window.addEventListener('beforeunload', g)
    return () => { document.removeEventListener('visibilitychange', f); window.removeEventListener('beforeunload', g) }
  }, [save, check])

  const resolve = async (choice) => {
    const { theirs, mine } = conflict
    setConflict(null)
    paused.current = false
    if (choice === 'theirs' && theirs) {
      took(theirs.text, theirs.hash)
      show(theirs.text)
      ed.current.set(theirs.text)
      setStatus({ text: 'Saved', warn: false })
      return
    }
    if (choice === 'both') {
      const r = await api('POST', 'note', { folder: parent(path), title: `${title} (theirs)`, text: theirs.text })
      host.toast(`Their version is now the note “${r.path.split('/').pop().replace(/\.md$/, '')}”`)
    }
    disk.current = { text: theirs ? theirs.text : '', hash: theirs ? theirs.hash : '' }
    if (ed.current.read() !== mine) ed.current.set(mine)
    await save()
  }

  // ---- the phone's keyboard ----
  // Safari lays the keyboard over the page, so the app takes the height that is left.
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const el = document.documentElement
    const f = () => {
      const covered = window.innerHeight - vv.height
      const up = covered > 120 && vv.scale < 1.05
      el.classList.toggle('keyboard', up)
      el.style.setProperty('--vv-h', vv.height + 'px')
      el.style.setProperty('--vv-top', vv.offsetTop + 'px')
    }
    f()
    vv.addEventListener('resize', f)
    vv.addEventListener('scroll', f)
    return () => { vv.removeEventListener('resize', f); vv.removeEventListener('scroll', f); el.classList.remove('keyboard') }
  }, [])

  const rename = async () => {
    const t = name.trim()
    if (!t || t === title) { setName(title); return }
    try { await onRename(t) } catch (e) { host.toast(e.message); setName(title) }
  }
  // ---- the icon and the cover: two lines in the note's front matter ----
  const icon = frontValue(front, 'icon')
  const cover = frontValue(front, 'cover')
  const setInFront = (key, value) => {
    if (!ed.current) return
    // In the plain editor the text on the screen may have been changed by hand.
    const next = setFrontValue(plain ? splitFrontMatter(ed.current.read()).front : nowFront.current, key, value)
    nowFront.current = next
    setFront(next)
    ed.current.setFront(next)
  }
  const pickCover = async () => {
    const f = await choosePicture()
    if (!f) return
    try { setInFront('cover', await uploadPicture(path, f)) } catch (e) { host.toast(e.message) }
  }
  const showIcon = icon && icon.length <= 14 && !/^[\w\s:/.-]+$/.test(icon) // other programs keep names of icons here
  const showCover = cover && !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(cover) // one on the web is not fetched
  const others = front.split(/\r?\n/).some((l) => /^[^\s:#-][^:]*:/.test(l) && !/^(icon|cover|goal):/.test(l))
  const goal = frontValue(front, 'goal') // the goal in Varys this note belongs to (varys.rs)

  // ---- the outline ----
  const outline = (e) => {
    const r = e.currentTarget.getBoundingClientRect()
    const heads = [...root.current.querySelectorAll('.ProseMirror > :is(h1, h2, h3, h4, h5, h6)')].filter((h) => h.textContent.trim())
    const top = Math.min(...heads.map((h) => Number(h.tagName[1])))
    setMenu({ at: { left: r.left, top: r.bottom + 4 }, items: heads.length ? heads.map((h) => ({
      label: h.textContent, depth: Number(h.tagName[1]) - top, onClick: () => h.scrollIntoView({ block: 'start', behavior: 'smooth' }),
    })) : [{ note: plain ? 'The outline works in rich editing.' : 'No headings yet. Type # and a space to make one.' }] })
  }
  const place = (e) => { const r = e.currentTarget.getBoundingClientRect(); return { left: r.left, top: r.bottom + 4 } }

  const hold = (e) => e.preventDefault() // a tap on the bar must not take the keyboard away

  return (
    <div className="note">
      <button className="tool outline-btn wide" aria-label="Outline" title="Outline" onClick={outline}><Icon name="outline" /></button>
      <div className="note-scroll" ref={scroll} onScroll={(e) => { if (ed.current) setReadTo(path, Math.round(e.currentTarget.scrollTop)) }}
        onClick={(e) => { if (e.target === e.currentTarget) ed.current?.focus() }}>
        {showCover && <div className="note-cover">
          <img src={pictureUrl(path, cover)} alt="" />
          <div className="cover-tools"><button onClick={pickCover}>Change cover</button><button onClick={() => setInFront('cover', null)}>Remove</button></div>
        </div>}
        <article className={'note-page' + (ownTitle ? ' own-title' : '')}>
          {showIcon && <button className="note-icon" aria-label="Change icon" onClick={(e) => setMenu({ icons: true, at: place(e) })}>{icon}</button>}
          <div className="note-adds">
            <button className="narrow" onClick={outline}><Icon name="outline" />Outline</button>
            {!showIcon && <button onClick={(e) => setMenu({ icons: true, at: place(e) })}><Icon name="smile" />Add icon</button>}
            {!showCover && <button onClick={pickCover}><Icon name="picture" />Add cover</button>}
          </div>
          {!ownTitle && <textarea className="note-title" rows={1} aria-label="Title" value={name}
            onChange={(e) => setName(e.target.value.replace(/\n/g, ''))} onBlur={rename}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); ed.current?.focus() } if (e.key === 'Escape') setName(title) }} />}
          {GOAL.test(goal) && <GoalSteps key={goal} goal={goal} listen={host.listen} />}
          {others && !plain && <details className="note-front"><summary>Properties</summary><pre>{front.trim().replace(/^---\s*\n|\n(---|\.\.\.)$/g, '')}</pre></details>}
          {error ? <p className="err">{error}</p> :
            <div ref={root} className="note-body" onFocus={() => setFocused(true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false) }} />}
          <div className="board-layer" ref={layerRef} />
        </article>
      </div>
      <div className={'note-bar' + (focused ? ' on' : '')} role="toolbar" aria-label="Formatting" onPointerDown={hold} onMouseDown={hold}>
        {BAR.map(([k, label, d]) => (
          <button key={k} aria-label={label} onClick={() => ed.current?.run(k)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg></button>
        ))}
        <button className="done" onClick={() => ed.current?.run('done')}>Done</button>
      </div>
      {menu?.items && <Menu items={menu.items} className="outline-menu" style={menu.at} onClose={() => setMenu(null)} />}
      {menu?.icons && <IconPicker style={menu.at} has={!!showIcon} onPick={(v) => { setMenu(null); setInFront('icon', v) }} onClose={() => setMenu(null)} />}
      {conflict && (
        <Dialog title={conflict.theirs ? 'This note changed on disk' : 'This note is no longer on disk'} actions={conflict.theirs ? <>
          <button className="btn" onClick={() => resolve('both')}>Keep both (theirs as a new note)</button>
          <button className="btn" onClick={() => resolve('theirs')}>Take theirs</button>
          <button className="btn primary" onClick={() => resolve('mine')}>Keep mine</button>
        </> : <button className="btn primary" onClick={() => resolve('mine')}>Write it again</button>}>
          <p>{conflict.theirs ? <><b>{title}</b> was changed somewhere else while you had edits that weren’t saved yet.</> : <><b>{title}</b> was deleted or moved while you were writing.</>}</p>
          {conflict.theirs && <p className="facts">On disk: {conflict.theirs.text.length} characters · Yours: {conflict.mine.length} characters</p>}
        </Dialog>
      )}
    </div>
  )
}
