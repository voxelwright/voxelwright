// zahynailo.dev's live view (#2288): the city seen from the park, drawn into a canvas of a page that is complete
// without it (services/site/generator/home.mjs: the still of this very view, the signs' links, the fog and the
// controls). The page loads this module once it has shown itself, and shows the canvas when the picture is in.
//
// It says what it needs, one import at a time, and holds nothing of the game: the core, the makers of cells, the march,
// the far model's landing cut, the sky and its clouds, and the signs. No people, traffic, physics, map, tools, settings
// or loader. What a visitor may ask for once the picture is there (the radio, what is hidden in the windows) is in
// modules of its own, fetched then.
//
// The eye stands still. That is why it can be quick: the march is compiled in the one form a frame here draws, only the
// cells the view sees are made (landing-view.ts), and the makers rest once it is whole (world.ts `restsWhenWhole`).
// It leaves only to look at a sign (`fly`): part of the way there and the rest by its lens, over the same cells and
// faces, so nothing more of the city is fetched for it.
import { offscreen, openGpu, type Offscreen } from '../../../../../engine/probe/gpu.ts'
import { BUDGET, DEVICE, compiledCore, marks, need, openPageCore, setTileArrived, surveyReady, where } from '../../../../../engine/page/bay.ts'
import { atmosphereAt, type SkyOwner } from './sky.ts'
import type { Boards, Needs as BoardNeeds } from '../../../../../engine/page/boards.ts'
import type { CoreSubset } from '../../../../../engine/page/core-abi.d.ts'
import { far, type Far } from '../../../../../engine/page/far.ts'
import { cappedVerticalFovDeg } from '../../../../../engine/page/fov.ts'
import { glow } from '../../../../../engine/page/glow.ts'
import { faceDetail, lensFor, unseen, type Wedge } from '../../../../../engine/page/landing-view.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { M, type Core } from '../../../../../engine/page/main/types.ts'
import { MIRRORS, SHADOWS, marcher, type MarcherDrawExtra, type View } from '../../../../../engine/page/march.ts'
import { confirmPatch, pagedBudget } from '../../../../../engine/page/paged-bricks.ts'
import { pieces, type Pieces } from '../../../../../engine/page/pieces.ts'
import { QUALITY_SPECS } from '../../../../../engine/page/perf-mode.ts'
import { passes, type Pass } from '../../../../../engine/page/plugins.ts'
import { dayLeft, skyFrame, type SkyInput } from '../../../../../engine/page/sky-frame.ts'
import { createSkyLut } from '../../../../../engine/page/sky-lut.ts'
import { setSunSide } from '../../../../../engine/page/sun.ts'
import { mergeRows } from '../../../../../engine/page/tidy.ts'
import { createVolumetricClouds } from '../../../../../engine/page/volumetric-clouds.ts'
import { SIDE, World } from '../../../../../engine/page/world.ts'

/** How the picture is drawn: the device decides (`auto`), or the visitor does. */
export type Picture = 'auto' | 'low' | 'high'

export interface ViewOptions {
  canvas: HTMLCanvasElement
  picture: Picture
  /** How far the picture is, 0 to 1, as it comes: what the page's fog clears by. */
  progress(share: number): void
  /** Whether the banner planes fly (unless told not to: the still is taken without them). */
  planes?: boolean
  /** The view ended by itself (the device was lost): the page shows its still again. */
  lost(why: string): void
}

export interface LiveView {
  readonly sky: SkyOwner
  picture: Picture
  /** Where each sign is on the page now, client px, by its id: what the page lays its links over. */
  signs(): Record<string, { x: number; y: number; wide: number; high: number }>
  /** Lights a sign as one under the pointer, or none. */
  hot(id: string | null): void
  /** Flies the eye up to a sign. True when it is there, false if there is none or another flight took over. */
  fly(id: string): Promise<boolean>
  /** Flies the eye back to where the page opened. */
  back(): Promise<boolean>
  /** Whether the eye is on its way, so that what is laid over the signs goes with them. */
  readonly flying: boolean
  /** A click on a sign beside the link laid over it: the page follows its link. */
  onSign: ((id: string) => void) | null
  /** Called with every change the page's controls show. */
  changed: (() => void) | null
  /** For whoever measures: nothing of the page's own reads it. */
  readonly stats: { first: number; near: number; signs: number; whole: number; readonly frames: number; readonly frameMs: number; readonly scale: number; readonly gpuMs: number }
  readonly inner: ViewInner
  /** Every sign is lit and the light has come round: the picture the still shows, so the page puts one for the other (home.js). */
  settled(): boolean
  destroy(): void
}

/** What the parts loaded later stand on (extras.ts). */
export interface ViewInner {
  readonly device: GPUDevice
  readonly march: Awaited<ReturnType<typeof marcher>>
  readonly farModel: Far
  readonly world: World
  readonly core: LandingCore
  readonly pieces: Pieces
  readonly passes: ReturnType<typeof passes>
  readonly format: GPUTextureFormat
  readonly pose: { x: number; y: number; z: number; yaw: number; pitch: number }
  /** The lens, degrees down the picture: an egg may close in for a moment. */
  fov: number
  /** Drawn over the open sky once the skyline stands, before the signs and the planes: the drones that carry an egg's picture between the towers. */
  overSky: Pass | null
  /** Pixels drawn for each pixel shown, while an egg asks for its own; null leaves it to the frame rate. */
  scaled: number | null
  /** Lets the page behind the canvas show through where the picture says so (a video laid under the towers), or not. */
  setPortal(on: boolean): void
  readonly canvas: HTMLCanvasElement
  readonly boards: Boards | null
  view(): View
  /** Called every frame with the gap since the last, ms. */
  readonly each: Set<(gap: number) => void>
  /** Laid over the picture's own colours by whoever has the sky for a while (an egg), or null. */
  mood: { grade?: readonly [number, number]; tint?: readonly [number, number, number] } | null
}

/**
 * The share of the way to a sign the eye goes (the lens does the rest), how near it comes at most (metres: nearer, the
 * roofs before a sign are drawn by their cells and not by the far model's faces, and stood plain and bright), and how
 * long a flight takes, ms.
 */
const GO = 0.5, NEAREST = 175, FLIGHT_MS = 2200
/** How much of the picture's half height and half width a sign flown to takes at most, and how far over the middle it stands. */
const FILLS = { high: 0.34, wide: 0.5, raised: 0.16 }

type LandingCore = Core & CoreSubset<never, 'paged_room' | 'paged_confirm'>

/** Pixels drawn for each pixel shown, each way: the least and the most the frame rate may choose, and what each choice of picture pins. */
const SCALE = { low: 0.6, least: 0.5, high: 1.5 }

export async function open(o: ViewOptions): Promise<LiveView> {
  if (!LOCAL?.arrive || !LOCAL.release) throw new Error('the page holds no record of the place (view.json)')
  const place = LOCAL, arrive = LOCAL.arrive, { canvas } = o
  const phone = DEVICE === 'phone'
  /** The share each part of the wait has of the whole, in the order they are waited for. */
  const got = { engine: 0, city: 0 }
  const say = () => o.progress(Math.min(1, 0.45 * got.engine + 0.55 * got.city))

  // ── What everything stands on: the device, the core, and the release's listing, asked for at once ──
  const coreUrl = new URL('../../../../../engine/page/core.wasm', import.meta.url).href
  const releasing = where()
  const [gpu, core] = await Promise.all([openGpu(), openPageCore<LandingCore>(coreUrl)])
  const module = await compiledCore()
  if (!module) throw new Error('the core did not compile')
  const { device } = gpu
  let over = false
  void device.lost.then((info) => { if (!over) { over = true; o.lost(info.message || String(info.reason)) } })
  const context = canvas.getContext('webgpu')
  if (!context) throw new Error('no WebGPU canvas')
  let alphaMode: GPUCanvasAlphaMode = 'opaque'
  const configure = () => context.configure({ device, format: gpu.format, alphaMode })
  configure()
  got.engine = 0.15; say()

  // ── The eye ──
  const at = arrive.at as readonly [number, number, number]
  const pose = { x: at[0] / M, y: at[1] / M, z: at[2]! / M, yaw: arrive.yaw, pitch: arrive.pitch }
  const roll = ((place.roll ?? 0) * Math.PI) / 180
  let fov = place.fov ?? 70, aspect = 1, seen: View
  /** A lens asked for in place of the view's own (`inner.fov`). */
  let lens: number | null = null
  /** Where an eye is and how it looks: metres, radians, and the tangent of half its lens. */
  interface Eye { x: number; y: number; z: number; yaw: number; pitch: number; tan: number }
  const park: Eye = { ...pose, tan: 1 }
  /** Where the eye is while it is not in the park, the sign it went to, and its flight. */
  let away: Eye | null = null, visited: string | null = null
  let flight: { from: Eye; to: () => Eye; began: number; home: boolean; done(there: boolean): void } | null = null
  /** Frames the view for how the page is held now: an upright phone sees a taller strip (local.ts `upright`). */
  const frame = () => {
    const w = canvas.clientWidth || innerWidth, h = canvas.clientHeight || innerHeight, tall = h > w ? place.upright : undefined
    aspect = w / Math.max(1, h)
    fov = lens ?? tall?.fov ?? place.fov ?? 70
    const { tanHalf, up } = lensFor(Math.tan((cappedVerticalFovDeg(fov, aspect) * Math.PI) / 360), aspect)
    park.yaw = tall?.yaw ?? arrive.yaw; park.pitch = (tall?.pitch ?? arrive.pitch) + up; park.tan = tanHalf
    const { tan, ...stands } = away ?? park
    Object.assign(pose, stands)
    const cp = Math.cos(pose.pitch), sp = Math.sin(pose.pitch), cy = Math.cos(pose.yaw), sy = Math.sin(pose.yaw), cr = Math.cos(roll), sr = Math.sin(roll)
    const level = [cy, 0, sy] as const, forward = [sy * cp, sp, -cy * cp] as const
    const plumb = [level[1] * forward[2] - level[2] * forward[1], level[2] * forward[0] - level[0] * forward[2], level[0] * forward[1] - level[1] * forward[0]] as const
    const eye = away ? [pose.x * M, pose.y * M, pose.z * M] as const : [at[0], at[1], at[2]!] as const
    seen = {
      eye, eyeFine: eye, forward,
      right: [level[0] * cr + plumb[0] * sr, level[1] * cr + plumb[1] * sr, level[2] * cr + plumb[2] * sr],
      up: [plumb[0] * cr - level[0] * sr, plumb[1] * cr - level[1] * sr, plumb[2] * cr - level[2] * sr],
      tanHalf: tan,
    }
    return seen
  }
  frame()
  /** The city's cells are the park's wherever the eye is: a flight makes none. */
  const eyeInPark = seen!.eye

  // ── The cells near the eye ──
  setSunSide(phone ? 512 : 1024)
  const grid: [number, number, number] = phone ? [8, 8, 8] : [16, 8, 16]
  const cores = navigator.hardwareConcurrency || 4
  const world = new World(device, {
    merge: (edits, lod, x0, x1, z0, z1) => mergeRows(core, edits, lod, x0, x1, z0, z1),
    surveyedWalls: true, pagedCore: module, grid, levels: phone ? 8 : 9,
    poolWords: pagedBudget(device.limits, phone ? 'min' : 'med', phone, phone ? undefined : Math.min(BUDGET.pool, 160)) * (1 << 18),
    fine: 0, bricks: true, workers: phone ? (cores >= 4 ? 2 : 1) : Math.max(2, Math.min(BUDGET.workers, cores - 2)),
  })
  world.onPagePatch = (patch, damage) => { if (confirmPatch(core, patch, damage) !== 1) throw new Error('Invalid confirmed brick patch') }
  world.askOnAnswer = true
  world.restsWhenWhole = true
  world.takeBudgetMs = Infinity
  setTileArrived((_level, x0, z0, size) => world.wakeLacking(x0, z0, x0 + size, z0 + size))
  /** The boxes that hold the view's cells; past them it is the far model's. */
  const nearLevels = (reach: number) => world.levels.filter((l) => l.index === 0 || ((l.grid[0] * SIDE) << (l.index - 1)) / 2 < reach * M)
  // Only what the picture shows until it is there, then what stands round it too (what shades it).
  let nearIn = false
  const hint = () => { if (!away) world.setFrustum({ eye: seen.eye, forward: seen.forward, right: seen.right, tanHalfX: seen.tanHalf * Math.max(0.25, aspect) }, !nearIn) }
  const opened = releasing.then((release) => {
    const wedge = (release?.farListing as { wedge?: Wedge } | undefined)?.wedge
    if (wedge) world.unseen = (x0, z0, x1, z1) => unseen(wedge, x0, z0, x1, z1)
    world.farFrom = nearLevels(250).length
    hint()
    world.update(eyeInPark)
    return release
  })
  const underfoot = Promise.all([need(core, at[0] - 250, at[2]! - 250, at[0] + 250, at[2]! + 250, 1), surveyReady(core)])

  // ── What draws ──
  const size = (): [number, number] => {
    const dpr = Math.min(phone ? 2 : 3, devicePixelRatio || 1)
    return [Math.max(1, Math.round((canvas.clientWidth || innerWidth) * dpr)), Math.max(1, Math.round((canvas.clientHeight || innerHeight) * dpr))]
  }
  const fast = BUDGET.fastShade || phone
  let marchRef: Awaited<ReturnType<typeof marcher>> | null = null
  let compiled = 0
  const step = <T>(p: Promise<T>): Promise<T> => p.then((v) => { got.engine = 0.15 + 0.85 * (++compiled / 5); say(); return v })
  const [march, blit, farModel, skyLut, clouds] = await Promise.all([
    step(marcher(device, gpu.sceneFormat, world, false, false, size(), {
      qualityTier: phone ? 'min' : 'med', envProbeSize: 64, phone, fastShade: fast,
      gtao: !fast, eagerGtao: !fast, gi: false, sparseVis: false, splitRefl: false, inlineRefl: false, taaMeta: false, autotile: false,
      deferNonCritical: true, bootMirrors: true, oneForm: true, eagerNight: true, brickSurface: false, groundTrails: false, foliageShade: false, foliageWarp: false,
      upperWindow: !fast, layeredAsphalt: false, detailedRain: false,
    }).then((m) => (marchRef = m))),
    step(glow(gpu)),
    step(opened.then((release) => far(device, gpu.sceneFormat, () => marchRef!, release?.far ? release.manifest : null, release?.farListing))),
    step(createSkyLut(device)),
    step(fast ? Promise.resolve(null) : createVolumetricClouds(device, [2560, 1440])),
  ])
  if (over) throw new Error('the device was lost')
  march.setExternalPasses({ skyLut, volClouds: clouds, glow: blit })
  world.onPoolBuffer = () => march.rebind()
  farModel.cutAlone = true
  const spec = QUALITY_SPECS[fast ? 'min' : 'med']
  march.detail = fast ? spec.marchDetail : BUDGET.marchDetail
  const near = farModel.listing && farModel.reach > 0 ? nearLevels(Math.min(farModel.reach, farModel.listing.wedge ? 250 : Infinity)) : world.levels
  world.farFrom = near.length
  world.farCovered = (x0, z0, x1, z1) => farModel.covers(x0, z0, x1, z1)
  farModel.onFallback = (x0, z0, x1, z1) => world.refreshFar(x0, z0, x1, z1)

  const page: { changed: (() => void) | null } = { changed: null }
  const sky = atmosphereAt({ march, core, east: () => at[0], changed: () => page.changed?.() })
  const { atmos } = sky
  const heaven = skyFrame(atmos.shown)

  // ── The frame ──
  let target: Offscreen | null = null
  let picture = o.picture
  const pinned = () => (picture === 'low' ? SCALE.low : picture === 'high' ? SCALE.high : null)
  // (Two pixels drawn for three shown until the GPU has said how long a picture takes.)
  let egged: number | null = null
  let scale = pinned() ?? (phone ? 0.6 : 1), cloudsReset = true
  const fit = (): Offscreen => {
    const [w, h] = size()
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; frame(); if (away && !flight && visited) { away = before(visited); frame() } hint(); cloudsReset = true }
    const px: [number, number] = [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))]
    farModel.detail = faceDetail(px[1], seen.tanHalf)
    if (!target) target = offscreen(gpu, px, gpu.sceneFormat)
    else if (target.size[0] !== px[0] || target.size[1] !== px[1]) { if (px[0] > target.allocSize[0] || px[1] > target.allocSize[1]) { target.destroy(); target = offscreen(gpu, px, gpu.sceneFormat) } else target.resize(px) }
    return target
  }
  const draws = passes(), each = new Set<(gap: number) => void>()
  const input: SkyInput = { v: seen!, aspect, size: [1, 1], at: pose, camAltKm: Math.max(0.005, pose.y / 1000), seconds: 0, fogLvl: 0, fogSky: 0, overcast: 0, dayFade: 1, goldenHaze: 0, bayDawn: false }
  const extra: MarcherDrawExtra = {}
  let frames = 0, last = performance.now(), frameMs = 16.7, gpuMs = 0, asked = 0, stirred = -Infinity, wait = 90
  const stats = {
    first: 0, near: 0, signs: 0, whole: 0,
    get frames() { return frames }, get frameMs() { return frameMs }, get scale() { return scale }, get gpuMs() { return gpuMs },
  }
  const started = performance.now()
  let ready!: () => void
  const shown = new Promise<void>((done) => { ready = done })
  let boards: Boards | null = null
  const inner: ViewInner = { device, march, farModel, world, core, get pieces() { return things! }, passes: draws, canvas, format: gpu.sceneFormat, pose, get fov() { return fov }, set fov(deg) { lens = deg; frame(); hint() }, setPortal(on) { alphaMode = on ? 'premultiplied' : 'opaque'; configure() }, get boards() { return boards }, view: () => seen, each, mood: null, overSky: null, get scaled() { return egged }, set scaled(to) { egged = to; if (to !== null) scale = to; else scale = pinned() ?? (phone ? 0.6 : 1); wait = 60; cloudsReset = true } }
  let things: Pieces | null = null

  // How long the GPU has a picture for, by its own answer: the queue says when each is done.
  let timing = false
  const steer = () => {
    if (egged !== null || pinned() !== null || --wait > 0 || gpuMs <= 0) return
    // (A picture at rest is drawn 30 times a second: a third of that time is the page's, and the visitor's other work has the rest.)
    const next = Math.round(Math.max(SCALE.least, Math.min(phone ? 1 : SCALE.high, scale * Math.sqrt(9 / gpuMs))) * 10) / 10
    wait = 60
    if (Math.abs(next - scale) < 0.15) return
    scale = next; cloudsReset = true
  }

  const draw = (now: number) => {
    if (over) return
    asked = requestAnimationFrame(draw)
    const gap = now - last
    // Left alone, the picture only drifts: 30 pictures a second say it as well as the screen's own rate.
    if (stats.near && now - stirred > 2000 && gap < 30) return
    last = now
    frameMs += (Math.min(gap, 100) - frameMs) * 0.05
    const dt = Math.min(0.1, gap / 1000), seconds = (now - started) / 1000
    sky.step(dt)
    for (const f of each) f(gap)
    steer()
    if (flight) { fly(now); stirred = now }
    world.update(eyeInPark)
    if (over) return
    const to = fit(), encoder = device.createCommandEncoder()
    for (let i = 0; i < world.moved.length; i++) march.sun.age(world.moved[i], world.movedShifts[i])
    march.tend(encoder, seen, world.wholeFrom(), stats.near ? 6 : 16)
    const { shown: light } = atmos, dayFade = dayLeft(march.day, light.rawSun[1])
    input.v = seen; input.aspect = aspect; input.size = to.size; input.seconds = seconds
    input.fogLvl = input.fogSky = march.fog; input.overcast = Math.max(march.rain, march.cloud, 0.72 * march.fog); input.dayFade = dayFade
    const day = heaven.sky(encoder, skyLut, march, input), cloudy = !!clouds && dayFade > 0.12 && picture !== 'low'
    if (cloudy) { heaven.clouds(encoder, clouds, march, input, cloudsReset); cloudsReset = false }
    Object.assign(extra, {
      dt, skyLutBlend: dayFade, skySunDir: light.rawSun, skyExposure: day.exposure, visibleSkyGain: heaven.resolved.visibleSkyGain,
      reflectedSkyGain: heaven.resolved.reflectedSkyGain, reflectedSkyWhiten: day.controls.reflectedSkyWhiten, bayWaterStyle: day.controls.bayWaterStyle,
      foliageClean: day.controls.foliageClean, skyShExposure: heaven.resolved.skyShExposure, aerialExposure: heaven.resolved.aerialExposure,
      skyOvercast: input.overcast, aerialStrength: day.aerialStrength, camAltKm: input.camAltKm, dayFade, volCloudsActive: cloudy, skipLocalLights: true,
    } satisfies MarcherDrawExtra)
    march.draw(encoder, to, seen, SHADOWS | MIRRORS, seconds, undefined, undefined, undefined, extra)
    farModel.draw(encoder, to, seen)
    if (inner.overSky) try { inner.overSky(encoder, to, seen, seconds) } catch (e) { inner.overSky = null; console.warn(`the drones were taken out: ${e}`) }
    if (things) things.draw(encoder, to, seen, march.sun.s)
    draws.draw(encoder, to, seen, seconds)
    let view: GPUTextureView
    try { view = context.getCurrentTexture().createView() } catch { configure(); view = context.getCurrentTexture().createView() }
    // (A video laid under the page is seen through the windows and the drones that show it.)
    const under = alphaMode === 'premultiplied' && march.screen.portal && march.screen.up > 0 ? farModel.portalMask : null, share = (i: 0 | 1) => to.size[i] / to.allocSize[i], edge = (i: 0 | 1) => Math.max(0.5, to.size[i] - 0.5) / to.allocSize[i]
    blit(encoder, to, view, 0, seconds, inner.mood?.grade ?? atmos.grade, 1 - march.day, inner.mood?.tint ?? [1, 1, 1], 0, 0, null, null, under && { view: under, uvMax: [share(0), share(1)], uvClamp: [edge(0), edge(1)] }, null, march.day, 1, light.low, scale < 0.95 ? 0.35 : 0)
    device.queue.submit([encoder.finish()])
    frames++
    if (frames % 15 === 0 && !flight) tellMoved()
    if (!timing) {
      timing = true
      const from = performance.now()
      void device.queue.onSubmittedWorkDone().then(() => { timing = false; const ms = performance.now() - from; gpuMs = gpuMs ? gpuMs + (ms - gpuMs) * 0.1 : ms }, () => {})
    }
    if (!stats.first) stats.first = now
    const p = stats.near ? null : world.frustumProgress(near)
    if (p) {
      got.city = p.share * 0.85 + (farModel.ready ? 0.15 : 0); say()
      if (footed && world.stats.stale === 0 && world.stats.made > 0 && farModel.ready && p.done) {
        stats.near = performance.now()
        // The picture is shown once it has been drawn, not once it has been asked for.
        void device.queue.onSubmittedWorkDone().then(ready, ready)
        farModel.shown()
        world.takeBudgetMs = 2
        nearIn = true
        hint()
        // The paint on the streets: no picture waits for it.
        void marks().then((bytes) => { if (bytes && !over && march.marks(bytes) < 0) console.warn('marks.bin is not marks') })
      }
    }
    if (!stats.whole && stats.near && world.stats.wanted === 0 && world.stats.stale === 0) stats.whole = now
  }
  /** A sign takes its place when its face has come (PLAY's own on an upright phone): the page lays its link again. */
  let stoodAt = ''
  const tellMoved = () => {
    const now = Object.values(self?.signs() ?? {}).map((s) => `${Math.round(s.x)},${Math.round(s.y)},${Math.round(s.wide)},${Math.round(s.high)}`).join(' ')
    if (now === stoodAt) return
    stoodAt = now
    page.changed?.()
  }
  /** A step of the flight. The lens closes evenly to the eye: by its logarithm. */
  const fly = (now: number) => {
    const { from, began, home, done } = flight!, to = flight!.to(), t = Math.min(1, (now - began) / FLIGHT_MS), e = t * t * (3 - 2 * t)
    const turn = Math.atan2(Math.sin(to.yaw - from.yaw), Math.cos(to.yaw - from.yaw)), mix = (a: number, b: number) => a + (b - a) * e
    away = { x: mix(from.x, to.x), y: mix(from.y, to.y), z: mix(from.z, to.z), yaw: from.yaw + turn * e, pitch: mix(from.pitch, to.pitch), tan: from.tan * (to.tan / from.tan) ** e }
    cloudsReset = true
    if (t === 1) { flight = null; if (home) away = null }
    frame()
    if (t === 1) done(true)
  }
  const setOff = (to: () => Eye, home: boolean) => {
    flight?.done(false)
    return new Promise<boolean>((done) => { flight = { from: { ...(away ?? park) }, to, began: performance.now(), home, done } })
  }
  /** The eye before a sign, for the window as it is now. */
  const before = (id: string): Eye | null => {
    const face = boards?.face(id)
    if (!face) return null
    const d = face.middle.map((v, i) => v / M - [park.x, park.y, park.z][i]!), whole = Math.hypot(d[0]!, d[1]!, d[2]!), go = Math.max(0, Math.min(GO, 1 - NEAREST / whole)), left = whole * (1 - go)
    const tan = Math.min(park.tan, Math.max(face.high / FILLS.high, face.wide / FILLS.wide / aspect) / 2 / M / left)
    return { x: park.x + d[0]! * go, y: park.y + d[1]! * go, z: park.z + d[2]! * go, yaw: Math.atan2(d[0]!, -d[2]!), pitch: Math.atan2(d[1]!, Math.hypot(d[0]!, d[2]!)) - Math.atan(FILLS.raised * tan), tan }
  }
  let self: LiveView | null = null
  let footed = false
  void underfoot.finally(() => { footed = true })
  const stir = () => { stirred = performance.now() }
  for (const type of ['pointermove', 'pointerdown', 'keydown'] as const) addEventListener(type, stir, { passive: true })
  asked = requestAnimationFrame(draw)
  await shown

  self = {
    sky,
    get picture() { return picture },
    set picture(to) { picture = to; scale = egged ?? pinned() ?? (phone ? 0.6 : 1); wait = 60; cloudsReset = true; page.changed?.() },
    signs() {
      const out: ReturnType<LiveView['signs']> = {}
      for (const b of boards?.records ?? []) { const w = boards!.where(b.id); if (w) out[b.id] = { x: w.x, y: w.y, wide: w.wide, high: w.high } }
      return out
    },
    hot(id) { if (boards) boards.glow.hot = id },
    fly(id) {
      if (over || !before(id)) return Promise.resolve(false)
      visited = id
      return setOff(() => before(id)!, false)
    },
    back() { return over || !away ? Promise.resolve(false) : setOff(() => park, true) },
    get flying() { return flight !== null },
    onSign: null,
    get changed() { return page.changed }, set changed(f) { page.changed = f },
    stats, inner,
    settled: () => stats.signs > 0 && !sky.moving && boards!.glow.settled,
    destroy() {
      over = true
      cancelAnimationFrame(asked)
      for (const type of ['pointermove', 'pointerdown', 'keydown'] as const) removeEventListener(type, stir)
      world.destroy(); device.destroy()
    },
  }

  // ── The signs, once the city is there ──
  void (async () => {
    const signs = place.signs
    if (!signs) return
    const [{ boards: stand }, made] = await Promise.all([import('../../../../../engine/page/boards.ts'), pieces(device, gpu.sceneFormat, march)])
    things = made
    // The page's own links lie over the signs (`signs`, above): a sign here is only its picture.
    const records = signs.boards.map(({ to: _to, does: _does, ...b }) => b)
    const needs: BoardNeeds = {
      file: { ...signs, ...(o.planes === false ? { banner: undefined, banners: [] } : {}), boards: records }, device, format: gpu.sceneFormat, passes: draws, pieces: made,
      lay: (edit) => world.edit(edit),
      kept: (box) => farModel.keep(box),
      lights: () => march.lights, letters: (data) => march.letters(data), neonLights: (data) => { march.neonLights = data },
      reach: () => farModel.reach * M, handover: (x, z) => (farModel.reach > 0 ? farModel.handover(x, z) : Infinity),
      cell: (x, y, z) => { const p = [x, y, z]; for (const l of world.levels) { const s = SIDE << l.index; if (p.every((v, a) => v >= l.origin[a] * s && v < (l.origin[a] + l.grid[a]) * s)) return 1 << l.index } return Infinity },
      done: () => world.editCount, edits: () => world.done(), editsSince: (from) => world.editsSince(from),
      kind: (x, y, z) => core.world_kind(x, y, z), feet: (x, z) => core.feet_at(x, z), ground: (x, z) => core.ground_at(x, z), top: (x, z) => core.top_at(x, z),
      pose, began: { ...pose }, view: () => seen, canvas,
      input: { locked: false, always: () => () => {} } as unknown as BoardNeeds['input'], hud: { notice() {} } as unknown as BoardNeeds['hud'],
      day: () => march.day, dull: () => Math.max(march.rain, march.cloud, 0.2 * march.fog), faced: () => farModel.depth, pick: () => Promise.resolve(null), aloft() {}, edit: false,
      visit: (b) => self?.onSign?.(b.id),
    }
    boards = await stand(needs)
    for (const p of boards.planes) p.begin()
    stats.signs = performance.now()
    page.changed?.()
  })().catch((e: unknown) => console.warn(`no signs: ${e instanceof Error ? e.message : String(e)}`))

  return self!
}

