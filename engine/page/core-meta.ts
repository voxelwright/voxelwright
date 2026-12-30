// Which core a report came from (#1924). core/build.mjs writes the compiler and optimiser into a custom section of
// core.wasm, so the record travels inside the bytes through the build cache, the deploy cache, the content-hashed
// rename (sf/bundle.mjs) and every server, and cannot be left behind or describe another file. The page reads it
// from the file it loads, with that file's size and hash. The one owner of the section's format.

export const CORE_SECTION = 'vw.build'

export interface CoreStamp {
  /** `rustc -V`. */
  rustc: string
  /** `wasm-opt --version`, or null when it did not run. */
  wasmOpt: string | null
  /** The optimising arguments it ran with, or null when it did not run. */
  optFlags: string | null
  /** The Cargo profile core/build.mjs built with. Absent in a core stamped before #2872. */
  profile?: string
}

export interface CoreBuild {
  rustc: string | null
  wasmOpt: string | null
  optFlags: string | null
  /** The Cargo profile, where the stamp names one (`release` is what players get). */
  profile?: string
  /** The file as served. */
  bytes: number
  /** Its SHA-256, first 12 hex digits (null where the page has no `crypto.subtle`: plain http off this machine). */
  sha256: string | null
}

const leb = (n: number): number[] => {
  const out: number[] = []
  do { const low = n & 127; n >>>= 7; out.push(n ? low | 128 : low) } while (n)
  return out
}

/** The module with the stamp appended as a custom section, which no engine reads or runs. */
export function stampCore(wasm: Uint8Array, stamp: CoreStamp): Uint8Array<ArrayBuffer> {
  const name = new TextEncoder().encode(CORE_SECTION), body = new TextEncoder().encode(JSON.stringify(stamp))
  const payload = [...leb(name.length), ...name, ...body]
  const head = [0, ...leb(payload.length)]
  const out = new Uint8Array(wasm.length + head.length + payload.length)
  out.set(wasm)
  out.set(head, wasm.length)
  out.set(payload, wasm.length + head.length)
  return out
}

interface Section { id: number; body: number; end: number }

const leUint = (wasm: Uint8Array, at: { at: number }): number => {
  let n = 0
  for (let shift = 0; shift < 35; shift += 7) {
    const byte = wasm[at.at++]
    if (byte === undefined) return NaN
    n += (byte & 127) * 2 ** shift
    if (!(byte & 128)) return n
  }
  return NaN
}

/** A module's sections, or null when the bytes are not a whole module. */
function sections(wasm: Uint8Array): Section[] | null {
  if (wasm.length < 8 || wasm[0] !== 0 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) return null
  const found: Section[] = [], cursor = { at: 8 }
  while (cursor.at < wasm.length) {
    const id = wasm[cursor.at++]!, size = leUint(wasm, cursor), body = cursor.at, end = body + size
    if (!(end <= wasm.length)) return null
    found.push({ id, body, end })
    cursor.at = end
  }
  return found
}

/** A stamp's words go into reports as they are, so they must be short strings. */
const word = (value: unknown): value is string => typeof value === 'string' && value.length <= 300

/** The stamp in a module's bytes, or null: an unstamped build, or bytes that are not a whole module. */
export function readStamp(wasm: Uint8Array): CoreStamp | null {
  const text = new TextDecoder()
  for (const { id, body, end } of sections(wasm) ?? []) {
    if (id !== 0) continue
    const cursor = { at: body }, length = leUint(wasm, cursor), data = cursor.at + length
    if (!(data <= end) || text.decode(wasm.subarray(cursor.at, data)) !== CORE_SECTION) continue
    try {
      const { rustc, wasmOpt = null, optFlags = null, profile } = (JSON.parse(text.decode(wasm.subarray(data, end))) ?? {}) as Record<string, unknown>
      return word(rustc) && (wasmOpt === null || word(wasmOpt)) && (optFlags === null || word(optFlags)) && (profile === undefined || word(profile))
        ? { rustc, wasmOpt, optFlags, ...(profile === undefined ? {} : { profile }) } : null
    } catch { return null }
  }
  return null
}

/** The bytes of the module's largest function body, or 0 where it has none. V8 compiles a function whole at its first
 * call, so core/build.mjs bounds this (#1924). */
export function largestFunction(wasm: Uint8Array): number {
  const code = sections(wasm)?.find((s) => s.id === 10)
  if (!code) return 0
  const cursor = { at: code.body }
  let largest = 0
  for (let n = leUint(wasm, cursor); n > 0 && cursor.at < code.end; n--) {
    const size = leUint(wasm, cursor)
    largest = Math.max(largest, size)
    cursor.at += size
  }
  return largest
}

export async function coreBuildOf(wasm: Uint8Array<ArrayBuffer>): Promise<CoreBuild> {
  const stamp = readStamp(wasm)
  const digest = globalThis.crypto?.subtle ? new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', wasm)) : null
  return {
    rustc: stamp?.rustc ?? null,
    wasmOpt: stamp?.wasmOpt ?? null,
    optFlags: stamp?.optFlags ?? null,
    ...(stamp?.profile === undefined ? {} : { profile: stamp.profile }),
    bytes: wasm.length,
    sha256: digest && Array.from(digest.subarray(0, 6), (b) => b.toString(16).padStart(2, '0')).join(''),
  }
}

/** The core at the address this page's workers load it from (so it comes from the HTTP cache), or null when it cannot
 * be had. A shared page passes the pinned address it compiled. A later dev `recore` is not followed. */
export async function loadCoreBuild(url: URL | string = new URL('./core.wasm', import.meta.url)): Promise<CoreBuild | null> {
  try {
    const response = await fetch(url)
    return response.ok ? await coreBuildOf(new Uint8Array(await response.arrayBuffer())) : null
  } catch { return null }
}
