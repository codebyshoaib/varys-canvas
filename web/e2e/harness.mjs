// A real `vcanvas serve` on a temporary root and a real Chrome, for one test file.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const BIN = process.env.VCANVAS_BIN || join(repo, 'target/release/vcanvas')
export const OUT = join(repo, 'test/out')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function until(fn, ms = 6000, step = 40) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) return null
    await sleep(step)
  }
}

export async function start() {
  mkdirSync(OUT, { recursive: true })
  const tmp = mkdtempSync(join(tmpdir(), 'vcanvas-e2e-'))
  const root = join(tmp, 'root')
  mkdirSync(root)
  const env = { ...process.env, HOME: tmp, VCANVAS_STATE: join(tmp, 'state'), VCANVAS_COMMIT_IDLE_SECS: '2' }
  delete env.VCANVAS_VARYS // only the stand-in a test starts (fake-varys.mjs)
  const port = 20000 + Math.floor(Math.random() * 20000)
  const base = `http://127.0.0.1:${port}`
  const h = { tmp, root, privateRoot: root + '-private', env, base, bin: BIN, offsite: [], blocked: [], errors: [] }
  h.serve = async () => {
    h.server = spawn(BIN, ['--root', root, 'serve', '--port', String(port)], { env, stdio: 'ignore' })
    if (!(await until(async () => (await fetch(base + '/api/tree').catch(() => null))?.ok, 10000))) throw new Error('the server did not start')
  }
  h.call = async (method, path, body) => {
    const r = await fetch(base + '/api/' + path, { method, headers: { 'content-type': 'application/json', 'x-vcanvas': '1' }, body: body && JSON.stringify(body) })
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  h.read = (rel, from = root) => { try { return readFileSync(join(from, rel), 'utf8') } catch { return null } }
  await h.serve()
  h.browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true })
  h.context = async (opts = {}) => {
    const ctx = await h.browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light', acceptDownloads: true, ...opts })
    const outside = (r) => { const u = new URL(r.url()); return !['data:', 'blob:'].includes(u.protocol) && u.hostname !== '127.0.0.1' }
    ctx.on('request', (r) => { if (outside(r)) h.offsite.push(r.url()) })
    // One the policy stopped was never sent.
    ctx.on('requestfailed', (r) => { if (outside(r) && r.failure()?.errorText === 'csp') h.offsite.splice(h.offsite.indexOf(r.url()), 1) })
    await ctx.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => console.error('CSP ' + e.violatedDirective + ' ' + e.blockedURI)))
    ctx.on('console', (m) => { if (m.text().startsWith('CSP ')) h.blocked.push(m.text()) })
    ctx.on('weberror', (e) => h.errors.push(String(e.error()?.stack || e.error())))
    return ctx
  }
  h.stop = async () => {
    await h.browser?.close()
    h.server?.kill('SIGKILL')
    rmSync(tmp, { recursive: true, force: true })
  }
  return h
}

export const openNote = async (page, base, path) => {
  await page.goto(base + '/#/' + path.split('/').map(encodeURIComponent).join('/'))
  await page.waitForFunction(() => window.__vcanvasNote?.text() != null)
}
export const row = (page, text) => page.locator('.sidebar .tree .row').filter({ has: page.locator('.label').getByText(text, { exact: true }) })
export const newThing = async (page, item) => {
  await page.locator('.topbar').getByRole('button', { name: 'New', exact: true }).click()
  await page.getByRole('menuitem', { name: item }).click()
}
export const search = async (page, text) => {
  if (!(await page.getByLabel('Search names and text').isVisible())) await page.locator('.topbar').getByRole('button', { name: 'Search' }).click()
  await page.getByLabel('Search names and text').fill(text)
}
/** Drawing on the board in the open note: the editor is there and has the keyboard. */
export const drawing = (page) => page.locator('.board-frame.ready').waitFor({ timeout: 8000 })
export const drag = async (page, x, y, w = 120, h = 60) => {
  await page.keyboard.press('r')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + w, y + h, { steps: 6 })
  await page.mouse.up()
}
export const status = (page, text) => page.locator('[data-testid=status]', { hasText: text }).waitFor({ timeout: 6000 })

export const RECT = (id, x = 0) => ({ id, type: 'rectangle', x, y: 0, width: 200, height: 90, version: 1, versionNonce: 1, seed: 1, strokeColor: '#1e1e1e', backgroundColor: '#ffec99', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, angle: 0, groupIds: [], boundElements: null, isDeleted: false })
