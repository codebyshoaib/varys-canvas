// A goal's own note: made once, found again, its steps live under the title and never in the file.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { startVarys } from './fake-varys.mjs'
import { openNote, OUT, row, start, status, until } from './harness.mjs'

let h, v, ctx, page
before(async () => {
  h = await start()
  v = await startVarys(h.tmp)
  ctx = await h.context()
  ctx.setDefaultTimeout(8000)
  page = await ctx.newPage()
})
after(async () => { await v.stop(); await h.stop() })
const NOTE = 'Goals/Garden plot form.md'
const steps = (p) => p.locator('.goal ul').first().locator('li')
const box = (p, text) => p.locator('.goal li', { hasText: text }).locator('input')
const step = (n) => v.goals['goals/1'].steps.find((s) => s.n === n)
const openGoal = async (p, goal) => { await p.goto('about:blank'); await p.goto(`${h.base}/#/?goal=${goal}`); await p.waitForFunction(() => window.__vcanvasNote?.text() != null) }
const all = () => execFileSync('sh', ['-c', `cat "${h.root}"*/*/*.md; git -C "${h.root}" log -p 2>/dev/null | cat`], { encoding: 'utf8' })

test('without Varys a note is a note, and a goal’s address says why it can’t open', async () => {
  await h.call('POST', 'folder', { name: 'Home' })
  await h.call('POST', 'private', { path: 'Home', private: false })
  await h.call('POST', 'note', { folder: 'Home', title: 'Plain', text: 'x' })
  await openNote(page, h.base, 'Home/Plain.md')
  assert.equal(await page.locator('.goal').count(), 0)
  await page.goto('about:blank')
  await page.goto(h.base + '/#/?goal=goals/1')
  await page.getByRole('dialog').getByText('There is no Varys here').waitFor()
  assert.equal(existsSync(join(h.root, 'Goals')), false)
  v.link() // Varys gets installed while this runs
  await page.getByRole('dialog').getByRole('button', { name: 'Try again' }).click()
  await page.waitForFunction(() => location.hash === '#/Goals/Garden%20plot%20form.md')
})

test('the note has four headings and an empty board, and the steps under its title', async () => {
  await page.waitForFunction(() => window.__vcanvasNote?.text() != null)
  assert.deepEqual(await page.locator('.ProseMirror > h2').allTextContents(), ['Why this goal', 'Ideas', 'Decisions', 'Open questions'])
  await page.locator('.board-embed:not(.missing)').waitFor()
  assert.equal(await page.locator('.goal header .quiet').textContent().then((t) => /^1 of 6, by \d+ \w+/.test(t)), true)
  assert.deepEqual(await steps(page).locator('.step').allTextContents(), ['Order the seed trays', 'Measure the beds', 'Beds ready', 'Choose the seedswaiting on a neighbour', 'Plant out'])
  assert.match(await steps(page).first().locator('.day').textContent(), /, late$/)
  assert.equal(await page.locator('.goal .camp').count(), 1)
  assert.equal(await page.locator('.note-front').count(), 0, 'the goal’s line isn’t shown as a property')
  assert.equal(await page.getByRole('link', { name: 'Open in The Climb' }).getAttribute('href'), `http://localhost:${v.port}/#/lists/goals/1`)
  const [title, goal, text] = await Promise.all(['.note-title', '.goal', '.note-body'].map((s) => page.locator(s).boundingBox()))
  assert.ok(title.y + title.height <= goal.y && goal.y + goal.height <= text.y)
  await page.screenshot({ path: join(OUT, 'goal-desk.png') })
})

test('a tick goes to Varys and back again; one made there shows here', async () => {
  await box(page, 'Order the seed trays').click()
  await page.locator('.goal-said', { hasText: 'Ticked “Order the seed trays”.' }).waitFor()
  assert.equal(step(3).closed, true)
  assert.equal(await steps(page).count(), 4)
  await page.locator('.goal-said').getByRole('button', { name: 'Undo' }).click()
  await page.locator('.goal-said', { hasText: 'Undone.' }).waitFor()
  assert.equal(step(3).closed, false)
  step(7).closed = true
  assert.ok(await until(async () => (await steps(page).count()) === 4, 5000))
  await page.getByRole('button', { name: 'Show 2 done' }).click()
  await box(page, 'Plant out').click()
  await page.locator('.goal-said', { hasText: 'Open again' }).waitFor()
  assert.equal(step(7).closed, false)
  await page.getByRole('button', { name: 'Hide 1 done' }).click()
})

test('a step with open items under it asks first', async () => {
  await box(page, 'Measure the beds').click()
  await page.getByText('2 items under it are still open.').waitFor()
  assert.equal(step(4).closed, false)
  assert.equal(await box(page, 'Measure the beds').isChecked(), false)
  await page.screenshot({ path: join(OUT, 'goal-asks.png') })
  await page.locator('.goal-ask').getByRole('button', { name: 'Cancel' }).click()
  assert.equal(await page.locator('.goal-ask').count(), 0)
  await box(page, 'Measure the beds').click()
  await page.getByRole('button', { name: 'Tick them too' }).click()
  await page.locator('.goal-said', { hasText: 'Ticked “Measure the beds”.' }).waitFor()
  assert.equal(step(4).closed, true)
})

test('the keyboard ticks a step and is on Undo after it', async () => {
  await box(page, 'Beds ready').focus()
  await page.keyboard.press('Space')
  await page.locator('.goal-said', { hasText: 'Ticked “Beds ready”.' }).waitFor()
  assert.ok(await until(() => page.evaluate(() => document.activeElement?.textContent === 'Undo'), 2000))
  await page.keyboard.press('Enter')
  await page.locator('.goal-said', { hasText: 'Undone.' }).waitFor()
  assert.equal(step(5).closed, false)
})

test('writing goes on as in any note, and no step is ever in the file', async () => {
  await page.locator('.ProseMirror > h2').first().click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Time to do it properly.')
  await status(page, 'Saved')
  const text = await until(() => { const t = h.read(NOTE); return t.includes('properly') && t })
  assert.equal(text, '---\ngoal: "goals/1"\n---\n\n## Why this goal\n\nTime to do it properly.\n\n## Ideas\n\n![[Garden plot form board/Page 1]]\n\n## Decisions\n\n## Open questions\n')
  await page.getByRole('button', { name: 'Add icon' }).click()
  await page.locator('.icon-grid button, .icons button').first().click()
  assert.ok(await until(() => /^---\ngoal: "goals\/1"\nicon: /.test(h.read(NOTE))))
  await page.locator('.goal').waitFor()
})

test('the same goal opens the same note after both got other names', async () => {
  await page.getByLabel('Title').fill('Beds and seeds')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => location.hash === '#/Goals/Beds%20and%20seeds.md')
  await h.call('POST', 'move', { kind: 'note', path: 'Goals/Beds and seeds.md', dest: 'Home' })
  v.goals['goals/1'].text = 'The garden plot'
  const other = await ctx.newPage()
  await openGoal(other, 'goals/1')
  assert.equal(await other.evaluate(() => location.hash), '#/Home/Beds%20and%20seeds.md')
  await other.locator('.goal header').waitFor()
  await other.close()
  assert.equal(existsSync(join(h.root, 'Goals/The garden plot.md')), false)
})

test('Varys stops: the note and its board still save, and the steps come back by themselves', async () => {
  await openNote(page, h.base, 'Home/Beds and seeds.md')
  await page.locator('.goal header').waitFor()
  await v.stop()
  await page.getByText('Your steps are in Varys, and it isn’t answering.').waitFor({ timeout: 5000 })
  await page.screenshot({ path: join(OUT, 'goal-off.png') })
  await page.locator('.ProseMirror > h2').last().click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Who else?')
  assert.ok(await until(() => h.read('Home/Beds and seeds.md').includes('Who else?')))
  await v.start()
  await page.locator('.goal header').waitFor({ timeout: 5000 })
  v.goals['goals/1x'] = v.goals['goals/1']
  delete v.goals['goals/1']
  await page.getByText('This goal isn’t in The Climb any more.').waitFor({ timeout: 5000 })
  v.goals['goals/1'] = v.goals['goals/1x']
  v.unlink()
  await page.locator('.goal').waitFor({ state: 'detached', timeout: 6000 })
  v.link()
})

test('no steps yet, and more than five', async () => {
  await openGoal(page, 'goals/10')
  await page.getByText('Add the first one in The Climb. It shows here by itself.').waitFor()
  assert.equal(await page.locator('.goal header .quiet').textContent(), 'None yet')
  await page.screenshot({ path: join(OUT, 'goal-none.png') })
  await openGoal(page, 'goals/20')
  await page.getByRole('button', { name: 'Show 8 more' }).click()
  assert.equal(await steps(page).count(), 13)
  assert.deepEqual(await steps(page).locator('.day').allTextContents().then((d) => d.slice(0, 2)), ['Today', 'Tomorrow'])
  await page.getByRole('button', { name: 'Show fewer' }).click()
  assert.equal(await steps(page).count(), 5)
})

test('on a phone, light and dark: rows a finger can hit, nothing wider than the screen', async () => {
  for (const colorScheme of ['light', 'dark']) {
    const c = await h.context({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme })
    c.setDefaultTimeout(8000)
    const p = await c.newPage()
    await openGoal(p, 'goals/1')
    await p.locator('.goal header').waitFor()
    assert.ok(Math.min(...await p.locator('.goal label').evaluateAll((l) => l.map((x) => x.offsetHeight))) >= 44)
    assert.ok(await p.evaluate(() => { const s = document.querySelector('.note-scroll'); return s.scrollWidth <= s.clientWidth }))
    await p.screenshot({ path: join(OUT, `goal-phone-${colorScheme}.png`) })
    if (colorScheme === 'light') {
      await box(p, 'Order the seed trays').tap()
      await p.locator('.goal-said', { hasText: 'Ticked' }).waitFor()
      assert.equal(step(3).closed, true)
    }
    await c.close()
  }
})

test('a board drawn on in the note keeps its place when the steps above it change', async () => {
  await openGoal(page, 'goals/20')
  await page.locator('.board-embed .board-pic').click()
  await page.locator('.board-frame.ready').waitFor({ timeout: 8000 })
  const gap = () => page.evaluate(() => Math.abs(document.querySelector('.board-frame').getBoundingClientRect().top - document.querySelector('.board-embed').getBoundingClientRect().top))
  v.goals['goals/20'].steps.splice(2)
  assert.ok(await until(async () => (await steps(page).count()) === 2, 5000))
  assert.ok(await until(async () => (await gap()) < 1, 2000), String(await gap()))
  await page.locator('.goal').click({ position: { x: 5, y: 5 } })
})

test('no step’s words, and no key, in any note, its history, the page or what the page asked', async () => {
  const kept = all()
  for (const w of ['Order the seed trays', 'Measure the beds', 'Lesson 1', v.key]) assert.ok(!kept.includes(w), w)
  assert.ok(!(await page.content()).includes(v.key))
  assert.ok(!(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes('seed trays'))
  assert.ok(await row(page, 'Goals').count())
  assert.deepEqual([h.offsite, h.blocked, h.errors], [[], [], []])
})
