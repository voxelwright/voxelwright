import { LOCAL } from '../local.ts'
import { keepCorridor, type Manifest as KeptManifest, type WireSizes } from '../offline.ts'
import { PACKS_ENABLED } from '../pack.ts'
import { releaseCredits } from '../release-credits.ts'
import { streamPackName } from '../stream-packs.ts'
import { tileStore } from '../tile-store.ts'
import { checkBuildings, type BuildingInputs, type Buildings, type Houses } from '../building-inputs.ts'
import { digest, LEVELS, pause, type Level, type StreamContext } from './context.ts'
import type { Requests } from './requests.ts'

// ── Where the tiles come from (#450) ───────────────────────────────────────
// One owner for it: the page. Workers never fetch a tile; they ask the page (worker-port.ts), which fetches each tile
// once and hands its bytes to every core that wants it. Before this each core fetched its own: 3.2 requests for
// every tile before the park was whole.
//
// Two places tiles come from:
//   - a release (sf/release.md): a realm run alone names its pointer (`release` in its record). The page reads the
//     pointer once, checks the manifest against the pointer's hash, and from then on asks only for what that one
//     manifest lists, until it is loaded again. A key in its `sea` list, or one it does not list, is open water and
//     takes no request. A listed tile that does not come is a load error, never water.
//   - the page server (`?bay=1` under serve.mjs): the baked tiles its index lists, else the planet's tile, made on
//     asking (bay/earth.py). A 404 there is a place nobody made, and sea.
/** A tile's record in a release manifest. */
interface Record { path: string; bytes: number; sha256: string }
interface Pointer { version: number; release: string; manifest: string; rulesSha256?: string; buildings?: number; trial?: number }
interface Manifest { buildings?: Buildings; houses?: Houses; version: number; frame: string; far?: object; levels: (Level & { level: number; tiles: { [key: string]: Record }; sea: string[] })[]; names: { [square: string]: Record }; credits: string[] }
/** What the page knows of where tiles are: their levels, how to find one, the squares' names and whose data it is. */
export interface Source {
  levels: Level[]
  /** A tile's address and what it must be, or null where it is water and nothing is asked. */
  find(level: number, key: string): { url: string; level?: number; pack?: string; member?: string; bytes?: number; sha256?: string; listed: boolean } | null
  names: { square: string; url: string; bytes?: number; sha256?: string }[]
  credits: string[] | null
  /** The release this page is pinned to, and its manifest's address (far.ts reads its `far` from it), or null under the page server. */
  release: string | null
  manifest: string | null
  /** Present when the release's geometry requires these exact rules. */
  buildingRules?: string
  /** Beside it: the core its pages load, which its saved edits were made in (bay.ts `buildingRelease`), and the one its servers run and give their pages. */
  buildingCore?: string
  buildingServerCore?: string
  /** And the digest of each file beside the tiles that its cells are made of (building-inputs.ts). */
  buildingInputs?: BuildingInputs
  /** And of its shops and plazas (`placesData`). */
  buildingPlaces?: string
  /** The generated buildings the release holds, which its rules must end in (packs.ts). None in a trial of others. */
  houses?: Houses
  /** Whether the release holds a far model (its manifest's `far`). */
  far: boolean
  /** Parsed `manifest.far` listing from the release manifest so `far.ts` skips a duplicate 800 KB fetch/parse. */
  farListing: unknown | null
  /** Whether the manifest's hash was checked (crypto.subtle is only in secure contexts: https and localhost). */
  checked: boolean
  /** Whether the release lists a tile (its level, `tx_tz`): land it holds, not sea and not past its edge. Under the page server, never. */
  lists(level: number, key: string): boolean
  /** An object the release lists anywhere in its manifest (a tile, names, the far model's, street life's), by its path there: where it is and what it must be. Null for anything it does not list. */
  record(path: string): { url: string; bytes: number; sha256: string; listed: true } | null
}

export function createManifestSource(env: StreamContext, requests: Requests, pinned: string | null, BAKED: boolean) {
  const { BASE, FRAME, WORLD } = env
  const { readTimed } = requests

  async function readReleasedBytes(url: URL, init?: RequestInit): Promise<ArrayBuffer> {
    for (let again = 0; ; again++) {
      const ac = typeof AbortController === 'function' ? new AbortController() : null
      let timedOut = false
      let onAbort: (() => void) | null = null
      const timer = ac && requests.fetchTimeout > 0 && Number.isFinite(requests.fetchTimeout)
        ? setTimeout(() => { timedOut = true; ac.abort(new Error('release fetch timeout')) }, requests.fetchTimeout)
        : null
      let answer: Response | null = null
      try {
        const req = requests.read(url, ac ? { ...init, signal: ac.signal } : init)
        answer = await (ac
          ? Promise.race([req, new Promise<never>((_, rej) => { onAbort = () => rej(new Error('release fetch timeout')); ac.signal.addEventListener('abort', onAbort, { once: true }) })])
          : req)
        if (answer?.ok) {
          const read = answer.arrayBuffer()
          return await (ac
            ? Promise.race([read, new Promise<never>((_, rej) => { if (ac.signal.aborted) rej(new Error('release fetch timeout')); else ac.signal.addEventListener('abort', () => rej(new Error('release fetch timeout')), { once: true }) })])
            : read)
        }
        if (answer && answer.status >= 400 && answer.status < 500 && answer.status !== 408 && answer.status !== 429) {
          throw new Error(`${url.pathname}: ${answer.status}`)
        }
      } catch (e) {
        if (answer && answer.status >= 400 && answer.status < 500 && answer.status !== 408 && answer.status !== 429) throw e
        if (again >= requests.tries) throw (timedOut ? new Error(`${url.pathname}: timeout`) : e instanceof Error ? e : new Error(String(e)))
      } finally {
        if (timer !== null) clearTimeout(timer)
        if (ac && onAbort) ac.signal.removeEventListener('abort', onAbort)
      }
      if (again >= requests.tries) throw new Error(`${url.pathname}: ${timedOut ? 'timeout' : answer ? answer.status : 'no answer'}`)
      await pause(requests.wait * 2 ** again)
    }
  }

  /** The verified release this page reads, for keeping a race's corridor (offline.ts). */
  let kept: { manifest: KeptManifest; release: string; base: URL } | null = null
  let wireSizes: Promise<WireSizes | null> | null = null
  /**
   * Keeps every object a lap along `line` (x, z cells) can ask for in the content-addressed store (#1623): resolves when
   * what the car needs first is kept, the countdown's wait (offline.ts `splitCountdown`), and keeps the rest after, until
   * `signal` aborts. Resolves with how many came over the network; nothing to do (no verified release, no store) resolves
   * with 0. A failure is the caller's: the race still runs from the network.
   */
  async function keepRaceCorridor(line: ArrayLike<number>, signal?: AbortSignal): Promise<{ fetched: number; objects: number; wireBytes: number }> {
    await where().catch(() => null)
    const at = kept
    if (!at || !tileStore.enabled || !requests.usesStore) return { fetched: 0, objects: 0, wireBytes: 0 }
    // Without wire.json the corridor is planned from the manifest alone (sizes unknown): say so rather than plan quietly.
    const wire = await (wireSizes ??= fetch(new URL('wire.json', at.base))
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() as Promise<WireSizes> })
      .catch((err) => { console.warn(`wire.json unavailable, keeping the race corridor without wire sizes: ${err}`); return null }))
    const done = await keepCorridor(at.manifest, at.release, at.base, offlineTier(), line, { signal, wire: wire?.version === 1 ? wire : null })
    // The rest follows while the race runs, behind play's own requests.
    done.background.catch(() => {})
    return { fetched: done.fetched, objects: done.plan.objects.length, wireBytes: done.plan.wireBytes }
  }
  async function released(pointer: URL, inlined?: Pointer | null): Promise<Source> {
    // Use build-inlined release pointer when present to save a full RTT before fetching manifest.json;
    // still revalidate current.json lazily in the background so the service worker prunes old releases.
    let at: Pointer
    if (inlined && inlined.version === 1 && /^[0-9a-f]{64}$/.test(inlined.release) && typeof inlined.manifest === 'string') {
      at = inlined
      if (typeof document !== 'undefined') {
        setTimeout(() => { void requests.read(pointer, { cache: 'no-cache' }).catch(() => {}) }, 2500)
      }
    } else {
      // Asked once a page load, past any cache: the pointer is the one file that changes between releases.
      const pBytes = await readReleasedBytes(pointer, { cache: 'no-cache' })
      at = JSON.parse(new TextDecoder().decode(pBytes)) as Pointer
    }
    if (at.version !== 1 || !/^[0-9a-f]{64}$/.test(at.release)) throw new Error(`${pointer.pathname} is not a release pointer this page reads`)
    const where = new URL(at.manifest, pointer), bytes = await readReleasedBytes(where), sum = await digest(bytes)
    if (sum !== null && sum !== at.release) throw new Error(`the manifest is not release ${at.release.slice(0, 12)}`)
    if (sum !== null) requests.passed(where.href, bytes)
    const manifest = JSON.parse(new TextDecoder().decode(bytes)) as Manifest
    if (manifest.version !== 1) throw new Error(`manifest version ${manifest.version}: this page reads 1`)
    if (manifest.frame !== FRAME) throw new Error(`the release is in frame ${manifest.frame}, the page in ${FRAME}`)
    if (manifest.buildings !== undefined || at.buildings !== undefined) checkBuildings(manifest.buildings, at)
    const levels = [...manifest.levels].sort((a, b) => a.level - b.level), sea = levels.map((l) => new Set(l.sea)), listed = records(manifest)
    if (sum) kept = { manifest: manifest as unknown as KeptManifest, release: sum, base: where }
    if (sum && tileStore.enabled && requests.usesStore) {
      setTimeout(() => void tileStore.remember(sum, [
        ...Array.from(listed.values(), r => r.sha256), ...Object.values(LOCAL?.packs?.hashes ?? {}),
      ], pinned === sum), 1500)
    }
    return {
      levels: levels.map(({ size, gstep }) => ({ size, gstep })),
      // Water, in the sea list or past what the release holds: nothing is asked.
      lists: (level, key) => !!levels[level]?.tiles[key],
      find: (level, key) => {
        const r = levels[level]?.tiles[key]
        if (!r) {
          if (sea[level]?.has(key)) seaKeys++
          else unlisted++
          return null
        }
        const packs = LOCAL?.packs
        let pack: string | undefined
        if (level === 0 && PACKS_ENABLED && packs?.bay0 && requests.usesStore) {
          const [x, z] = key.split('_').map(Number)
          pack = new URL((packs.dir ?? 'packs/') + streamPackName('bay0', x, z, packs.bay0), where).href
        }
        return { level, pack, member: r.path, url: new URL(r.path, where).href, bytes: r.bytes, sha256: r.sha256, listed: true }
      },
      names: Object.entries(manifest.names).map(([square, r]) => ({ square, url: new URL(r.path, where).href, bytes: r.bytes, sha256: r.sha256 })),
      credits: releaseCredits(at.release, manifest.credits),
      release: at.release,
      manifest: where.href,
      buildingRules: manifest.buildings?.rulesSha256,
      buildingCore: manifest.buildings?.coreSha256,
      buildingServerCore: manifest.buildings?.serverCoreSha256,
      buildingPlaces: manifest.buildings?.placesSha256,
      buildingInputs: manifest.buildings?.inputs,
      houses: at.trial ? undefined : manifest.houses,
      far: !!manifest.far,
      farListing: manifest.far ?? null,
      checked: sum !== null,
      record: (path) => { const r = listed.get(path); return r ? { url: new URL(r.path, where).href, bytes: r.bytes, sha256: r.sha256, listed: true } : null },
    }
  }
  /** Every object record in a manifest, wherever it is (sf/release.md: each has a relative `path`, its `bytes` and `sha256`), by path. */
  function records(of: unknown, into = new Map<string, Record>()): Map<string, Record> {
    if (Array.isArray(of)) for (const v of of) records(v, into)
    else if (of && typeof of === 'object') {
      const r = of as Partial<Record>
      if (typeof r.path === 'string' && typeof r.bytes === 'number' && typeof r.sha256 === 'string') into.set(r.path, r as Record)
      else for (const v of Object.values(of)) records(v, into)
    }
    return into
  }
  async function served(): Promise<Source> {
    const i = await readTimed(`${BASE}tiles/index.json`, (r) => (r.ok ? r.json() : { levels: LEVELS, tiles: [[], [], []], squares: [] })) as { levels: Level[]; tiles: [number, number][][]; squares: string[]; hashes?: { [key: string]: string }[] }
    const has = i.tiles.map((l) => new Set(BAKED ? l.map(([x, z]) => `${x}_${z}`) : []))
    const hashes = Array.isArray(i.hashes) ? i.hashes : null
    const sha = (level: number, key: string): string | undefined => {
      const h = hashes?.[level]?.[key]
      return typeof h === 'string' && /^[a-f0-9]{64}$/.test(h) ? h : undefined
    }
    return {
      levels: i.levels,
      lists: () => false,
      find: (level, key) => {
        const baked = has[level]?.has(key)
        const h = baked ? sha(level, key) : undefined
        return {
          level,
          url: baked ? `${BASE}tiles/${level}/${key}.bay` : `${BASE}earth/${FRAME}/${level}/${key}.bay`,
          ...(h ? { sha256: h } : {}),
          listed: false,
        }
      },
      names: (BAKED ? i.squares : []).map((square) => ({ square, url: `${BASE}${square}.json` })),
      credits: null,
      release: null,
      manifest: null,
      far: false,
      farListing: null,
      checked: Boolean(hashes && globalThis.crypto?.subtle),
      record: () => null,
    }
  }
  let source: Promise<Source> | null = null
  /** Water keys asked for: in the release's sea list, and past what it lists. */
  let seaKeys = 0, unlisted = 0
  const water = () => ({ sea: seaKeys, unlisted })
  /** Where the tiles come from, read once: in the page only (a worker is told what it needs by the page). Clears on failure so callers can retry (#330). */
  /** The release pointer this page reads its Place from (a world's, else the realm's own), or null under the page server. */
  const releasePointer = (): URL | null =>
    WORLD?.pointer ? new URL(WORLD.pointer, location.href) : LOCAL?.release ? new URL(LOCAL.release, location.href) : null
  /** The tier a Place is kept for on this device (offline.ts): a phone's leaves out the finest far band. */
  const offlineTier = (): 'phone' | 'desktop' => env.DEVICE === 'phone' ? 'phone' : 'desktop'
  const where = (): Promise<Source> => {
    if (!source) {
      const p = WORLD?.pointer ? released(new URL(WORLD.pointer, location.href)) : LOCAL?.release ? released(new URL(LOCAL.release, location.href), LOCAL.pinned ?? null) : served()
      source = p
      p.catch(() => { if (source === p) source = null })
    }
    return source
  }

  /** Whether the release lists the finest tile at a column (cells), for a place a stranger names (#526, arrival.ts): read once the release is. */
  async function lists(): Promise<(x: number, z: number) => boolean> {
    const s = await where(), size = s.levels[0].size
    return (x, z) => s.lists(0, `${Math.floor(x / size)}_${Math.floor(z / size)}`)
  }

  function useRelease(pointer: string) {
    const p = released(new URL(pointer))
    source = p
    p.catch(() => { if (source === p) source = null })
    return p
  }

  return { where, water, lists, keepRaceCorridor, releasePointer, offlineTier, useRelease }
}

export type ManifestSource = ReturnType<typeof createManifestSource>
