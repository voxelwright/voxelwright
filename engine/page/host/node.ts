// @ts-nocheck
// SPIKE (#2447, hosting): the few names of Node that the world's server uses, in a browser Worker. host/build.mjs puts
// this in place of every `node:*` import of serve/world-host.mjs, door.mjs and world.mjs. Not for the page itself.

// ── Buffer: the calls those files make, and no more ──
const enc = new TextEncoder(), dec = new TextDecoder()
export class Buffer extends Uint8Array {
  static alloc(n) { return new Buffer(n) }
  static allocUnsafe(n) { return new Buffer(n) }
  static isBuffer(v) { return v instanceof Buffer }
  static from(v, a, b) {
    if (typeof v === 'string') {
      if (a === 'hex') { const out = new Buffer(v.length >> 1); for (let i = 0; i < out.length; i++) out[i] = parseInt(v.substr(i * 2, 2), 16); return out }
      if (a === 'base64') { const s = atob(v), out = new Buffer(s.length); for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i); return out }
      const u = enc.encode(v); return new Buffer(u.buffer, u.byteOffset, u.length)
    }
    if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)) return new Buffer(v, a ?? 0, b ?? v.byteLength - (a ?? 0))
    const out = new Buffer(v.length); out.set(v); return out
  }
  static concat(list) { const out = new Buffer(list.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of list) { out.set(p, at); at += p.length } return out }
  #view() { return new DataView(this.buffer, this.byteOffset, this.byteLength) }
  readUInt32LE(at = 0) { return this.#view().getUint32(at, true) }
  writeUInt32LE(v, at = 0) { this.#view().setUint32(at, v, true); return at + 4 }
  copy(to, at = 0, from = 0, end = this.length) { to.set(super.subarray(from, end), at); return end - from }
  toString(as = 'utf8') {
    if (as === 'hex') { let s = ''; for (const b of this) s += b.toString(16).padStart(2, '0'); return s }
    if (as === 'base64') { let s = ''; for (const b of this) s += String.fromCharCode(b); return btoa(s) }
    return dec.decode(this)
  }
  includes(what, from = 0) {
    if (typeof what !== 'string') return super.includes(what, from)
    const w = enc.encode(what)
    outer: for (let i = super.indexOf(w[0], from); i >= 0 && i <= this.length - w.length; i = super.indexOf(w[0], i + 1)) { for (let k = 1; k < w.length; k++) if (this[i + k] !== w[k]) continue outer; return true }
    return false
  }
}
globalThis.Buffer = Buffer
globalThis.process ??= { env: {}, argv: [], pid: 0, platform: 'browser', on() {}, memoryUsage: () => ({ rss: 0 }) }
// A timer is a number here: `.unref()` on one is nothing to do.
if (!Number.prototype.unref) Object.defineProperty(Number.prototype, 'unref', { value() { return Number(this) } })

// ── node:crypto. The door's hashes are synchronous, and the browser's are not: SHA-256 of our own ──
const K = new Uint32Array(64), H0 = new Uint32Array(8)
{ let n = 0; for (let p = 2; n < 64; p++) { let prime = true; for (let d = 2; d * d <= p; d++) if (p % d === 0) { prime = false; break } if (!prime) continue; const f = (x) => ((x - Math.floor(x)) * 2 ** 32) | 0; if (n < 8) H0[n] = f(p ** 0.5); K[n++] = f(p ** (1 / 3)) } }
function sha256(bytes) {
  const l = bytes.length, all = new Uint8Array(((l + 8) >> 6 << 6) + 64), v = new DataView(all.buffer), h = Uint32Array.from(H0), w = new Uint32Array(64)
  all.set(bytes); all[l] = 128; v.setUint32(all.length - 4, l << 3); v.setUint32(all.length - 8, Math.floor(l / 2 ** 29))
  for (let at = 0; at < all.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = v.getUint32(at + i * 4)
    for (let i = 16; i < 64; i++) { const a = w[i - 15], b = w[i - 2]; w[i] = (w[i - 16] + ((a >>> 7 | a << 25) ^ (a >>> 18 | a << 14) ^ a >>> 3) + w[i - 7] + ((b >>> 17 | b << 15) ^ (b >>> 19 | b << 13) ^ b >>> 10)) | 0 }
    let [a, b, c, d, e, f, g, k] = h
    for (let i = 0; i < 64; i++) {
      const t = (k + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + (e & f ^ ~e & g) + K[i] + w[i]) | 0, u = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + (a & b ^ a & c ^ b & c)) | 0
      k = g; g = f; f = e; e = (d + t) | 0; d = c; c = b; b = a; a = (t + u) | 0
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += k
  }
  const out = new Buffer(32), o = new DataView(out.buffer); h.forEach((x, i) => o.setUint32(i * 4, x)); return out
}
const bytesOf = (v) => (typeof v === 'string' ? enc.encode(v) : v)
const hashing = (finish) => { const parts = []; const self = { update(v) { parts.push(bytesOf(v)); return self }, digest(as) { const d = finish(Buffer.concat(parts)); return as ? d.toString(as) : d } }; return self }
export const createHash = () => hashing(sha256)
export const createHmac = (_, key) => { let k = bytesOf(key); if (k.length > 64) k = sha256(k); const pad = (x) => { const p = new Uint8Array(64).fill(x); k.forEach((b, i) => { p[i] ^= b }); return p }; return hashing((m) => sha256(Buffer.concat([pad(0x5c), sha256(Buffer.concat([pad(0x36), m]))]))) }
export const randomBytes = (n) => crypto.getRandomValues(new Buffer(n))
export const randomUUID = () => crypto.randomUUID()
export const timingSafeEqual = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0 }
export const createPublicKey = ({ key }) => key
/** A promise here, not a boolean: the browser's own ECDSA. The door awaits it. */
export const verify = async (_, data, { key }, sig) => crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await crypto.subtle.importKey('spki', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']), sig, data)
export const scrypt = (_p, _s, _n, _o, done) => done(new Error('no password on a spike'))

// ── node:fs: files in memory; those `kept` are in the browser's own storage too, which a Worker writes at once (OPFS) ──
const files = new Map(), kept = new Map()
const named = (p) => String(p)
export async function keepFiles(names) {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('hosted-world', { create: true })
  for (const name of names) {
    const handle = await (await dir.getFileHandle(name.replace(/[^a-z0-9.]/g, '_'), { create: true })).createSyncAccessHandle()
    kept.set(name, handle)
    const size = handle.getSize()
    if (size) { const b = new Buffer(size); handle.read(b, { at: 0 }); files.set(name, b) }
  }
}
export const fsCost = { appends: 0, ms: 0, worst: 0, refused: null }
const timed = (f) => { const t = performance.now(); f(); const ms = performance.now() - t; fsCost.appends++; fsCost.ms += ms; fsCost.worst = Math.max(fsCost.worst, ms) }
/** Writes to a kept file; where the browser refuses (a private window, a full disk) the world plays on in memory and `fsCost.refused` says so. */
const keep = (p, f) => { const h = kept.get(p); if (!h) return; try { timed(() => { f(h); h.flush() }) } catch (e) { fsCost.refused = e.name; kept.delete(p); try { h.close() } catch { /* gone */ } } }
const store = (p, b) => { files.set(p, b); keep(p, (h) => { h.truncate(0); h.write(b, { at: 0 }) }) }
const missing = (p) => { throw Object.assign(new Error(`no such file here: ${p}`), { code: 'ENOENT' }) }
export const existsSync = (p) => files.has(named(p))
export const readFileSync = (p, as) => { const b = files.get(named(p)) ?? missing(p); return as ? b.toString(as) : b }
export const writeFileSync = (p, v) => store(named(p), Buffer.from(v))
// (Nothing reads a kept file back but the next start, so memory does not hold it twice.)
export const appendFileSync = (p, v) => { if (kept.has(named(p))) return keep(named(p), (h) => h.write(v, { at: h.getSize() })); store(named(p), Buffer.concat([files.get(named(p)) ?? Buffer.alloc(0), Buffer.from(v)])) }
export const renameSync = (a, b) => { const v = files.get(named(a)) ?? missing(a); files.delete(named(a)); store(named(b), v) }
export const unlinkSync = (p) => void files.delete(named(p))
export const rmSync = unlinkSync
export const mkdirSync = () => {}
export const readdirSync = () => []
export const statSync = (p) => ({ size: (files.get(named(p)) ?? missing(p)).length, birthtimeMs: 0, isDirectory: () => false })
export const openSync = missing, readSync = missing, closeSync = () => {}, createReadStream = missing
export const readFile = async (p) => readFileSync(p), stat = async (p) => statSync(p)

// ── the small ones ──
export const join = (...p) => p.join('/').replace(/\/{2,}/g, '/'), dirname = (p) => p.replace(/\/[^/]*$/, '') || '/', basename = (p) => p.replace(/^.*\//, ''), extname = (p) => /\.[^./]*$/.exec(p)?.[0] ?? '', resolve = join, relative = (_, b) => b, normalize = (p) => p, sep = '/'
export const fileURLToPath = String, pathToFileURL = String
export const gzipSync = (b) => b
export const lookup = async (host) => ({ address: host })
export const isIP = (v) => (/^(\d{1,3}\.){3}\d{1,3}$/.test(v ?? '') ? 4 : /^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(v ?? '') ? 6 : 0)
export const promisify = (f) => (...a) => new Promise((ok, no) => f(...a, (e, v) => (e ? no(e) : ok(v))))
export const stripTypeScriptTypes = String

// ── node:worker_threads ──
export let workerData = null
const heard = [], early = []
export const parentPort = {
  on(_, f) { heard.push(f); for (const m of early.splice(0)) f(m) },
  emit(_, m) { for (const f of heard) f(m) },
  postMessage: (m) => self.postMessage(m),
}
/** The world's side: its data came; from here on every message is the world's. */
export function begin(data) { workerData = data; self.addEventListener('message', (e) => { if (heard.length) parentPort.emit('message', e.data); else early.push(e.data) }) }
export class Worker {
  constructor(url, { workerData }) {
    // (A rule's own thread, rules/thread.mjs, is not in the spike: a world of the city has no rule till someone makes one.)
    if (!/host-world\.js/.test(String(url))) throw new Error('no rules in a hosted world yet')
    this.w = new globalThis.Worker(url, { type: 'module' })
    this.w.postMessage({ begin: workerData })
  }
  on(what, f) { if (what === 'message') this.w.addEventListener('message', (e) => f(e.data)); if (what === 'error') this.w.addEventListener('error', (e) => f(new Error(e.message))) }
  postMessage(m) { this.w.postMessage(m) }
  async terminate() { this.w.terminate() }
}
globalThis.setImmediate ??= (f) => setTimeout(f, 0)
// What the makers beside make/director.mjs import (a model's own process): never called in a page.
export const spawn = missing, mkdtemp = missing, rm = missing, mkdir = missing, appendFile = missing, homedir = () => '/', tmpdir = () => '/', userInfo = () => ({ username: '' })
