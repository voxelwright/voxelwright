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
}

export interface CoreBuild {
  rustc: string | null
  wasmOpt: string | null
  optFlags: string | null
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

/** The stamp in a module's bytes, or null: an unstamped build, or bytes that are not a whole module. */
export function readStamp(wasm: Uint8Array): CoreStamp | null {
  if (wasm.length < 8 || wasm[0] !== 0 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) return null
  let at = 8
  const read = (): number => {
    let n = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = wasm[at++]
      if (byte === undefined) return NaN
      n += (byte & 127) * 2 ** shift
      if (!(byte & 128)) return n
    }
    return NaN
  }
  const text = new TextDecoder()
  while (at < wasm.length) {
    const id = wasm[at++], size = read(), end = at + size
    if (!(end <= wasm.length)) return null
    if (id === 0) {
      const length = read(), body = at + length
      if (body <= end && text.decode(wasm.subarray(at, body)) === CORE_SECTION) {
        try {
          const found = JSON.parse(text.decode(wasm.subarray(body, end))) as Partial<CoreStamp>
          if (typeof found?.rustc !== 'string') return null
          return { rustc: found.rustc, wasmOpt: found.wasmOpt ?? null, optFlags: found.optFlags ?? null }
        } catch { return null }
      }
    }
    at = end
  }
  return null
}

export async function coreBuildOf(wasm: Uint8Array<ArrayBuffer>): Promise<CoreBuild> {
  const stamp = readStamp(wasm)
  const digest = globalThis.crypto?.subtle ? new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', wasm)) : null
  return {
    rustc: stamp?.rustc ?? null,
    wasmOpt: stamp?.wasmOpt ?? null,
    optFlags: stamp?.optFlags ?? null,
    bytes: wasm.length,
    sha256: digest && Array.from(digest.subarray(0, 6), (b) => b.toString(16).padStart(2, '0')).join(''),
  }
}

/** The core this page's workers load (the same address, so it comes from the HTTP cache), or null when it cannot be had. */
export async function loadCoreBuild(url: URL | string = new URL('./core.wasm', import.meta.url)): Promise<CoreBuild | null> {
  try {
    const response = await fetch(url)
    return response.ok ? await coreBuildOf(new Uint8Array(await response.arrayBuffer())) : null
  } catch { return null }
}
