#!/usr/bin/env node
// Keeps people's own things out of this public repository. Refuses:
//   - a file that is neither code nor named in public-files.txt (so any note, board, picture or
//     data file), a link, a nested repository, and anything in a data folder;
//   - home folders, tailnet names, email addresses, links to a Claude session;
//   - words of your own, kept in your git config and never here:
//       git config --add vcanvas.private "my-company.com"
// It can't see what a picture shows. Look at a screenshot before you add it.
//
//   node scripts/check-public.mjs              the files git tracks now (`make check`)
//   node scripts/check-public.mjs --push <remote>   what a push would send: git's pre-push lines on stdin
//
// The push check reads every commit that would go out, not only the last: a note that was added
// and then deleted would still be in the public history.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Public already when this check was written.
const PUBLISHED = '9726f81cb4753a568b1346f24b5dd25c1f4a0272'
const CODE = /\.(rs|js|jsx|mjs|css|html)$/
const DATA = /(^|\/)(varys-canvases[^/]*|[^/]+\.assets|\.state)\//i
const NAMED = new Set(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'public-files.txt'), 'utf8')
  .split('\n').filter((l) => l && !l.startsWith('#')))
// Other projects' authors give their addresses in these.
const CREDITS = new Set(['THIRD_PARTY.md', 'web/package-lock.json', 'web/notices/excalidraw-0.17.6.json'])

const git = (args, input) => execFileSync('git', args, { input, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'] })
const text = (...args) => git(args).toString()
const tryText = (...args) => { try { return text(...args) } catch { return '' } }
const mine = tryText('config', '--get-all', 'vcanvas.private').split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean)

const problems = new Set()
const refuse = (where, why) => problems.add(`  ${where}: ${why}`)

const WORDS = [
  [/(?:\/(?:home|Users)\/|\b[A-Za-z]:\\+Users\\+)(?!you\b)[A-Za-z0-9._-]+/g, 'a home folder (write /home/you)'],
  [/\b(?!tail1\.ts\.net)[a-z0-9-]+\.ts\.net\b/gi, 'a tailnet name (write <tailnet>.ts.net, or tail1.ts.net in a test)'],
  [/claude\.ai\/code\/session_\w+/g, 'a link to a Claude session'],
]
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g
const MADE_UP = /@((.+\.)?example\.(com|org|net)|else\.com|(users\.)?noreply\.github\.com)$|^noreply@anthropic\.com$|^git@github\.com$/i

function words(where, s, credits = false) {
  for (const [re, why] of WORDS) if (s.match(re)) refuse(where, why)
  if (!credits && (s.match(EMAIL) || []).some((e) => !MADE_UP.test(e))) refuse(where, 'an email address')
  const low = s.toLowerCase()
  // The word itself isn't printed: this may run where others can read the output.
  mine.forEach((w, i) => { if (low.includes(w)) refuse(where, `private word ${i + 1} of your vcanvas.private list`) })
}

// ---- files: [mode, blob, path] ----
function check(files, when = '') {
  const want = new Map()
  for (const [mode, sha, path] of files) {
    const where = path + when
    words(where + ' (its name)', path)
    if (mode === '120000') refuse(where, 'a link to another file')
    else if (mode === '160000') refuse(where, 'a repository inside this one')
    else if (DATA.test(path)) refuse(where, 'in a data folder')
    else if (!CODE.test(path) && !NAMED.has(path)) refuse(where, 'a note, board, picture or data file (not in scripts/public-files.txt)')
    if (mode !== '160000') want.set(sha, [...(want.get(sha) || []), [where, path]])
  }
  if (!want.size) return
  // `git cat-file --batch` gives "<sha> blob <size>\n<bytes>\n" for each.
  const out = git(['cat-file', '--batch'], [...want.keys()].join('\n') + '\n')
  let at = 0
  for (const sha of want.keys()) {
    const nl = out.indexOf(10, at)
    const size = Number(out.toString('latin1', at, nl).split(' ')[2])
    if (!Number.isFinite(size)) throw new Error(`git has no file ${sha}`)
    const body = out.subarray(nl + 1, nl + 1 + size).toString('utf8')
    at = nl + 1 + size + 1
    for (const [where, path] of want.get(sha)) words(where, body, CREDITS.has(path))
  }
}
const split = (z) => z.split('\0').filter(Boolean)
const inIndex = () => split(text('ls-files', '-s', '-z')).map((l) => { const [a, path] = l.split(/\t([\s\S]*)/); const [mode, sha] = a.split(' '); return [mode, sha, path] })
const inTree = (c) => split(text('ls-tree', '-r', '-z', c)).map((l) => { const [a, path] = l.split(/\t([\s\S]*)/); const [mode, , sha] = a.split(' '); return [mode, sha, path] })
const inCommit = (c) => {
  const p = split(text('diff-tree', '-r', '-z', '--root', '-m', '--no-renames', '--no-commit-id', '--diff-filter=d', c))
  const l = []
  for (let i = 0; i + 1 < p.length; i += 2) { const [, mode, , sha] = p[i].split(' '); l.push([mode, sha, p[i + 1]]) }
  return l
}

function push(stdin, remoteName) {
  // What this remote has already. Another one may be private, so having it there says nothing.
  const theirs = text('remote').split('\n').includes(remoteName) && remoteName ? [`--remotes=${remoteName}`] : []
  const has = (sha) => { try { git(['cat-file', '-e', sha + '^{commit}']); return true } catch { return false } }
  for (const line of stdin.split('\n').filter(Boolean)) {
    const [, local, remote, there] = line.split(' ')
    if (/^0+$/.test(local)) continue // deleting a branch sends nothing
    words(`the name ${remote}`, remote)
    for (let o = local; tryText('cat-file', '-t', o).trim() === 'tag';) {
      const t = text('cat-file', 'tag', o)
      words(`the message of ${remote}`, t.slice(t.indexOf('\n\n')))
      o = t.match(/^object (\w+)/)[1]
    }
    if (!has(local)) { refuse(remote, 'not a commit'); continue }
    const known = [PUBLISHED, there].filter((s) => !/^0+$/.test(s) && has(s))
    const out = text('rev-list', local, '--not', ...theirs, ...known).split('\n').filter(Boolean)
    for (const c of out) {
      const when = ` in commit ${c.slice(0, 7)}`
      words('the message' + when, text('log', '-1', '--format=%B', c))
      const who = text('log', '-1', '--format=%an %ae %cn %ce', c).toLowerCase()
      if (mine.some((w) => who.includes(w))) refuse('the author' + when, 'on your vcanvas.private list')
      check(inCommit(c), when)
    }
    check(inTree(local))
  }
}

try {
  const [, , mode, remoteName] = process.argv
  if (mode === '--push') push(readFileSync(0, 'utf8'), remoteName)
  else {
    process.chdir(text('rev-parse', '--show-toplevel').trim())
    check(inIndex())
  }
} catch (e) {
  refuse('the check itself failed', String(e.stderr || e.message).trim())
}
if (problems.size) {
  console.error(`This repository is public and holds the program only. Refused:\n${[...problems].slice(0, 40).join('\n')}`)
  if (problems.size > 40) console.error(`  and ${problems.size - 40} more`)
  process.exit(1)
}
console.log('check-public: nothing personal found')
