import { LOCAL } from '../local.ts'
import { MAX_MARK_BYTES, releaseBuffer } from '../wasm.ts'
import { housesIn, inputsWhole, isBoundFile, withHouses, type BuildingInputs } from '../building-inputs.ts'
import { tileStore } from '../tile-store.ts'
import type { Source } from './manifest.ts'
import { canShareBuffer, digest, toShared, type Landmark, type StreamContext, type TileBuffer } from './context.ts'
import { computeLandmarkBoxes, createLandmarkDemandStore, type LandmarkBox, type LandmarkDemandStore } from './landmark-demand.ts'
import { createPackReleaseGuard } from './pack-release.ts'
import type { Requests } from './requests.ts'
import type { WorkerPacks, WorkerPort } from './worker-port.ts'

const fromBase64 = (b64: string): ArrayBuffer => {
  const bin = atob(b64), out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

export function createStaticPacks(env: StreamContext, requests: Requests, worker: WorkerPort, where: () => Promise<Source>) {
  const { BASE, FRAME, WORLD } = env
  const { portReady, packs } = worker
  const { readTimed, readSteady } = requests
  const mainPackReleaseGuard = createPackReleaseGuard({
    canRelease: () => env.owns && env.DEVICE === 'phone' && !canShareBuffer(),
    onRelease: (kind, buf) => {
      if (kind === 'landmarks') landmarksPack = null
      else kerbing = null
      releaseBuffer(buf)
    },
    delayMs: 300,
  })

  /** The files a rebuilt city's cells are made of, by digest, once its release (a worker: its page) has said; undefined for an ordinary city. */
  let bound: BuildingInputs | undefined
  /** Whether this context's release can require rules. A pin that names no buildings answers without reading the manifest. */
  const mayRequire = () => env.ON && FRAME === '10n4250' && env.owns && !!(WORLD?.pointer || LOCAL?.pinned?.buildings || (LOCAL?.release && !LOCAL.pinned))
  const inputs = async (): Promise<BuildingInputs | undefined> => {
    // Standalone workers have no page sending city inputs on a port.
    if (!env.ON) return
    if (!env.owns) { await portReady; bound = packs.buildingInputs }
    else if (mayRequire()) {
      const named = (await where()).buildingInputs, cut = LOCAL?.bay?.cut
      if (named && cut !== undefined && !inputsWhole(cut)) throw new Error('the landing does not say what its city is cut to')
      bound = named && (cut ?? named)
    }
    return bound
  }
  /** Bytes a server or page already holds, as they are: refused where the release names others (`named`, by digest). Null only in an ordinary city. */
  const same = async (name: string, bytes: TileBuffer | null, named: string | undefined): Promise<void> => {
    if (!named) return
    if (!bytes) throw new Error(`${name} is missing, and this city's buildings are bound to it`)
    if (await digest(bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).slice().buffer) !== named) throw new Error(`${name} is not the one this city's release names`)
  }
  /**
   * Where a rebuilt city's own files stay when a later build puts its own at `/bay/` (building-inputs.ts `boundFiles`):
   * beside its manifest. Undefined for an ordinary city, and for the landing, whose cut of them is its own.
   */
  const shelf = async (): Promise<string | undefined> => {
    if (!env.owns) { await portReady; return packs.buildingShelf }
    if (!mayRequire() || LOCAL?.bay?.cut) return
    const { buildingRules, manifest } = await where()
    return buildingRules && manifest ? new URL('bay/', manifest).href : undefined
  }
  /** Where a file is asked for first: on that shelf where the page's own pin says so, without waiting for the manifest, else in `/bay/`. */
  const at = (name: string): string => {
    const pin = env.owns && !WORLD && LOCAL?.release && !LOCAL.bay?.cut ? LOCAL.pinned : undefined
    return pin?.buildings && isBoundFile(name) ? new URL(`bay/${name}`, new URL(pin.manifest, new URL(LOCAL!.release!, location.href))).href : `${BASE}${name}`
  }
  /**
   * What came for a file beside the tiles (null: nothing), as an ordinary city takes it. A rebuilt city takes the one its
   * release names and no other: `/bay/` or a cache may hold another city's by now, so it is asked for on the release's
   * own shelf, then in `/bay/` past any cache, and then it is an error, never a city without it.
   */
  const theOne = async (name: string, bytes: ArrayBuffer | null, named: string | undefined): Promise<ArrayBuffer | null> => {
    if (!named || (bytes && await digest(bytes) === named)) return bytes
    const dir = await shelf(), kept = dir && `${dir}${name}`
    let last: ArrayBuffer | null = null
    for (const url of [!(bytes && kept === at(name)) && kept, `${BASE}${name}?v=${named}`]) {
      if (!url) continue
      last = await readTimed(url, async (r) => (r.ok ? r.arrayBuffer() : null), requests.fetchTimeout).catch(() => null) ?? last
      if (last && await digest(last) === named) return last
    }
    await same(name, last, named)
    return last
  }
  /** `theOne` for the files every core takes. */
  const ours = async (name: string, bytes: ArrayBuffer | null): Promise<ArrayBuffer | null> => theOne(name, bytes, (await inputs())?.[name])
  /** Remembers what is on its way, and forgets it if it fails, so that it can be asked for again. */
  const keeping = <T>(got: Promise<T>, forget: (got: Promise<T>) => void): Promise<T> => { got.catch(() => forget(got)); return got }

  let landmarks: Promise<Landmark[]> | null = null
  const heroes = () => (landmarks ??= keeping(Promise.all([listedHeroes(), inputs()]).then(async ([list, named]) =>
    !named || (!env.owns && packs.heroes) ? list : JSON.parse(new TextDecoder().decode((await ours('heroes.json', null))!)) as Landmark[]), (p) => { if (landmarks === p) landmarks = null }))
  const listedHeroes = (): Promise<Landmark[]> => (
    !env.ON ? Promise.resolve([])
      : Array.isArray(LOCAL?.bay?.heroes) ? Promise.resolve(LOCAL.bay.heroes as Landmark[])
        : !env.owns ? portReady.then(() => packs.heroes ?? readTimed(`${BASE}heroes.json`, (r) => (r.ok ? (r.json() as Promise<Landmark[]>) : [])).catch(() => []))
          : readTimed(at('heroes.json'), (r) => (r.ok ? (r.json() as Promise<Landmark[]>) : [])).catch(() => [])
  )

  /**
   * A file of the road's marks a Bay world has beside its tiles (sf/marks.mjs), or null: San Francisco's alone (its cells
   * are counted in frame 10n4250), so a world in another frame asks for none. Where it is missing or cannot be had, what
   * the roads look like for it is said, not left to be noticed.
   */
  const markFile = (name: string, without: string, timeoutMs = requests.fetchTimeout, say: 'error' | 'warn' = 'error') => (env.ON && FRAME === '10n4250' ? readTimed(at(name), (r) => {
    if (r.ok) return r.arrayBuffer()
    console[say](`no road marks (${at(name)}: ${r.status}): ${without}`)
    return null
  }, timeoutMs).catch((e: Error) => { console[say](`no road marks (${at(name)}: ${e.message}): ${without}`); return null }) : Promise.resolve(null))
  /** The squares the marks cover, and no segments (marks-squares.bin, 2.5 KB): what every core needs before it makes a sector. */
  let squaring: Promise<TileBuffer | null> | null = null
  // Asked three times, a second apart, before a core goes on without them: a core that missed them keeps the bake's paint
  // under the page's lines in its own sectors.
  const markedSquares = () => (squaring ??= keeping(
    !(env.ON && FRAME === '10n4250') ? Promise.resolve(null)
      : typeof LOCAL?.bay?.marksSquares === 'string' ? ours('marks-squares.bin', fromBase64(LOCAL.bay.marksSquares)).then(toShared)
        : !env.owns ? portReady.then(() => (packs.squares !== undefined ? packs.squares : markFile('marks-squares.bin', "this core keeps the bake's 50 cm paint").then((b) => ours('marks-squares.bin', b))))
          : (async () => {
            for (let tries = 3; ; tries--) {
              const bytes = await markFile('marks-squares.bin', tries > 1 ? 'asking again' : "this core keeps the bake's 50 cm paint")
              if (bytes || tries <= 1 || !(env.ON && FRAME === '10n4250')) return toShared(await ours('marks-squares.bin', bytes))
              await new Promise((r) => setTimeout(r, 1000))
            }
          })(), (p) => { if (squaring === p) squaring = null }
  ))
  /** Surveyed kerb polylines (kerbs.bin, sf/kerbs.mjs): loaded once on the page and shared with every core before it makes sectors (#150). */
  let kerbing: Promise<TileBuffer | null> | null = null
  const surveyedKerbs = () => (kerbing ??= keeping(
    !(env.ON && FRAME === '10n4250') ? Promise.resolve(null)
      : !env.owns ? portReady.then(() => (packs.kerbs !== undefined ? packs.kerbs : markFile('kerbs.bin', "sidewalks keep the bake's 50 cm raster").then((b) => ours('kerbs.bin', b))))
        : (async () => {
          for (let tries = 3; ; tries--) {
            const bytes = await markFile('kerbs.bin', tries > 1 ? 'asking again' : "sidewalks keep the bake's 50 cm raster")
            if (bytes || tries <= 1 || !(env.ON && FRAME === '10n4250')) {
              const out = toShared(await ours('kerbs.bin', bytes))
              if (out instanceof ArrayBuffer) mainPackReleaseGuard.track('kerbs', out)
              return out
            }
            await new Promise((r) => setTimeout(r, 1000))
          }
        })(), (p) => { if (kerbing === p) kerbing = null }
  ))
  /** Surveyed elevated bridges, viaducts, ramps and piers (bridges.bin, sf/bridges.mjs): loaded once on the page and shared with every core (#228). */
  let bridging: Promise<TileBuffer | null> | null = null
  const surveyedBridges = () => (bridging ??= keeping(
    !(env.ON && FRAME === '10n4250') ? Promise.resolve(null)
      : !env.owns ? portReady.then(() => (packs.bridges !== undefined ? packs.bridges : markFile('bridges.bin', 'elevated highways keep bare-earth DEM').then((b) => ours('bridges.bin', b))))
        : (async () => {
          for (let tries = 3; ; tries--) {
            const bytes = await markFile('bridges.bin', tries > 1 ? 'asking again' : 'elevated highways keep bare-earth DEM')
            if (bytes || tries <= 1 || !(env.ON && FRAME === '10n4250')) return toShared(await ours('bridges.bin', bytes))
            await new Promise((r) => setTimeout(r, 1000))
          }
        })(), (p) => { if (bridging === p) bridging = null }
  ))
  let bridgesFailed = false
  /** `surveyedBridges` for a cook that can go on without them: a failure is warned about once, not flattened in silence. A rebuilt city has no such cook. */
  const surveyedBridgesOrWarn = () => surveyedBridges().catch((err) => {
    if (bound) throw err
    if (!bridgesFailed) { bridgesFailed = true; console.warn(`bridges.bin failed to load, fine tiles cook without elevated bridges: ${err}`) }
    return null
  })
  /** Streamed Place data pack (`landmarks.bin`, `tunnels.bin`, `rules.bin`, #1505). Retries 3× on transient errors, fast-null on 404. */
  const placePackFileOnce = async (name: string, without: string): Promise<{ ok: boolean; missing?: boolean; buf: ArrayBuffer | null }> => {
    if (!(env.ON && FRAME === '10n4250')) return { ok: true, buf: null }
    try {
      return await readSteady(at(name), async (r) => {
        if (r.ok) return { ok: true, buf: await r.arrayBuffer() }
        if (r.status === 404) return { ok: true, missing: true, buf: null }
        console.error(`streamed place pack failed (${at(name)}: ${r.status}): ${without}`)
        return { ok: false, buf: null }
      })
    } catch (e) {
      console.error(`streamed place pack failed (${at(name)}: ${(e as Error).message}): ${without}`)
      return { ok: false, buf: null }
    }
  }
  const placePackFile = async (name: string, without: string, onTransientFail: () => void, onMissing?: string, keepArrayBuffer = false): Promise<TileBuffer | null> => {
    for (let tries = 3; ; tries--) {
      const res = await placePackFileOnce(name, tries > 1 ? 'retrying' : without)
      if (res.missing && onMissing) return placePackFile(onMissing, without, onTransientFail, undefined, keepArrayBuffer)
      const gaveUp = tries <= 1 && !res.ok
      if (gaveUp) onTransientFail()
      if (res.ok || gaveUp || !(env.ON && FRAME === '10n4250')) {
        const resolved = name.startsWith('rules') ? await ownPalette(res.buf) : await ours(name, res.buf)
        return keepArrayBuffer ? resolved : toShared(resolved)
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  /** `theOne` for the rules. What is wrong with others `checkedRules` says. */
  const ownPalette = async (bytes: ArrayBuffer | null) => (required ? theOne(`rules-${required}.bin`, bytes, required).catch(() => bytes) : ownHouses(bytes))
  /**
   * The rules of a release that holds generated buildings, with those very buildings behind them (#2844). They are an
   * object of the release, so a new build of the engine, a rollback or a visit to a shared world finds the kept copy.
   * Without them a core would raise the survey's old buildings under this release's far model. So that is an error, and
   * never a city.
   */
  const ownHouses = async (bytes: ArrayBuffer | null): Promise<ArrayBuffer | null> => {
    if (!env.owns || !(WORLD?.pointer || LOCAL?.release)) return bytes
    // (The landing's rules end in the few houses its one view can show: sf/landing.mjs.)
    const cut = LOCAL?.bay?.houses, release = await where(), houses = cut ?? release.houses
    generated = !!houses
    behind = houses ?? null
    if (!houses) return bytes
    const is = async (body: Uint8Array<ArrayBuffer> | null) => { const sum = body?.byteLength === houses.bytes && await digest(body); return sum === null || sum === houses.sha256 }
    if (bytes && await is(housesIn(new Uint8Array(bytes), houses))) return bytes
    const at = !cut && bytes ? release.record(release.houses!.path) : null
    for (let tries = 3; at && tries > 0; tries--) {
      const hash = requests.usesStore && tileStore.enabled ? at.sha256 : undefined
      const pack = await readSteady(at.url, (r) => (r.ok ? r.arrayBuffer() : null), { hash }).catch((e: Error) => { console.error(`${at.url}: ${e.message}`); return null })
      if (pack && await is(new Uint8Array(pack))) {
        requests.passed(at.url, pack)
        const combined = withHouses(new Uint8Array(bytes!), new Uint8Array(pack)).buffer
        releaseBuffer(bytes)
        if (requests.usesStore) releaseBuffer(pack)
        return combined
      }
      if (pack) releaseBuffer(pack)
      if (tries > 1) await new Promise((r) => setTimeout(r, requests.wait))
    }
    throw new Error("the buildings of this city's release did not come with its rules")
  }
  /** Whether the cells of this city are made of generated buildings, so that no core may go on without its rules. */
  let generated = false
  /** The buildings that `ownHouses` put behind the rules. */
  let behind: { bytes: number; sha256: string } | null = null
  let landmarksPack: Promise<TileBuffer | null> | null = null
  let landmarkStore: LandmarkDemandStore | null = null
  let landmarkBoxesCache: Promise<LandmarkBox[] | null> | null = null
  const streamedLandmarks = () => (landmarksPack ??= keeping(
    !(env.ON && FRAME === '10n4250') ? Promise.resolve(null)
      : !env.owns ? portReady.then(() => (packs.landmarks !== undefined ? packs.landmarks : placePackFile('landmarks.bin', 'streamed landmarks are unavailable', () => { landmarksPack = null })))
        : placePackFile('landmarks.bin', 'streamed landmarks are unavailable', () => { landmarksPack = null }, undefined, env.DEVICE === 'phone').then((out) => {
          // On phones, split the 36 MB landmarks bundle into a ~0.2 MB metadata stub bundle plus
          // gzip-compressed per-ID packs loaded spatially on demand so all 5 Wasm cores avoid
          // holding ~217 MB of distant landmark bricks permanently (#2509). Keep `out` as an
          // ArrayBuffer on phones so `createLandmarkDemandStore` detaches it instead of leaving
          // a 36 MB SharedArrayBuffer in `jsBacking` (#2855).
          if (out && env.DEVICE === 'phone') {
            const store = createLandmarkDemandStore(out)
            if (store) {
              landmarkStore = store
              return store.stubBundle
            }
          }
          if (out instanceof ArrayBuffer) mainPackReleaseGuard.track('landmarks', out)
          return out
        }), (p) => { if (landmarksPack === p) landmarksPack = null }
  ))
  /** World-cell landmark bounding boxes when on-demand landmark loading is active, or `null` for full-load mode. */
  const landmarkDemandBoxes = (): Promise<LandmarkBox[] | null> => (landmarkBoxesCache ??= keeping(
    !(env.ON && FRAME === '10n4250') ? Promise.resolve(null)
      : !env.owns ? portReady.then(() => packs.landmarkBoxes ?? null)
        : Promise.all([streamedLandmarks(), heroes()]).then(([, h]) =>
            landmarkStore ? computeLandmarkBoxes(h, landmarkStore.meta) : null), (p) => { if (landmarkBoxesCache === p) landmarkBoxesCache = null }
  ))
  /** Returns one filtered `LND1` pack for landmark `id` at `minStep`, on demand (#2509). */
  const getLandmarkPack = async (id: number, minStep: number): Promise<ArrayBuffer | null> => {
    if (!env.owns) return worker.landmarkFromPage(id, minStep)
    await streamedLandmarks()
    return landmarkStore ? landmarkStore.getPack(id, minStep) : null
  }
  let tunnelsPack: Promise<TileBuffer | null> | null = null
  const streamedTunnels = () => (tunnelsPack ??= keeping(
    !(env.ON && FRAME === '10n4250') ? Promise.resolve(null)
      : !env.owns ? portReady.then(() => (packs.tunnels !== undefined ? packs.tunnels : placePackFile('tunnels.bin', 'streamed tunnels are unavailable', () => { tunnelsPack = null })))
        : placePackFile('tunnels.bin', 'streamed tunnels are unavailable', () => { tunnelsPack = null }), (p) => { if (tunnelsPack === p) tunnelsPack = null }
  ))
  // Shared worlds serve the pack held by their process. A static shell
  // names the exact bytes it was built with, even across cached upgrades.
  let required: string | undefined
  // A missing optional palette can use the old one. A missing floor plan
  // changes collision. Refuse the load before any sector uses the wrong city.
  async function checkedRules(bytes: TileBuffer | null, expected?: string) {
    if (expected) {
      if (!bytes) throw new Error('required building rules are unavailable')
      const body = bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).slice().buffer
      if (await digest(body) !== expected) throw new Error('building rules do not match the release')
    }
    return bytes
  }
  const fetchRules = async () => {
    if (mayRequire()) required = (await where()).buildingRules
    const hash = required ?? LOCAL?.pinned?.rulesSha256
    const name = WORLD?.release ? `rules.bin?lots=1&release=${WORLD.release}`
      : hash && /^[a-f0-9]{64}$/.test(hash) ? `rules-${hash}.bin` : 'rules.bin'
    const fallback = !required && name.startsWith('rules-') ? 'rules.bin' : undefined
    const bytes = await placePackFile(name, 'streamed place rules are unavailable', () => { rulesPack = null }, fallback)
    return checkedRules(bytes, required)
  }
  let rulesPack: Promise<TileBuffer | null> | null = null
  /** A worker's own copy went once its core had it: another core of this worker asks the page for the rules (`releaseWorkerPacks`). */
  let rulesLetGo = false
  const streamedRules = () => {
    if (rulesPack) return rulesPack
    const pending = !(env.ON && FRAME === '10n4250') ? Promise.resolve(null)
      : !env.owns ? portReady.then(async () => {
          required = packs.buildingRules
          generated = !!packs.generated
          const rules = rulesLetGo ? await worker.rulesFromPage() : packs.rules
          if ((required || generated) && !rules) throw new Error('worker missing required building rules')
          return rules !== undefined ? rules : fetchRules()
        })
        : fetchRules()
    rulesPack = pending
    // Like the manifest, a failed read may be retried. Do not discard a
    // newer promise installed by a live edit while the first read was out.
    pending.catch(() => { if (rulesPack === pending) rulesPack = null })
    return pending
  }
  /** A core that failed leaves none of what the page lent for it: 28 MB, and by the next try the page may have other rules. */
  const forgetLentRules = () => { if (rulesLetGo) rulesPack = null }
  /** Names the rules by what is in them, for what is kept that was made with them: '' where they could not be had. */
  let named: { rules: TileBuffer; name: Promise<string> } | null = null
  const rulesName = async (): Promise<string> => {
    const rules = await streamedRules().catch(() => undefined)
    if (!rules) return rules === null ? 'none' : ''
    if (named?.rules !== rules) {
      // (The buildings were checked as they came: 28 MB are not to be read again.)
      const houses = replaced ? null : behind, own = new Uint8Array(rules, 0, rules.byteLength - (houses?.bytes ?? 0))
      named = { rules, name: digest(own.slice()).then((sum) => (sum ? sum.slice(0, 12) + (houses?.sha256.slice(0, 12) ?? '') : '')) }
    }
    return named.name
  }
  /** Set by the first live reload and never cleared: what was built since may stand on other rules than the last ones. A rebuilt release takes none (`ownRules`). */
  let replaced = false
  /**
   * The release whose measured buildings and rooms this page's cells come from, or null where it has none (#2580). Its
   * digest covers the survey, the rules, the skyline and the core, so saved edits need no other identity (realms.ts
   * `requireSameBuildings`). Rejects where the release cannot be read, or its rules were replaced on the live page.
   * bay.ts asks this of the cores too.
   */
  async function buildingRelease(): Promise<string | null> {
    if (!mayRequire()) return null
    const { buildingRules, release } = await where()
    if (!buildingRules) return null
    if (LOCAL?.bay?.cut) throw new Error('This view shows a part of the city, so its edits belong to no release.')
    if (replaced) throw new Error("This city's rules were replaced while the page was open, so its edits belong to no release. Load the page again to use snapshots.")
    return release
  }
  /**
   * Whether live rules are the release's own, asked before anything takes them: false at once where nothing is bound, so
   * an ordinary city's trials go on in the same turn as ever. On rebuilt buildings any other rules are refused.
   */
  const ownRules = (bytes: Uint8Array<ArrayBuffer>): false | Promise<boolean> => !mayRequire() ? false : (async () => {
    const { buildingRules } = await where()
    if (!buildingRules) return false
    if (await digest(bytes.slice().buffer) !== buildingRules) throw new Error("This city's buildings are bound to its release, so its rules cannot be replaced. Nothing was changed. Try other rules on the original city.")
    return true
  })()
  /** Replaces the cached rules pack so newly spawned or rehired workers receive live reloaded rules without refetching. */
  const setRulesPack = (bytes: ArrayBuffer) => {
    replaced = true
    const copy = bytes.slice(0)
    packs.rules = copy
    rulesPack = Promise.resolve(copy)
  }
  /**
   * The marks themselves (marks.bin, 1.5 MB, 0.4 MB as Brotli), for the march (marks.ts): asked for once the place is
   * shown round the eye (main.ts), not before, so they cost the first picture nothing. The cores have stopped drawing
   * the bake's paint by then, so until they come the roads are bare; one that failed is asked for again on the next call.
   */
  const movers = new Set<Worker>()
  let contactMarks: Uint8Array | null = null
  const marks = async () => {
    // (Lines on the road are no cells: a rebuilt city without its own is drawn bare and says so, and never has others.)
    const bytes = await markFile('marks.bin', 'the roads are bare asphalt until they come').then((b) => ours('marks.bin', b)).catch((e: Error) => { console.error(`no road marks: ${e.message}`); return null })
    if (bytes && bytes.byteLength > MAX_MARK_BYTES) {
      console.warn('Road markings exceed the decoder limit')
      return null
    }
    if (bytes) {
      // The renderer releases its buffer. Keep one independent copy for a
      // replacement physics worker, without making sector workers index it.
      contactMarks = new Uint8Array(bytes).slice()
      for (const mover of movers) mover.postMessage({ roadMarks: contactMarks })
    }
    return bytes
  }
  /** The 3D minimap and road navigation graph (map.bin, sf/map.mjs): fetched lazily once the visitor engages so cold load stays lean. */
  // Use a fresh cache key so an older map without featured markers or police stations cannot shadow the updated map:
  // the service worker answers from the cache first, and recovery sends an arrest to a station the map must hold.
  const mapData = () => markFile('map.bin?featured=1&police=1', 'the 3D minimap and GPS map are unavailable until loaded', Math.max(requests.fetchTimeout, 30_000))
  /** Neighborhood storefronts, parody brands, and civic plazas (places.json, sf/places.mjs): fetched lazily once after first view. */
  let placesCache: Promise<ArrayBuffer | null> | null = null
  // Asked three times, a second apart, and only the last miss is an error (#1706): on a phone the opening zoom holds the
  // page's thread for seconds, long enough for a 2.8 MB fetch's timer to fire with its bytes still queued behind it, and
  // the next ask may get them from the cache. A miss that is asked again is a warning, not a fault someone must triage.
  const placesData = () => (placesCache ??= (async () => {
    for (let left = 3; ; left--) {
      const last = left <= 1
      const buf = await markFile('places.json', last ? 'neighborhood storefronts and plazas are unavailable until loaded' : 'asking again', requests.fetchTimeout, last ? 'error' : 'warn')
      if (buf || last || !(env.ON && FRAME === '10n4250')) return buf
      await new Promise((r) => setTimeout(r, 1000))
    }
  })().then(async (buf) =>
    // A rebuilt city's garages are cut by it: its release's own, or none and no garage opens.
    mayRequire() ? theOne('places.json', buf, (await where()).buildingPlaces) : buf,
  ).catch((e: Error) => { console.error(`no shops or plazas: ${e.message}`); return null }).then((buf) => {
    if (!buf) placesCache = null
    return buf
  }))
  /** Releases the cached raw `places.json` ArrayBuffer once parsed into JS objects so phones do not pin 2.8 MB forever (#544). */
  const releasePlacesData = () => { placesCache = null }

  async function useServerPacks(o: WorkerPacks & { heroes: Landmark[]; heroesFile?: ArrayBuffer | null; squares: ArrayBuffer | null }, expected?: string, named?: BuildingInputs) {
    const rules = await checkedRules(o.rules ?? null, expected)
    // One that is not there is an error for whoever makes a core of it: a server's own thread holds a release only to read its objects.
    const given = async <T extends TileBuffer>(name: string, bytes: T | null | undefined): Promise<Promise<T | null>[]> => {
      if (bytes) await same(name, bytes, named?.[name])
      const is = bytes || !named ? Promise.resolve(bytes ?? null) : Promise.reject(new Error(`${name} is missing, and this city's buildings are bound to it`))
      is.catch(() => {})
      return [is]
    }
    const [[heroesFile], [squares], [kerbs], [bridges], [landmarksIs], [tunnels]] = await Promise.all([
      given('heroes.json', o.heroesFile), given('marks-squares.bin', o.squares), given('kerbs.bin', o.kerbs), given('bridges.bin', o.bridges),
      given('landmarks.bin', o.landmarks), given('tunnels.bin', o.tunnels)])
    required = expected
    bound = named
    landmarks = heroesFile.then((file) => (named ? JSON.parse(new TextDecoder().decode(file!)) as Landmark[] : o.heroes))
    landmarks.catch(() => {})
    squaring = squares
    kerbing = kerbs
    bridging = bridges
    landmarksPack = landmarksIs
    landmarkStore = null
    landmarkBoxesCache = Promise.resolve(null)
    tunnelsPack = tunnels
    rulesPack = Promise.resolve(rules)
  }

  function releaseWorkerPacks(lndBytes: TileBuffer | null, workerKerbs: TileBuffer | null, workerBridges: TileBuffer | null,
    lines: TileBuffer | null, tunBytes: TileBuffer | null, rulBytes: TileBuffer | null, alsoRead: boolean) {
    // Workers do not need their structured-cloned 26 MB static pack ArrayBuffers after ingest (#1659):
    // detach and release them immediately (clearing worker caches so any later recore() re-fetches cleanly)
    // and notify the page so the next phone worker can begin its serialized handoff.
    // (`alsoRead`: another core of this worker is taking in the same buffers, so they go when it is done with them.)
    const dropWorkerBuf = (buf: TileBuffer | null | undefined) => {
      if (!alsoRead && buf instanceof ArrayBuffer) releaseBuffer(buf)
    }
    if (lndBytes === packs.landmarks) { packs.landmarks = undefined; landmarksPack = null; dropWorkerBuf(lndBytes) }
    if (workerKerbs === packs.kerbs) { packs.kerbs = undefined; kerbing = null; dropWorkerBuf(workerKerbs) }
    if (workerBridges === packs.bridges) { packs.bridges = undefined; bridging = null; dropWorkerBuf(workerBridges) }
    if (lines === packs.squares) { packs.squares = undefined; squaring = null; dropWorkerBuf(lines) }
    if (tunBytes === packs.tunnels) { packs.tunnels = undefined; tunnelsPack = null; dropWorkerBuf(tunBytes) }
    // The rules end in a generated city's buildings, 28 MB that the core now holds itself (#2844). A replacement core
    // asks the page for them again: a worker has no shell digest, and refetching rules.bin would restore the legacy
    // geometry.
    packs.rules = undefined; rulesPack = null
    if (rulBytes) { rulesLetGo = true; dropWorkerBuf(rulBytes) }
    worker.acknowledgePacks()
  }

  /** Asks now for everything `prepare` will wait for, so a page fetches it beside `core.wasm` and not after compiling it. */
  const prefetch = () => {
    for (const ask of [heroes, markedSquares, streamedRules, streamedTunnels, streamedLandmarks, surveyedKerbs, surveyedBridges]) void ask().catch(() => {})
  }
  return {
    prefetch, heroes, markedSquares, surveyedKerbs, surveyedBridges, surveyedBridgesOrWarn,
    streamedLandmarks, landmarkDemandBoxes, getLandmarkPack,
    streamedTunnels, streamedRules, rulesName, setRulesPack, ownRules, mayRequire, buildingRelease, marks, mapData, placesData, releasePlacesData,
    mainPackReleaseGuard, useServerPacks, releaseWorkerPacks, forgetLentRules, movers,
    get buildingRules() { return required },
    get generated() { return generated },
    get buildingInputs() { return bound },
    shelf,
    get contactMarks() { return contactMarks },
  }
}

export type StaticPacks = ReturnType<typeof createStaticPacks>
