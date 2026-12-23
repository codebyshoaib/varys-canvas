// Leaving something with unsaved work in it: the work is saved, kept beside, or stays on the screen.
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openNote, RECT, row, start, until } from './harness.mjs'

let h, page, canvas
before(async () => {
  h = await start()
  mkdirSync(join(h.root, 'Home'), { recursive: true })
  canvas = (await h.call('POST', 'canvas', { folder: 'Home', title: 'Boards' })).body.path
  await h.call('POST', 'page', { canvas, title: 'Layout', doc: { elements: [RECT('a')] } })
})
after(() => h.stop())
beforeEach(async () => {
  await page?.context().close()
  for (const n of ['A', 'B']) writeFileSync(join(h.root, `Home/${n}.md`), `start ${n}\n`)
  page = await (await h.context()).newPage()
})
const type = async (text) => { await page.locator('.note-body .ProseMirror, .note-body textarea.plain').first().click(); await page.keyboard.press('Control+End'); await page.keyboard.type(text) }

for (const plain of [false, true]) {
  test(`words typed just before opening another note are saved${plain ? ' (plain)' : ''}`, async () => {
    if (plain) await page.addInitScript(() => localStorage.setItem('vcanvas:plain', '1'))
    await openNote(page, h.base, 'Home/A.md')
    await type('LAST')
    await row(page, 'B').click()
    await page.locator('.crumbs', { hasText: 'Home / B' }).waitFor()
    assert.ok(await until(() => /LAST/.test(h.read('Home/A.md'))), h.read('Home/A.md'))
    assert.equal(h.read('Home/B.md'), 'start B\n')
  })
}

test('words typed just before opening a board are saved', async () => {
  await openNote(page, h.base, 'Home/A.md')
  await row(page, 'Boards').locator('.chev, .label').first().click()
  await openNote(page, h.base, 'Home/A.md')
  await type('LAST')
  await page.evaluate((c) => { location.hash = '#/' + c + '/layout' }, canvas)
  await page.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length === 1)
  assert.ok(await until(() => /LAST/.test(h.read('Home/A.md'))), h.read('Home/A.md'))
})

test('a note renamed elsewhere while words are unsaved: the words become a note of their own', async () => {
  await openNote(page, h.base, 'Home/A.md')
  await type('LAST')
  renameSync(join(h.root, 'Home/A.md'), join(h.root, 'Home/Moved.md'))
  assert.ok(await until(() => /LAST/.test(h.read('Home/A (mine).md') || h.read('Home/A.md') || ''), 9000), 'kept')
  assert.equal(h.read('Home/Moved.md'), 'start A\n')
})

test('Back, with the question about a clash open, keeps both versions', async () => {
  await openNote(page, h.base, 'Home/B.md')
  await row(page, 'A').click()
  await page.locator('.crumbs', { hasText: 'Home / A' }).waitFor()
  await page.waitForFunction(() => window.__vcanvasNote?.text() === 'start A\n')
  await type('MINE')
  writeFileSync(join(h.root, 'Home/A.md'), 'theirs\n')
  await page.getByRole('dialog', { name: 'This note changed on disk' }).waitFor()
  const other = h.read('Home/A (mine).md')
  await page.goBack()
  await page.locator('.crumbs', { hasText: 'Home / B' }).waitFor()
  assert.equal(h.read('Home/A.md'), 'theirs\n')
  assert.ok(await until(() => [h.read('Home/A (mine).md'), h.read('Home/A (mine) 2.md')].some((t) => t && t !== other && /MINE/.test(t))), 'mine is kept')
})

test('a page dropped with the question open asks again when it is back', async () => {
  await openNote(page, h.base, 'Home/A.md')
  await type('MINE')
  writeFileSync(join(h.root, 'Home/A.md'), 'theirs\n')
  const d = page.getByRole('dialog', { name: 'This note changed on disk' })
  await d.waitFor()
  const again = await page.context().newPage() // the same storage, as after Safari drops a tab
  await page.close()
  page = again
  await page.goto(h.base + '/#/Home/A.md')
  await page.getByRole('dialog', { name: 'This note changed on disk' }).getByRole('button', { name: 'Keep mine' }).click()
  assert.ok(await until(() => /MINE/.test(h.read('Home/A.md'))), h.read('Home/A.md'))
})

test('a board that cannot be saved stays on the screen until it can', async () => {
  await page.goto(h.base + '/#/' + canvas + '/layout')
  await page.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length === 1)
  await page.waitForTimeout(400)
  await page.route('**/api/page?*', (r) => (r.request().method() === 'PUT' ? r.abort() : r.continue()))
  await page.getByRole('button', { name: 'Sticky note' }).click()
  await page.locator('textarea.excalidraw-wysiwyg').waitFor()
  await page.keyboard.type('hold on')
  await page.keyboard.press('Escape')
  await row(page, 'A').click()
  await page.locator('.toast', { hasText: 'can’t reach the laptop' }).waitFor({ timeout: 8000 })
  assert.ok((await page.evaluate(() => window.__vcanvas.api().getSceneElements().length)) > 1, 'still there')
  assert.match(await page.evaluate(() => location.hash), /layout$/)
  await page.unroute('**/api/page?*')
  assert.ok(await until(() => /hold on/.test(h.read(canvas + '/layout.excalidraw')), 9000), 'saved after')
  await row(page, 'A').click()
  await page.locator('.crumbs', { hasText: 'Home / A' }).waitFor()
})
