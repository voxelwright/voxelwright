import {
  decodeSculptedGlb,
  decodeSculptedVlod,
  type SculptedCarDecodeOptions,
  type SculptedCarDecoded,
  type SculptedTierKind,
  type SculptedVlodDecodeOptions,
  type SculptedVlodDecoded,
} from '../sculpted-car-decode.ts'
import type { ResolvedSculptedTierAsset, SculptedCarManifest } from '../sculpted-car-manifest.ts'
import { fetchAsset } from './fetch-ahead.ts'

/** Decodes a sculpted GLB off the main thread in `sculpted-car-decode.ts` (falls back to sync in Node). */
export async function decodeSculptedGlbOffThread(
  bytes: ArrayBuffer,
  options: SculptedCarDecodeOptions,
): Promise<SculptedCarDecoded> {
  return decodeBytesOffThread(bytes, options)
}

async function decodeBytesOffThread(
  bytes: ArrayBuffer,
  options: SculptedCarDecodeOptions,
): Promise<SculptedCarDecoded> {
  if (typeof Worker === 'undefined') {
    return decodeSculptedGlb(bytes, options)
  }
  const worker = new Worker(new URL('../sculpted-car-decode.ts', import.meta.url), {
    type: 'module',
    name: 'sculpted-car-decode',
  })
  return new Promise<SculptedCarDecoded>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<SculptedCarDecoded | { error: string }>) => {
      const payload = ev.data
      if ('error' in payload) reject(new Error(payload.error))
      else resolve(payload)
    }
    worker.onerror = (ev: ErrorEvent) => reject(new Error(`SculptedCar decode worker error: ${ev.message}`))
    worker.postMessage({ kind: 'glb', bytes, options }, [bytes])
  }).finally(() => worker.terminate())
}

async function decodeVlodOffThread(
  bytes: ArrayBuffer,
  options: SculptedVlodDecodeOptions,
): Promise<SculptedVlodDecoded> {
  if (typeof Worker === 'undefined') {
    return decodeSculptedVlod(bytes, options)
  }
  const worker = new Worker(new URL('../sculpted-car-decode.ts', import.meta.url), {
    type: 'module',
    name: 'sculpted-car-vlod-decode',
  })
  return new Promise<SculptedVlodDecoded>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<SculptedVlodDecoded | { error: string }>) => {
      const payload = ev.data
      if ('error' in payload) reject(new Error(payload.error))
      else resolve(payload)
    }
    worker.onerror = (ev: ErrorEvent) => reject(new Error(`SculptedCar VLOD1 decode worker error: ${ev.message}`))
    worker.postMessage({ kind: 'vlod', bytes, options }, [bytes])
  }).finally(() => worker.terminate())
}

export async function fetchAndDecodeVlod(
  asset: ResolvedSculptedTierAsset,
  manifest: SculptedCarManifest,
): Promise<{ decoded: SculptedVlodDecoded; fetchMs: number; decodeMs: number; url: string }> {
  const fetchStart = performance.now()
  const got = await fetchAsset(asset)
  if ('error' in got) throw new Error(`SculptedCar "${manifest.id}": failed to fetch VLOD1 base (${got.error})`)
  const fetchMs = performance.now() - fetchStart
  const decodeStart = performance.now()
  const decoded = await decodeVlodOffThread(got.bytes, {
    expectedSha256: asset.sha256,
    defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
    plates: manifest.plates,
  })
  return { decoded, fetchMs, decodeMs: performance.now() - decodeStart, url: got.url }
}

export async function fetchAndDecodeTier(
  tier: ResolvedSculptedTierAsset,
  manifest: SculptedCarManifest,
  tierKind: SculptedTierKind,
  optional: boolean,
  understructure = false,
): Promise<{ decoded: SculptedCarDecoded; fetchMs: number; decodeMs: number; url: string } | null> {
  const fetchStart = performance.now()
  const got = await fetchAsset(tier)
  if ('error' in got) {
    if (optional) return null
    throw new Error(`SculptedCar "${manifest.id}": failed to fetch GLB (${got.error})`)
  }
  const fetchMs = performance.now() - fetchStart
  const decodeStart = performance.now()
  const decodeOptions: SculptedCarDecodeOptions = {
    expectedSha256: tier.sha256,
    materials: manifest.materials,
    rig: manifest.rig,
    display: manifest.display,
    defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
    tierKind,
    expectedWheelbaseMeters: understructure ? undefined : manifest.wheelbaseMeters,
    ...(understructure ? { understructure: true, strictRig: false } : { plates: manifest.plates }),
  }
  let decoded: SculptedCarDecoded
  try {
    decoded = await decodeBytesOffThread(got.bytes, decodeOptions)
  } catch (err) {
    if (optional) {
      const detail = err instanceof Error ? err.message : String(err)
      console.warn(`[SculptedCar] "${manifest.id}": optional ${understructure ? 'under-structure' : tierKind} tier failed to decode (${detail}); skipping tier`)
      return null
    }
    throw err
  }
  const decodeMs = performance.now() - decodeStart
  return { decoded, fetchMs, decodeMs, url: got.url }
}
