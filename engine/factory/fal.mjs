// fal's queue API for the Car Factory's image and 3D nodes (#1028; .agents/skills/fal-model-api). A paid call is
// split into submit and wait so the runner can save the request's id between the two: after a restart it waits on
// the same request instead of paying for a second one. The key is read at the call from FAL_KEY or the OS keyring
// (`village-fal`), held in memory, sent only to queue.fal.run, and never written, logged or passed to a child.
import { execFileSync } from 'node:child_process'

export const QUEUE = 'https://queue.fal.run'
const STORE_IO = { 'X-Fal-Store-IO': '0' }

export function falKey(env = process.env) {
  if (env.FAL_KEY?.trim()) return env.FAL_KEY.trim()
  const cmd = process.platform === 'darwin' ? ['security', ['find-generic-password', '-s', 'village-fal', '-w']]
    : process.platform === 'linux' ? ['secret-tool', ['lookup', 'service', 'village-fal']] : null
  if (!cmd) return null
  try { return execFileSync(cmd[0], cmd[1], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() || null } catch { return null }
}

const redact = (text, key) => (key && key.length > 3 ? String(text).split(key).join('[key]') : String(text))

/**
 * The key goes only to fal's queue host. A result file is fetched from wherever fal's answer points (its own media
 * host, or a model maker's storage for 3D), over https and without the key.
 */
export function checkFalUrl(url, { media = false } = {}) {
  const u = new URL(url)
  if (u.protocol !== 'https:') throw new Error(`fal answered with a non-https address: ${u.origin}`)
  if (media || u.origin === QUEUE) return u
  throw new Error(`fal answered with an unexpected host: ${u.hostname}`)
}

async function readJson(res, label, key) {
  const text = await res.text()
  if (!res.ok) throw new Error(redact(`${label}: HTTP ${res.status} ${text.slice(0, 500)}`, key))
  try { return JSON.parse(text) } catch { throw new Error(redact(`${label}: not JSON: ${text.slice(0, 200)}`, key)) }
}

/** Submits one request; returns the ids to wait on. Throws before anything is sent when there is no key. */
export async function submit({ endpoint, body, key, fetchImpl = fetch, signal }) {
  if (!key) throw new Error('no fal key: set FAL_KEY or the village-fal keyring entry')
  if (!/^[\w-]+(\/[\w.-]+)+$/.test(endpoint)) throw new Error(`not a fal endpoint: ${endpoint}`)
  const res = await fetchImpl(`${QUEUE}/${endpoint}`, {
    method: 'POST', signal, redirect: 'error',
    headers: { Authorization: `Key ${key}`, 'Content-Type': 'application/json', ...STORE_IO },
    body: JSON.stringify(body),
  })
  const r = await readJson(res, `fal submit ${endpoint}`, key)
  if (!r.request_id || !r.status_url || !r.response_url) throw new Error(`fal submit ${endpoint}: no request id in the answer`)
  checkFalUrl(r.status_url); checkFalUrl(r.response_url)
  return { requestId: r.request_id, statusUrl: r.status_url, responseUrl: r.response_url }
}

/** An error that says fal is done with the request: waiting on it again cannot help, only a new request can. */
const over = (msg) => Object.assign(new Error(msg), { over: true })

/**
 * Waits for a submitted request and returns its result. `onStatus(status)` hears each change. An error with `over`
 * set means fal finished the request (failed, or answered with an error); any other error (the network, the time
 * limit, a stop) leaves the request alive at fal, to be waited on again.
 */
export async function wait({ statusUrl, responseUrl, key, fetchImpl = fetch, signal, onStatus = () => {}, pollMs = 3000, timeoutMs = 30 * 60_000 }) {
  if (!key) throw new Error('no fal key: set FAL_KEY or the village-fal keyring entry')
  checkFalUrl(statusUrl); checkFalUrl(responseUrl)
  const headers = { Authorization: `Key ${key}`, ...STORE_IO }
  const end = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < end) {
    if (signal?.aborted) throw new Error('stopped')
    const st = await readJson(await fetchImpl(statusUrl, { headers, signal, redirect: 'error' }), 'fal status', key)
    if (st.status !== last) { last = st.status; onStatus(last) }
    if (st.status === 'COMPLETED') {
      if (st.error) throw over(redact(`fal request failed: ${String(st.error).slice(0, 400)}`, key))
      const res = await fetchImpl(responseUrl, { headers, signal, redirect: 'error' })
      if (res.status >= 400 && res.status < 500) throw over(redact(`fal result: HTTP ${res.status} ${(await res.text()).slice(0, 400)}`, key))
      return readJson(res, 'fal result', key)
    }
    if (st.status === 'FAILED' || st.status === 'CANCELLED' || st.status === 'ERROR') throw over(redact(`fal request ended ${st.status}`, key))
    await new Promise((r, j) => { const t = setTimeout(r, pollMs); signal?.addEventListener('abort', () => { clearTimeout(t); j(new Error('stopped')) }, { once: true }) })
  }
  throw new Error(`fal request still ${last} after ${Math.round(timeoutMs / 60000)} min`)
}

/** Fetches a result file (a fal media address or a data: URI) as bytes. */
export async function fetchResult(url, { fetchImpl = fetch, signal } = {}) {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',')
    return Buffer.from(url.slice(comma + 1), url.slice(0, comma).endsWith(';base64') ? 'base64' : 'utf8')
  }
  checkFalUrl(url, { media: true })
  const res = await fetchImpl(url, { signal, redirect: 'error' })
  if (!res.ok) throw new Error(`fal file: HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}
