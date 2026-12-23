// End to end, in a real Chrome against a real `vcanvas serve` on a temporary root:
// load, autosave to the file, git commit, an agent's new page and rewrite, the conflict prompt,
// export, the /canvas prefix, the phone drawer, and no request ever leaving localhost.
//
//   VCANVAS_BIN=../target/release/vcanvas CHROME_PATH=/usr/bin/google-chrome npm run e2e
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const BIN = process.env.VCANVAS_BIN || join(repo, 'target/release/vcanvas')
const OUT = join(repo, 'test/out')
mkdirSync(OUT, { recursive: true })
const tmp = mkdtempSync(join(tmpdir(), 'vcanvas-e2e-'))
const root = join(tmp, 'root')
const env = { ...process.env, HOME: tmp, VCANVAS_STATE: join(tmp, 'state'), VCANVAS_COMMIT_IDLE_SECS: '2' }
const PORT = 20000 + Math.floor(Math.random() * 20000)
const BASE = `http://127.0.0.1:${PORT}`
const vc = (...args) => execFileSync(BIN, ['--root', root, ...args], { env, encoding: 'utf8' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hashOf = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const TASK_FILE = join(root, 'Varys/varys-task-flow/task-flow.excalidraw')
const git = (...a) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' })

let server, browser, ctx, page
const offsite = []

async function waitFor(fn, ms = 5000, step = 50) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) return null
    await sleep(step)
  }
}

async function drawRect(p, x, y, w = 120, h = 70) {
  await p.mouse.click(x - 20, y - 20) // focus the canvas (an empty spot near where we draw)
  await p.keyboard.press('Escape')
  await p.keyboard.press('r')
  await p.mouse.move(x, y)
  await p.mouse.down()
  await p.mouse.move(x + w / 2, y + h / 2, { steps: 4 })
  await p.mouse.move(x + w, y + h, { steps: 4 })
  await p.mouse.up()
  await p.keyboard.press('Escape')
}

const sidebarLabel = (p, text) => p.locator('.sidebar .tree .label').getByText(text, { exact: true })

before(async () => {
  vc('seed')
  server = spawn(BIN, ['--root', root, 'serve', '--port', String(PORT)], { env, stdio: 'inherit' })
  assert.ok(await waitFor(async () => (await fetch(BASE + '/api/tree').catch(() => null))?.ok, 10000), 'server up')
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true })
  ctx = await browser.newContext({ viewport: { width: 1400, height: 800 }, acceptDownloads: true, colorScheme: 'light' })
  ctx.on('request', (r) => {
    const u = new URL(r.url())
    if (['data:', 'blob:'].includes(u.protocol)) return
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) offsite.push(r.url())
  })
  page = await ctx.newPage()
})

after(async () => {
  await browser?.close()
  server?.kill()
  rmSync(tmp, { recursive: true, force: true })
})

test('loads the seed folders and the task-flow board', async () => {
  await page.goto(BASE + '/')
  for (const f of ['Ideas', 'Projects', 'Varys']) await sidebarLabel(page, f).waitFor()
  // One page: the canvas is the board, with no level under it.
  await page.locator('.row.active .label', { hasText: /^Varys task flow$/ }).waitFor()
  await page.locator('.crumbs', { hasText: /^Varys › Varys task flow$/ }).waitFor()
  assert.equal(await sidebarLabel(page, 'Task flow').count(), 0)
  await page.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length > 20)
  await page.waitForTimeout(800)
  assert.equal(await page.textContent('[data-testid=status]'), 'Saved')
  await page.screenshot({ path: join(OUT, '1-loaded.png') })
})

test('an edit reaches the file within about a second, then a git commit', async () => {
  const before = hashOf(TASK_FILE)
  const commits0 = Number(git('rev-list', '--count', 'HEAD').trim())
  await drawRect(page, 560, 640)
  const t0 = Date.now()
  await page.locator('[data-testid=status]', { hasText: 'Not saved yet' }).waitFor({ timeout: 2000 }).catch(() => {})
  const changed = await waitFor(() => hashOf(TASK_FILE) !== before, 4000, 25)
  const took = Date.now() - t0
  assert.ok(changed, 'the file changed')
  assert.ok(took < 1600, `saved in ${took} ms`)
  const doc = JSON.parse(readFileSync(TASK_FILE, 'utf8'))
  assert.equal(doc.type, 'excalidraw')
  assert.equal(doc.elements.filter((e) => e.type === 'rectangle').length, 5, 'four boxes and the new one')
  await page.locator('[data-testid=status]', { hasText: 'Saved' }).waitFor()
  console.log(`# autosave reached the file in ${took} ms`)
  // The committer (idle window shortened to 2 s for the test) records it with who changed it.
  const committed = await waitFor(() => Number(git('rev-list', '--count', 'HEAD').trim()) > commits0, 10000, 250)
  assert.ok(committed, 'a commit')
  assert.match(git('log', '-1', '--format=%s'), /operator: Varys\/Varys task flow › Task flow/)
})

const SKELETON = [
  { type: 'rectangle', id: 'q', x: 0, y: 0, width: 200, height: 90, backgroundColor: '#e7f5ff', strokeColor: '#1971c2', label: { text: 'Queued' } },
  { type: 'rectangle', id: 'r', x: 320, y: 0, width: 200, height: 90, backgroundColor: '#f8f0fc', strokeColor: '#9c36b5', label: { text: 'Running' } },
  { type: 'ellipse', id: 'd', x: 640, y: 0, width: 200, height: 90, backgroundColor: '#ebfbee', strokeColor: '#2f9e44', label: { text: 'Done' } },
  { type: 'arrow', id: 'a1', x: 200, y: 45, start: { id: 'q' }, end: { id: 'r' } },
  { type: 'arrow', id: 'a2', x: 520, y: 45, start: { id: 'r' }, end: { id: 'd' }, label: { text: 'q done' } },
]

test("an agent's new page shows in the open sidebar", async () => {
  const f = join(tmp, 'states.json')
  writeFileSync(f, JSON.stringify(SKELETON))
  const out = vc('page', 'Varys/Varys task flow', 'Agent: queue states', '--from', f)
  assert.match(out, /added page "Agent: queue states" \(3 shapes, 2 arrows/)
  await sidebarLabel(page, 'Agent: queue states').waitFor({ timeout: 5000 })
  await sidebarLabel(page, 'Task flow').waitFor() // two pages now: both are listed under it
  await page.locator('.row', { hasText: 'Agent: queue states' }).locator('.tag', { hasText: 'agent' }).waitFor()
  await page.screenshot({ path: join(OUT, '2-agent-page-in-sidebar.png') })
})

test("an agent's rewrite reloads a clean page with a note", async () => {
  await sidebarLabel(page, 'Agent: queue states').click()
  await page.locator('.crumbs .here', { hasText: 'Agent: queue states' }).waitFor()
  await page.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length >= 5)
  await page.waitForTimeout(600)
  const f = join(tmp, 'states2.json')
  writeFileSync(f, JSON.stringify([...SKELETON, { type: 'text', id: 'note', x: 0, y: 140, text: 'Rewritten by an agent', fontSize: 20 }]))
  vc('write', 'Varys/Varys task flow/Agent: queue states', '--from', f)
  await page.locator('.toast', { hasText: 'Updated by an agent' }).waitFor({ timeout: 5000 })
  assert.ok(await page.evaluate(() => window.__vcanvas.api().getSceneElements().some((e) => e.text === 'Rewritten by an agent')))
  assert.equal(await page.evaluate(() => window.__vcanvas.state().dirty), false)
  await page.screenshot({ path: join(OUT, '3-reloaded-after-agent-write.png') })
})

test('an agent write over unsaved edits asks which to keep', async () => {
  await page.locator('.toast').waitFor({ state: 'detached', timeout: 6000 }).catch(() => {})
  const file = join(root, 'Varys/varys-task-flow/agent-queue-states.excalidraw')
  const theirs = JSON.parse(readFileSync(file, 'utf8'))
  theirs.elements = theirs.elements.filter((e) => e.id !== 'note')
  const f = join(tmp, 'theirs.excalidraw')
  writeFileSync(f, JSON.stringify(theirs))
  await drawRect(page, 900, 620)
  vc('write', 'Varys/Varys task flow/Agent: queue states', '--from', f) // a full document: no conversion, lands at once
  const dlg = page.getByRole('dialog', { name: 'This page changed on disk' })
  await dlg.waitFor({ timeout: 4000 })
  await page.screenshot({ path: join(OUT, '4-conflict-prompt.png') })
  await dlg.getByRole('button', { name: 'Keep both (theirs as a new page)' }).click()
  await sidebarLabel(page, 'Agent: queue states (theirs)').waitFor({ timeout: 5000 })
  await page.locator('[data-testid=status]', { hasText: 'Saved' }).waitFor()
  const mine = JSON.parse(readFileSync(file, 'utf8'))
  assert.ok(mine.elements.some((e) => e.id === 'note'), 'my version kept on the page')
  assert.equal(mine.elements.filter((e) => e.type === 'rectangle').length, 3, 'with my new box')
  const meta = JSON.parse(readFileSync(join(root, 'Varys/varys-task-flow/canvas.json'), 'utf8'))
  assert.deepEqual(meta.pages.map((p) => p.title), ['Task flow', 'Agent: queue states', 'Agent: queue states (theirs)'])
})

test('Export downloads PNG, SVG and .excalidraw with nothing from outside', async () => {
  await sidebarLabel(page, 'Task flow').click()
  await page.locator('.crumbs .here', { hasText: /^Task flow$/ }).waitFor()
  await page.waitForTimeout(500)
  const grab = async (item) => {
    await page.getByRole('button', { name: 'More for this board' }).click()
    if (item === 'Save as PNG image') await page.screenshot({ path: join(OUT, '5-export-menu.png') })
    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: item }).click()])
    return { name: dl.suggestedFilename(), bytes: readFileSync(await dl.path()) }
  }
  const png = await grab('Save as PNG image')
  assert.equal(png.name, 'Task flow.png')
  assert.equal(png.bytes.subarray(1, 4).toString(), 'PNG')
  const svg = await grab('Save as SVG image')
  const s = svg.bytes.toString()
  assert.ok(s.includes('data:font/woff2;base64,'), 'fonts inlined')
  assert.deepEqual([...s.matchAll(/https?:\/\/[^"' )]+/g)].map((m) => m[0]).filter((u) => !u.startsWith('http://www.w3.org/')), [])
  const ex = await grab('Save as .excalidraw file')
  assert.equal(JSON.parse(ex.bytes.toString()).type, 'excalidraw')
})

test('the same app answers under /canvas/', async () => {
  const p = await ctx.newPage()
  await p.goto(BASE + '/canvas/#/Varys/varys-task-flow/task-flow')
  await p.locator('.crumbs .here', { hasText: 'Task flow' }).waitFor()
  await p.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length > 20)
  await p.close()
})

test('on a phone the sidebar is a drawer', async () => {
  const p = await ctx.newPage()
  await p.setViewportSize({ width: 390, height: 844 })
  await p.goto(BASE + '/#/Varys/varys-task-flow/task-flow')
  await p.waitForFunction(() => window.__vcanvas?.api()?.getSceneElements().length > 20)
  await p.waitForTimeout(600)
  assert.equal(await p.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().right <= 0), true, 'drawer closed')
  await p.screenshot({ path: join(OUT, '6-phone.png') })
  await p.getByRole('button', { name: 'Folders' }).click()
  await p.waitForTimeout(400)
  assert.equal(await p.locator('.sidebar').evaluate((el) => el.getBoundingClientRect().left >= 0), true, 'drawer open')
  await p.screenshot({ path: join(OUT, '7-phone-drawer.png') })
  await p.close()
})

test('the sidebar: new folder, rename, move, drag, search, delete', async () => {
  const p = page
  const exists = (rel) => { try { readFileSync(join(root, rel)); return true } catch { return false } }
  const rowMenu = async (label, item) => {
    const row = p.locator('.sidebar .tree .row').filter({ has: p.locator('.label').getByText(label, { exact: true }) })
    await row.hover()
    await row.locator('.dots').click()
    await p.getByRole('menuitem', { name: item }).click()
  }
  await p.getByRole('button', { name: 'New folder' }).click()
  await p.getByRole('dialog').locator('input').fill('Scratch')
  await p.getByRole('button', { name: 'Make it' }).click()
  await sidebarLabel(p, 'Scratch').waitFor()
  // Rename a canvas: the title changes, the files stay.
  await rowMenu('Varys task flow', 'Rename')
  await p.getByRole('dialog').locator('input').fill('Varys flow')
  await p.getByRole('button', { name: 'Rename' }).click()
  await sidebarLabel(p, 'Varys flow').waitFor()
  assert.ok(exists('Varys/varys-task-flow/task-flow.excalidraw'))
  await p.locator('.crumbs', { hasText: 'Varys › Varys flow › Task flow' }).waitFor()
  // Move to… a folder: the directory moves, the open page follows.
  await rowMenu('Varys flow', 'Move to…')
  await p.getByRole('dialog').locator('select').selectOption({ label: 'Scratch' })
  await p.getByRole('button', { name: 'Move' }).click()
  await waitFor(() => exists('Scratch/varys-task-flow/task-flow.excalidraw'))
  await p.waitForFunction(() => location.hash.startsWith('#/Scratch/varys-task-flow'))
  await p.locator('.crumbs', { hasText: 'Scratch › Varys flow › Task flow' }).waitFor()
  await p.waitForTimeout(500)
  await p.screenshot({ path: join(OUT, '8-moved.png') })
  // Drag it back onto Varys.
  const from = await sidebarLabel(p, 'Varys flow').boundingBox()
  const to = await sidebarLabel(p, 'Varys').boundingBox()
  await p.mouse.move(from.x + 10, from.y + from.height / 2)
  await p.mouse.down()
  await p.mouse.move(from.x + 20, from.y + 20, { steps: 5 })
  await p.mouse.move(to.x + 10, to.y + to.height / 2, { steps: 10 })
  await p.mouse.up()
  assert.ok(await waitFor(() => exists('Varys/varys-task-flow/task-flow.excalidraw')), 'dragged back')
  // Search by name.
  await p.getByRole('button', { name: 'Search' }).click()
  await p.getByLabel('Search names and text').fill('queue')
  await p.locator('.section-h', { hasText: 'Names' }).waitFor()
  assert.equal(await p.locator('.section', { has: p.locator('.section-h', { hasText: 'Names' }) }).locator('.hit').count(), 2)
  await p.screenshot({ path: join(OUT, '9-search.png') })
  await p.keyboard.press('Escape')
  await p.getByLabel('Search names and text').waitFor({ state: 'detached' })
  // Delete a page: gone from disk, kept in git.
  await rowMenu('Agent: queue states (theirs)', 'Delete')
  await p.getByRole('button', { name: 'Delete' }).click()
  await sidebarLabel(p, 'Agent: queue states (theirs)').waitFor({ state: 'detached' })
  assert.ok(!exists('Varys/varys-task-flow/agent-queue-states-theirs.excalidraw'))
  assert.match(git('log', '--format=%s'), /Deleted Varys flow › Agent: queue states \(theirs\)/)
  // The canvas title goes back for the rest of the run.
  await rowMenu('Varys flow', 'Rename')
  await p.getByRole('dialog').locator('input').fill('Varys task flow')
  await p.getByRole('button', { name: 'Rename' }).click()
  await sidebarLabel(p, 'Varys task flow').waitFor()
})

test('the browser never asked anything off localhost', () => {
  assert.deepEqual(offsite, [])
})
