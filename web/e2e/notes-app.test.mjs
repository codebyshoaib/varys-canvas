// Notes in the app: making, renaming, moving; two screens; clashes; an outage; the folder switch;
// search; live board pictures; sticky notes; the phone.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openNote, OUT, RECT, row, start, status, until } from './harness.mjs'

let h, ctx, page
before(async () => {
  h = await start()
  // A folder that is open to agents, as folders from before the switch are.
  await h.call('POST', 'folder', { name: 'Home' })
  await h.call('POST', 'private', { path: 'Home', private: false })
  ctx = await h.context()
  page = await ctx.newPage()
  await page.goto(h.base + '/')
})
after(() => h.stop())
const menu = async (p, label, item) => {
  // The list may move under the pointer (Recent grows), so hover again rather than wait.
  for (let i = 0; ; i++) {
    await row(p, label).hover()
    try { await row(p, label).locator('.dots').click({ timeout: 1000 }); break } catch (e) { if (i > 4) throw e }
  }
  await p.getByRole('menuitem', { name: item }).click()
}
const type = async (p, text) => { await p.locator('.ProseMirror').click(); await p.keyboard.press('Control+End'); await p.keyboard.type(text) }
const vc = (...a) => execFileSync(h.bin, ['--root', h.root, ...a], { env: h.env, encoding: 'utf8' })
const log = (root) => { try { return execFileSync('git', ['-C', root, 'log', '--format=%s'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return '' } }

test('a new note is made in a folder, typed in, saved and committed', async () => {
  await page.getByRole('button', { name: '+ New' }).click()
  await page.getByRole('menuitem', { name: 'New note' }).click()
  const d = page.getByRole('dialog')
  await d.locator('input').fill('Garden shed')
  await d.locator('select').selectOption({ label: 'Home' })
  await d.getByRole('button', { name: 'Make it' }).click()
  await page.locator('.crumbs', { hasText: 'Home / Garden shed' }).waitFor()
  await page.waitForFunction(() => window.__vcanvasNote?.text() != null)
  await type(page, 'Clear it out.')
  assert.ok(await until(() => h.read('Home/Garden shed.md') === 'Clear it out.\n'), JSON.stringify(h.read('Home/Garden shed.md')))
  assert.ok(await until(() => log(h.root).includes('operator: Home/Garden shed'), 9000, 250), log(h.root))
})

test('the title renames the file; the sidebar moves it; the open note follows', async () => {
  await page.getByLabel('Title').fill('Shed')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => location.hash === '#/Home/Shed.md')
  assert.equal(h.read('Home/Garden shed.md'), null)
  await page.waitForFunction(() => window.__vcanvasNote?.text() === 'Clear it out.\n')
  await type(page, ' More')
  await menu(page, 'Shed', 'Duplicate') // saves first
  await page.waitForFunction(() => location.hash === '#/Home/Shed%20copy.md')
  assert.equal(h.read('Home/Shed copy.md'), 'Clear it out. More\n')
  await menu(page, 'Shed copy', 'Delete')
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await row(page, 'Shed copy').waitFor({ state: 'detached' })
  assert.match(log(h.root), /Deleted Home\/Shed copy.md/)
})

test('two screens: a clean one takes the change, a changed one asks', async () => {
  const phone = await (await h.context()).newPage()
  await Promise.all([openNote(page, h.base, 'Home/Shed.md'), openNote(phone, h.base, 'Home/Shed.md')])
  await type(phone, '. From the phone')
  await page.locator('.ProseMirror', { hasText: 'From the phone' }).waitFor({ timeout: 6000 })
  assert.equal(await phone.locator('.toast').count(), 0, 'the screen that saved is left alone')
  // Something on the disk changes while this screen has words that aren't saved.
  await page.waitForTimeout(300)
  await type(page, ' mine')
  writeFileSync(join(h.root, 'Home/Shed.md'), 'Theirs\n')
  const d = page.getByRole('dialog', { name: 'This note changed on disk' })
  await d.waitFor()
  await page.screenshot({ path: join(OUT, 'note-conflict.png') })
  assert.equal(h.read('Home/Shed.md'), 'Theirs\n', 'not written over')
  await d.getByRole('button', { name: 'Keep both (theirs as a new note)' }).click()
  assert.ok(await until(() => h.read('Home/Shed (theirs).md') === 'Theirs\n' && /From the phone mine/.test(h.read('Home/Shed.md'))))
  await phone.context().close()
})

test('words typed while the laptop is away are kept, and saved when it is back', async () => {
  h.server.kill('SIGKILL')
  await type(page, ' offline words')
  await status(page, 'can’t reach the laptop')
  await h.serve()
  assert.ok(await until(() => /offline words/.test(h.read('Home/Shed.md')), 9000), 'saved after')
  await status(page, 'Saved')
})

test('a board in a note is drawn again when the board changes, and opens', async () => {
  const c = (await h.call('POST', 'canvas', { folder: 'Home', title: 'Shed boards' })).body
  await h.call('POST', 'page', { canvas: c.path, title: 'Layout', doc: { elements: [RECT('a')] } })
  writeFileSync(join(h.root, 'Home/With board.md'), 'Look:\n\n![[Shed boards/Layout]]\n\n![[Nowhere/Nothing]]\n')
  await openNote(page, h.base, 'Home/With board.md')
  const img = page.locator('.board-pic img')
  await img.waitFor()
  await page.locator('.board-pic', { hasText: 'There is no board called “Nowhere/Nothing”' }).waitFor()
  const w0 = await img.evaluate((i) => i.naturalWidth)
  const at = `page?canvas=${encodeURIComponent(c.path)}&page=layout`
  const { hash } = (await h.call('GET', at)).body
  await h.call('PUT', at, { doc: { elements: [RECT('a'), RECT('b', 400)] }, base: hash })
  assert.ok(await until(async () => (await img.evaluate((i) => i.naturalWidth)) > w0), 'the picture is the board as it is now')
  // A new title for the board: the note still finds it.
  await h.call('POST', 'rename', { kind: 'canvas', path: c.path, title: 'Boards of the shed' })
  await page.reload()
  await img.waitFor()
  await page.getByRole('button', { name: 'Open board' }).first().click()
  await page.locator('.crumbs', { hasText: 'Home / Boards of the shed / Layout' }).waitFor()
})

test('the Sticky note button puts a note on the board, ready to type in', async () => {
  await page.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length === 2)
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: 'Sticky note' }).click()
  await page.locator('textarea.excalidraw-wysiwyg').waitFor()
  await page.keyboard.type('measure the window')
  await page.keyboard.press('Escape')
  const saved = await until(() => {
    const els = JSON.parse(h.read('Home/shed-boards/layout.excalidraw')).elements
    return els.find((e) => e.type === 'text' && /measure/.test(e.text)) && els
  })
  const note = saved.find((e) => e.backgroundColor === '#ffec99' && e.id !== 'a' && e.id !== 'b')
  assert.equal(saved.find((e) => e.type === 'text').containerId, note.id)
  await page.screenshot({ path: join(OUT, 'board-sticky.png') })
})

test('new folders start private; the switch opens and closes them; vcanvas sees only open ones', async () => {
  await page.getByRole('button', { name: '+ New' }).click()
  await page.getByRole('menuitem', { name: 'New folder' }).click()
  await page.getByRole('dialog').locator('input').fill('Money')
  await page.getByText('New folders start private').waitFor()
  await page.getByRole('button', { name: 'Make it' }).click()
  await row(page, 'Money').locator('.lock', { hasText: 'private' }).waitFor()
  assert.ok(existsSync(join(h.privateRoot, 'Money')) && !existsSync(join(h.root, 'Money')))
  await h.call('POST', 'note', { folder: 'Money', title: 'Rent secret', text: 'the shelf cost 40' })
  await openNote(page, h.base, 'Money/Rent secret.md')
  assert.ok(!/Money|Rent/.test(vc('ls') + vc('ls', '--json')))

  await menu(page, 'Money', 'Who can read this…')
  const d = page.getByRole('dialog')
  await d.getByText('sent to Anthropic').waitFor()
  await page.screenshot({ path: join(OUT, 'folder-switch.png') })
  await d.getByRole('switch').click()
  await d.getByRole('button', { name: 'Let Varys read it' }).click()
  await row(page, 'Money').locator('.lock').waitFor({ state: 'detached' })
  assert.match(vc('ls'), /Rent secret/)
  await menu(page, 'Money', 'Who can read this…')
  await d.getByRole('switch').click()
  await d.getByText('Older versions stay in the open folders’ history').waitFor()
  await d.getByRole('button', { name: 'Make it private' }).click()
  await row(page, 'Money').locator('.lock').waitFor()
  assert.ok(!/Money|Rent/.test(vc('ls')))
  assert.equal(h.read('Money/Rent secret.md', h.privateRoot), 'the shelf cost 40')
  assert.ok(!(h.read('../state/recent.json') || '').includes('Money'))
})

test('search finds names, note text and board text, and opens what it found', async () => {
  await page.getByLabel('Search names and text').fill('shed')
  await page.locator('.found').waitFor()
  await page.getByLabel('Search names and text').fill('SHELF')
  await page.locator('.hit', { hasText: 'the shelf cost 40' }).waitFor()
  await page.getByLabel('Search names and text').fill('window')
  const hit = page.locator('.hit', { hasText: 'measure the window' })
  await hit.locator('mark', { hasText: 'window' }).waitFor()
  await page.screenshot({ path: join(OUT, 'search.png') })
  await hit.click()
  await page.locator('.crumbs', { hasText: 'Layout' }).waitFor()
})

for (const scheme of ['light', 'dark']) {
  test(`on the phone, ${scheme}: read, the bar above the keyboard, search`, async () => {
    const c = await h.context({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: scheme })
    // Chrome has no keyboard here: stand in for Safari's, which covers the page.
    await c.addInitScript(() => {
      const vv = new EventTarget()
      Object.assign(vv, { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 })
      Object.defineProperty(window, 'visualViewport', { value: vv })
      window.__keyboard = (up) => { vv.height = up ? 508 : 844; vv.dispatchEvent(new Event('resize')) }
    })
    const p = await c.newPage()
    await openNote(p, h.base, 'Home/With board.md')
    await p.locator('.board-pic img').waitFor()
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= 390), true, 'nothing sticks out')
    assert.equal(await p.locator('.note-bar').isVisible(), false)
    await p.screenshot({ path: join(OUT, `phone-note-${scheme}.png`) })
    await p.locator('.ProseMirror p').first().tap()
    await p.evaluate(() => window.__keyboard(true))
    const bar = p.getByRole('toolbar', { name: 'Formatting' })
    await bar.waitFor()
    const b = await bar.boundingBox()
    assert.ok(Math.abs(b.y + b.height - 508) <= 1, `the bar sits on the keyboard: ${JSON.stringify(b)}`)
    await p.keyboard.press('End')
    await p.keyboard.press('Enter')
    await bar.getByRole('button', { name: 'Checklist' }).tap()
    await p.keyboard.type(`from ${scheme}`)
    assert.ok(await until(() => new RegExp(`- \\[ \\] from ${scheme}`).test(h.read('Home/With board.md'))), h.read('Home/With board.md'))
    await p.screenshot({ path: join(OUT, `phone-bar-${scheme}.png`) })
    for (const n of ['Heading', 'Bold', 'Table', 'Board', 'Picture', 'Undo']) assert.ok((await bar.getByRole('button', { name: n }).boundingBox()).height >= 44)
    await bar.getByRole('button', { name: 'Done' }).tap()
    await bar.waitFor({ state: 'hidden' })
    await p.evaluate(() => window.__keyboard(false))
    await p.getByRole('button', { name: 'Folders' }).tap()
    await p.waitForTimeout(300)
    await p.screenshot({ path: join(OUT, `phone-drawer-${scheme}.png`) })
    await p.getByLabel('Search names and text').fill('shelf')
    await p.locator('.hit').first().waitFor()
    await p.screenshot({ path: join(OUT, `phone-search-${scheme}.png`) })
    await c.close()
  })
}

test('dark at 1280, and nothing left the computer or was blocked', async () => {
  const c = await h.context({ colorScheme: 'dark' })
  const p = await c.newPage()
  await openNote(p, h.base, 'Home/With board.md')
  await p.locator('.board-pic img').waitFor()
  await p.waitForTimeout(300)
  await p.screenshot({ path: join(OUT, 'note-dark.png') })
  await c.close()
  assert.deepEqual(h.offsite, [])
  assert.deepEqual(h.blocked, [])
  assert.deepEqual(h.errors, [])
})
