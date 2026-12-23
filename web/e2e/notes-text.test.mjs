// What the editor does to a note's Markdown: nothing on opening, only the edited block on an edit,
// and front matter, [[links]], callouts, HTML, tables, maths and footnotes come through.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openNote, OUT, RECT, start, status, until } from './harness.mjs'

const HARD = readFileSync(new URL('./hard.md', import.meta.url), 'utf8')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64')
let h, page
before(async () => {
  h = await start()
  mkdirSync(join(h.root, 'Home/Hard.assets'), { recursive: true })
  writeFileSync(join(h.root, 'Home/Hard.md'), HARD)
  writeFileSync(join(h.root, 'Home/Hard.assets/shed.png'), PNG)
  const c = (await h.call('POST', 'canvas', { folder: 'Home', title: 'Shed boards' })).body
  await h.call('POST', 'page', { canvas: c.path, title: 'Shed layout', doc: { elements: [RECT('a')] } })
  page = await (await h.context()).newPage()
})
after(() => h.stop())
const file = () => h.read('Home/Hard.md')
const line = (text, sel = 'p') => page.locator('.ProseMirror ' + sel, { hasText: text }).first()
const append = async (text, sel) => { await line(text, sel).click(); await page.waitForTimeout(60); await page.keyboard.press('End'); await page.keyboard.type('Z') }

test('opening a note with lists is not an edit', async () => {
  const text = '1. a\n2. b\n5. c\n\n- [ ] one\n- [x] two\n'
  writeFileSync(join(h.root, 'Home/Lists.md'), text)
  await page.addInitScript(() => {
    window.__said = []
    new MutationObserver(() => {
      const s = document.querySelector('[data-testid=status]')?.textContent
      if (s && s !== window.__said.at(-1)) window.__said.push(s)
    }).observe(document, { subtree: true, childList: true, characterData: true })
  })
  await openNote(page, h.base, 'Home/Lists.md')
  await page.reload()
  await status(page, 'Saved')
  await page.waitForTimeout(1500)
  assert.ok(!(await page.evaluate(() => window.__said)).includes('Not saved yet'), JSON.stringify(await page.evaluate(() => window.__said)))
  assert.equal(h.read('Home/Lists.md'), text)
})

test('opening a note leaves its file as it is', async () => {
  await openNote(page, h.base, 'Home/Hard.md')
  await page.locator('.board-pic img').waitFor()
  await page.waitForTimeout(1500)
  assert.equal(await page.evaluate(() => window.__vcanvasNote.text()), HARD)
  assert.equal(file(), HARD)
  assert.equal(await page.locator('.note-front pre').textContent(), 'title: "Hard one"\ntags: [a, b]\ndue: 2026-12-24')
  assert.ok(await page.locator('.ProseMirror img[alt="A shed"]').evaluate((i) => i.naturalWidth > 0), 'its own picture shows')
  await page.setViewportSize({ width: 1280, height: 2000 })
  await page.screenshot({ path: join(OUT, 'note-every-block.png') })
  await page.setViewportSize({ width: 1280, height: 800 })
})

test('an edit changes its own block only, and reaches the file in about a second', async () => {
  await line('Last line').click()
  await page.keyboard.press('End')
  await page.keyboard.type(' edited')
  const t0 = Date.now()
  const want = HARD.replace('Last line', 'Last line edited')
  assert.ok(await until(() => file() === want), 'saved, and nothing else changed')
  const took = Date.now() - t0
  assert.ok(took < 1600, `saved in ${took} ms`)
  console.log(`# a note edit reached the file in ${took} ms`)
})

test('editing inside every kind of block keeps what the editor does not know', async () => {
  await append('Everything', 'h1')
  for (const t of ['Plain text', 'Inline <kbd>', 'Maths', 'A footnote', 'picture.png']) await append(t)
  await append('A callout', 'blockquote p')
  await append('Folded', 'blockquote p')
  await append('star bullet', 'li p')
  await append('open box', 'li p')
  await append('9,000', 'td p')
  await status(page, 'Saved')
  const now = await until(() => (/9,000Z/.test(file()) ? file() : null))
  await page.reload()
  await page.waitForFunction(() => window.__vcanvasNote?.text() != null)
  assert.equal(await page.evaluate(() => window.__vcanvasNote.text()), now, 'the same after a reload')
  assert.ok(now.startsWith(HARD.slice(0, HARD.indexOf('# Everything'))), 'front matter as it was')
  for (const s of [
    '# Everything at onceZ', 'snake_case_name', '[[Garden shed]]', '[[Folder/Other note|the other]]', '> [!NOTE]\n> A callout with [[a link]].Z', '> [!warning]- Folded\n> TextZ',
    '* star bulletZ', '- [ ] open boxZ', '- [x] done box', 'a \\| b', '```python\ndef f(a_b):\n    return "x"   # [[not a link]]\n```',
    '![A shed](Hard.assets/shed.png "caption")', '\n![[Shed boards/Shed layout]]\n', '![[picture.png]]Z', '<kbd>Ctrl</kbd> and a <br> break.Z', '<details><summary>More</summary>',
    '$E = mc^2$', '$$\n\\int_0^1 x\\,dx\n$$', '[^1]: The note.', 'A footnote[^1] here', '\n***\n', 'یہ اردو ہے۔', 'Last line edited',
  ]) assert.ok(now.includes(s), `kept: ${s}\n---\n${now}`)
  assert.ok(!/\\\[|\\_/.test(now), 'no new backslashes')
})

test('clicking a table cell puts the caret in it; typing adds to what is there', async () => {
  writeFileSync(join(h.root, 'Home/Cells.md'), '| Item | Cost |\n| --- | --- |\n| Bench | 9,000 |\n')
  await openNote(page, h.base, 'Home/Cells.md')
  await line('9,000', 'td p').click()
  await page.waitForTimeout(200) // as a person would
  await page.keyboard.type('Z')
  const text = await page.evaluate(() => window.__vcanvasNote.text())
  assert.equal(text.match(/[90,Z]{6}/)?.[0].replace('Z', ''), '9,000', text)
})

test('the / menu, a board, a picture, a table and a ticked box', async () => {
  await openNote(page, h.base, 'Home/Hard.md')
  await line('Last line').click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/')
  await page.locator('.milkdown-slash-menu[data-show=true]').waitFor()
  assert.deepEqual((await page.locator('.milkdown-slash-menu .menu-groups li').allTextContents()).slice(0, 5).map((s) => s.trim()), ['Checklist', 'Heading', 'Table', 'Board, new or existing', 'Picture'])
  await page.screenshot({ path: join(OUT, 'note-slash-menu.png') })
  await page.keyboard.type('board')
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.getByRole('dialog').locator('input').fill('Roof plan')
  await page.getByRole('button', { name: 'Make a new board' }).click()
  assert.ok(await until(() => file().includes('\n![[Roof plan/Page 1]]\n')), 'a new board beside the note')
  assert.ok(h.read('Home/roof-plan/canvas.json'))
  await page.locator('.board-pic', { hasText: 'This board is empty' }).waitFor()

  await page.keyboard.type('/pict')
  await page.waitForTimeout(150)
  const chooser = page.waitForEvent('filechooser')
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await (await chooser).setFiles({ name: 'My roof.png', mimeType: 'image/png', buffer: PNG })
  assert.ok(await until(() => /!\[\]\(Hard\.assets\/my-roof-[0-9a-f]{8}\.png\)/.test(file())), 'the picture is beside the note')

  await page.keyboard.type('/table')
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(150)
  await page.keyboard.type('first cell')
  assert.ok(await until(() => /\| first cell \|/.test(file())), 'typing goes into the table')

  await page.locator('.milkdown-list-item-block', { hasText: 'open box' }).locator('.label-wrapper').click()
  assert.ok(await until(() => file().includes('- [x] open boxZ')), 'ticked')
})

test('pasted pictures are saved beside the note, not inside it', async () => {
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'pasted shot.png', { type: 'image/png' }))
    document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, PNG.toString('base64'))
  assert.ok(await until(() => /Hard\.assets\/pasted-shot-[0-9a-f]{8}\.png/.test(file())), file())
  assert.ok(!file().includes('data:image'))
})

test('the plain editor shows the whole file and edits it', async () => {
  await status(page, 'Saved')
  await page.getByRole('button', { name: 'More for this note' }).click()
  await page.getByRole('menuitem', { name: 'Edit as plain Markdown' }).click()
  const box = page.locator('textarea.plain')
  await box.waitFor()
  assert.equal(await box.inputValue(), file())
  await box.evaluate((b) => { b.focus(); b.setSelectionRange(4, 4) })
  await page.keyboard.type('mood: good\n')
  assert.ok(await until(() => file().startsWith('---\nmood: good\ntitle:')), 'front matter can be changed here')
  await page.evaluate(() => { const b = document.querySelector('textarea.plain'); b.setSelectionRange(b.value.length, b.value.length) })
  await page.keyboard.type('\n\nbuy nails')
  await page.evaluate(() => window.__vcanvasNote.run('check'))
  assert.ok(await until(() => file().endsWith('\n- [ ] buy nails')), file().slice(-60))
  await page.getByRole('button', { name: 'More for this note' }).click()
  await page.getByRole('menuitem', { name: 'Rich editing' }).click()
  await page.locator('.milkdown-list-item-block', { hasText: 'buy nails' }).waitFor()
})

test('a web picture is not fetched, and nothing else is either', async () => {
  writeFileSync(join(h.root, 'Home/Web.md'), '![x](https://example.com/track.png)\n\nInline ![y](//example.org/a.gif) and <img src="https://example.net/b.png">\n\n[a link](https://example.com/)\n')
  await openNote(page, h.base, 'Home/Web.md')
  await page.waitForTimeout(800)
  assert.ok(await page.locator('.ProseMirror img').first().evaluate((i) => decodeURIComponent(i.src).includes('Picture on example.com: not loaded')))
  // Even a script on the page can't reach out.
  const tried = await page.evaluate(async () => {
    const f = await fetch('https://example.com/').then(() => 'fetched', () => 'blocked')
    const i = await new Promise((r) => { const x = new Image(); x.onload = () => r('loaded'); x.onerror = () => r('blocked'); x.src = 'https://example.com/x.png' })
    return [f, i]
  })
  assert.deepEqual(tried, ['blocked', 'blocked'])
  assert.deepEqual(h.offsite, [])
  assert.equal(h.blocked.filter((b) => !b.includes('example.com')).length, 0, h.blocked.join('\n'))
  assert.deepEqual(h.errors, [])
})
