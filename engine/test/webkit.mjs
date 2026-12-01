// The page in this Mac's own WebKit, measured as jetsam measures it (#255): test/webkit/host.swift, built here with
// `swiftc` into ~/.cache/voxelwright (once for each version of its source), shows a page in a window of the asked size
// and says every second how much the page's WebContent process holds (`phys_footprint`, what an iPhone kills a tab
// for at 2048 MB) and the GPU process. `available()` says why it cannot run where it cannot (not macOS, no swiftc).
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const SOURCE = new URL('./webkit/host.swift', import.meta.url).pathname
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Why this Mac cannot run the host, or null where it can. */
export function available() {
  if (platform() !== 'darwin') return `not macOS (${platform()}): the host is the system's WebKit`
  try { execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' }) } catch { return 'no swiftc (install Xcode or its command-line tools)' }
  return null
}

/** The host, built once for its source. */
export function build() {
  const source = readFileSync(SOURCE)
  const dir = join(homedir(), '.cache', 'voxelwright'), bin = join(dir, `webkit-host-${createHash('sha256').update(source).digest('hex').slice(0, 12)}`)
  if (existsSync(bin)) return bin
  mkdirSync(dir, { recursive: true })
  execFileSync('xcrun', ['swiftc', '-O', '-o', bin, SOURCE], { stdio: ['ignore', 'ignore', 'inherit'] })
  return bin
}

/**
 * A page in the host. `script` runs in the page before any of its own (a user script at document start).
 * Returns `evaluate(fn, arg)` (as Playwright's: `fn` is sent as source, its value comes back as JSON), `until(fn, ms, arg)`,
 * `go(url)`, `shot(file)`, `samples` (each second's footprints, with `t` in ms since 1970), `gone` (the WebContent
 * process's end, if it ended), `ready` ({content, gpu} pids) and `close()`.
 */
export async function open(url, { width = 440, height = 755, script = '', ua } = {}) {
  const bin = build()
  const scriptFile = join(tmpdir(), `voxelwright-webkit-script-${process.pid}.js`)
  writeFileSync(scriptFile, script)
  const child = spawn(bin, [url, '--width', String(width), '--height', String(height), '--script', scriptFile, ...(ua ? ['--ua', ua] : [])], { stdio: ['pipe', 'pipe', 'inherit'] })
  const samples = [], waiting = new Map()
  let n = 0, ready = null, gone = null, exited = false
  child.on('exit', () => { exited = true; for (const w of waiting.values()) w.fail(Error('the WebKit host ended')); waiting.clear() })
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.sample) samples.push(msg.sample)
    else if (msg.ready) ready = msg.ready
    else if (msg.gone) gone = msg.gone
    else if (msg.id) { const w = waiting.get(msg.id); waiting.delete(msg.id); if (w) 'error' in msg ? w.fail(Error(msg.error)) : w.ok(msg.value) }
  })
  const ask = (cmd, within = 60_000) => new Promise((ok, fail) => {
    if (exited) return fail(Error('the WebKit host ended'))
    const id = ++n
    waiting.set(id, { ok, fail })
    child.stdin.write(`${JSON.stringify({ id, ...cmd })}\n`)
    setTimeout(() => { if (waiting.delete(id)) fail(Error(`no answer from the page in ${within / 1000} s`)) }, within)
  })
  for (let i = 0; i < 200 && !ready && !exited; i++) await sleep(100)
  if (!ready) { child.kill(); throw Error('the WebKit host did not start') }
  const evaluate = async (fn, arg, within) => {
    const body = `return JSON.stringify(await (${typeof fn === 'function' ? fn.toString() : `() => (${fn})`})(${JSON.stringify(arg ?? null)}) ?? null)`
    const said = await ask({ js: body }, within)
    return said == null ? null : JSON.parse(said)
  }
  return {
    get ready() { return ready }, get gone() { return gone }, samples,
    evaluate,
    async until(fn, ms = 60_000, arg) { for (const end = Date.now() + ms; Date.now() < end;) { if (await evaluate(fn, arg).catch(() => false)) return true; if (gone || exited) return false; await sleep(250) } return false },
    go: (to) => ask({ go: to }),
    shot: (file) => ask({ shot: file }),
    close: () => { child.stdin.end(); setTimeout(() => child.kill(), 2000).unref() },
  }
}
