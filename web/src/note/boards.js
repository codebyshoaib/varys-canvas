// Boards named in notes: `![[Canvas/Page]]`, or `![[Folder/Canvas/Page]]` for a board elsewhere.
// Names are titles. A canvas's folder name and a page's id never change, so a link still finds its
// board after either gets a new title.

const PICTURE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|pdf|mp4|mov|webm|mp3|m4a|wav)$/i
export const EMBED = /^!\[\[([^[\]\n]+)\]\]$/

/** The board a line like `![[…]]` names, or null when it isn't one. */
export function embedSpec(text) {
  const m = EMBED.exec(text.trim())
  return m && !PICTURE.test(m[1].trim()) ? m[1].trim() : null
}

/** As in store.rs: lowercase ASCII letters and digits joined by "-". */
export function slugify(s) {
  return s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-/, '').slice(0, 60).replace(/-+$/, '').toLowerCase()
}

export function canvasesIn(nodes, folder = '', out = []) {
  for (const n of nodes || []) {
    if (n.type === 'folder') canvasesIn(n.children, n.path, out)
    else if (n.type === 'canvas') out.push({ folder, path: n.path, slug: n.path.split('/').pop(), title: n.title, pages: n.pages })
  }
  return out
}

/** What a board is called in the app: a canvas with one page goes by its own title. */
export const boardName = (canvas, page) => (canvas.pages.length > 1 ? page.title : canvas.title)

const parent = (p) => p.split('/').slice(0, -1).join('/')
const low = (s) => s.toLowerCase()

function pick(list, name, title, slug) {
  return list.find((x) => title(x) === name) || list.find((x) => low(title(x)) === low(name) || slug(x) === low(name)) ||
    (slugify(name) ? list.find((x) => slug(x) === slugify(name)) : undefined)
}

/** Finds the board: beside the note, then from the top, then anywhere if only one fits. */
export function resolveBoard(tree, notePath, spec) {
  const segs = spec.split('|')[0].split('/').map((s) => s.trim()).filter(Boolean)
  const all = canvasesIn(tree)
  const inFolder = (folder, canvas, page) => {
    const here = folder === null ? all : all.filter((c) => low(c.folder) === low(folder))
    const cs = folder === null ? here.filter((c) => pick([c], canvas, (x) => x.title, (x) => x.slug)) : [pick(here, canvas, (x) => x.title, (x) => x.slug)].filter(Boolean)
    const hits = cs.map((c) => ({ c, p: page === null ? c.pages[0] : pick(c.pages, page, (x) => x.title, (x) => x.id) })).filter((h) => h.p)
    return folder === null && hits.length !== 1 ? null : hits[0] || null
  }
  const join = (a, b) => [a, ...b].filter(Boolean).join('/')
  const tries = []
  for (const base of [parent(notePath), '']) {
    if (segs.length > 1) tries.push([join(base, segs.slice(0, -2)), segs.at(-2), segs.at(-1)])
    tries.push([join(base, segs.slice(0, -1)), segs.at(-1), null])
  }
  if (segs.length > 1) tries.push([null, segs.at(-2), segs.at(-1)])
  for (const t of tries) {
    const h = inFolder(...t)
    if (h) return { canvas: h.c.path, page: h.p.id, title: h.p.title, canvasTitle: h.c.title, name: boardName(h.c, h.p) }
  }
  return null
}

/** What to write in a note for a board. */
export function specFor(tree, notePath, canvas, page) {
  const c = canvasesIn(tree).find((x) => x.path === canvas)
  const p = c?.pages.find((x) => x.id === page)
  if (!p) return null
  const safe = (title, slug) => (/[/[\]|\n]/.test(title) || title !== title.trim() ? slug : title)
  const name = [safe(c.title, c.slug), safe(p.title, p.id)]
  return (c.folder === parent(notePath) ? name : [...c.folder.split('/').filter(Boolean), ...name]).join('/')
}
