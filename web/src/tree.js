// Looking things up in the tree of folders, notes and boards.
import { boardName } from './note/boards.js'

export const parentOf = (path) => path.split('/').slice(0, -1).join('/')
export const topOf = (path) => path.split('/')[0]
export const segsOf = (path) => path.split('/').filter(Boolean)
export const noteName = (path) => path.split('/').pop().replace(/\.md$/, '')

/** All folders, canvases and notes, flattened. */
export function walk(nodes, out = { folders: [], canvases: [], notes: [] }, depth = 0) {
  for (const n of nodes || []) {
    if (n.type === 'folder') { out.folders.push({ ...n, depth }); walk(n.children, out, depth + 1) }
    else if (n.type === 'note') out.notes.push({ ...n, depth })
    else out.canvases.push({ ...n, depth })
  }
  return out
}

/** The canvas and page of a board, and what it is called. */
export function findBoard(flat, canvas, page) {
  const c = flat.canvases.find((x) => x.path === canvas)
  const p = c?.pages.find((x) => x.id === page)
  return p ? { c, p, name: boardName(c, p), many: c.pages.length > 1 } : null
}

export function ago(ms) {
  if (!ms) return ''
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  if (s < 172800) return 'yesterday'
  return `${Math.floor(s / 86400)} days`
}
