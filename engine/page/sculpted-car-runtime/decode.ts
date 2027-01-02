import type { SculptedCarDecodeOptions, SculptedCarDecoded, SculptedTierKind, SculptedVlodDecoded } from '../sculpted-car-decode.ts'
import type { Measured } from '../sculpted-car-measure.ts'
import { answerDecodeAsk, type SculptedDecodeAnswer, type SculptedDecodeAsk } from '../sculpted-car-worker.ts'
import type { ResolvedSculptedTierAsset, SculptedCarManifest } from '../sculpted-car-manifest.ts'
import { addressOf, takeAhead } from './fetch-ahead.ts'

type DecodedOf<Kind extends SculptedDecodeAsk['kind']> = Measured<Kind extends 'vlod' ? SculptedVlodDecoded : SculptedCarDecoded>

/** Has a worker decode a car file, and fetch it first if it is not here yet. Without workers (Node) it all runs here. */
async function decodeOffThread<Kind extends SculptedDecodeAsk['kind']>(
  ask: SculptedDecodeAsk & { readonly kind: Kind },
): Promise<SculptedDecodeAnswer<DecodedOf<Kind>>> {
  // The answer holds what the ask's kind decodes to.
  type Answer = SculptedDecodeAnswer<DecodedOf<Kind>>
  if (typeof Worker === 'undefined') return (await answerDecodeAsk(ask)).answer as Answer
  const worker = new Worker(new URL('../sculpted-car-worker.ts', import.meta.url), {
    type: 'module',
    name: `sculpted-car-${ask.kind}`,
  })
  return new Promise<Answer>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<Answer>) => resolve(ev.data)
    worker.onerror = (ev: ErrorEvent) => reject(new Error(`SculptedCar ${ask.kind} decode worker error: ${ev.message}`))
    worker.postMessage(ask, ask.file instanceof ArrayBuffer ? [ask.file] : [])
  }).finally(() => worker.terminate())
}

/** Decodes a sculpted GLB that is already here off the main thread. */
export async function decodeSculptedGlbOffThread(
  bytes: ArrayBuffer,
  options: SculptedCarDecodeOptions,
): Promise<SculptedCarDecoded> {
  const answer = await decodeOffThread({ kind: 'glb', file: bytes, options })
  if ('failed' in answer) throw new Error(answer.error)
  return answer.decoded
}

/** One of a car's files, decoded: from the bytes fetched ahead of play, else from the network by the worker. */
async function decodeAsset<Kind extends SculptedDecodeAsk['kind']>(
  asset: ResolvedSculptedTierAsset,
  ask: { readonly kind: Kind; readonly options: SculptedDecodeAsk['options'] },
) {
  const asked = performance.now()
  const early = await takeAhead(asset)
  const waitedMs = performance.now() - asked
  const answer = await decodeOffThread({ ...ask, file: early?.bytes ?? addressOf(asset) })
  if ('failed' in answer) return answer
  return {
    decoded: answer.decoded,
    fetchMs: waitedMs + answer.fetchMs,
    decodeMs: answer.decodeMs,
    url: asset.urls[early?.at ?? answer.at] ?? '',
  }
}

export async function fetchAndDecodeVlod(
  asset: ResolvedSculptedTierAsset,
  manifest: SculptedCarManifest,
): Promise<{ decoded: Measured<SculptedVlodDecoded>; fetchMs: number; decodeMs: number; url: string }> {
  const got = await decodeAsset(asset, {
    kind: 'vlod',
    options: {
      expectedSha256: asset.sha256,
      defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
      materials: manifest.materials,
      plates: manifest.plates,
    },
  })
  if (!('failed' in got)) return got
  throw new Error(got.failed === 'fetch' ? `SculptedCar "${manifest.id}": failed to fetch VLOD1 base (${got.error})` : got.error)
}

export async function fetchAndDecodeTier(
  tier: ResolvedSculptedTierAsset,
  manifest: SculptedCarManifest,
  tierKind: SculptedTierKind,
  optional: boolean,
  understructure = false,
): Promise<{ decoded: Measured<SculptedCarDecoded>; fetchMs: number; decodeMs: number; url: string } | null> {
  const got = await decodeAsset(tier, {
    kind: 'glb',
    options: {
      expectedSha256: tier.sha256,
      materials: manifest.materials,
      rig: manifest.rig,
      display: manifest.display,
      defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
      tierKind,
      expectedWheelbaseMeters: understructure ? undefined : manifest.wheelbaseMeters,
      ...(understructure ? { understructure: true, strictRig: false } : { plates: manifest.plates }),
    },
  })
  if (!('failed' in got)) return got
  if (!optional) throw new Error(got.failed === 'fetch' ? `SculptedCar "${manifest.id}": failed to fetch GLB (${got.error})` : got.error)
  if (got.failed === 'decode') {
    console.warn(`[SculptedCar] "${manifest.id}": optional ${understructure ? 'under-structure' : tierKind} tier failed to decode (${got.error}); skipping tier`)
  }
  return null
}
