// Writes ../THIRD_PARTY.md: every package and font that ends up in the vcanvas binary, with its
// licence. Run with `make notices` after a dependency changes; it only reads what is installed.
//   excalidraw-0.17.6.json  what is inside Excalidraw's own prebuilt bundle (its npm package doesn't
//                           say), at the versions in Excalidraw's lockfile for that release
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const here = dirname(fileURLToPath(import.meta.url))
const web = join(here, '..')
const top = join(web, '..')
const json = (f) => JSON.parse(readFileSync(f, 'utf8'))
// One file is enough where there is a choice; "X AND Y" needs them all.
const licenceText = (dir, licence = '') => readdirSync(dir)
  .filter((f) => /^(licen[cs]e|copying|unlicense)/i.test(f)).sort((a, b) => /mit/i.test(b) - /mit/i.test(a) || a.localeCompare(b))
  .slice(0, / AND /.test(licence) ? 9 : 1).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n\n')

// ---- npm: the packages whose modules the build really takes in ----
const dirs = new Set()
await build({
  root: web, logLevel: 'error', build: { write: false },
  plugins: [{ name: 'who', moduleParsed: ({ id }) => {
    const m = /^\0?(.*\/node_modules\/(?:@[^/]+\/)?[^/?]+)/.exec(id)
    if (m && existsSync(join(m[1], 'package.json'))) dirs.add(m[1])
  } }],
})
const npm = [...dirs].map((d) => {
  const p = json(join(d, 'package.json'))
  return { name: p.name, version: p.version, license: p.license, author: p.author?.name || p.author, text: licenceText(d, p.license) }
})

// ---- cargo: what the Linux binary links, without test and build-only crates ----
const meta = JSON.parse(execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', 'x86_64-unknown-linux-gnu'], { cwd: top, maxBuffer: 1e9 }))
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]))
const seen = new Set()
const walk = (id) => { if (!seen.has(id)) { seen.add(id); nodes.get(id).deps.forEach((d) => d.dep_kinds.some((k) => !k.kind) && walk(d.pkg)) } }
walk(meta.resolve.root)
seen.delete(meta.resolve.root)
const cargo = meta.packages.filter((p) => seen.has(p.id))
  .map((p) => ({ name: p.name, version: p.version, license: p.license, author: p.authors.join(', ').replace(/ ?<[^>]*>/g, ''), text: licenceText(dirname(p.manifest_path), p.license) }))

// ---- the words of the licences: one copy of each, with everyone's copyright lines beside it ----
const flat = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const MIT = readFileSync(join(here, 'MIT.txt'), 'utf8').trim()
const texts = new Map()
const note = (p) => {
  const text = p.text || (/MIT/.test(p.license) ? `Copyright (c) ${p.author || (p.name.startsWith('@radix-ui/') ? 'WorkOS' : `the ${p.name} authors`)}\n\n${MIT}` : null)
  if (!text) throw new Error(`no licence text for ${p.name} (${p.license})`)
  const lines = text.replace(/\r/g, '').split('\n')
  const mine = lines.filter((l) => /^\W*(copyright\b(?! notice| holder|.*\blicense)|\(c\)|©)/i.test(l)).map((l) => l.trim())
  let body = lines.filter((l) => !mine.includes(l.trim())).join('\n').trim()
  if (flat(body).includes(flat(MIT)) && flat(body).length < flat(MIT).length + 90) body = MIT
  const k = flat(body)
  if (!texts.has(k)) texts.set(k, { body, who: [] })
  texts.get(k).who.push([`${p.name} ${p.version}`, mine.join('; ')])
}
const inside = json(join(here, 'excalidraw-0.17.6.json'))
const byName = (a, b) => (a.name < b.name ? -1 : 1)
const all = [npm, inside, cargo].map((l) => l.sort(byName))
all.flat().forEach(note)
const table = (l) => ['| Package | Version | Licence |', '| --- | --- | --- |', ...l.map((p) => `| ${p.name} | ${p.version} | ${p.license} |`)].join('\n')
const fence = (s) => '```text\n' + s.replace(/```/g, "'''") + '\n```'

const out = `# Third-party notices

Varys Canvas is under the [PolyForm Noncommercial License 1.0.0](LICENSE). That licence covers only
Varys Canvas's own code. It is built with the work of others, listed here, and each part stays under
its own licence. \`make notices\` writes this file from what is installed; don't edit it by hand.

## Fonts

All are built into the binary, unchanged, and are licensed under the SIL Open Font License 1.1
([text below](#sil-open-font-license-11)). They stay under that licence.

| Font | Used for | Copyright |
| --- | --- | --- |
| Virgil | hand-drawn text on boards | Copyright (c) 2021 - Present, Ellinor Rapp, with Reserved Font Name Virgil. Source: https://github.com/excalidraw/virgil |
| Cascadia Code | code on boards | Copyright (c) 2019 - Present, Microsoft Corporation, with Reserved Font Name Cascadia Code. Source: https://github.com/microsoft/cascadia-code |
| Assistant | Excalidraw's menus, and plain text on boards | Copyright 2020 The Assistant Project Authors (https://github.com/hafontia/Assistant). Copyright 2010 The Source Sans Pro Authors (https://github.com/adobe-fonts/source-sans-pro), with Reserved Font Name 'Source'. Source is a trademark of Adobe Systems Incorporated in the United States and/or other countries. |
| KaTeX fonts (KaTeX_Main, KaTeX_Math, KaTeX_AMS and the rest) | maths in notes | Copyright (c) 2009-2010, Design Science, Inc. (www.mathjax.org). Copyright (c) 2014-2018 Khan Academy (www.khanacademy.org), with Reserved Font Names KaTeX_*. |

The Virgil file that Excalidraw 0.17.6 ships still carries an older "freeware for personal use" line
inside it. Its author has since released it under the Open Font License, at the address above.

Notes and menus use the computer's own fonts, which are not part of this program.

## Icons

Most icons in the note editor's menus come with Milkdown Crepe (MIT) and look the same as Google's
Material Symbols, which are under the [Apache License 2.0](#apache-license-20). The other icons were
drawn for Varys Canvas.

## In the web app

${table(npm)}

## Inside Excalidraw 0.17.6

Excalidraw's npm package is one prebuilt bundle. These are the packages in it, at the versions in its
lockfile (the newest, where the lockfile has several). elkjs is under the Eclipse Public License 2.0;
it is used unchanged, and its source is at https://github.com/kieler/elkjs.

${table(inside)}

## In the program

The Rust crates in the Linux binary, which also has parts of the Rust standard library (MIT or
Apache-2.0, © The Rust Project contributors). Where a crate offers a choice, it is used under MIT if
that is one of them.

${table(cargo)}

## The licences

### SIL Open Font License 1.1

${fence(readFileSync(join(here, 'OFL-1.1.txt'), 'utf8').trim())}

### Apache License 2.0

${fence(readFileSync(join(here, 'Apache-2.0.txt'), 'utf8').trim())}

### The packages' own licence files

Packages whose files say the same are listed together, each with its own copyright line.

${[...texts.values()].sort((a, b) => b.who.length - a.who.length).map(({ body, who }) =>
    who.map(([n, c]) => `- ${n}${c ? ': ' + c.replace(/([<>*_])/g, '\\$1') : ''}`).join('\n') + '\n\n' + fence(body)).join('\n\n')}
`
writeFileSync(join(top, 'THIRD_PARTY.md'), out)
console.log(`THIRD_PARTY.md: ${npm.length} npm packages, ${inside.length} inside Excalidraw, ${cargo.length} crates, ${texts.size} licence texts`)
