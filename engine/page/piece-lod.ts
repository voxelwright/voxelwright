// The far levels of fine pieces (pieces.ts, #957), made off the page's thread: a look's shell two or four times
// coarser, from its faces alone (fine.rs `shell_lod`). A car's look in 2.5 cm cells is a million cells to flood, about
// a frame's worth of time, so it is never made on the frame that first wants it. Each ask is a copy of the look's
// faces, its grid's size, how much coarser and the smooth words' reach; the answer is the coarse faces and their
// smooth words, handed back without a copy.
import { loadFineCore, wasmShellLod } from './fine-core.ts'

export interface PieceLodAsk { key: number; faces: Uint32Array<ArrayBuffer>; size: [number, number, number]; by: number; reach: number }
export type PieceLodAnswer =
  | { key: number; faces: Uint32Array<ArrayBuffer>; smooth: Uint32Array<ArrayBuffer>; size: [number, number, number] }
  | { key: number; error: string }

const worker = self as unknown as Worker
let wasmCame: (m: WebAssembly.Module | null) => void = () => {}
const wasmReady = new Promise<WebAssembly.Module | null>((r) => (wasmCame = r))
let chain: Promise<unknown> = wasmReady.then((mod) => loadFineCore(mod))

const answer = (ask: PieceLodAsk) => {
  try {
    const made = wasmShellLod(ask.faces, ask.size, ask.by, ask.reach)
    if (!made) { worker.postMessage({ key: ask.key, error: 'no core.wasm with fine_shell_lod' } satisfies PieceLodAnswer); return }
    worker.postMessage({ key: ask.key, ...made } satisfies PieceLodAnswer, [made.faces.buffer, made.smooth.buffer])
  } catch (e) {
    worker.postMessage({ key: ask.key, error: e instanceof Error ? e.message : String(e) } satisfies PieceLodAnswer)
  }
}

self.onmessage = (e: MessageEvent<PieceLodAsk | { wasm?: WebAssembly.Module | null }>) => {
  const raw = e.data
  if (raw && typeof raw === 'object' && 'wasm' in raw && !('key' in raw)) { wasmCame(raw.wasm ?? null); return }
  const ask = raw as PieceLodAsk
  chain = chain.then(() => answer(ask), () => answer(ask))
}
