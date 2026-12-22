// Fonts, skeleton conversion and image export: shared by the app's Export menu and the headless
// jobs `vcanvas page|write|export` run, so both give the same result.
import { convertToExcalidrawElements, exportToBlob, exportToSvg, restoreElements, serializeAsJSON } from '@excalidraw/excalidraw'

const ASSETS = () => (window.EXCALIDRAW_ASSET_PATH || new URL('.', location.href).href) + 'excalidraw-assets/'

export async function fontsReady() {
  await Promise.all(['20px Virgil', '20px Cascadia', '20px Assistant'].map((f) => document.fonts.load(f).catch(() => null)))
  await document.fonts.ready
}

// Text uses Excalidraw's hand-drawn font (Virgil) unless an element sets fontFamily, as in the artifact.
const withFont = (e) => {
  const x = { ...e }
  if (x.type === 'text' && !x.fontFamily) x.fontFamily = 1
  if (x.label && !x.label.fontFamily) x.label = { fontFamily: 1, ...x.label }
  return x
}

export function convertSkeletons(skeletons) {
  const els = convertToExcalidrawElements(skeletons.map(withFont), { regenerateIds: false })
  return restoreElements(els, null)
}

const live = (els) => (els || []).filter((e) => !e.isDeleted)

function exportState(doc, dark) {
  return {
    exportBackground: true,
    exportWithDarkMode: !!dark,
    viewBackgroundColor: '#ffffff',
    exportEmbedScene: false,
    gridSize: null,
  }
}

const FONT_FILES = { Virgil: 'Virgil.woff2', Cascadia: 'Cascadia.woff2', Assistant: 'Assistant-Regular.woff2' }
const FAMILY_BY_ID = { 1: 'Virgil', 2: 'Assistant', 3: 'Cascadia' }

async function asDataUrl(url) {
  const b = await (await fetch(url)).blob()
  return await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(b) })
}

// Excalidraw 0.17 points an SVG's fonts at a web address; swap in the fonts themselves, so the
// file has no outside URLs and looks the same anywhere.
export async function svgString(doc, dark) {
  const elements = live(doc.elements)
  const svg = await exportToSvg({ elements, appState: exportState(doc, dark), files: doc.files || {}, exportPadding: 16 })
  const used = new Set(elements.filter((e) => e.type === 'text').map((e) => FAMILY_BY_ID[e.fontFamily] || 'Virgil'))
  const rules = []
  for (const fam of used) {
    rules.push(`@font-face { font-family: "${fam}"; src: url("${await asDataUrl(ASSETS() + FONT_FILES[fam])}"); }`)
  }
  svg.querySelectorAll('style.style-fonts').forEach((s) => { s.textContent = rules.join('\n') })
  return new XMLSerializer().serializeToString(svg)
}

export async function pngBlob(doc, dark) {
  return await exportToBlob({
    elements: live(doc.elements),
    appState: exportState(doc, dark),
    files: doc.files || {},
    mimeType: 'image/png',
    exportPadding: 16,
    getDimensions: (w, h) => ({ width: w * 2, height: h * 2, scale: 2 }),
  })
}

export function excalidrawJson(doc) {
  return serializeAsJSON(live(doc.elements), { viewBackgroundColor: doc.appState?.viewBackgroundColor || '#ffffff', gridSize: doc.appState?.gridSize ?? null }, doc.files || {}, 'local')
}

export async function blobToBase64(b) {
  const url = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(b) })
  return String(url).split(',')[1]
}
