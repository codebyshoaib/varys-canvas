// The rich editor: Milkdown Crepe over the note's Markdown. Blocks that weren't edited keep the
// exact text they had in the file (`preserveSource`).
import { Crepe } from '@milkdown/crepe'
import { setCodeMirrorTheme } from '@milkdown/crepe/feature/code-mirror'
import { imageBlockSchema } from '@milkdown/kit/component/image-block'
import { tableBlockConfig } from '@milkdown/kit/component/table-block'
import { commandsCtx, editorViewCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core'
import { undoCommand } from '@milkdown/kit/plugin/history'
import { clearTextInCurrentBlockCommand, headingSchema, liftListItemCommand, listItemSchema, paragraphSchema, toggleStrongCommand, wrapInBlockTypeCommand } from '@milkdown/kit/preset/commonmark'
import { createTable } from '@milkdown/kit/preset/gfm'
import { InputRule } from '@milkdown/kit/prose/inputrules'
import { Plugin, Selection, TextSelection } from '@milkdown/kit/prose/state'
import { $inputRule, $node, $prose, $remark, $view } from '@milkdown/kit/utils'
import { oneDark } from '@codemirror/theme-one-dark'
import '@milkdown/crepe/theme/common/style.css'
import './note.css'
import { iconHtml } from '../icons.jsx'
import { embedSpec } from './boards.js'
import { boardBlocks, pictureUrl, splitFrontMatter, textWriter } from './markdown.js'
import { boardPicture, choosePicture, lastPicture, uploadPicture } from './pictures.js'

const icon = (d) => `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" style="fill:none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round">${d}</svg>`
const BOARD_ICON = icon('<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M8 14l3-4 2.5 3 1.5-2 2 3"/>')
const PICTURE_ICON = icon('<rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4 3 2.5 4-4 4.5 4"/>')

// ---------- the board block ----------

const boardRemark = $remark('boardBlocks', () => boardBlocks)
const boardNode = $node('board_embed', () => ({
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  attrs: { spec: { default: '' } },
  parseDOM: [{ tag: 'div[data-board]', getAttrs: (d) => ({ spec: d.getAttribute('data-board') }) }],
  toDOM: (n) => ['div', { 'data-board': n.attrs.spec }, `![[${n.attrs.spec}]]`],
  parseMarkdown: { match: (n) => n.type === 'boardEmbed', runner: (state, n, type) => { state.addNode(type, { spec: n.spec }) } },
  toMarkdown: { match: (n) => n.type.name === 'board_embed', runner: (state, n) => { state.addNode('html', undefined, `![[${n.attrs.spec}]]`) } },
}))

// Typing `![[Canvas/Page]]` on a line of its own makes the block.
const boardRule = $inputRule((ctx) => new InputRule(/^!\[\[([^[\]\n]+)\]\]$/, (state, match, start, end) => {
  const spec = embedSpec(match[0])
  const $s = state.doc.resolve(start)
  if (!spec || $s.depth !== 1 || $s.parent.content.size > end - start) return null
  return state.tr.replaceWith($s.before(), $s.after(), [boardNode.type(ctx).create({ spec }), paragraphSchema.type(ctx).create()])
}))

const DRAW_AT_LEAST = 440 // the height there has to be to draw in
const DRAW_TOOLS = 160 // what the tools take, so the drawing itself stays the size it was

// The board as it is, in the middle of the text. A click on it opens it for drawing right there: the
// app lays the editor over this block. The buttons show on hover and focus.
const boardView = (host) => $view(boardNode, () => (node, view, getPos) => {
  const make = (tag, cls, into) => { const el = document.createElement(tag); el.className = cls; into?.appendChild(el); return el }
  const dom = make('div', 'board-embed')
  dom.contentEditable = 'false'
  const pic = make('div', 'board-pic', dom)
  pic.tabIndex = 0
  pic.setAttribute('role', 'button')
  const tools = make('div', 'board-tools', dom)
  const name = make('span', 'board-name', tools)
  const button = (label, icon, f) => {
    const b = make('button', '', tools)
    b.type = 'button'
    b.title = label
    b.setAttribute('aria-label', label)
    b.innerHTML = iconHtml(icon)
    b.addEventListener('click', () => f(b))
    return b
  }
  button('Full size', 'expand', () => host.draw(self, true))
  button('More for this board', 'dots', (b) => host.embedMenu(b, self))
  tools.addEventListener('mousedown', (e) => e.preventDefault())
  let at = null
  let turn = 0
  const say = (text) => { pic.textContent = text }
  const show = (img, p) => {
    img.style.aspectRatio = p.w && p.h ? `${p.w} / ${p.h}` : ''
    if (p.w) img.width = p.w
    pic.replaceChildren(img)
  }
  const picture = (p) => {
    const img = new Image()
    img.alt = `Board: ${at.title}`
    img.draggable = false
    img.src = p.url
    return img
  }
  const draw = async () => {
    const mine = ++turn
    at = host.board(node.attrs.spec)
    dom.classList.toggle('missing', !at)
    name.textContent = at ? at.name : ''
    if (!at) { say(`There is no board called “${node.attrs.spec}”.`); return }
    pic.setAttribute('aria-label', `Draw on ${at.name}`)
    const dark = host.dark()
    const last = lastPicture(at.canvas, at.page, dark)
    if (last?.url && !pic.firstElementChild) show(picture(last), last)
    try {
      const p = await boardPicture(at.canvas, at.page, dark)
      if (mine !== turn) return
      if (!p.url) { say('Empty board. Click to draw.'); return }
      const img = picture(p)
      await img.decode().catch(() => {})
      if (mine === turn) show(img, p)
    } catch {
      if (mine === turn) say('The board could not be drawn.')
    }
  }
  const self = {
    dom,
    spec: () => node.attrs.spec,
    at: () => at,
    redraw: draw,
    editing: (on, full) => {
      if (on && !dom.classList.contains('editing')) {
        const room = (dom.closest('.note-scroll')?.clientHeight || 700) - 24
        dom.style.height = Math.max(DRAW_AT_LEAST, Math.min(room, dom.offsetHeight + DRAW_TOOLS)) + 'px'
      }
      if (!on) dom.style.height = ''
      dom.classList.toggle('editing', on)
      if (on && !full) dom.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    },
    // Back to writing, on the line after the board.
    after: () => {
      const pos = getPos()
      if (pos == null) return
      view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(pos + 1), 1)))
      view.focus()
    },
    remove: () => { const pos = getPos(); if (pos != null) view.dispatch(view.state.tr.delete(pos, pos + node.nodeSize)) },
  }
  const start = () => { if (at && !dom.classList.contains('editing')) host.draw(self, false) }
  pic.addEventListener('click', start)
  pic.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); start() } })
  const off = host.listen((ev) => {
    const changed = (ev.type === 'page-saved' || ev.type === 'page-changed') && at && ev.canvas === at.canvas && ev.page === at.page
    if (changed || ev.type === 'theme' || ev.type === 'tree-loaded') draw()
  })
  const drop = host.addEmbed(self)
  draw()
  return {
    dom,
    update: (n) => {
      if (n.type.name !== 'board_embed') return false
      if (n.attrs.spec !== node.attrs.spec) {
        if (dom.classList.contains('editing')) return false
        node = n
        draw()
      }
      return true
    },
    // Dragging it by its handle is the note's business; everything else on it is the board's.
    stopEvent: (e) => !/^(drag|drop)/.test(e.type),
    ignoreMutation: () => true,
    destroy: () => { turn++; off(); drop() },
  }
})

// ---------- putting blocks in ----------

// A block goes in place of an empty line, or after the block the cursor is in; the cursor then
// goes to the line after it.
function insertBlock(ctx, node) {
  const view = ctx.get(editorViewCtx)
  const { state } = view
  const { $from } = state.selection
  const tr = state.tr
  let at
  if ($from.depth === 0) at = state.selection.to
  else if ($from.depth === 1 && $from.parent.type.name === 'paragraph' && !$from.parent.content.size) {
    at = $from.before(1)
    tr.delete(at, $from.after(1))
  } else at = $from.after(1)
  tr.insert(at, node)
  const after = at + node.nodeSize
  if (!tr.doc.resolve(after).nodeAfter?.isTextblock) tr.insert(after, paragraphSchema.type(ctx).create())
  tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1)))
  view.dispatch(tr.scrollIntoView())
  view.focus()
}

const HEADINGS = [1, 2, 3, 0] // what the bar's H button goes through

function runner(ctx, host) {
  const call = (cmd, arg) => ctx.get(commandsCtx).call(cmd.key, arg)
  const view = () => ctx.get(editorViewCtx)
  const run = {
    check() {
      const { $from } = view().state.selection
      for (let d = $from.depth; d > 0; d--) {
        const n = $from.node(d)
        if (n.type !== listItemSchema.type(ctx)) continue
        if (n.attrs.checked != null) return call(liftListItemCommand)
        return view().dispatch(view().state.tr.setNodeMarkup($from.before(d), undefined, { ...n.attrs, checked: false }))
      }
      call(wrapInBlockTypeCommand, { nodeType: listItemSchema.type(ctx), attrs: { checked: false } })
    },
    heading() {
      const { $from, from, to } = view().state.selection
      const heading = headingSchema.type(ctx)
      const now = $from.parent.type === heading ? $from.parent.attrs.level : 0
      const next = HEADINGS[(HEADINGS.indexOf(now) + 1) % HEADINGS.length] ?? 1
      const tr = view().state.tr
      tr.setBlockType(from, to, next ? heading : paragraphSchema.type(ctx), next ? { level: next } : null)
      view().dispatch(tr)
    },
    bold: () => call(toggleStrongCommand),
    table() {
      const at = view().state.selection.from
      insertBlock(ctx, createTable(ctx, 3, 3))
      // The cursor goes into the first cell.
      const { doc, tr } = view().state
      let cell = null
      doc.nodesBetween(Math.max(0, at - 1), doc.content.size, (n, pos) => { if (cell === null && n.type.name === 'table_header') cell = pos; return cell === null })
      if (cell !== null) view().dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(cell + 1))))
    },
    // A new, empty board beside the note, in the text and ready to draw on.
    async board() {
      try {
        const spec = await host.newBoard()
        insertBlock(ctx, boardNode.type(ctx).create({ spec }))
        host.drawNew(spec)
      } catch (e) { host.toast(e.message) }
    },
    async oldBoard() {
      const spec = await host.pickBoard()
      if (spec) insertBlock(ctx, boardNode.type(ctx).create({ spec }))
    },
    async picture() {
      const f = await choosePicture()
      if (!f) return
      try {
        insertBlock(ctx, imageBlockSchema.type(ctx).create({ src: await uploadPicture(host.note, f) }))
      } catch (e) { host.toast(e.message) }
    },
    undo: () => call(undoCommand),
    done: () => view().dom.blur(),
  }
  return run
}

export async function openRich({ root, text, host, onChange }) {
  let { front, body } = splitFrontMatter(text)
  const touch = window.matchMedia('(pointer: coarse)').matches
  let run = null
  const upload = (f) => uploadPicture(host.note, f).catch((e) => { host.toast(e.message); throw e })
  const F = Crepe.Feature
  const crepe = new Crepe({
    root,
    defaultValue: body,
    preserveSource: true,
    ariaLabel: 'Note text',
    features: { [F.Toolbar]: !touch, [F.TopBar]: false, [F.AI]: false, [F.Mdx]: false },
    featureConfigs: {
      [F.Placeholder]: { text: 'Write, or type / for more', mode: 'doc' },
      [F.ImageBlock]: { onUpload: upload, proxyDomURL: (u) => pictureUrl(host.note, u), resizable: false },
      [F.CodeMirror]: { theme: host.dark() ? oneDark : [] },
      [F.BlockEdit]: {
        buildMenu: (b) => {
          const items = Object.fromEntries(['text', 'list', 'advanced'].flatMap((k) => b.getGroup(k).group.items.map((i) => [i.key, i])))
          const own = (label, svg, f) => ({ label, icon: svg, onRun: (ctx) => { ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key); f() } })
          b.clear()
          const add = (key, label, list) => { const g = b.addGroup(key, label); for (const [k, it] of list) if (it) g.addItem(k, it) }
          const named = (k, label) => [k, items[k] && { ...items[k], label }]
          add('often', 'Often used', [
            named('task-list', 'Checklist'),
            named('h2', 'Heading'),
            named('table', 'Table'),
            ['board', own('Board', BOARD_ICON, () => run.board())],
            ['picture', own('Picture', PICTURE_ICON, () => run.picture())],
            ['old-board', own('Board you already have', BOARD_ICON, () => run.oldBoard())],
          ])
          add('text', 'Text', [named('text', 'Plain text'), named('h1', 'Large heading'), named('h3', 'Small heading'), named('bullet-list', 'Bullet list'), named('ordered-list', 'Numbered list'), named('quote', 'Quote'), named('divider', 'Divider')])
          add('more', 'More', [named('code', 'Code'), named('math', 'Maths')])
        },
      },
    },
  })
  let ready = false
  crepe.editor
    .config((ctx) => ctx.update(remarkStringifyOptionsCtx, (o) => ({
      ...o, bullet: '-', rule: '-', emphasis: '*', listItemIndent: 'one', handlers: { ...o.handlers, text: textWriter(o.handlers?.text) },
    })))
    // By default a click selects the whole cell, and the next key replaces what was in it.
    .config((ctx) => ctx.update(tableBlockConfig.key, (c) => ({ ...c, selectCellOnClick: false })))
    .use(boardRemark).use(boardNode).use(boardRule).use(boardView(host))
    .use($prose(() => new Plugin({ view: () => ({ update: (v, prev) => { if (ready && !prev.doc.eq(v.state.doc)) onChange() } }) })))
  await crepe.create()
  crepe.editor.action((ctx) => { run = runner(ctx, host) })
  ready = true
  return {
    read: () => front + crepe.getMarkdown(),
    set: (t) => {
      ready = false
      const s = splitFrontMatter(t)
      front = s.front
      body = s.body
      crepe.setMarkdown(body, { addToHistory: false })
      ready = true
    },
    // Front matter is kept beside the editor, so a change to it is told by hand.
    setFront: (f) => { front = f; onChange() },
    run: (name) => run[name]?.(),
    focus: () => crepe.editor.action((ctx) => ctx.get(editorViewCtx).focus()),
    setDark: (d) => crepe.editor.action(setCodeMirrorTheme(d ? oneDark : [])),
    destroy: () => crepe.destroy().catch(() => {}),
  }
}
