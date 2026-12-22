import type { ResolvedSculptedTierAsset } from '../sculpted-car-manifest.ts'
import { streetCarAssets, type StreetCarAssetOptions } from '../sculpted-car-release.ts'

/**
 * Car files asked for before the street can use them (#2385). A first visit knows its opening's cars at once, but
 * their loads run one after the other, and only when the street's pipelines are made: the network stood idle until then.
 * The bytes wait here for `fetchAsset`, which takes them once and falls back to its own fetch for anything missing.
 */
interface Ahead { started: Promise<ArrayBuffer | null> | null }
const ahead = new Map<string, Ahead>()

/** Two at a time leaves the browser's other connections to the world. */
const LANES = 2
/** Bytes nobody asked for are let go after this. */
const HOLD_MS = 180_000

/** A file named by its hash may come from the browser's cache; any other must be fresh. */
const cacheFor = (asset: ResolvedSculptedTierAsset): RequestCache => asset.sha256 ? 'force-cache' : 'no-store'

async function bytesOf(url: string, init: RequestInit): Promise<ArrayBuffer> {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`)
  return response.arrayBuffer()
}

/** Starts fetching every file the street will ask for to load these cars, in the order given. */
export async function fetchCarsAhead(ids: readonly string[], opts: StreetCarAssetOptions, signal?: AbortSignal): Promise<void> {
  const queue: string[] = []
  for (const id of ids) {
    const assets = streetCarAssets(id, opts)
    if (!assets) continue
    const files = assets.vlodBase ? [assets.vlodBase] : [assets.near, assets.traffic, assets.understructure, ...assets.coarse]
    for (const file of files) {
      const url = file?.sha256 ? file.urls[0] : undefined
      if (!url || ahead.has(url)) continue
      ahead.set(url, { started: null })
      queue.push(url)
    }
  }
  const lane = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      const entry = ahead.get(url)
      if (!entry || signal?.aborted) continue
      entry.started = bytesOf(url, { cache: 'force-cache', priority: 'low', signal }).catch(() => null)
      await entry.started
    }
  }
  const asked = [...queue]
  const drop = () => { for (const url of asked) ahead.delete(url) }
  signal?.addEventListener('abort', drop, { once: true })
  await Promise.all(Array.from({ length: LANES }, lane))
  const timer: unknown = setTimeout(drop, HOLD_MS)
  // Node keeps a process alive for a timer; a page has no such call.
  if (typeof timer === 'object') (timer as { unref?: () => void } | null)?.unref?.()
}

/** One car file's bytes: those fetched ahead, else from the first address that answers. */
export async function fetchAsset(asset: ResolvedSculptedTierAsset): Promise<{ bytes: ArrayBuffer; url: string } | { error: string }> {
  let last: unknown = null
  for (const url of asset.urls) {
    const early = asset.sha256 ? ahead.get(url)?.started : undefined
    ahead.delete(url)
    if (early) {
      const held = await early
      if (held) return { bytes: held, url }
    }
    try {
      return { bytes: await bytesOf(url, { cache: cacheFor(asset) }), url }
    } catch (err) {
      last = err
    }
  }
  return { error: last instanceof Error ? last.message : String(last ?? 'no asset URLs') }
}
