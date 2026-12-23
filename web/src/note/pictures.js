// The live picture of a board inside a note: drawn from the board's own file each time it changes.
import { api, q } from '../api.js'

const cache = new Map() // "canvas\npage\ntheme" → { hash, url, w, h }
const keyOf = (canvas, page, dark) => [canvas, page, dark].join('\n')

/** The picture made last time, if there is one: shown at once, while the board is looked up again. */
export const lastPicture = (canvas, page, dark) => cache.get(keyOf(canvas, page, dark))

/** Gives { url, w, h }; url is '' for an empty board. */
export async function boardPicture(canvas, page, dark) {
  const key = keyOf(canvas, page, dark)
  const r = await api('GET', 'page?' + q({ canvas, page }))
  const old = cache.get(key)
  if (old?.hash === r.hash) return old
  const now = { hash: r.hash, url: '', w: 0, h: 0 }
  if ((r.doc.elements || []).some((e) => !e.isDeleted)) {
    const { fontsReady, svgString } = await import('../render.js')
    await fontsReady()
    const svg = await svgString(r.doc, dark)
    const size = /<svg[^>]* width="([\d.]+)" height="([\d.]+)"/.exec(svg)
    if (size) [now.w, now.h] = [Number(size[1]), Number(size[2])]
    now.url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
  }
  if (old?.url) setTimeout(() => URL.revokeObjectURL(old.url), 5000)
  cache.set(key, now)
  return now
}

/** Opens the picture chooser; the phone hands over JPEG for these types, not HEIC. */
export function choosePicture() {
  return new Promise((resolve) => {
    const i = document.createElement('input')
    i.type = 'file'
    i.accept = 'image/png,image/jpeg,image/gif,image/webp,image/avif'
    i.style.display = 'none'
    document.body.appendChild(i)
    const done = (f) => { i.remove(); resolve(f) }
    i.onchange = () => done(i.files[0] || null)
    i.oncancel = () => done(null)
    i.click()
  })
}

export async function uploadPicture(note, file) {
  const r = await fetch('api/asset?' + q({ note, name: file.name || 'picture' }), { method: 'POST', headers: { 'x-vcanvas': '1' }, body: file })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || 'the picture could not be saved')
  return j.src
}
