// Local-dev T3 Studio & Asset Workbench bootstrap extracted from `engine/page/main.ts` (#98, #630).
// Computed dynamic import URLs keep workbench, oracle, and studio modules unreachable from static `sf/build.mjs` deploys.
import { STREAM, underfoot } from '../../../../../engine/page/bay.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import type { Cleave } from '../../../../../engine/page/cleave.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { BlastFlashState } from '../../../../../engine/page/glow.ts'
import type { HeroRenderer } from '../../../../../engine/page/hero-mesh.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living } from '../../../../../engine/page/living.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import type { DiffOracle, SourceDisplayPass } from '../../../../../engine/page/oracle-glb.ts'
import type { HuskView } from '../../../../../engine/page/husk-view.ts'
import type { SculptedDisplaySpec, SculptedView } from '../../../../../engine/page/sculpted-view.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { PodiumGraphics, PodiumHost } from '../../../../../engine/page/podium.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { ShaderProbeBreakdown } from '../../../../../engine/page/shader-probe.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { furniture } from '../../../../../engine/page/street-furniture.ts'
import type { StudioExtension } from '../../../../../engine/page/studio/types.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { StudioLightPresetId } from '../../../../../engine/page/workbench-lights.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { CompatHarness } from './compat-global.ts'
import { FINE, M, type Core } from '../../../../../engine/page/main/types.ts'

export interface StudioBootDeps {
  readonly stageWorkbench: boolean
  readonly studioWanted: boolean
  readonly podiumHost: PodiumHost | undefined
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly device: GPUDevice
  readonly sceneFormat: GPUTextureFormat
  readonly addLifecycleHook: (hook: import('./services.ts').GpuLifecycleHook) => void
  readonly core: Pick<Core, 'ground_at' | 'world_forget'>
  readonly getInner: () => Pick<Core, 'world_podium'>
  readonly world: World
  readonly nearLevels: World['levels']
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number]) => Promise<boolean>
  readonly march: Marcher
  readonly marine: Fog
  readonly falling: Pieces
  readonly alive: Living
  readonly pose: { x: number; y: number; z: number; yaw: number; pitch: number; tilt?: [number, number, number, number] }
  readonly view: () => View
  readonly controls: Input
  readonly watchers: Set<(gap: number) => void>
  readonly graphics: PodiumGraphics
  readonly firstPicture: Promise<void>
  readonly roadTracks: Tracks
  readonly carWheels: Wheels
  readonly smoke: Puffs
  readonly debris: Crumbs
  readonly moving: Map<number, Piece>
  readonly asked: boolean[]
  readonly shocks: Shock[]
  readonly cuts: { at: [number, number, number]; radius: number }[]
  readonly shotFolkSeeds: Set<number>
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly far: Link | null
  readonly mover: { postMessage(ask: Ask): void }
  readonly studioWaiting: StudioExtension[]
  readonly registerStudio: (ext: StudioExtension) => unknown
  readonly getPodiumActive: () => boolean
  readonly setPodiumActive: (active: boolean) => void
  readonly getStreetLife: () => Street | null
  readonly getNeighborhood: () => Neighborhood | null
  readonly getMoverWorker: () => Worker | null
  readonly getSkyLut: () => SkyLut | null
  readonly getCleave: () => Cleave | null
  readonly getRubble: () => AvbdRubble | null
  readonly getHour: () => number | null
  readonly setHour: (hour: number | null) => void
  readonly setSunAngles: (azimuthDeg: number, elevationDeg: number) => void
  readonly getFov: () => number
  readonly setFov: (fov: number) => void
  readonly getBodies: () => number
  readonly setBodies: (bodies: number) => void
  readonly wake: () => void
  readonly getBurning: () => number
  readonly setBurning: (burning: number) => void
  readonly getLying: () => readonly { piece: Piece; shown: number }[]
  readonly clearLying: () => void
  readonly clearPutting: () => void
  readonly setRunning: (running: boolean) => void
  readonly setFlames: (flames: Float32Array<ArrayBuffer>) => void
  readonly setLastBlast: (blast: BlastFlashState | null) => void
  readonly setGrassNeedsRefresh: (refresh: boolean) => void
  readonly setWorkbenchLights: (fn: ((sink: LocalLightSink, phases: number) => void) | null) => void
  readonly setPodiumPicturePending: (pending: 'hero' | 'pieces' | null) => void
  readonly setSourceDisplay: (pass: SourceDisplayPass | null) => void
  readonly ensurePodiumRefl: () => void
  readonly resetTaa: () => void
  readonly applyKnobsToSubsystems: () => void
  readonly probePixels: (uvs: readonly (readonly [number, number])[]) => Promise<ShaderProbeBreakdown[]>
  readonly smoothen: (kinds: Uint16Array, size: readonly [number, number, number], born: Born, timeoutMs?: number, surface?: Uint32Array, onDrop?: () => void) => void
  readonly loadHeroRenderer: () => Promise<HeroRenderer>
  readonly setWeather?: (weather: string) => void
  readonly compat: CompatHarness
  readonly onStudioBooted?: (studio: { registerExtension(ext: StudioExtension): () => void } | null) => void
}

const nextTwoFrames = (): Promise<void> =>
  new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))

/** Boots the Asset Workbench, Diff Oracle, Podium host wiring, and T3 Studio in non-local dev sessions. */
export function bootWorkbenchAndStudio(deps: StudioBootDeps): void {
  if (LOCAL || (!deps.stageWorkbench && !deps.studioWanted)) return

  const wbMod = ['/page/workbench', 'ts'].join('.')
  const wbVehMod = ['/page/workbench-vehicle', 'ts'].join('.')
  const {
    stageWorkbench, studioWanted, podiumHost, query, canvas, device, core, world,
    nearLevels, nearMain, march, marine, falling, alive, pose, view, controls, watchers,
    graphics, firstPicture, roadTracks, carWheels, smoke, debris, moving, asked, shocks,
    cuts, shotFolkSeeds, spoiled, far, mover, studioWaiting, registerStudio,
  } = deps

  const wbReady = Promise.all([
    (podiumHost ? podiumHost.workbench() : import(wbMod)) as Promise<typeof import('../../../../../engine/page/workbench.ts')>,
    (podiumHost ? podiumHost.vehicle() : import(wbVehMod)) as Promise<typeof import('../../../../../engine/page/workbench-vehicle.ts')>,
  ]).then(([wb, wbVeh]) => {
    const setWorkbenchEnvironment = async (env: 'podium' | 'city') => {
      const wantPodium = env === 'podium'
      if (wantPodium === deps.getPodiumActive()) return
      deps.setPodiumActive(wantPodium)
      const streetLife = deps.getStreetLife()
      if (streetLife) {
        streetLife.enabled = !wantPodium
        if (wantPodium) streetLife.reset()
      }
      const neighborhood = deps.getNeighborhood()
      if (neighborhood) neighborhood.enabled = !wantPodium
      const inner = deps.getInner()
      inner.world_podium?.(wantPodium ? 1 : 0)
      march.maps = wantPodium ? false : query.get('maps') !== '0'
      march.sun.spoilAll()
      world.setPodium(wantPodium)
      deps.getMoverWorker()?.postMessage({ podium: wantPodium })
      if (wantPodium) {
        deps.ensurePodiumRefl()
        pose.x = 5.8
        pose.y = core.ground_at(0, 0) / M + 2.1
        pose.z = 5.0
        pose.yaw = (-131 * Math.PI) / 180
        pose.pitch = (-8.5 * Math.PI) / 180
      } else {
        if (STREAM) {
          await underfoot(inner, 740, 4060)
          await nearMain(inner, 740, 4060)
          deps.getMoverWorker()?.postMessage({ bay: [740, 4060] })
        }
        pose.x = 81.5
        pose.y = Math.max(-2, core.ground_at(740, 4060) / M) + 2.4
        pose.z = 411.5
        pose.yaw = (-53.75 * Math.PI) / 180
        pose.pitch = (-8.56 * Math.PI) / 180
      }
      deps.setGrassNeedsRefresh(true)
      world.update([pose.x * M * FINE, pose.y * M * FINE, pose.z * M * FINE])
      deps.resetTaa()
      deps.getSkyLut()?.invalidate()
      march.invalidateEnvProbe()
      await nextTwoFrames()
      const checkLevels = wantPodium
        ? world.levels.slice(0, Math.min(3, world.levels.length))
        : nearLevels
      const levelsReady = () =>
        world.stats.stale === 0 &&
        world.stats.made > 0 &&
        checkLevels.every((l) => l.whole.high.every((h, a) => h - l.whole.low[a] >= l.grid[a] / 2))
      const waitEnd = performance.now() + (wantPodium ? 6000 : 15_000)
      while (performance.now() < waitEnd && !levelsReady()) {
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
      }
      deps.resetTaa()
      await nextTwoFrames()
    }

    const workbench = wb.createAssetWorkbench({
      pieces: falling,
      pose,
      canvas,
      view,
      groundAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
      setHour: deps.setHour,
      getHour: deps.getHour,
      setSunAngles: deps.setSunAngles,
      setCloud: (v) => { march.cloud = Math.max(0, Math.min(1, v)); march.invalidateEnvProbe(); deps.resetTaa() },
      getCloud: () => march.cloud,
      setRain: (v) => { march.rain = v; march.invalidateEnvProbe() },
      getRain: () => march.rain,
      setFog: (v) => { marine.strength = Math.max(0, Math.min(1, v)); march.invalidateEnvProbe() },
      getFog: () => marine.strength,
      setWeather: (w) => {
        deps.setWeather?.(w)
      },
      setFov: (v) => { deps.setFov(Math.max(20, Math.min(120, v))) },
      getFov: deps.getFov,
      tubeLights: march.tubeLights,
      knobs: march.knobs,
      onKnobsChange: () => { deps.applyKnobsToSubsystems(); deps.resetTaa() },
      probePixels: deps.probePixels,
      setWorkbenchLights: deps.setWorkbenchLights,
      setEnvironment: setWorkbenchEnvironment,
      getEnvironment: () => (deps.getPodiumActive() ? 'podium' : 'city'),
      clearStage: async () => {
        const hasDirt = alive.chunks().length > 0 || deps.getBodies() > 0 || deps.getBurning() > 0 || moving.size > 0 || world.done().length > 0
        if (!hasDirt) return
        for (const t of [...alive.things]) alive.vanish(t)
        // A spawn can still be waiting for its first solver ID. Forget
        // that request before the bridge stops accepting old replies.
        if (!far) alive.forget()
        for (const piece of moving.values()) piece.destroy()
        for (const l of deps.getLying()) l.piece.destroy()
        moving.clear()
        furniture.clear()
        deps.clearLying()
        deps.clearPutting()
        asked.length = 0
        shocks.length = 0
        cuts.length = 0
        shotFolkSeeds.clear()
        roadTracks.clear()
        carWheels.clear()
        deps.getCleave()?.clear()
        deps.getRubble()?.clear()
        smoke.clear()
        debris.clear()
        deps.setLastBlast(null)
        deps.setBodies(0)
        deps.setBurning(0)
        deps.setRunning(false)
        deps.setFlames(new Float32Array(0))
        if (!far) mover.postMessage({ forget: true })
        for (const e of world.swap([])) spoiled.push({ box: e.box })
        core.world_forget()
        const podiumNow = deps.getPodiumActive()
        deps.getInner().world_podium?.(podiumNow ? 1 : 0)
        world.setPodium(podiumNow)
        deps.getMoverWorker()?.postMessage({ podium: podiumNow })
        world.update([pose.x * M * FINE, pose.y * M * FINE, pose.z * M * FINE])
        deps.resetTaa()
        await nextTwoFrames()
      },
      resetTaa: deps.resetTaa,
      smoothen: deps.smoothen,
    })

    workbench.registerAdapter(wbVeh.createVehicleWorkbenchAdapter({
      alive,
      previewPaint: !!podiumHost,
      send: (ask) => { if (!far) mover.postMessage(ask) },
      wake: deps.wake,
    }))
    deps.compat.attach({ workbench })

    // A person at the podium orbits with the mouse; headless capture sessions keep the plain pose.
    if (podiumHost) podiumHost.attachCamera(canvas, workbench, controls, pose, deps.getFov, deps.setFov, (frame) => { watchers.add(frame) })
    else if (stageWorkbench && query.get('headless') !== '1' && query.get('orbit') !== '0') wb.attachOrbitControls(canvas, workbench)

    // Diff oracle (#696) + dev-only LIT source-mesh display (#939): imported by a joined name only on workbench pages.
    let sourceDisplayOn = false
    // Which copy the source view draws (#947): the full source or a reduced game-weight level beside it.
    let sourceLevel = 'full'
    let setSourceDisplay: ((on: boolean, choice?: string) => Promise<boolean>) | undefined
    const sourceParam = query.get('source')?.trim() ?? ''
    const sourceWanted = Boolean(sourceParam && sourceParam !== '0' && sourceParam !== 'false')
    // A generated car that is not in the registry (#961): `?husk=<name>` draws `<workbench dir>/husk/<name>.bin` (an HSK1
    // pack from sf/husk-pack.mjs) where the staged car stands. Off unless asked: nothing is imported or built until then.
    const huskParam = query.get('husk')?.trim() ?? ''
    const huskWanted = /^[a-z0-9_-]{1,80}$/i.test(huskParam) && huskParam !== '0' && huskParam !== 'false'
    let huskOn = false
    let setHuskDisplay: ((on: boolean, name?: string) => Promise<boolean>) | undefined
    let sculptedOn = false
    let setSculptedDisplay: ((on: boolean, spec?: SculptedDisplaySpec, reload?: boolean) => Promise<boolean>) | undefined
    if (stageWorkbench) {
      const oracleMod = ['/page/oracle-glb', 'ts'].join('.')
      let oracle: Promise<DiffOracle> | null = null
      let loadedPackKey = ''
      const ensureOracle = () => oracle ??= (import(oracleMod) as Promise<typeof import('../../../../../engine/page/oracle-glb.ts')>).then((m) => m.createDiffOracle({
        device, renderer: deps.loadHeroRenderer, heroes: () => falling.list().filter((p) => p.hero && p.cell > 0), view,
        size: () => [canvas.width, canvas.height], tubeLights: () => march.tubeLights.buffer, knobs: () => march.knobs.buffer,
      }))
      const resolvePackId = () => {
        const rawId = (workbench.status().asset as { id?: string } | null)?.id ?? ''
        if (/^[a-z0-9_-]{1,80}$/i.test(rawId)) return rawId
        const urlSlug = (assetAsked ?? '').split('?')[0].split('/').pop()?.replace(/\.json$/i, '') ?? ''
        return /^[a-z0-9_-]{1,80}$/i.test(urlSlug) ? urlSlug : 'rove'
      }
      // `choice` is a level (`full`, `300k`, `150k`, `60k`) or a pack URL; absent keeps the current level.
      setSourceDisplay = async (on: boolean, choice?: string) => {
        if (!on) {
          sourceDisplayOn = false
          if (oracle) (await oracle).setDisplay(false)
          deps.resetTaa()
          return false
        }
        // Re-showing after a pack-URL override keeps that URL (its key is the URL itself).
        if (choice === undefined && sourceLevel === 'url' && loadedPackKey) choice = loadedPackKey
        const isLevel = choice === undefined ||/^(full|300k|150k|60k)$/.test(choice)
        const urlOverride = isLevel ? undefined : choice
        const level = isLevel ? choice ?? sourceLevel : 'url'
        const o = await ensureOracle()
        const assetId = resolvePackId()
        const wantKey = urlOverride || `id:${assetId}:${level}`
        if (wantKey !== loadedPackKey) {
          let packUrl = urlOverride
          if (!packUrl) {
            const res = await fetch(`/workbench/oracle/pack?id=${encodeURIComponent(assetId)}&level=${level}`)
            if (!res.ok) throw new Error(`oracle pack failed (${res.status}): ${await res.text()}`)
            const data = await res.json() as { packUrl: string }
            packUrl = data.packUrl
          }
          await o.load(packUrl)
          loadedPackKey = wantKey
          sourceLevel = level
        }
        o.setDisplay(true)
        sourceDisplayOn = true
        if (huskOn && husk) { (await husk).setDisplay(false); huskOn = false }
        if (sculptedOn && sculpted) { (await sculpted).setDisplay(false); sculptedOn = false }
        deps.setSourceDisplay(o)
        deps.resetTaa()
        return true
      }
      let mesh = { device, march, format: deps.sceneFormat }
      let accepted: HuskView['appliedMaterial']
      let meshRequest = 0, materialRequest = 0
      const huskMod = ['/page/husk-view', 'ts'].join('.')
      let husk: Promise<HuskView> | null = null
      let huskView: HuskView | null = null
      let huskName = ''
      let huskLoad: Awaited<ReturnType<HuskView['load']>> | null = null
      const sculptedMod = ['/page/sculpted-view', 'ts'].join('.')
      let sculpted: Promise<SculptedView> | null = null
      let sculptedView: SculptedView | null = null
      let sculptedSpec: SculptedDisplaySpec | null = null
      let sculptedKey = ''
      let sculptedLoad: Awaited<ReturnType<SculptedView['load']>> | null = null
      let lastMeshPaint: import('../../../../../engine/page/husk-materials.ts').HuskPaintOverride | null = null
      let lastMeshLamps: readonly [number, number, number] | null = null
      let lastMeshDoors: readonly [number, number] | null = null
      const ensureHusk = () => husk ??= ((podiumHost ? podiumHost.husk() : import(huskMod)) as Promise<typeof import('../../../../../engine/page/husk-view.ts')>)
        .then((m) => {
          const { device, march, format } = mesh
          return m.createHuskView(device, () => ({ globals: march.globals, sunMap: march.sun.all, localLights: march.localLights.buffer }), march.tubeLights.buffer, format)
        })
      const ensureSculpted = () => sculpted ??= ((podiumHost ? podiumHost.sculptedView() : import(sculptedMod)) as Promise<typeof import('../../../../../engine/page/sculpted-view.ts')>)
        .then((m) => {
          const { device, march, format } = mesh
          return m.createSculptedView(device, () => ({ globals: march.globals, sunMap: march.sun.all, localLights: march.localLights.buffer }), march.tubeLights.buffer, format)
        })
      setHuskDisplay = async (on: boolean, name?: string, reload = false) => {
        const request = ++meshRequest
        if (!on) {
          huskOn = false
          if (husk) (await husk).setDisplay(false)
          // Restore any active sculpted or oracle display when turning husk off.
          deps.setSourceDisplay(sculptedOn && sculpted ? await sculpted : sourceDisplayOn && oracle ? await oracle : null)
          deps.resetTaa()
          return false
        }
        const want = name ?? (huskName || huskParam)
        if (!/^[a-z0-9_-]{1,80}$/i.test(want)) throw new Error('no husk pack named: open the workbench with ?husk=<name>')
        const h = await ensureHusk()
        if (request !== meshRequest) return false
        huskView = h
        if (want !== huskName || reload) {
          const url = podiumHost?.packUrl(want) ?? `/workbench/asset/husk/${want}.bin${reload ? `?t=${Date.now()}` : ''}`
          const loaded = await h.load(url, () => request === meshRequest)
          if (request !== meshRequest) return false
          huskLoad = loaded
          accepted = undefined
          huskName = want
        }
        // The staged car's middle: its pieces' own centres of mass need not be (a hero is a cropped skin).
        const origin = (workbench.status().asset as { origin?: readonly number[] } | null)?.origin
        // (No staged car: the podium's middle.)
        const mid = mesh.march.tubeLights.stageCenter
        h.setAnchor(origin ? [origin[0], origin[2]] : [mid[0], mid[2]])
        if (sculptedView) {
          sculptedView.setDisplay(false)
          sculptedView.unload()
          sculptedSpec = null
          sculptedKey = ''
          sculptedLoad = null
          sculptedOn = false
        }
        if (sourceDisplayOn && oracle) { (await oracle).setDisplay(false); sourceDisplayOn = false }
        h.setDisplay(true)
        huskOn = true
        deps.setSourceDisplay(h)
        deps.resetTaa()
        return true
      }
      setSculptedDisplay = async (on: boolean, spec?: SculptedDisplaySpec, reload = false) => {
        const request = ++meshRequest
        if (!on) {
          sculptedOn = false
          if (sculpted) (await sculpted).setDisplay(false)
          deps.setSourceDisplay(huskOn && husk ? await husk : sourceDisplayOn && oracle ? await oracle : null)
          deps.resetTaa()
          return false
        }
        const want = spec ?? sculptedSpec
        if (!want || !/^[a-z0-9_-]{1,80}$/i.test(want.name) || !want.hi) {
          throw new Error('no sculpted vehicle spec supplied: pass { name, base, hi } to setSculptedDisplay')
        }
        const s = await ensureSculpted()
        if (request !== meshRequest) return false
        sculptedView = s
        const key = `${want.name}|${want.base}|${want.hi}|${want.hiSha256 ?? ''}|${want.fit ?? ''}`
        if (key !== sculptedKey || reload) {
          const loadSpec: SculptedDisplaySpec = reload
            ? { ...want, hi: `${want.hi}${want.hi.includes('?') ? '&' : '?'}t=${Date.now()}` }
            : want
          const loaded = await s.load(loadSpec, () => request === meshRequest)
          if (request !== meshRequest) return false
          sculptedLoad = loaded
          sculptedSpec = want
          sculptedKey = key
        }
        const origin = (workbench.status().asset as { origin?: readonly number[] } | null)?.origin
        const mid = mesh.march.tubeLights.stageCenter
        s.setAnchor(origin ? [origin[0], origin[2]] : [mid[0], mid[2]])
        if (huskView) {
          huskView.setDisplay(false)
          huskView.unload()
          huskName = ''
          huskLoad = null
          accepted = undefined
          huskOn = false
        }
        if (sourceDisplayOn && oracle) { (await oracle).setDisplay(false); sourceDisplayOn = false }
        s.setDisplay(true)
        sculptedOn = true
        deps.setSourceDisplay(s)
        deps.resetTaa()
        return true
      }
      const previewMaterial = async (edit: import('../../../../../engine/shader/preview.ts').PreviewEdit) => {
        const h = huskView
        if (!huskOn || !h?.active) throw new Error('Show a mesh car before previewing a material')
        materialRequest++
        const result = await h.previewMaterial(edit)
        if (result.status === 'applied' && h === huskView) {
          accepted = h.appliedMaterial
          deps.resetTaa()
        }
        return result
      }
      deps.addLifecycleHook({
        destroy() {
          meshRequest++
          huskView?.unload()
          huskView = husk = huskLoad = null
          sculptedView?.unload()
          sculptedView = sculpted = sculptedLoad = null
        },
        async rebind(next) {
          mesh = { device: next.device, march: next.march, format: next.gpu.sceneFormat }
          const name = huskName, edit = accepted, request = materialRequest
          const prevSculpted = sculptedSpec
          const prevPaint = lastMeshPaint
          const prevLamps = lastMeshLamps
          const prevDoors = lastMeshDoors
          huskName = ''
          sculptedKey = ''
          if (sculptedOn && prevSculpted) {
            try {
              if (await setSculptedDisplay!(true, prevSculpted) && sculptedView) {
                if (prevPaint !== null) sculptedView.setPaint(prevPaint)
                if (prevLamps) sculptedView.setLamps(prevLamps[0], prevLamps[1], prevLamps[2])
                if (prevDoors) sculptedView.setDoors(prevDoors[0], prevDoors[1])
              }
            } catch (error) {
              sculptedOn = false
              console.warn('Sculpted mesh restore failed', error)
            }
          }
          if (!huskOn || !name) { accepted = undefined; return }
          try {
            if (await setHuskDisplay!(true, name)) {
              if (huskView) {
                if (prevPaint !== null) huskView.setPaint(prevPaint)
                if (prevLamps) huskView.setLamps(prevLamps[0], prevLamps[1], prevLamps[2])
                if (prevDoors) huskView.setDoors(prevDoors[0], prevDoors[1])
              }
              if (edit && request === materialRequest) {
                const result = await previewMaterial(edit)
                if (result.status === 'error') console.warn('Material restore failed', result.diagnostics)
              }
            }
          } catch (error) {
            // A missing local pack must not abort recovery of the whole game.
            huskOn = false
            accepted = undefined
            console.warn('Mesh restore failed', error)
          }
        },
      })
      deps.compat.attach({
        oracle: ensureOracle,
        // The mesh car's lamp state (dev: a check or a person sets it); nothing is made until a pack is shown.
        huskLamps: async (head: number, brake: number, reverse = 0) => {
          lastMeshLamps = [head, brake, reverse]
          if (sculptedOn && sculpted) (await sculpted).setLamps(head, brake, reverse)
          else if (husk) (await husk).setLamps(head, brake, reverse)
        },
        husk: async () => husk ? { ...(await husk).stats(), on: huskOn, name: huskName, load: huskLoad && { bytes: huskLoad.bytes, parts: huskLoad.parts, triangles: huskLoad.triangles, uploadMs: huskLoad.uploadMs } } : null,
        sculpted: async () => sculpted ? { ...(await sculpted).stats(), on: sculptedOn, name: sculptedSpec?.name ?? '', load: sculptedLoad } : null,
      })
      Object.assign(workbench, {
        previewMaterial,
        async shaderEditor(ctx: import('../../../../../engine/page/studio/types.ts').StudioCtx) {
          const path = ['/page/workbench-shader', 'ts'].join('.')
          const mod = await import(path) as typeof import('../../../../../engine/page/workbench-shader.ts')
          return mod.shaderEditor(workbench, ctx, () => mesh.device)
        },
        async inspectMaterial(u: number, v: number) {
          if (!huskView) throw Error('Select a body first')
          return huskView.inspectMaterial(u, v)
        },
        materialRevision: () => accepted?.revision ?? null,
        cancelMaterial(clear = false) {
          huskView?.cancelMaterial(clear)
          if (clear) { materialRequest++; accepted = undefined; deps.resetTaa() }
        },
        getHuskDisplay: () => huskOn,
        huskWheelsDrawn: () => huskOn && !!huskView?.stats().wheelsDrawn,
        getHuskName: () => huskName,
        setHuskDisplay,
        getSculptedDisplay: () => sculptedOn,
        getSculptedName: () => sculptedSpec?.name ?? '',
        sculptedReady: () => sculptedOn && !!sculptedView?.stats().hiReady,
        setSculptedDisplay,
        setHuskPaint: (paint: import('../../../../../engine/page/husk-materials.ts').HuskPaintOverride | null) => {
          lastMeshPaint = paint
          if (sculptedOn && sculptedView) {
            sculptedView.setPaint(paint)
            return true
          }
          if (!huskView) return false
          huskView.setPaint(paint)
          return true
        },
        setHuskDoors: (left: number, right: number) => {
          lastMeshDoors = [left, right]
          return sculptedOn && sculptedView ? sculptedView.setDoors(left, right) : huskView?.setDoors(left, right) ?? false
        },
        setHuskLamps: (head: number, brake: number, reverse = 0) => {
          lastMeshLamps = [head, brake, reverse]
          if (sculptedOn && sculptedView) {
            sculptedView.setLamps(head, brake, reverse)
            return true
          }
          if (!huskView) return false
          huskView.setLamps(head, brake, reverse)
          return true
        },
        getSourceDisplay: () => sourceDisplayOn,
        getSourceLevel: () => sourceLevel,
        setSourceDisplay,
      })
    }

    const lightAsked = query.get('light')?.trim() as StudioLightPresetId | undefined
    const defaultLightPreset = lightAsked || (podiumHost ? 'nfs-cyber' : stageWorkbench && deps.getPodiumActive() && (!query.has('hour') || sourceWanted || huskWanted) ? 'nfs-white' : undefined)
    const assetAsked = podiumHost?.asset ?? query.get('asset')?.trim() ?? (stageWorkbench && (sourceWanted || huskWanted) ? '/workbench/asset/rove.json' : undefined)
    if (stageWorkbench && (assetAsked || defaultLightPreset)) {
      void firstPicture.then(async () => {
        if (assetAsked) {
          podiumHost?.loadingCar()
          const slug = assetAsked.split('?')[0].split('/').pop()?.replace(/\.json$/i, '')
          await workbench.load({
            url: assetAsked,
            ...(slug && /^[a-z0-9_-]{1,80}$/i.test(slug) ? { id: slug } : {}),
            // A hosted podium ships no bake provenance (pick and provenance are the workshop's).
            ...(podiumHost ? { provenanceUrl: '' } : {}),
            ...(query.get('assetType') ? { type: query.get('assetType')! } : {}),
            ...(query.get('variant') ? { variant: query.get('variant')! } : {}),
          })
          if (!query.has('at') && !query.has('look')) {
            try { await workbench.setCamera('three-quarter') } catch {}
          }
        }
        if (defaultLightPreset) {
          await workbench.setLighting({ preset: defaultLightPreset })
        }
        if (sourceWanted && setSourceDisplay) {
          await setSourceDisplay(true, sourceParam === '1' || sourceParam === 'true' ? 'full' : sourceParam)
        }
        if (huskWanted && setHuskDisplay) await setHuskDisplay(true, huskParam)
        else if (podiumHost?.sculpted && setSculptedDisplay) {
          const slug = podiumHost.asset.split('?')[0].split('/').pop()?.replace(/\.json$/i, '') || 'sculpted'
          await setSculptedDisplay(true, { name: slug, ...podiumHost.sculpted })
        }
        else if (podiumHost?.pack) await setHuskDisplay!(true, podiumHost.pack)
        await podiumHost?.ready(workbench, graphics)
        if (podiumHost?.sculpted) {
          for (let waited = 0; waited < 10_000 && !workbench.sculptedReady!(); waited += 50) await new Promise((r) => setTimeout(r, 50))
          podiumHost.pictured()
        } else if (podiumHost?.pack) {
          // Its wheels are the last part to load, so the car is whole once they draw.
          for (let waited = 0; waited < 10_000 && !workbench.huskWheelsDrawn!(); waited += 50) await new Promise((r) => setTimeout(r, 50))
          podiumHost.pictured()
        } else if (podiumHost) {
          const asset = workbench.status().asset as { heroMesh?: unknown }
          deps.setPodiumPicturePending(asset.heroMesh ? 'hero' : 'pieces')
        }
      }).catch((e: unknown) => { podiumHost?.failed(e); console.warn(`workbench boot: ${e instanceof Error ? e.message : String(e)}`) })
    }
    return workbench
  }).catch((e: unknown) => { podiumHost?.failed(e); console.warn(`workbench: ${e instanceof Error ? e.message : String(e)}`) })

  if (studioWanted) {
    const studioEntry = ['/page/studio', 'index.ts'].join('/')
    void wbReady.then(() => import(studioEntry)).then((m: { bootStudio: (o: { engine: unknown; canvas: HTMLCanvasElement }) => Promise<unknown> }) =>
      m.bootStudio({ engine: deps.compat.target, canvas }),
    ).then((studioInst) => {
      const reg = (studioInst ?? (deps.compat.target.studio as { registerExtension?(ext: StudioExtension): () => void } | undefined)) as
        | { registerExtension?(ext: StudioExtension): () => void }
        | null
        | undefined
      deps.onStudioBooted?.(reg && typeof reg.registerExtension === 'function' ? (reg as { registerExtension(ext: StudioExtension): () => void }) : null)
      for (const ext of studioWaiting.splice(0)) registerStudio(ext)
    })
      .catch((e: unknown) => console.warn(`studio: ${e instanceof Error ? e.message : String(e)}`))
  }
}
