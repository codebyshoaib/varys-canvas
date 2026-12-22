// Copies Excalidraw's fonts and lazy chunks next to the built app (no CDN at runtime).
import { cpSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const web = join(dirname(fileURLToPath(import.meta.url)), '..')
const from = join(web, 'node_modules/@excalidraw/excalidraw/dist/excalidraw-assets')
const to = join(web, 'dist/excalidraw-assets')
rmSync(to, { recursive: true, force: true })
cpSync(from, to, { recursive: true })
console.log('copied excalidraw-assets')
