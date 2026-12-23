// The parts of Markdown the editor would otherwise change: front matter, [[links]], ![[boards]]
// and callouts. Everything here works on text or on the parsed tree, not on the page.
import { embedSpec } from './boards.js'

/** Splits off YAML front matter: it is kept as it is and never reaches the editor. */
export function splitFrontMatter(text) {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:(?:\r?\n)+|$)/.exec(text)
  // A note may also start with a plain divider: front matter's first line is "name: value".
  if (!m || !/^\s*["']?[^\s:#"'-][^:\n]*:(\s|$)/.test(m[1])) return { front: '', body: text }
  return { front: m[0], body: text.slice(m[0].length) }
}

/** One plain value from the front matter, or ''. */
export function frontValue(front, key) {
  const m = new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*\\r?$`, 'm').exec(front)
  if (!m) return ''
  if (/^".*"$/.test(m[1])) { try { return JSON.parse(m[1]) } catch { return m[1].slice(1, -1) } }
  return m[1].replace(/^'(.*)'$/, '$1')
}

/** Sets or takes out (null) that value; every other line stays as it is. Always in quotes, so a
 *  picture's link follows when the note gets a new name. */
export function setFrontValue(front, key, value) {
  const line = value === null ? '' : `${key}: ${JSON.stringify(value)}`
  if (!front) return line && `---\n${line}\n---\n\n`
  const nl = front.includes('\r\n') ? '\r\n' : '\n'
  const lines = front.split(nl)
  const ends = () => lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(l))
  const at = lines.findIndex((l) => l.startsWith(key + ':'))
  if (at > 0 && at < ends()) {
    let n = 1 // with the lines that belong to it
    while (/^[ \t]+\S/.test(lines[at + n] || '')) n++
    lines.splice(at, n, ...(line ? [line] : []))
  } else if (line) lines.splice(ends(), 0, line)
  return lines.slice(1, ends()).some((l) => l.trim()) ? lines.join(nl) : ''
}

const RAW = /!?\[\[[^[\]\n]+\]\]/g
const CALLOUT = /^\[![A-Za-z]+\][+-]?/

/** Wraps the text writer: [[links]] and callout marks go out as typed, and so does snake_case. */
export function textWriter(prev) {
  const write = (node, parent, state, info) => {
    const s = prev ? prev(node, parent, state, info) : state.safe(node.value, info)
    // "_" between letters or digits never starts emphasis, so it needs no "\".
    return s.replace(/(?<=[\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu, '_')
  }
  return (node, parent, state, info) => {
    const value = node.value ?? ''
    const cuts = []
    const callout = state.stack.includes('blockquote') && parent?.type === 'paragraph' && parent.children[0] === node && CALLOUT.exec(value)
    if (callout) cuts.push([0, callout[0].length])
    for (const m of value.matchAll(RAW)) cuts.push([m.index, m.index + m[0].length])
    if (!cuts.length) return write(node, parent, state, info)
    let out = ''
    let at = 0
    for (const [a, b] of cuts) {
      if (a > at) out += write({ ...node, value: value.slice(at, a) }, parent, state, { ...info, before: out ? out.at(-1) : info.before, after: '[' })
      out += value.slice(a, b)
      at = b
    }
    if (at < value.length) out += write({ ...node, value: value.slice(at) }, parent, state, { ...info, before: ']' })
    return out
  }
}

/** Turns a paragraph that is only `![[Canvas/Page]]` into a board block. */
export function boardBlocks() {
  const walk = (node) => {
    for (const child of node.children || []) {
      if (child.type === 'paragraph' && child.children.length === 1 && child.children[0].type === 'text') {
        const spec = embedSpec(child.children[0].value)
        // At the top level only: inside a list or a quote it stays text.
        if (spec && node.type === 'root') {
          child.type = 'boardEmbed'
          child.spec = spec
          child.children = []
        }
      }
    }
  }
  return (tree) => walk(tree)
}

/** Where a picture in a note is loaded from: its own folder, or a stand-in for one on the web. */
export function pictureUrl(note, src) {
  if (/^(data|blob):/i.test(src)) return src
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) {
    let host = ''
    try { host = new URL(src, 'https://x').hostname } catch { /* not a URL */ }
    const label = `Picture on ${host || 'the web'}: not loaded`.replace(/[<>&"]/g, '')
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="72"><rect x="1" y="1" width="638" height="70" rx="8" fill="#8882" stroke="#888" stroke-dasharray="5 4"/><text x="320" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-size="16" fill="#888">${label}</text></svg>`
    return 'data:image/svg+xml,' + encodeURIComponent(svg)
  }
  let path = src.replace(/[?#].*$/, '')
  try { path = decodeURIComponent(path) } catch { /* a bare % */ }
  return 'api/asset?' + new URLSearchParams({ note, src: path })
}
