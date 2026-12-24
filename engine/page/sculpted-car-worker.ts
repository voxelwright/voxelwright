// The worker a sculpted car's files are fetched, decoded and measured in (#2162, #2590). Node, which has no workers, asks
// `answerDecodeAsk` itself.
import {
  decodeSculptedGlb,
  decodeSculptedVlod,
  type SculptedCarDecodeOptions,
  type SculptedCarDecoded,
  type SculptedVlodDecodeOptions,
  type SculptedVlodDecoded,
} from './sculpted-car-decode.ts'
import { measureSculpted, measuredBuffers, type Measured } from './sculpted-car-measure.ts'
import { firstAnswer, type CarFileAddress } from './sculpted-car-runtime/car-file.ts'

/** One car file to decode: its bytes, or where to fetch them. */
export interface SculptedDecodeAsk {
  readonly kind: 'glb' | 'vlod'
  readonly file: ArrayBuffer | CarFileAddress
  readonly options?: SculptedCarDecodeOptions & SculptedVlodDecodeOptions
}

/** A decoded file and what it took, or what went wrong and in which step. `at` is the address that answered. */
export type SculptedDecodeAnswer<Decoded = Measured<SculptedCarDecoded> | Measured<SculptedVlodDecoded>> =
  | { readonly decoded: Decoded; readonly at: number; readonly fetchMs: number; readonly decodeMs: number }
  | { readonly failed: 'fetch' | 'decode'; readonly error: string }

/**
 * Fetches a car file, if it is not here yet, decodes it and measures it. The worker does all three: a car is up to 25 MB, and
 * taking that in on the page's own thread held frames up for 8 to 21 ms at a time, and measuring it for 8 to 27 ms (#2590).
 */
export async function answerDecodeAsk({ kind, file, options }: SculptedDecodeAsk): Promise<{ answer: SculptedDecodeAnswer; transfers: Transferable[] }> {
  const asked = performance.now()
  const got = file instanceof ArrayBuffer ? { bytes: file, at: 0 } : await firstAnswer(file)
  if ('error' in got) return { answer: { failed: 'fetch', error: got.error }, transfers: [] }
  const here = performance.now()
  try {
    const decoded = kind === 'vlod'
      ? measureSculpted(await decodeSculptedVlod(got.bytes, options))
      : measureSculpted(await decodeSculptedGlb(got.bytes, options))
    return {
      answer: { decoded, at: got.at, fetchMs: here - asked, decodeMs: performance.now() - here },
      transfers: [
        ...('tiers' in decoded ? decoded.tiers.flatMap((t) => [t.geo, t.indices.buffer]) : [decoded.geo, decoded.indices.buffer]),
        decoded.mats.buffer,
        ...decoded.images.flatMap((im) => im.levels.map((lv) => lv.buffer)),
        ...measuredBuffers(decoded.measured),
      ],
    }
  } catch (err) {
    return { answer: { failed: 'decode', error: err instanceof Error ? `${err.message} ${err.stack ?? ''}` : String(err) }, transfers: [] }
  }
}

// Dedicated browser worker entrypoint (never executes in Node or on the page's main thread).
if (typeof self !== 'undefined' && typeof document === 'undefined' && typeof (globalThis as { process?: unknown }).process === 'undefined') {
  const workerSelf = self as unknown as {
    onmessage: ((ev: MessageEvent<SculptedDecodeAsk>) => void) | null
    postMessage(message: unknown, transfer?: Transferable[]): void
  }
  workerSelf.onmessage = async ({ data }) => {
    const { answer, transfers } = await answerDecodeAsk(data)
    workerSelf.postMessage(answer, transfers)
  }
}
