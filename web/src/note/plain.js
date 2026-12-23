// The plain editor: the file's own text in a text box, front matter included, with the same bar.
// It is there for whatever the rich editor can't do, and for phones where typing in it is poor.
import { splitFrontMatter } from './markdown.js'
import { choosePicture, uploadPicture } from './pictures.js'

export function openPlain({ root, text, host, onChange }) {
  const box = document.createElement('textarea')
  box.className = 'plain'
  box.setAttribute('aria-label', 'Note text, as Markdown')
  box.value = text
  box.spellcheck = true
  root.replaceChildren(box)
  const grow = () => { box.style.height = 'auto'; box.style.height = box.scrollHeight + 'px' }
  box.addEventListener('input', () => { grow(); onChange() })
  requestAnimationFrame(grow)

  // execCommand keeps the box's own undo.
  const put = (from, to, s) => {
    box.focus()
    box.setSelectionRange(from, to)
    if (!document.execCommand('insertText', false, s)) { box.setRangeText(s, from, to, 'end'); box.dispatchEvent(new Event('input')) }
  }
  const line = () => {
    const from = box.value.lastIndexOf('\n', box.selectionStart - 1) + 1
    const end = box.value.indexOf('\n', box.selectionStart)
    return { from, to: end < 0 ? box.value.length : end, get text() { return box.value.slice(this.from, this.to) } }
  }
  const block = (s) => {
    const l = line()
    if (l.text.trim()) put(l.to, l.to, `\n\n${s}\n`)
    else put(l.from, l.to, `${s}\n`)
  }
  const run = {
    check() {
      const l = line()
      const m = /^(\s*)(?:[-*+] )?(\[[ xX]\] )?/.exec(l.text)
      put(l.from, l.from + m[0].length, m[2] ? m[1] : `${m[1]}- [ ] `)
    },
    heading() {
      const l = line()
      const m = /^(#{0,6}) ?/.exec(l.text)
      const n = m[1].length >= 3 ? 0 : m[1].length + 1
      put(l.from, l.from + m[0].length, n ? '#'.repeat(n) + ' ' : '')
    },
    bold() {
      const { selectionStart: a, selectionEnd: b } = box
      put(a, b, `**${box.value.slice(a, b)}**`)
      if (a === b) box.setSelectionRange(a + 2, a + 2)
    },
    table: () => block('|  |  |  |\n| --- | --- | --- |\n|  |  |  |'),
    async board() { const s = await host.pickBoard(); if (s) block(`![[${s}]]`) },
    async picture() {
      const f = await choosePicture()
      if (!f) return
      try { block(`![](${await uploadPicture(host.note, f)})`) } catch (e) { host.toast(e.message) }
    },
    undo: () => { box.focus(); document.execCommand('undo') },
    done: () => box.blur(),
  }
  return {
    read: () => box.value,
    set: (t) => { const at = box.selectionStart; box.value = t; box.setSelectionRange(at, at); grow() },
    setFront: (f) => {
      const at = box.value.length - box.selectionStart
      box.value = f + splitFrontMatter(box.value).body
      box.setSelectionRange(box.value.length - at, box.value.length - at)
      grow()
      onChange()
    },
    run: (name) => run[name]?.(),
    focus: () => box.focus(),
    setDark: () => {},
    destroy: () => { box.remove() },
  }
}
