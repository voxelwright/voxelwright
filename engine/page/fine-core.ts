// Thin zero-dependency bridge to the Rust/Wasm fine-voxel operations in `core.wasm` (#139):
// face meshing (`fine.ts`), smooth corner normals (`fine.ts`), base64/LEB128 RLE decode/encode (`runs.ts`,
// `robotaxi.ts`), shell-preserving coarsening (`car-sculpt.ts`), and procedural vehicle sculptors
// (`car-sculpt.ts`, `ojai-sculpt.ts`).
//
// Works on the main page (reusing `main.ts`'s already-instantiated `core.wasm` via `useFineCore`), in Web Workers
// (`loadFineCore` fetching `./core.wasm`), and synchronously in Node (`getFineCore` via `process.getBuiltinModule`
// so `sf/build.mjs` browser bundling stays free of Node imports). When `core.wasm` is not available, every helper
// returns `null` so callers fall back cleanly to their TypeScript implementations.

import { wasmView } from './wasm.ts'

export interface FineCore {
  memory: WebAssembly.Memory
  fine_cells_room(n: number): number
  fine_cells_ptr(): number
  fine_out_cells_ptr(): number
  fine_bytes_room(n: number): number
  fine_bytes_ptr(): number
  fine_bytes_len(): number
  fine_palette_room(n: number): number
  fine_palette_ptr(): number
  fine_palette_len(): number
  fine_params_room(n: number): number
  fine_faces_ptr(): number
  fine_smooth_ptr(): number
  fine_filled(): number
  fine_swap_out_to_cells(): void
  fine_unrun_b64(n: number): number
  fine_encode_runs(n: number, fromOut: number): number
  fine_faces(w: number, h: number, d: number): number
  fine_faces_smooth(w: number, h: number, d: number, reach: number): number
  fine_surface_room(n: number): number
  fine_surface_ptr(): number
  fine_surface_len(): number
  fine_faces_smooth_baked(w: number, h: number, d: number, reach: number): number
  fine_outside_air?(w: number, h: number, d: number): number
  fine_out_air_ptr?(): number
  fine_decode_surface_b64(): number
  fine_encode_surface_b64(): number
  fine_coarser(w: number, h: number, d: number, by: number): number
  fine_faces_room?(words: number): number
  fine_shell_lod?(nFaces: number, w: number, h: number, d: number, by: number, reach: number): number
  fine_sculpt_coupe(): number
  fine_sculpt_kart(paint: number, per: number): number
  fine_sculpt_ojai(): number
  bake_verts_room(floats: number): number
  bake_indices_room(count: number): number
  bake_uvs_room(floats: number): number
  bake_tex_room(bytes: number): number
  bake_mr_room(bytes: number): number
  bake_mesh(long: number, pad: number, upAxis: number, flags: number, fitTall: number, fitWide: number, bilateralIters: number, creaseCos: number, paintKind: number): number
  bake_posed_verts_ptr(): number
  bake_normal_axes_ptr(): number
  bake_metrics_ptr(): number
  bake_raster_views(texW: number, texH: number, mrW: number, mrH: number, scale: number): number
  bake_views_rgba_ptr(): number
  bake_views_mr_ptr(): number
  bake_views_norm_ptr(): number
  bake_view_dims_ptr(): number
  gate_positions_room(floats: number): number
  gate_normals_ptr(): number
  gate_uvs_room(floats: number): number
  gate_indices_room(count: number): number
  gate_raster(w: number, h: number, d: number, scale: number): number
  gate_depth_ptr(): number
  gate_normal_ptr(): number
  gate_uv_ptr(): number
  gate_dims_ptr(): number
  gate_release(): void
}

export interface FineCoupeParams {
  L: number
  H: number
  W: number
  per: number
  wheels: readonly [number, number]
  wheelY: number
  wheelR: number
  tyreW: number
  eye: readonly [number, number, number]
  paint: number
}

export interface FineOjaiParams {
  livery: { body: number; roof: number; accent: number; text: number; trim: number }
  badge?: string
  spec: {
    L: number
    H: number
    W: number
    per: number
    wheels: readonly [number, number]
    wheelY: number
    wheelR: number
    tyreW: number
    domeOffset: readonly [number, number, number]
  }
}

let active: FineCore | null = null
let loading: Promise<FineCore | null> | null = null
let nodeTried = false
let loadError: string | null = null
const asciiDecoder = new TextDecoder('ascii')

function hasFineExports(x: unknown): x is FineCore {
  const c = x as Partial<FineCore> | null | undefined
  return !!c && typeof c.fine_faces === 'function' && typeof c.fine_sculpt_ojai === 'function' && c.memory instanceof WebAssembly.Memory
}

/** Reports whether fine-voxel operations are running on `core.wasm` or fell back to TypeScript, plus any load error (#392). */
export function fineCoreStatus(): { mode: 'wasm' | 'ts'; error: string | null } {
  return { mode: active ? 'wasm' : 'ts', error: active ? null : loadError }
}

/** Registers an already-instantiated `core.wasm` exports object (e.g. from `main.ts`) for fine-voxel operations. */
export function useFineCore(exports: unknown): void {
  if (hasFineExports(exports)) {
    active = exports
    loadError = null
  } else {
    loadError = 'core.wasm missing fine exports'
  }
}

/** Synchronously returns the active `FineCore` (in Node, lazily loads `./core.wasm` once without static Node imports). */
export function getFineCore(): FineCore | null {
  if (active) return active
  if (nodeTried) return null
  const proc = (globalThis as unknown as { process?: { getBuiltinModule?: (id: string) => Record<string, unknown> } }).process
  if (typeof proc?.getBuiltinModule !== 'function') return null
  nodeTried = true
  try {
    const fs = proc.getBuiltinModule('node:fs') as { readFileSync(p: URL): Uint8Array }
    const bytes = fs.readFileSync(new URL('./core.wasm', import.meta.url))
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource))
    if (hasFineExports(inst.exports)) { active = inst.exports; loadError = null }
    else loadError = 'core.wasm missing fine exports'
  } catch (e) {
    // Missing or unreadable wasm: fall back to pure TypeScript implementations.
    loadError = e instanceof Error ? e.message : String(e)
  }
  return active
}

/** Asynchronously instantiates `./core.wasm` (or a pre-compiled `WebAssembly.Module`) for Web Workers, or returns the already-registered instance. */
export function loadFineCore(module?: WebAssembly.Module | null): Promise<FineCore | null> {
  if (active) return Promise.resolve(active)
  const sync = getFineCore()
  if (sync) return Promise.resolve(sync)
  if (!loading) {
    loading = (async () => {
      try {
        let inst: WebAssembly.Instance
        if (module) {
          inst = await WebAssembly.instantiate(module, {})
        } else {
          const url = new URL('./core.wasm', import.meta.url)
          if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
              inst = (await WebAssembly.instantiateStreaming(fetch(url))).instance
            } catch {
              const bytes = await (await fetch(url)).arrayBuffer()
              inst = (await WebAssembly.instantiate(bytes)).instance
            }
          } else {
            const bytes = await (await fetch(url)).arrayBuffer()
            inst = (await WebAssembly.instantiate(bytes)).instance
          }
        }
        if (hasFineExports(inst.exports)) { active = inst.exports; loadError = null }
        else loadError = 'core.wasm missing fine exports'
      } catch (e) {
        // Offline or unsupported: fall back cleanly to TypeScript.
        loadError = e instanceof Error ? e.message : String(e)
      }
      return active
    })()
  }
  return loading
}

const unpackSize = (packed: number): [number, number, number] => [packed & 1023, (packed >>> 10) & 1023, (packed >>> 20) & 1023]

function writeCells(c: FineCore, cells: ArrayLike<number>, n: number): void {
  const ptr = c.fine_cells_room(n)
  const view = wasmView(Uint16Array, c.memory, ptr, n)
  if (cells instanceof Uint16Array && cells.length >= n) view.set(cells.length === n ? cells : cells.subarray(0, n))
  else for (let i = 0; i < n; i++) view[i] = cells[i]
}

function writeAscii(c: FineCore, text: string): void {
  const ptr = c.fine_bytes_room(text.length)
  const dst = wasmView(Uint8Array, c.memory, ptr, text.length)
  for (let i = 0; i < text.length; i++) dst[i] = text.charCodeAt(i)
}

function readEncodedRuns(c: FineCore, b64Len: number): { palette: number[]; runs: string } {
  const palLen = c.fine_palette_len()
  const palView = wasmView(Uint16Array, c.memory, c.fine_palette_ptr(), palLen)
  const palette = new Array<number>(palLen)
  for (let i = 0; i < palLen; i++) palette[i] = palView[i]
  const bytesView = wasmView(Uint8Array, c.memory, c.fine_bytes_ptr(), b64Len)
  const runs = asciiDecoder.decode(bytesView)
  return { palette, runs }
}

function writeCoupeParams(c: FineCore, o: FineCoupeParams): void {
  const ptr = c.fine_params_room(13)
  wasmView(Float64Array, c.memory, ptr, 13).set([
    o.L, o.H, o.W, o.per, o.wheels[0], o.wheels[1], o.wheelY, o.wheelR, o.tyreW, o.eye[0], o.eye[1], o.eye[2], o.paint,
  ])
}

function writeOjaiParams(c: FineCore, o: FineOjaiParams): void {
  const s = o.spec, l = o.livery
  const ptr = c.fine_params_room(16)
  wasmView(Float64Array, c.memory, ptr, 16).set([
    s.L, s.H, s.W, s.per, s.wheels[0], s.wheels[1], s.wheelY, s.wheelR, s.tyreW,
    s.domeOffset[0], s.domeOffset[1],
    l.body, l.roof, l.accent, l.text, l.trim,
  ])
  writeAscii(c, o.badge ?? '')
}

export function wasmFaces(cells: Uint16Array, [w, h, d]: readonly [number, number, number]): Uint32Array<ArrayBuffer> | null {
  const c = getFineCore()
  if (!c) return null
  const n = w * h * d
  writeCells(c, cells, n)
  const count = c.fine_faces(w, h, d)
  return wasmView(Uint32Array, c.memory, c.fine_faces_ptr(), count * 2).slice()
}

export function wasmOutsideAir(cells: ArrayLike<number>, [w, h, d]: readonly [number, number, number]): Uint8Array<ArrayBuffer> | null {
  const c = getFineCore()
  if (!c || typeof c.fine_outside_air !== 'function' || typeof c.fine_out_air_ptr !== 'function') return null
  const n = w * h * d
  if (n <= 0) return new Uint8Array(0)
  writeCells(c, cells, n)
  const outLen = c.fine_outside_air(w, h, d)
  if (outLen !== n) return null
  return wasmView(Uint8Array, c.memory, c.fine_out_air_ptr(), outLen).slice()
}

export function wasmDecodeSurface(b64: string): Uint32Array<ArrayBuffer> | null {
  const c = getFineCore()
  if (!c || typeof c.fine_decode_surface_b64 !== 'function') return null
  writeAscii(c, b64)
  const count = c.fine_decode_surface_b64()
  if (count < 0) return null
  return wasmView(Uint32Array, c.memory, c.fine_surface_ptr(), count * 2).slice()
}

export function wasmEncodeSurface(pairs: Uint32Array): string | null {
  const c = getFineCore()
  if (!c || typeof c.fine_encode_surface_b64 !== 'function') return null
  const ptr = c.fine_surface_room(pairs.length)
  wasmView(Uint32Array, c.memory, ptr, pairs.length).set(pairs)
  const b64Len = c.fine_encode_surface_b64()
  return asciiDecoder.decode(wasmView(Uint8Array, c.memory, c.fine_bytes_ptr(), b64Len))
}

export function wasmFacesWithSmooth(cells: Uint16Array, [w, h, d]: readonly [number, number, number], reach = 5, surface?: Uint32Array | null): { faces: Uint32Array<ArrayBuffer>; smooth: Uint32Array<ArrayBuffer>; filled: number } | null {
  const c = getFineCore()
  if (!c) return null
  const n = w * h * d
  writeCells(c, cells, n)
  let count: number
  if (surface && surface.length > 0 && typeof c.fine_faces_smooth_baked === 'function') {
    const sPtr = c.fine_surface_room(surface.length)
    wasmView(Uint32Array, c.memory, sPtr, surface.length).set(surface)
    count = c.fine_faces_smooth_baked(w, h, d, reach)
  } else {
    count = c.fine_faces_smooth(w, h, d, reach)
  }
  const faces = wasmView(Uint32Array, c.memory, c.fine_faces_ptr(), count * 2).slice()
  const smooth = wasmView(Uint32Array, c.memory, c.fine_smooth_ptr(), count * 4).slice()
  return { faces, smooth, filled: c.fine_filled() }
}

export function wasmUnrun(runs: string, n: number, kinds: readonly number[]): Uint16Array<ArrayBuffer> | null {
  const c = getFineCore()
  if (!c) return null
  writeAscii(c, runs)
  const pPtr = c.fine_palette_room(kinds.length)
  const pView = wasmView(Uint16Array, c.memory, pPtr, kinds.length)
  for (let i = 0; i < kinds.length; i++) pView[i] = kinds[i]
  const filled = c.fine_unrun_b64(n)
  if (filled < 0) throw new Error('the runs do not fit the size and the palette')
  return wasmView(Uint16Array, c.memory, c.fine_cells_ptr(), n).slice()
}

/** Worker fast-path: decodes base64 RLE directly inside Wasm and meshes faces (square, smooth, or baked-surface) with zero intermediate copies. */
export function wasmUnrunAndFaces(runs: string, [w, h, d]: readonly [number, number, number], kinds: readonly number[], reach?: number, surfaceB64?: string): { faces: Uint32Array<ArrayBuffer>; smooth?: Uint32Array<ArrayBuffer>; filled: number } | null {
  const c = getFineCore()
  if (!c) return null
  const n = w * h * d
  writeAscii(c, runs)
  const pPtr = c.fine_palette_room(kinds.length)
  const pView = wasmView(Uint16Array, c.memory, pPtr, kinds.length)
  for (let i = 0; i < kinds.length; i++) pView[i] = kinds[i]
  const filled = c.fine_unrun_b64(n)
  if (filled < 0) throw new Error('the runs do not fit the size and the palette')
  if (reach) {
    let count: number
    if (surfaceB64 && typeof c.fine_decode_surface_b64 === 'function' && typeof c.fine_faces_smooth_baked === 'function') {
      writeAscii(c, surfaceB64)
      const sc = c.fine_decode_surface_b64()
      count = sc > 0 ? c.fine_faces_smooth_baked(w, h, d, reach) : c.fine_faces_smooth(w, h, d, reach)
    } else {
      count = c.fine_faces_smooth(w, h, d, reach)
    }
    const faces = wasmView(Uint32Array, c.memory, c.fine_faces_ptr(), count * 2).slice()
    const smooth = wasmView(Uint32Array, c.memory, c.fine_smooth_ptr(), count * 4).slice()
    return { faces, smooth, filled: c.fine_filled() }
  }
  const count = c.fine_faces(w, h, d)
  const faces = wasmView(Uint32Array, c.memory, c.fine_faces_ptr(), count * 2).slice()
  return { faces, filled: c.fine_filled() }
}

export function wasmEncodeRuns(cells: Uint16Array): { palette: number[]; runs: string } | null {
  const c = getFineCore()
  if (!c) return null
  writeCells(c, cells, cells.length)
  const b64Len = c.fine_encode_runs(cells.length, 0)
  return readEncodedRuns(c, b64Len)
}

export function wasmCoarser(kinds: ArrayLike<number>, [w, h, d]: readonly [number, number, number], by: number): { kinds: Uint16Array<ArrayBuffer>; size: [number, number, number] } | null {
  const c = getFineCore()
  if (!c) return null
  writeCells(c, kinds, w * h * d)
  const packed = c.fine_coarser(w, h, d, by)
  const size = unpackSize(packed)
  const out = wasmView(Uint16Array, c.memory, c.fine_out_cells_ptr(), size[0] * size[1] * size[2]).slice()
  return { kinds: out, size }
}

/**
 * A look's shell `by` times coarser, from its faces alone (fine.rs `shell_lod`, #957): the far level pieces.ts draws a
 * small fine piece with. `size` is the look's grid; the answer's `size` is the coarse grid's. Null without the core.
 */
export function wasmShellLod(faces: Uint32Array, [w, h, d]: readonly [number, number, number], by: number, reach = 2): { faces: Uint32Array<ArrayBuffer>; smooth: Uint32Array<ArrayBuffer>; size: [number, number, number] } | null {
  const c = getFineCore()
  if (!c || typeof c.fine_faces_room !== 'function' || typeof c.fine_shell_lod !== 'function') return null
  const ptr = c.fine_faces_room(faces.length)
  wasmView(Uint32Array, c.memory, ptr, faces.length).set(faces)
  const count = c.fine_shell_lod(faces.length >>> 1, w, h, d, by, reach)
  return {
    faces: wasmView(Uint32Array, c.memory, c.fine_faces_ptr(), count * 2).slice(),
    smooth: wasmView(Uint32Array, c.memory, c.fine_smooth_ptr(), count * 4).slice(),
    size: [Math.ceil(w / by), Math.ceil(h / by), Math.ceil(d / by)],
  }
}

export function wasmSculptCoupe(o: FineCoupeParams): { cells: Uint16Array<ArrayBuffer>; size: [number, number, number] } | null {
  const c = getFineCore()
  if (!c) return null
  writeCoupeParams(c, o)
  const packed = c.fine_sculpt_coupe()
  if (!packed) return null
  const size = unpackSize(packed)
  const cells = wasmView(Uint16Array, c.memory, c.fine_cells_ptr(), size[0] * size[1] * size[2]).slice()
  return { cells, size }
}

/** Worker fast-path for `summon.ts`: sculpts the coupe, builds its coarse 10 cm body, and bakes smooth faces in one Wasm pass. */
export function wasmSculptCoupeBundle(o: FineCoupeParams, coarserBy: number, reach = 5): {
  cells: Uint16Array<ArrayBuffer>
  size: [number, number, number]
  coarseKinds: Uint16Array<ArrayBuffer>
  coarseSize: [number, number, number]
  faces: Uint32Array<ArrayBuffer>
  smooth: Uint32Array<ArrayBuffer>
  filled: number
} | null {
  const c = getFineCore()
  if (!c) return null
  writeCoupeParams(c, o)
  const packed = c.fine_sculpt_coupe()
  if (!packed) return null
  const size = unpackSize(packed)
  const cells = wasmView(Uint16Array, c.memory, c.fine_cells_ptr(), size[0] * size[1] * size[2]).slice()
  const cPacked = c.fine_coarser(size[0], size[1], size[2], coarserBy)
  const coarseSize = unpackSize(cPacked)
  const coarseKinds = wasmView(Uint16Array, c.memory, c.fine_out_cells_ptr(), coarseSize[0] * coarseSize[1] * coarseSize[2]).slice()
  const count = c.fine_faces_smooth(size[0], size[1], size[2], reach)
  const faces = wasmView(Uint32Array, c.memory, c.fine_faces_ptr(), count * 2).slice()
  const smooth = wasmView(Uint32Array, c.memory, c.fine_smooth_ptr(), count * 4).slice()
  return { cells, size, coarseKinds, coarseSize, faces, smooth, filled: c.fine_filled() }
}

export function wasmSculptKart(paint: number, per = 4): { cells: Uint16Array<ArrayBuffer>; size: [number, number, number] } | null {
  const c = getFineCore()
  if (!c) return null
  const packed = c.fine_sculpt_kart(paint, per)
  if (!packed) return null
  const size = unpackSize(packed)
  const cells = wasmView(Uint16Array, c.memory, c.fine_cells_ptr(), size[0] * size[1] * size[2]).slice()
  return { cells, size }
}

export function wasmSculptOjai(o: FineOjaiParams): { cells: Uint16Array<ArrayBuffer>; size: [number, number, number] } | null {
  const c = getFineCore()
  if (!c) return null
  writeOjaiParams(c, o)
  const packed = c.fine_sculpt_ojai()
  if (!packed) return null
  const size = unpackSize(packed)
  const cells = wasmView(Uint16Array, c.memory, c.fine_cells_ptr(), size[0] * size[1] * size[2]).slice()
  return { cells, size }
}

/** Zero-copy Wasm pipeline for `buildRobotaxiModel`: sculpts the Ojai and RLE-encodes all three LODs (per=4, 2, 1) in Wasm memory. */
export function wasmBuildOjaiLods(o: FineOjaiParams): {
  size4: [number, number, number]
  look4: { palette: number[]; runs: string }
  size2: [number, number, number]
  look2: { palette: number[]; runs: string }
  size1: [number, number, number]
  look1: { palette: number[]; runs: string }
} | null {
  const c = getFineCore()
  if (!c) return null
  writeOjaiParams(c, o)
  const p4 = c.fine_sculpt_ojai()
  if (!p4) return null
  const size4 = unpackSize(p4)
  const b4 = c.fine_encode_runs(size4[0] * size4[1] * size4[2], 0)
  const look4 = readEncodedRuns(c, b4)

  const p2 = c.fine_coarser(size4[0], size4[1], size4[2], 2)
  const size2 = unpackSize(p2)
  const b2 = c.fine_encode_runs(size2[0] * size2[1] * size2[2], 1)
  const look2 = readEncodedRuns(c, b2)

  const p1 = c.fine_coarser(size4[0], size4[1], size4[2], 4)
  const size1 = unpackSize(p1)
  const b1 = c.fine_encode_runs(size1[0] * size1[1] * size1[2], 1)
  const look1 = readEncodedRuns(c, b1)

  return { size4, look4, size2, look2, size1, look1 }
}

export interface BakeMeshOptions {
  long?: number
  pad?: number
  upAxis?: number
  /** Select the verified largest closed component after posing the full source. */
  largestComponentOnly?: boolean
  flipFront?: boolean
  symmetrize?: boolean
  fitTall?: number
  fitWide?: number
  bilateralIters?: number
  creaseCos?: number
  paintKind?: number
}

export interface BakedMeshResult {
  size: [number, number, number]
  cells: Uint16Array<ArrayBuffer>
  surface: Uint32Array<ArrayBuffer>
  normalAxes?: Float32Array
  posedVerts: Float32Array<ArrayBuffer>
  metrics: {
    rawTallRatio: number
    rawWideRatio: number
    finalTallRatio: number
    finalWideRatio: number
    yawDeg: number
    frontWasPlus: boolean
    leaky: boolean
    filled: number
    surfaceCorners: number
    medianOff: number
    p95Off: number
    sidesAlike: number
  }
}

/**
 * Why a bake step that needs `core.wasm` got nothing back, saying what to run (the one owner of these words): a fresh
 * worktree has no `engine/page/core.wasm`, and a bare "failed" sent people hunting.
 */
export function describeCoreFailure(step: string, status: { mode: 'wasm' | 'ts'; error: string | null } = fineCoreStatus()): string {
  if (status.mode !== 'wasm') {
    return `${step} failed: engine/page/core.wasm is not loaded (${status.error ?? 'not found'}); build it with \`npm --prefix engine run core\``
  }
  return `${step} failed: core.wasm rejected the mesh (no triangles, or none left after the pose)`
}

/** Runs the Rust/Wasm true-surface mesh baker (`core/src/bake.rs`, #262) on triangle geometry. */
export function wasmBakeMesh(verts: Float32Array, indices: Uint32Array, opts: BakeMeshOptions = {}): BakedMeshResult | null {
  const c = getFineCore()
  if (!c || typeof c.bake_mesh !== 'function') return null
  const vPtr = c.bake_verts_room(verts.length)
  wasmView(Float32Array, c.memory, vPtr, verts.length).set(verts)
  const iPtr = c.bake_indices_room(indices.length)
  wasmView(Uint32Array, c.memory, iPtr, indices.length).set(indices)
  const flags = (opts.flipFront ? 1 : 0) | (opts.symmetrize === false ? 0 : 2) | (opts.largestComponentOnly ? 4 : 0)
  const ok = c.bake_mesh(
    opts.long ?? 188,
    opts.pad ?? 3,
    opts.upAxis ?? 1,
    flags,
    opts.fitTall ?? 0,
    opts.fitWide ?? 0,
    opts.bilateralIters ?? 3,
    opts.creaseCos ?? 0.72,
    opts.paintKind ?? (12 | (5 << 8) | 128),
  )
  if (!ok) return null
  const m = wasmView(Float64Array, c.memory, c.bake_metrics_ptr(), 16).slice()
  const size: [number, number, number] = [m[0], m[1], m[2]]
  const n = size[0] * size[1] * size[2]
  const cells = wasmView(Uint16Array, c.memory, c.fine_out_cells_ptr(), n).slice()
  const surface = wasmView(Uint32Array, c.memory, c.fine_surface_ptr(), c.fine_surface_len()).slice()
  const posedVerts = wasmView(Float32Array, c.memory, c.bake_posed_verts_ptr(), verts.length).slice()
  return {
    size,
    cells,
    surface,
    posedVerts,
    ...(opts.largestComponentOnly
      ? { normalAxes: wasmView(Float32Array, c.memory, c.bake_normal_axes_ptr(), 9).slice() }
      : {}),
    metrics: {
      rawTallRatio: m[3],
      rawWideRatio: m[4],
      finalTallRatio: m[5],
      finalWideRatio: m[6],
      yawDeg: m[7],
      frontWasPlus: m[8] > 0.5,
      leaky: m[9] > 0.5,
      filled: m[10],
      surfaceCorners: m[11],
      medianOff: m[12],
      p95Off: m[13],
      sidesAlike: m[14],
    },
  }
}

export interface BakedViewsResult {
  dims: [[number, number], [number, number], [number, number], [number, number], [number, number]]
  rgba: Uint8Array<ArrayBuffer>
  mr: Uint8Array<ArrayBuffer>
  norm: Uint8Array<ArrayBuffer>
}

/** Rasterizes the last baked mesh (`wasmBakeMesh`) into 5 orthographic views (`right, left, top, front, rear`). */
export function wasmBakeRasterViews(
  uvs: Float32Array,
  texRgba: Uint8Array,
  texW: number,
  texH: number,
  mrRgba: Uint8Array = new Uint8Array(0),
  mrW = 0,
  mrH = 0,
  scale = 4,
): BakedViewsResult | null {
  const c = getFineCore()
  if (!c || typeof c.bake_raster_views !== 'function') return null
  const uPtr = c.bake_uvs_room(uvs.length)
  if (uvs.length) wasmView(Float32Array, c.memory, uPtr, uvs.length).set(uvs)
  const tPtr = c.bake_tex_room(texRgba.length)
  if (texRgba.length) wasmView(Uint8Array, c.memory, tPtr, texRgba.length).set(texRgba)
  const mPtr = c.bake_mr_room(mrRgba.length)
  if (mrRgba.length) wasmView(Uint8Array, c.memory, mPtr, mrRgba.length).set(mrRgba)
  const ok = c.bake_raster_views(texW, texH, mrW, mrH, scale)
  if (!ok) return null
  const dRaw = wasmView(Uint32Array, c.memory, c.bake_view_dims_ptr(), 10).slice()
  const dims: [[number, number], [number, number], [number, number], [number, number], [number, number]] = [
    [dRaw[0], dRaw[1]],
    [dRaw[2], dRaw[3]],
    [dRaw[4], dRaw[5]],
    [dRaw[6], dRaw[7]],
    [dRaw[8], dRaw[9]],
  ]
  const totalPx = dims.reduce((s, [vw, vh]) => s + vw * vh, 0)
  return {
    dims,
    rgba: wasmView(Uint8Array, c.memory, c.bake_views_rgba_ptr(), totalPx * 4).slice(),
    mr: wasmView(Uint8Array, c.memory, c.bake_views_mr_ptr(), totalPx * 4).slice(),
    norm: wasmView(Uint8Array, c.memory, c.bake_views_norm_ptr(), totalPx * 4).slice(),
  }
}

export interface GateViewsResult {
  /** Width and height of `right, left, top, front, rear`, in pixels. */
  dims: [[number, number], [number, number], [number, number], [number, number], [number, number]]
  /** Per pixel distance from the view's near face, in pixels; Infinity where nothing is drawn. */
  depth: Float32Array<ArrayBuffer>
  /** Per pixel unit interpolated vertex normal (xyz; zeros where nothing is drawn). */
  normal: Float32Array<ArrayBuffer>
  /** Per pixel interpolated uv. */
  uv: Float32Array<ArrayBuffer>
}

const GATE_REFUSALS: Record<number, string> = { 2: 'bad sizes, scale or array lengths', 3: 'an index past the vertex count', 4: 'a position that is not finite' }

/**
 * Draws a mesh (positions in cells inside `size`) into the bake's five orthographic views with f32 depth,
 * interpolated vertex normals and uv (`core/src/source_gate.rs`, #584). Returns null without `core.wasm`; throws on
 * input the core refuses.
 */
export function wasmGateRaster(positions: Float32Array, normals: Float32Array, uvs: Float32Array | null, indices: Uint32Array, size: readonly [number, number, number], scale: number): GateViewsResult | null {
  const c = getFineCore()
  if (!c || typeof c.gate_raster !== 'function') return null
  try {
    wasmView(Float32Array, c.memory, c.gate_positions_room(positions.length), positions.length).set(positions)
    wasmView(Float32Array, c.memory, c.gate_normals_ptr(), normals.length).set(normals)
    const uvPtr = c.gate_uvs_room(uvs?.length ?? 0)
    if (uvs?.length) wasmView(Float32Array, c.memory, uvPtr, uvs.length).set(uvs)
    wasmView(Uint32Array, c.memory, c.gate_indices_room(indices.length), indices.length).set(indices)
    const code = c.gate_raster(size[0], size[1], size[2], scale)
    if (code !== 1) throw new Error(`gate_raster refused the mesh: ${GATE_REFUSALS[code] ?? `code ${code}`}`)
    const d = wasmView(Uint32Array, c.memory, c.gate_dims_ptr(), 10).slice()
    const dims = [0, 1, 2, 3, 4].map((k) => [d[k * 2], d[k * 2 + 1]]) as GateViewsResult['dims']
    const px = dims.reduce((s, [w, h]) => s + w * h, 0)
    return {
      dims,
      depth: wasmView(Float32Array, c.memory, c.gate_depth_ptr(), px).slice(),
      normal: wasmView(Float32Array, c.memory, c.gate_normal_ptr(), px * 3).slice(),
      uv: wasmView(Float32Array, c.memory, c.gate_uv_ptr(), px * 2).slice(),
    }
  } finally {
    c.gate_release()
  }
}
