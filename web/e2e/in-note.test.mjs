// Boards inside a note, as the operator uses them: draw in the text, full size and back to the same
// place, a new board from the / menu, the same board open twice, and a way back from everywhere.
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { drag, drawing, openNote, OUT, RECT, row, search, start, status, until } from './harness.mjs'

let h, page, layout
const LAYOUT = 'Home/shed-layout/page-1.excalidraw'
const TEXT = `# Shed\n\n${'Some words to scroll past.\n\n'.repeat(18)}Before the board.\n\n![[Shed layout/Page 1]]\n\nAfter the board.\n\n${'And more words below.\n\n'.repeat(18)}`
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64')
before(async () => {
  h = await start()
  mkdirSync(join(h.root, 'Home'), { recursive: true })
  layout = (await h.call('POST', 'canvas', { folder: 'Home', title: 'Shed layout' })).body
})
after(() => h.stop())
const els = (rel = LAYOUT) => JSON.parse(h.read(rel)).elements.filter((e) => !e.isDeleted)
const put = async (elements) => {
  const at = `page?canvas=${encodeURIComponent(layout.path)}&page=page-1`
  const { hash } = (await h.call('GET', at)).body
  await h.call('PUT', at, { doc: { elements }, base: hash })
}
beforeEach(async () => {
  await page?.context().close()
  writeFileSync(join(h.root, 'Home/Shed.md'), TEXT)
  writeFileSync(join(h.root, 'Home/Other.md'), 'Other words\n')
  await put([RECT('a'), RECT('b', 400)])
  page = await (await h.context()).newPage()
})
const top = (p = page) => p.evaluate(() => document.querySelector('.note-scroll').scrollTop)
const openShed = async (p = page) => {
  await openNote(p, h.base, 'Home/Shed.md')
  await p.locator('.board-pic img').waitFor()
  await p.locator('.board-embed').scrollIntoViewIfNeeded()
}
const click = async () => { await page.locator('.board-pic').click(); await drawing(page); return page.locator('.board-frame').boundingBox() }
const closed = (p = page) => p.locator('.board-frame').waitFor({ state: 'detached' })
const shapes = (p = page) => p.evaluate(() => window.__vcanvas.api().getSceneElements().length)
const TALL = [RECT('a'), { ...RECT('b'), y: 700 }]
const hash = (p = page) => p.evaluate(() => location.hash)

test('a click on the board draws on it in the text; Esc goes back to writing', async () => {
  await openShed()
  const b = await click()
  assert.equal(await hash(), '#/Home/Shed.md', 'still on the note')
  await drag(page, b.x + 60, b.y + 250)
  await page.keyboard.press('Escape')
  await closed()
  assert.equal(els().length, 3, 'saved to the same file')
  assert.equal(h.read('Home/Shed.md'), TEXT, 'the note is as it was')
  await page.keyboard.type('Typed. ')
  assert.ok(await until(() => h.read('Home/Shed.md').includes('\nTyped. After the board.')), 'the caret is on the line after')
  assert.ok(h.read('Home/Shed.md').includes('![[Shed layout/Page 1]]'))
})

test('a click outside the board goes back to writing, with the last stroke saved', async () => {
  await openShed()
  const b = await click()
  await page.screenshot({ path: join(OUT, 'board-in-note.png') })
  await drag(page, b.x + 60, b.y + 250)
  await page.locator('.ProseMirror p', { hasText: 'Before the board.' }).click()
  await closed()
  assert.equal(els().length, 3)
  await page.keyboard.press('End')
  await page.keyboard.type(' Yes')
  assert.ok(await until(() => h.read('Home/Shed.md').includes('Before the board. Yes')))
})

test('a tall board has its buttons too, and fits', async () => {
  await put(TALL)
  await openShed()
  const b = await click()
  assert.ok(b.height > 540, 'taller than Excalidraw’s small layout')
  await page.waitForTimeout(500)
  await page.screenshot({ path: join(OUT, 'board-tall.png') })
  for (const n of ['Sticky note', 'Full size', 'Done']) assert.ok(await page.locator('.frame-bar').getByRole('button', { name: n }).isVisible(), n)
  await page.locator('.frame-bar').getByRole('button', { name: 'Sticky note' }).click()
  await page.locator('textarea.excalidraw-wysiwyg').waitFor()
  await page.keyboard.type('buy nails')
  await page.locator('.frame-bar').getByRole('button', { name: 'Done' }).click()
  await closed()
  assert.ok(els().some((e) => e.text === 'buy nails'), 'the words being typed are kept')
})

test('looking at a board, or drawing and undoing it, changes no file', async () => {
  const now = () => [h.read(LAYOUT), h.read('Home/shed-layout/canvas.json'), statSync(join(h.root, LAYOUT)).mtimeMs]
  await openShed()
  const was = now()
  let b = await click()
  await page.mouse.click(b.x + 60, b.y + 300)
  await page.waitForTimeout(1300)
  await page.keyboard.press('Escape')
  await closed()
  b = await click()
  await drag(page, b.x + 60, b.y + 250)
  await page.keyboard.press('Control+z')
  await page.waitForTimeout(1300)
  await page.keyboard.press('Escape')
  await closed()
  await page.goto(`${h.base}/#/Home/shed-layout/page-1`)
  await page.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length === 2)
  await page.waitForTimeout(1500)
  assert.deepEqual(now(), was)
})

test('full size and back: the same note at the same place', async () => {
  await openShed()
  const b = await click()
  await page.waitForTimeout(400) // the board slides into view
  const t0 = await top()
  assert.ok(t0 > 100, 'the note is scrolled')
  const small = await page.locator('.board-frame').boundingBox()
  await page.locator('.frame-bar').getByRole('button', { name: 'Full size' }).click()
  await page.locator('.board-frame.full').waitFor()
  const full = await page.locator('.board-frame').boundingBox()
  assert.ok(full.width > small.width + 100 && full.height > 700, JSON.stringify(full))
  await page.locator('.crumbs', { hasText: 'Home › Shed › Shed layout' }).waitFor()
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(OUT, 'board-full.png') })
  await drag(page, full.x + 300, full.y + 480)
  await page.getByRole('button', { name: 'Done' }).click()
  await closed()
  assert.equal(els().length, 3)
  assert.equal(await top(), t0)
  assert.equal(await hash(), '#/Home/Shed.md')

  // Each way back: the named button, the path, the browser's Back, Alt+Left, Esc.
  for (const back of [
    () => page.getByRole('button', { name: 'Back to Shed' }).click(),
    () => page.locator('.crumb', { hasText: /^Shed$/ }).click(),
    () => page.goBack(),
    () => page.keyboard.press('Alt+ArrowLeft'),
    () => page.keyboard.press('Escape'),
  ]) {
    await page.locator('.board-embed').hover()
    await page.locator('.board-tools').getByRole('button', { name: 'Full size' }).click()
    await drawing(page)
    await page.waitForTimeout(150)
    await back()
    await closed()
    assert.equal(await top(), t0, String(back))
    assert.equal(await hash(), '#/Home/Shed.md')
  }
  await page.keyboard.press('Alt+ArrowRight')
  await page.locator('.board-frame.full').waitFor()
  await page.reload()
  await page.locator('.board-frame.full').waitFor() // its address opens it again
  await page.getByRole('button', { name: 'Done' }).click()
  await closed()
})

test('/board makes a new, empty board in the text, ready to draw on', async () => {
  await openNote(page, h.base, 'Home/Other.md')
  for (const [n, name] of [[1, 'Other board'], [2, 'Other board 2']]) {
    await page.locator('.ProseMirror p').last().click()
    await page.keyboard.press('Control+End')
    await page.keyboard.press('Enter')
    await page.keyboard.type('/board')
    await page.waitForTimeout(150)
    await page.keyboard.press('Enter')
    await drawing(page)
    assert.equal(await page.getByRole('dialog').count(), 0, 'nothing is asked')
    const b = await page.locator('.board-frame').boundingBox()
    await drag(page, b.x + 200, b.y + 150)
    await page.keyboard.press('Escape')
    await closed()
    assert.equal(els(`Home/${n === 1 ? 'other-board' : 'other-board-2'}/page-1.excalidraw`).length, 1)
    assert.ok(await until(() => h.read('Home/Other.md').includes(`\n![[${name}/Page 1]]\n`)), h.read('Home/Other.md'))
    await row(page, name).waitFor()
  }
})

test('the same board in a note and on another screen: the change arrives, nothing is written over', async () => {
  const other = await (await h.context()).newPage()
  await other.goto(`${h.base}/#/Home/shed-layout/page-1`)
  await other.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length === 2)
  await other.waitForTimeout(400)
  await openShed()
  const b = await click()
  await drag(page, b.x + 60, b.y + 250)
  await other.waitForFunction(() => window.__vcanvas.api().getSceneElements().length === 3) // it is there without asking
  await other.mouse.click(700, 700)
  await drag(other, 500, 600)
  await page.waitForFunction(() => window.__vcanvas.api().getSceneElements().length === 4)
  assert.ok(await until(() => els().length === 4))

  // Both draw before either has saved: the second is asked, and both versions stay.
  await page.waitForTimeout(300)
  await Promise.all([page, other].map((p) => p.route('**/api/page?*', async (r) => { if (r.request().method() === 'PUT') await new Promise((f) => setTimeout(f, 500)); await r.continue() })))
  await Promise.all([drag(page, b.x + 60, b.y + 330), drag(other, 700, 600)])
  const asks = await until(async () => { for (const p of [page, other]) if (await p.getByRole('dialog', { name: 'This page changed on disk' }).count()) return p }, 8000)
  assert.ok(asks, 'one of them is asked')
  assert.equal(els().length, 5)
  await asks.getByRole('button', { name: 'Keep both' }).click()
  assert.ok(await until(() => h.read('Home/shed-layout/shed-layout-theirs.excalidraw')))
  assert.equal(els('Home/shed-layout/shed-layout-theirs.excalidraw').length, 5)
  await until(() => els().length === 5)
  await h.call('POST', 'delete', { kind: 'page', path: layout.path, page: 'shed-layout-theirs' })
  await other.context().close()
})

test('the same board twice in one note, and in a tab: one editor at a time, all show the same', async () => {
  writeFileSync(join(h.root, 'Home/Shed.md'), 'One\n\n![[Shed layout]]\n\nTwo\n\n![[Shed layout/Page 1]]\n\nEnd\n')
  await openNote(page, h.base, 'Home/Shed.md')
  const pic = (n) => page.locator('.board-pic').nth(n)
  await pic(1).locator('img').waitFor()
  await pic(0).click()
  await drawing(page)
  const b = await page.locator('.board-frame').boundingBox()
  await drag(page, b.x + 60, b.y + 250)
  await pic(1).click() // from one to the other
  await until(async () => (await page.locator('.board-embed.editing').count()) === 1 && (await page.locator('.board-embed').nth(1).getAttribute('class')).includes('editing'))
  await drawing(page)
  assert.equal(await page.locator('.board-frame').count(), 1)
  assert.equal(await shapes(), 3, 'with what was just drawn on the other')
  await row(page, 'Shed layout').click() // straight to its own tab
  await page.waitForFunction(() => location.hash === '#/Home/shed-layout/page-1' && window.__vcanvas.api()?.getSceneElements().length === 3)
  await page.waitForTimeout(300)
  await page.mouse.click(700, 700)
  await drag(page, 500, 600)
  await page.getByRole('tab', { name: 'Shed', exact: true }).click()
  await pic(0).locator('img').waitFor()
  assert.equal(els().length, 4, 'saved on leaving')
})

test('a board changed on the disk while it is drawn on in the note: it asks', async () => {
  await openShed()
  const b = await click()
  await page.route('**/api/page?*', (r) => (r.request().method() === 'PUT' ? r.abort() : r.continue()))
  await drag(page, b.x + 60, b.y + 250)
  await page.waitForTimeout(1200)
  await page.keyboard.press('Escape') // can't be saved: it stays open
  await page.locator('.toast', { hasText: 'isn’t saved' }).waitFor({ timeout: 9000 })
  assert.equal(await shapes(), 3)
  await put([RECT('c')])
  await page.unroute('**/api/page?*')
  const d = page.getByRole('dialog', { name: 'This page changed on disk' })
  await d.waitFor({ timeout: 8000 })
  assert.deepEqual(els().map((e) => e.id), ['c'], 'not written over')
  await d.getByRole('button', { name: 'Take theirs' }).click()
  await page.waitForFunction(() => window.__vcanvas.api().getSceneElements().length === 1)
})

test('a board opened from a note in its own tab says where it came from', async () => {
  await openShed()
  const t0 = await top()
  await page.locator('.board-embed').hover()
  await page.locator('.board-tools').getByRole('button', { name: 'More for this board' }).click()
  await page.getByRole('menuitem', { name: 'Open in its own tab' }).click()
  await page.locator('.crumbs', { hasText: 'Home › Shed › Shed layout' }).waitFor()
  await page.reload()
  await page.getByRole('button', { name: 'Back to Shed' }).click()
  await page.waitForFunction(() => window.__vcanvasNote?.text() != null)
  assert.ok(await until(async () => Math.abs((await top()) - t0) < 2), `${t0} ${await top()}`)
  await page.locator('.crumb', { hasText: 'Home' }).click()
  await page.locator('.list-page .item', { hasText: 'Shed layout' }).waitFor()
})

test('tabs: one for each note and board, closed one by one, there after a reload', async () => {
  const names = () => page.locator('.tab .label').allTextContents()
  await openNote(page, h.base, 'Home/Shed.md')
  await row(page, 'Other').click()
  await page.locator('.crumbs', { hasText: 'Home › Other' }).waitFor()
  await row(page, 'Shed layout').click()
  await page.locator('.crumbs', { hasText: 'Home › Shed layout' }).waitFor()
  await row(page, 'Other').click()
  await page.locator('.tab.on', { hasText: 'Other' }).waitFor()
  assert.deepEqual(await names(), ['Shed', 'Other', 'Shed layout'])
  await page.goto(h.base + '/') // no address: what was open last
  await page.locator('.tab.on', { hasText: 'Other' }).waitFor()
  assert.deepEqual(await names(), ['Shed', 'Other', 'Shed layout'])
  await page.getByRole('button', { name: 'Close Other' }).click()
  await page.locator('.tab.on', { hasText: 'Shed layout' }).waitFor()
  await page.getByRole('button', { name: 'Close Shed', exact: true }).click()
  assert.deepEqual(await names(), ['Shed layout'])
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('button', { name: 'New note' }).waitFor()
  await page.locator('.list-page .item', { hasText: 'Other' }).click()
  await page.locator('.tab.on', { hasText: 'Other' }).waitFor()
  await page.goBack()
  await page.goBack()
  await page.locator('.tab.on', { hasText: 'Shed layout' }).waitFor()
  // A new name goes along to the tab.
  await h.call('POST', 'rename', { kind: 'canvas', path: layout.path, title: 'Shed plan' })
  await page.locator('.tab.on', { hasText: 'Shed plan' }).waitFor()
  await h.call('POST', 'rename', { kind: 'canvas', path: layout.path, title: 'Shed layout' })
})

test('an icon and a cover go into the note’s own file, and out again', async () => {
  writeFileSync(join(h.root, 'Home/Shed.md'), '---\ntags: [a]\n---\n\nWords\n')
  await openNote(page, h.base, 'Home/Shed.md')
  await page.getByRole('button', { name: 'Add icon' }).click()
  await page.locator('.icon-grid button').nth(3).click()
  await page.locator('.note-icon').waitFor()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Add cover' }).click()
  await (await chooser).setFiles({ name: 'sky.png', mimeType: 'image/png', buffer: PNG })
  assert.ok(await until(() => /^---\ntags: \[a\]\nicon: ".+"\ncover: "Shed\.assets\/sky-[0-9a-f]{8}\.png"\n---\n\nWords\n$/.test(h.read('Home/Shed.md'))), h.read('Home/Shed.md'))
  assert.ok(await until(() => page.locator('.note-cover img').evaluate((i) => i.naturalWidth > 0)))
  await page.getByLabel('Title').fill('Shed two')
  await page.keyboard.press('Enter')
  assert.ok(await until(() => /cover: "Shed%20two\.assets\//.test(h.read('Home/Shed two.md') || '')), 'the picture follows a new name')
  await page.waitForFunction(() => window.__vcanvasNote?.text() != null)
  assert.ok(await until(() => page.locator('.note-cover img').evaluate((i) => i.naturalWidth > 0).catch(() => false)))
  await page.locator('.note-cover').hover()
  await page.getByRole('button', { name: 'Remove' }).click()
  await page.getByRole('button', { name: 'Change icon' }).click()
  await page.getByRole('button', { name: 'Remove' }).click()
  assert.ok(await until(() => h.read('Home/Shed two.md') === '---\ntags: [a]\n---\n\nWords\n'), h.read('Home/Shed two.md'))
})

test('the outline goes to a heading; the sidebar hides and stays hidden', async () => {
  writeFileSync(join(h.root, 'Home/Shed.md'), `# Shed\n\n${'Words\n\n'.repeat(40)}## Roof\n\n${'Words\n\n'.repeat(40)}`)
  await openNote(page, h.base, 'Home/Shed.md')
  await page.locator('.outline-btn').click()
  await page.getByRole('menuitem', { name: 'Roof' }).click()
  assert.ok(await until(async () => (await page.locator('.ProseMirror h2').boundingBox()).y < 140))
  await page.getByRole('button', { name: 'Hide the sidebar' }).click()
  await page.reload()
  await page.getByRole('button', { name: 'Show the sidebar' }).waitFor()
  assert.equal(await page.locator('.sidebar').isVisible(), false)
  await page.getByRole('button', { name: 'Show the sidebar' }).click()
  await row(page, 'Shed').waitFor()
})

for (const scheme of ['light', 'dark']) {
  test(`on the phone, ${scheme}: a tap opens the board at full size, and Back is always there`, async () => {
    const c = await h.context({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: scheme })
    const p = await c.newPage()
    const back = p.getByRole('button', { name: 'Back', exact: true })
    await openShed(p)
    assert.equal(await p.locator('.tabs').count(), 0)
    assert.ok(await back.isVisible())
    const t0 = await top(p)
    for (const out of [() => p.getByRole('button', { name: 'Done' }).tap(), () => p.goBack(), () => back.tap(), () => p.getByRole('button', { name: 'Back to Shed' }).tap()]) {
      await p.locator('.board-pic').tap()
      await p.locator('.board-frame.full.ready').waitFor()
      assert.ok(await back.isVisible())
      await p.waitForTimeout(200)
      await p.screenshot({ path: join(OUT, `phone-board-${scheme}.png`) })
      await out()
      await closed(p)
      assert.equal(await top(p), t0)
    }
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= 390), true)
    await p.getByRole('button', { name: 'Folders' }).tap()
    await row(p, 'Other').locator('.label').tap()
    await p.locator('.crumbs', { hasText: 'Other' }).waitFor()
    await back.tap()
    await p.waitForFunction(() => location.hash === '#/Home/Shed.md' && window.__vcanvasNote?.text() != null)
    assert.ok(await until(async () => Math.abs((await top(p)) - t0) < 2))
    await c.close()
  })
}

test('search is reached from the keyboard; nothing left the computer or was blocked', async () => {
  await openNote(page, h.base, 'Home/Other.md')
  await page.locator('.ProseMirror p').first().click()
  await page.keyboard.press('Control+k')
  await search(page, 'other words')
  await page.locator('.hit', { hasText: 'Other words' }).waitFor()
  await page.keyboard.press('Enter')
  await page.getByLabel('Search names and text').waitFor({ state: 'detached' })
  await status(page, 'Saved')
  assert.deepEqual(h.offsite, [])
  assert.deepEqual(h.blocked, [])
  assert.deepEqual(h.errors, [])
})
