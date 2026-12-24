// Where the app is: the address, Back and Forward, the open tabs, and how far each note was read.
//
//   #/<folder>/<title>.md               a note        ?board=<name>  with that board full size over it
//   #/<folder>/<canvas dir>/<page id>   a board       ?from=<note>   opened from that note
//   #/<folder>                          a folder
//   #/?home=1                           the first page
//   #/?goal=<list>/<number>             a goal in Varys: its note, made if there is none yet
import { useEffect, useMemo, useState } from 'react'

const dec = (s) => { try { return decodeURIComponent(s) } catch { return s } }
const parts = (p) => p.split('/').filter(Boolean)

export function parseHash(hash = location.hash) {
  const h = hash.replace(/^#\/?/, '')
  const at = h.indexOf('?')
  const more = new URLSearchParams(at < 0 ? '' : h.slice(at + 1))
  return { segs: parts(at < 0 ? h : h.slice(0, at)).map(dec), board: more.get('board'), from: more.get('from'), goal: more.get('goal'), home: more.has('home') }
}

const withQuery = (h, o) => {
  const s = Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
  return s ? `${h}?${s}` : h
}
export const HOME = '#/?home=1'
export const hashFor = (path, page, more = {}) => withQuery('#/' + [...parts(path), ...(page ? [page] : [])].map(encodeURIComponent).join('/'), more)

const kept = {
  get: (s, k, or) => { try { return JSON.parse(s.getItem(k)) ?? or } catch { return or } },
  set: (s, k, v) => { try { s.setItem(k, JSON.stringify(v)) } catch { /* full or off */ } },
}

// Each step in the browser's history carries its number, so the app knows whether there is a step
// to go back or forward to. `within`: the step was made here, from the one before it.
export function useNav() {
  const [nav, setNav] = useState(() => {
    if (history.state?.i == null) history.replaceState({ i: 0 }, '')
    return { route: parseHash(), i: history.state.i, max: Math.max(history.state.i, kept.get(sessionStorage, 'vcanvas:steps', 0)) }
  })
  const tools = useMemo(() => {
    const now = (max) => {
      kept.set(sessionStorage, 'vcanvas:steps', max)
      setNav({ route: parseHash(), i: history.state.i, max })
    }
    return {
      go: (hash, { replace } = {}) => {
        const i = history.state?.i ?? 0
        if (replace) { history.replaceState({ ...history.state, i }, '', hash); setNav((n) => ({ ...n, route: parseHash() })); return }
        if (location.hash === hash) return
        history.pushState({ i: i + 1, within: true }, '', hash)
        now(i + 1)
      },
      within: () => !!history.state?.within,
      back: () => history.back(),
      forward: () => history.forward(),
      moved: () => {
        // An address typed in, or a link: a new step that has no number yet.
        if (history.state?.i == null) {
          const i = kept.get(sessionStorage, 'vcanvas:at', 0) + 1
          history.replaceState({ i }, '')
          now(i)
        } else setNav((n) => ({ route: parseHash(), i: history.state.i, max: Math.max(n.max, history.state.i) }))
      },
    }
  }, [])
  useEffect(() => { kept.set(sessionStorage, 'vcanvas:at', nav.i) }, [nav.i])
  useEffect(() => {
    window.addEventListener('popstate', tools.moved)
    return () => window.removeEventListener('popstate', tools.moved)
  }, [])
  // Alt+Left and Alt+Right, also while writing or drawing. On a Mac they move by words in a text.
  useEffect(() => {
    const mac = /Mac|iP(hone|ad)/.test(navigator.platform)
    const f = (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
      if (mac && e.target.closest?.('input, textarea, [contenteditable=true]')) return
      e.preventDefault()
      e.stopPropagation()
      e.key === 'ArrowLeft' ? history.back() : history.forward()
    }
    window.addEventListener('keydown', f, true)
    return () => window.removeEventListener('keydown', f, true)
  }, [])
  return { ...nav, ...tools }
}

// ---------- tabs ----------

const TABS = 'vcanvas:tabs'
export const savedTabs = () => kept.get(localStorage, TABS, { tabs: [], active: null })
export const saveTabs = (tabs, active) => kept.set(localStorage, TABS, { tabs, active })

// ---------- how far a note was read ----------

const READ = 'vcanvas:read'
export const readTo = (path) => kept.get(sessionStorage, READ, {})[path] || 0
export const setReadTo = (path, top) => { const all = kept.get(sessionStorage, READ, {}); if ((all[path] || 0) !== top) kept.set(sessionStorage, READ, { ...all, [path]: top }) }

/** Puts a scroll position back, and holds it while pictures still arrive; the reader's own scroll ends that. */
export function holdScroll(el, top) {
  if (!top) return () => {}
  const end = Date.now() + 2500
  let on = true
  const stop = () => { on = false; for (const t of ['wheel', 'pointerdown', 'keydown', 'touchstart']) window.removeEventListener(t, stop, true) }
  for (const t of ['wheel', 'pointerdown', 'keydown', 'touchstart']) window.addEventListener(t, stop, true)
  const step = () => {
    if (!on || !el.isConnected) return
    if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top
    if (Date.now() < end) requestAnimationFrame(step)
    else stop()
  }
  step()
  return stop
}
