// The headless page: `vcanvas` opens ./?job=<token> in Chrome, this does the work and posts the
// result back to the server that asked.
import { api } from './api.js'
import { blobToBase64, convertSkeletons, fontsReady, pngBlob, svgString } from './render.js'

export async function runJob(token) {
  document.body.textContent = 'Working…'
  const done = (body) => api('POST', 'job/' + token, body)
  try {
    const job = await api('GET', 'job/' + token)
    await fontsReady()
    let result
    if (job.kind === 'convert') result = convertSkeletons(job.input.elements)
    else if (job.kind === 'svg') result = await svgString(job.input.doc, job.input.dark)
    else if (job.kind === 'png') result = await blobToBase64(await pngBlob(job.input.doc, job.input.dark))
    else throw new Error('unknown job ' + job.kind)
    await done({ result })
    document.body.textContent = 'Done.'
  } catch (e) {
    await done({ error: String((e && e.stack) || e) }).catch(() => {})
  }
}
