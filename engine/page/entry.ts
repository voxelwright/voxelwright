// World-entry & 3D Map fast-travel transition (#23): Instant 3D Map Picker + Optical Dive.
//
// From Ina Coolbrith Park's first view, clicking, tapping, or pressing Enter on the EXPLORE board immediately opens
// the fullscreen interactive 3D WebGPU map of San Francisco with an iconic default scenic spot pre-selected (North Beach,
// Columbus Ave looking straight at the Transamerica Pyramid). The visitor can confirm Start immediately or click any
// landmark/street on the map before starting, or press Esc / Back to return cleanly to the park first view.
//
// The moment the map opens, location-independent resources (MAP1, citywide far model, road marks, off-thread vehicle
// smooth faces, sculpted sports coupe) and the currently selected spot's tiles, 10 cm voxel sectors, and street-life
// graph start preloading in the background so landing is smooth and stutter-free.
//
// Confirming Start (or clicking `Visit` in the in-game map) runs the 3D Map-to-Reality Optical Dive starting directly
// from the user's current map camera with zero jump, optically dissolving the 3D map straight into sunlit 10 cm streets
// and swinging behind the character's shoulder. Pressing Backquote (`) or `Back to the view` arcs smoothly back to
// Ina Coolbrith Park.
//
// Fetched lazily after `seen.near`, adding zero bytes to cold load and zero `/bay/map.bin` fetches before EXPLORE click.
import type { Explore, Needs as ExploreNeeds } from './explore.ts'
import { getActiveAppHsm } from '../runtime/app-hsm.ts'
import { LENS, footing, stand as findStand, type Ground } from './arrival.ts'
import { bezier3, clearEye, DISSOLVE, drops, FIRST_PLACE, swoopBend, type Cam, type Drop } from './homecoming.ts'
import { EXPERIMENTAL_ENTRY } from './hud-shell.ts'
import { behindAt } from './person.ts'
import { cameraMatrices, type MapCamera } from './map-gpu.ts'
import { sampleElevation } from './nav-data.ts'
import type { MapCameraSnapshot, MapSystem } from './minimap.ts'

const M = 10
const EYES = 16.5
const DOWN = -0.1
/** Default iconic scenic landing spot: Columbus Ave in North Beach framing the Transamerica Pyramid & painted facades. */
const DEFAULT_TARGET: Required<EntryTarget> & { subtitle: string } = {
  ...FIRST_PLACE,
  subtitle: 'Columbus Ave · Transamerica Pyramid view',
}
type V3 = [number, number, number]

export interface EntryTarget {
  /** World metres (x east, z south). */
  x: number
  z: number
  /** Optional display label for the dive beacon and fleeting arrival title. */
  name?: string
  /** Optional desired arrival heading in radians (0 = North, +pi/2 = East). */
  yaw?: number
}

export interface EntryNeeds extends Omit<ExploreNeeds, 'board' | 'boards'> {
  board?: ExploreNeeds['board']
  boards?: ExploreNeeds['boards']
  map: MapSystem | null
  /** Triggers lazy MAP1 load if not already requested; resolves true when `map.ready` becomes true. */
  ensureMap(): Promise<boolean>
  /** Unlocks full 155-square farModel immediately. */
  leaveFar(): void
  /** Preloads location-independent gameplay resources once the map opens (far model, vehicle faces, road marks, coupe). */
  prewarmShared?(): void
  /** Preloads location-dependent street-life graph & helpers for the currently chosen map spot (metres). */
  prewarmSpot?(xM: number, zM: number): void
  /** Ground & voxel queries for guaranteed dry street placement (arrival.ts). */
  ground: Ground
  /** Bare terrain elevation in cells (`core.ground_at`). */
  terrainAt(x: number, z: number): number
  /** Ensures underfoot tiles around `(x, z)` cells are loaded in main core & workers. */
  hold(x: number, z: number): Promise<boolean>
  /** Current daylight level (0 = night, 1 = day). */
  day(): number
  /** Trips from the map only, for a page that came in without the first view (a shared city, #2447): there is no first view to go back to, by key or button. */
  tripsOnly?: boolean
}

/** A player's arrival as the realm opens (#711, homecoming.ts): where it ends, and what main.ts does on the way down. */
export interface Arrival {
  /** Where it ends (metres; facing 0 north) and the title shown there. */
  goal: { x: number; z: number; yaw: number; name: string; sub?: string; /** The map pin's label. */ pin?: string; /** Stand exactly here when there is footing (a saved place), rather than the nearest place with a view. */ exact?: boolean }
  /** The map camera it opens on (metres). */
  from: Cam
  /** The tiles round the goal are in: where the player will stand (cells). The last car is made again from here. */
  ready?(stand: { at: V3; yaw: number }): void
  /** Before `spot` is asked, each frame until it says yes: builds what stands round here first, and says whether it is all there to choose from. */
  around?(stand: { at: V3; yaw: number }): boolean
  /** As the camera comes down: what they are found doing near where they stand (a seat, a shop's front), or null. */
  spot?(stand: { at: V3; yaw: number }, ground: Ground): { at: V3; yaw: number; /** How far up they look (radians), where it is not the usual little way down. */ pitch?: number; /** The square's or the shop's name: the pin says it. */ name?: string } | null
  /** Which way they look from where they stand when `spot` has nothing for them, or null: the way the place is faced. */
  look?(at: V3): { yaw: number; pitch: number } | null
  /** The arrival was cancelled (the map opened, another trip began): give back whatever was reserved for a landing that has not happened. */
  abandoned?(): void
  /** The body is down (as the camera swings in to it): set what it is doing (sitting, looking at a phone). */
  landed?(at: { at: V3; yaw: number }, spotted: boolean): void
  /** Whether what stands round the place (squares, shops, their tables and planters) is all built: the map waits for it before it gives way. */
  settled?(): boolean
  /**
   * Whether the game is loaded enough to be played (its pieces, its shaders, the last car): the map waits under the
   * loader for it, and for the place itself, before it is shown, so that the player can play the moment they are down
   * (owner, 2026-12-09). Without it the map is shown as soon as it is drawn.
   */
  playable?(): boolean
  /** Required boot work has its own deadline and retry UI. The map timeout only covers optional scenery. */
  bootReady?(): boolean
  /** Each drop of the camera begins (its number from 0): a sound. */
  drop?(i: number): void
  /** The player is down and the title is up: what is theirs round them may be pointed out. */
  here?(): void
  /** The map has drawn over the world (or the arrival gave way to the dive): a cover over the page may go. */
  shown?(): void
}

export interface EntryController {
  readonly state: Explore['state']
  /** The arrival (#711): the map opens over `from`, then comes down onto the goal in a few swift drops. */
  arrive(a: Arrival): Promise<void>
  /** Opens the map to choose a place, from the realm (the settings' Choose a place). */
  choose(): void
  /** Enters San Francisco via 3D Map-to-Reality Optical Dive (defaults to the iconic scenic spot). */
  enter(target?: EntryTarget, fromMap?: MapCameraSnapshot): Promise<void>
  /** Fast-travels from the 3D Map via optical dive from the user's current map camera. */
  visit(x: number, z: number, name: string, cam?: MapCameraSnapshot, /** Where exactly, once the ground there is in: `Arrival.spot`. */ spot?: Arrival['spot']): Promise<void>
  /** Cancels an active Map Dive cleanly (e.g. if the player re-opens the map mid-dive with M). */
  cancelDive(): void
  /** Returns to the Ina Coolbrith Park first view cleanly. */
  back(): Promise<void>
  /** Furnishes realm UI controls once `realm-ui.ts` mounts if the player is already in the realm. */
  syncUi(): void
  /** `Explore` interface wired into `main.ts` (`engine.explore`). */
  readonly explore: Explore
}

const STYLE = /* css */ `
/* Keep HUD cues, minimap, and corner buttons clear while diving. */
html.entry-going #realm .cue,
html.entry-going #minimap { opacity: 0 !important; pointer-events: none !important; }
html.map-dive #first .corner,
html.map-dive #realm .fold { opacity: 0 !important; pointer-events: none !important; }
/* The arrival (#711): nothing of the game's own over the picture until the player is down. */
html.arriving :is(#realm, #minimap, #first .corner) { opacity: 0 !important; pointer-events: none !important; }

/* Back to the view wraps neatly inside the Sky settings panel footer, and keeps a 44 px touch target on coarse pointers. */
#realm .sky .foot { flex-wrap: wrap; row-gap: calc(var(--vx) * 3); min-inline-size: 0; }
@media (pointer: coarse) { #realm .sky .foot > .home { min-block-size: 44px; } }

/* Fleeting Vox Zakon arrival title. */
#entry-title {
  position: fixed;
  left: 50%;
  top: max(14vh, calc(env(safe-area-inset-top) + 64px));
  transform: translate(-50%, 6px);
  z-index: 8;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.55s cubic-bezier(0.22, 1, 0.36, 1), transform 0.65s cubic-bezier(0.22, 1, 0.36, 1);
  text-align: center;
  /* A plate under the words (#711): white text on it keeps at least 5:1 over a white wall or a bright sky. */
  padding: 10px 22px 11px;
  border-radius: 6px;
  background: rgb(10 14 22 / 0.64);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  box-shadow: 0 6px 24px rgb(0 0 0 / 0.28);
  max-inline-size: calc(100vw - 32px);
  box-sizing: border-box;
}
#entry-title.on { opacity: 1; transform: translate(-50%, 0); }
html:has(#notices [data-look-cue]):is(:not(.plain), :has(#realm .time-stop-pill:not([hidden]), #hood-toast.on)) #entry-title {
  top: max(14vh, calc(env(safe-area-inset-top) + 64px), calc(env(safe-area-inset-top) + 92px * var(--hud-scale, 1)));
}
html.phone-open #entry-title { visibility: hidden; }
#entry-title .et-main {
  font: 800 clamp(22px, 3.6vw, 40px)/1.05 var(--vx-display, var(--vx-font, system-ui, sans-serif));
  letter-spacing: 0.2em;
  text-transform: uppercase;
  color: #ffffff;
  text-shadow: 0 1px 2px rgb(0 0 0 / 0.5);
  padding-inline-start: 0.2em;
}
#entry-title .et-sub {
  font: 700 12.5px/1.2 var(--vx-font, -apple-system, system-ui, sans-serif);
  letter-spacing: 0.2em;
  text-transform: uppercase;
  color: #ffffff;
  padding-inline-start: 0.2em;
}
/* On portrait touch screens, sit cleanly below the top-center minimap, Back/Charge buttons, and street label. */
@media (pointer: coarse) and (orientation: portrait) {
  #entry-title {
    top: calc(env(safe-area-inset-top, 0px) + 184px);
    inline-size: max-content;
  }
  #entry-title .et-main {
    font-size: clamp(18px, 5vw, 24px);
    letter-spacing: 0.16em;
    padding-inline-start: 0.16em;
  }
}
@media (pointer: coarse) and (orientation: landscape) {
  #entry-title {
    top: max(16px, calc(env(safe-area-inset-top, 0px) + 16px));
  }
  #entry-title .et-main {
    font-size: clamp(18px, 2.8vw, 26px);
    letter-spacing: 0.18em;
    padding-inline-start: 0.18em;
  }
}

#entry-still {
  position: fixed;
  inset: 0;
  z-index: 45;
  inline-size: 100%;
  block-size: 100%;
  pointer-events: none;
  opacity: 1;
  transition: opacity 0.4s ease-out;
}

#entry-stage {
  position: fixed;
  left: 50%;
  bottom: max(32px, calc(env(safe-area-inset-bottom, 0px) + 28px));
  transform: translateX(-50%);
  z-index: 46;
  margin: 0;
  padding: 8px 16px 9px 17px;
  border-radius: 4px;
  font: 600 13.5px/1.3 "IBM Plex Sans", var(--vx-font, system-ui, sans-serif);
  letter-spacing: 0.02em;
  white-space: nowrap;
  color: #f0f4fa;
  text-shadow: 0 1px 2px rgb(0 0 0 / 0.5);
  background: rgb(14 18 28 / 0.9);
  border: 1px solid rgb(94 114 146 / 0.55);
  box-shadow: inset 2px 0 0 #4e9aff, 0 8px 24px rgb(0 0 0 / 0.42);
  pointer-events: none;
}

@media (prefers-reduced-transparency: reduce) {
  #entry-stage { background: rgb(12 14 18 / 0.96); }
}

@media (prefers-reduced-motion: reduce) {
  #entry-title, #entry-still, #entry-stage { transition: none !important; scale: 1; }
}
`

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)
const smooth = (t: number) => { const c = clamp(t, 0, 1); return c * c * (3 - 2 * c) }
const easeOutCubic = (t: number) => { const c = clamp(t, 0, 1); return 1 - (1 - c) * (1 - c) * (1 - c) }
const easeInOutCubic = (t: number) => { const c = clamp(t, 0, 1); return c < 0.5 ? 4 * c * c * c : 1 - ((-2 * c + 2) ** 3) / 2 }
const turnTo = (from: number, to: number) => {
  let d = (to - from) % (2 * Math.PI)
  if (d > Math.PI) d -= 2 * Math.PI
  if (d < -Math.PI) d += 2 * Math.PI
  return d
}
const mix3 = (a: readonly number[], b: readonly number[], t: number): V3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
]

export function createEntry(o: EntryNeeds): EntryController {
  const { pose } = o
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const style = document.createElement('style')
  style.textContent = STYLE
  document.head.append(style)

  let state: Explore['state'] = o.first.engaged ? 'in' : 'idle'
  const times = { armed: 0, went: 0, loaded: 0, shown: 0, settled: 0, waited: 0 }
  let resolvedStand = { x: DEFAULT_TARGET.x * M, z: DEFAULT_TARGET.z * M, yaw: DEFAULT_TARGET.yaw }
  let activeRun: Promise<void> | null = null
  let cancelRun: (() => void) | null = null
  let furnished = false
  let warmSpotKey = ''
  let warmSpotPromise: Promise<boolean> | null = null

  // ── Fleeting Arrival Title ──
  const titleEl = document.createElement('div')
  titleEl.id = 'entry-title'
  titleEl.setAttribute('aria-live', 'polite')
  titleEl.innerHTML = '<div class="et-main"></div><div class="et-sub"></div>'
  document.body.append(titleEl)
  const titleMain = titleEl.querySelector<HTMLElement>('.et-main')!
  const titleSub = titleEl.querySelector<HTMLElement>('.et-sub')!
  let titleTimer = 0
  const showTitle = (main: string, sub = '', ms = 2400) => {
    clearTimeout(titleTimer)
    titleMain.textContent = main
    titleSub.textContent = sub
    titleSub.hidden = !sub
    titleEl.classList.add('on')
    titleTimer = window.setTimeout(() => titleEl.classList.remove('on'), ms)
  }

  // ── 1-Click EXPLORE → Instant Map Picker + Background Resource Preloading ──
  const warmSpot = (xM: number, zM: number): Promise<boolean> => {
    const key = `${Math.round(xM / 5)},${Math.round(zM / 5)}`
    const gx = Math.round(xM * M), gz = Math.round(zM * M)
    o.focus([gx, 1800, gz])
    if (key === warmSpotKey && warmSpotPromise) return warmSpotPromise
    warmSpotKey = key
    o.prewarmSpot?.(xM, zM)
    const p = streamTarget(xM, zM, 180).then((ok) => {
      if (!ok && warmSpotKey === key) warmSpotPromise = null
      return ok
    })
    warmSpotPromise = p
    return p
  }

  const cancelPicker = () => {
    if (state !== 'picking') return
    o.map?.closeEntry()
    o.focus(null)
    times.armed = 0
    state = 'idle'
  }

  const openPicker = () => {
    if (state !== 'idle' || o.first.engaged) return
    if (!o.map) {
      void enter()
      return
    }
    state = 'picking'
    times.armed = performance.now()
    // Start loading location-independent resources + MAP1 + default scenic spot tiles/sectors immediately!
    void o.ensureMap()
    o.prewarmShared?.()
    void warmSpot(DEFAULT_TARGET.x, DEFAULT_TARGET.z)
    o.map.openForEntry({
      initial: {
        x: DEFAULT_TARGET.x,
        z: DEFAULT_TARGET.z,
        name: DEFAULT_TARGET.name,
        subtitle: DEFAULT_TARGET.subtitle,
        yaw: DEFAULT_TARGET.yaw,
      },
      onSelect: (picked) => {
        void warmSpot(picked.x, picked.z)
      },
      onStart: (picked, cam) => {
        const fromMap = o.map?.ready ? cam : undefined
        void enter({ x: picked.x, z: picked.z, name: picked.name, yaw: picked.yaw }, fromMap)
      },
      onCancel: () => {
        cancelPicker()
      },
    })
  }

  // ── Realm Controls (`Back to the view` + Phone `Fly`/`Walk`/`Jump`/`Chute` Thumb Legends) ──
  const adoptKit = (...els: (Element | null)[]) => {
    const kit = o.ui?.kit
    if (!kit) return false
    for (const el of els) if (el && !el.hasAttribute('data-vx-live')) kit.adopt(el)
    return true
  }

  const furnishRealm = () => {
    const ui = o.ui
    if (!ui) return
    ui.fold(true)
    if (furnished || o.tripsOnly) return
    furnished = true
    const foot = ui.root.querySelector('.sky .foot')
    let backBtn = foot?.querySelector<HTMLButtonElement>('button.home') ?? null
    if (foot && !backBtn) {
      backBtn = Object.assign(document.createElement('button'), {
        className: `vx-button home vx-hw-key ${EXPERIMENTAL_ENTRY}`,
        type: 'button',
        textContent: 'Back to the view',
        title: 'Back to the first view (`)',
      })
      backBtn.setAttribute('aria-keyshortcuts', '`')
      backBtn.addEventListener('click', () => void back())
      foot.prepend(backBtn)
    }
    const up = ui.root.querySelector<HTMLButtonElement>('.act .up')
    const down = ui.root.querySelector<HTMLButtonElement>('.act .down')
    let walks = ui.root.querySelector<HTMLButtonElement>('.act .walks')
    if (!walks && up) {
      walks = Object.assign(document.createElement('button'), { className: 'vx-button walks', type: 'button', textContent: 'Fly' })
      let walksSkipClickUntil = 0
      walks.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'touch') return
        e.preventDefault()
        e.stopPropagation()
        walksSkipClickUntil = performance.now() + 450
        o.me.fly()
      })
      walks.addEventListener('click', (e) => {
        if (performance.now() < walksSkipClickUntil) { walksSkipClickUntil = 0; e.preventDefault(); return }
        o.me.fly()
      })
      up.before(walks)
      up.addEventListener('pointerdown', () => { if (o.me.on) dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' })) })
      const said = { up: '', walks: '' }
      const legend = (el: HTMLElement | null, key: 'up' | 'walks', text: string) => {
        if (!el || said[key] === text) return
        said[key] = text
        const lbl = el.querySelector('.hud-lbl') ?? el.querySelector('.vx-label') ?? el
        lbl.textContent = text
        el.dataset.state = text.toLowerCase()
        ui.kit?.refresh?.(el)
      }
      o.watch(() => {
        const afoot = o.me.on && !o.me.jet.on
        const chuteReady = o.me.canOpenCanopy
        legend(up, 'up', afoot ? (chuteReady ? 'Chute' : 'Jump') : 'Up')
        legend(walks, 'walks', afoot ? (o.me.lift === 'jet' ? 'Jetpack' : 'Fly') : o.me.on ? 'Cut' : 'Walk')
        if (walks) { walks.hidden = afoot && o.me.lift === null; walks.classList.toggle('jet', o.me.lift === 'jet') }
        if (up && up.classList.contains('chute') !== chuteReady) {
          up.classList.toggle('chute', chuteReady)
          ui.kit?.refresh?.(up)
        }
        if (walks && walks.classList.contains('flying') !== !afoot) {
          walks.classList.toggle('flying', !afoot)
          ui.kit?.refresh?.(walks)
        }
        if (down) down.hidden = afoot
      })
    }
    if (!adoptKit(backBtn, walks)) {
      const wait = setInterval(() => { if (adoptKit(backBtn, walks)) clearInterval(wait) }, 200)
    }
  }

  // ── Shared Streaming, Street Placement, Reduced-Motion & Skip Helpers ──
  const openFov = () => (o.canvas.clientHeight > o.canvas.clientWidth ? LENS.upright : LENS.wide)
  /** Puts the eye somewhere else: every move of it here is made here, and told (`jumped`: the Cleave is called off, #332). */
  const setPose = (atCells: readonly number[], yaw: number, pitch: number) => {
    o.jumped(); Object.assign(pose, { x: atCells[0] / M, y: atCells[1] / M, z: atCells[2] / M, yaw, pitch })
  }
  const setGoing = (on: boolean) => document.documentElement.classList.toggle('entry-going', on)

  const streamTarget = (xM: number, zM: number, yHintM = 180): Promise<boolean> => {
    const gx = Math.round(xM * M), gz = Math.round(zM * M)
    o.leaveFar()
    o.focus([gx, Math.round(yHintM * M), gz])
    return Promise.all([
      o.hold(gx, gz),
      o.near(gx, gz),
    ]).then(([a, b]) => Boolean(a || b), () => false)
  }

  type Spot = { at: V3; yaw: number; pitch: number }
  /** Finds a verified dry, level, clear-sightline street spot around `(xM, zM)` metres via `arrival.ts`; null while
   * nothing there has footing (its tiles are not in yet). A trip waits for one: never left flying over the place
   * (owner's report, 2026-12-05: "abruptly placed in noclip above the location"). */
  const findStreetSpot = (xM: number, zM: number, preferredYaw: number): Spot | null => {
    const gx = Math.round(xM * M), gz = Math.round(zM * M)
    const stood = findStand({
      host: null,
      own: { x: gx, z: gz, yaw: preferredYaw },
      spot: 0,
      ground: o.ground,
      others: [],
    })
    if (stood) return { at: stood.at, yaw: stood.yaw, pitch: Math.max(-0.18, stood.pitch) }
    for (let r = 60; r <= 600; r += 60) {
      for (let k = 0; k < 12; k++) {
        const ang = (k / 12) * Math.PI * 2
        const cx = Math.round(gx + Math.cos(ang) * r), cz = Math.round(gz + Math.sin(ang) * r)
        const f = footing(o.ground, cx, cz)
        if (f !== null) return { at: [cx, f, cz] as V3, yaw: preferredYaw, pitch: DOWN }
      }
    }
    return null
  }
  /** Looks for footing at a place, at most five times a second; while there is none, asks for its tiles again every 3 s. */
  const footSeeker = (xM: number, zM: number, yaw: number) => {
    let tried = -Infinity, asked = performance.now()
    return (): Spot | null => {
      const now = performance.now()
      if (now - tried < 200) return null
      tried = now
      const s = findStreetSpot(xM, zM, yaw)
      if (!s && now - asked > 3000) { asked = now; void streamTarget(xM, zM) }
      return s
    }
  }

  const spawnAtSpot = (spot: Spot) => {
    resolvedStand = { x: spot.at[0], z: spot.at[2], yaw: spot.yaw }
    if (o.me.on) o.me.walk(false)
    setPose([spot.at[0], spot.at[1] + EYES + 2, spot.at[2]], spot.yaw, spot.pitch)
    o.me.view = 'behind'
    o.me.standOff = 0
    o.me.walk(true)
  }

  const captureStill = async () => {
    const held = Object.assign(document.createElement('canvas'), { id: 'entry-still', width: o.canvas.width, height: o.canvas.height })
    await new Promise<void>((done) => setTimeout(() => requestAnimationFrame(() => {
      try { held.getContext('2d')!.drawImage(o.canvas, 0, 0) } catch { /* ignore */ }
      done()
    }), 0))
    return held
  }
  const fadeOutStill = (held: HTMLCanvasElement) => {
    held.style.opacity = '0'
    setTimeout(() => held.remove(), 460)
  }

  let stopSwallow: (() => void) | null = null
  const swallowPress = () => {
    stopSwallow?.()
    let endTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (stopSwallow !== stop) return
      stopSwallow = null
      clearTimeout(endTimer)
      removeEventListener('mousedown', block, true)
      removeEventListener('mouseup', blockEnd, true)
      removeEventListener('click', blockClick, true)
      removeEventListener('pointerup', armEnd, true)
      removeEventListener('pointercancel', stop, true)
      removeEventListener('pointerdown', stop, true)
      removeEventListener('blur', stop, true)
    }
    const armEnd = () => {
      if (endTimer === undefined) endTimer = setTimeout(stop, 0)
    }
    const block = (ev: Event) => {
      ev.preventDefault()
      ev.stopImmediatePropagation()
    }
    const blockEnd = (ev: Event) => {
      block(ev)
      armEnd()
    }
    const blockClick = (ev: Event) => {
      block(ev)
      stop()
    }
    stopSwallow = stop
    addEventListener('mousedown', block, true)
    addEventListener('mouseup', blockEnd, true)
    addEventListener('click', blockClick, true)
    addEventListener('pointerup', armEnd, true)
    addEventListener('pointercancel', stop, true)
    addEventListener('pointerdown', stop, true)
    addEventListener('blur', stop, true)
  }

  const skipping = (since: number, allowMapKey: boolean, cut: (mouseClick: boolean) => void) => {
    const skip = (e: Event) => {
      // Never swallow taps/keys aimed at visible UI dialogs, Settings, or failure cards.
      // (Nor the loader's own buttons: Skip, Reload.)
      if (e.target instanceof Element && e.target.closest('#loading, #realm-sky, #realm .fold, .vw-fail, dialog[open], [popover]:popover-open')) return
      const key = e instanceof KeyboardEvent ? e : null
      if (key && (['Shift', 'Control', 'Alt', 'Meta'].includes(key.key) || key.ctrlKey || key.metaKey || key.altKey || /^F\d+$/.test(key.key))) return
      // During Map Visit fast-travel, let plain `M` pass through to reopen the map cleanly (cancelling the dive).
      if (allowMapKey && key && key.code === 'KeyM' && !key.shiftKey) return
      key?.preventDefault()
      e.stopImmediatePropagation()
      if (e.type === 'pointerdown') {
        o.hush()
        swallowPress()
      }
      if (key?.repeat) return
      const mouseClick = e.type === 'pointerdown' && (e as PointerEvent).pointerType !== 'touch' && ((e as PointerEvent).button ?? 0) === 0
      if (performance.now() - since > 420) cut(mouseClick)
    }
    const types = ['keydown', 'pointerdown', 'wheel']
    for (const type of types) addEventListener(type, skip, true)
    return () => { for (const type of types) removeEventListener(type, skip, true) }
  }

  // ── 3D Map-to-Reality Optical Dive (World Entry & Map Visit) ──
  interface DiveArrivalHooks {
    readonly shown?: () => void
    readonly ready?: Arrival['ready']
    readonly landed?: Arrival['landed']
    readonly here?: Arrival['here']
    readonly look?: Arrival['look']
  }
  const runMapDive = async (target: EntryTarget, fromMap?: MapCameraSnapshot, arrivalHooks?: DiveArrivalHooks | (() => void)): Promise<void> => {
    const hooks: DiveArrivalHooks | undefined = typeof arrivalHooks === 'function' ? { shown: arrivalHooks } : arrivalHooks
    const onShown = hooks?.shown
    /** Where they will stand, as `footSeeker` finds it, and looking the way the arrival says. */
    const standSeeker = (yaw: number) => {
      const seek = footSeeker(target.x, target.z, yaw)
      return () => { const found = seek(); return found && { ...found, ...hooks?.look?.(found.at) } }
    }
    // The trip is asked for: a Cleave under way is over now, not when the eye lands (#332). The mover's world goes
    // to the place at once (`warmSpot`), and a strike stepped on during the trip cut where it no longer is.
    o.jumped()
    cancelRun?.()
    o.ui?.fold(true)
    if (o.map?.picking) o.map.closeEntry()
    o.prewarmShared?.()
    let cancelled = false
    const stops: (() => void)[] = []
    let resolvePending: (() => void) | null = null
    const entering = !o.first.engaged
    const hideChrome = Boolean(onShown)
    let shownCalled = false
    const notifyShown = () => { if (!shownCalled) { shownCalled = true; onShown?.() } }
    const arriving = (on: boolean) => document.documentElement.classList.toggle('arriving', on)

    const cleanup = () => {
      if (cancelled) return
      cancelled = true
      for (const s of stops.splice(0)) s()
      o.shot(null)
      o.focus(null)
      o.map?.setDive(null)
      setGoing(false)
      if (hideChrome) arriving(false)
      notifyShown()
      if (o.first.engaged) {
        o.setFov(openFov())
        state = 'in'
      } else {
        getActiveAppHsm().releasePointerLock('entry-cancel')
        o.setFov(o.home().fov)
        state = 'idle'
      }
      resolvePending?.()
      resolvePending = null
    }
    cancelRun = cleanup

    state = 'going'
    setGoing(true)
    if (hideChrome) arriving(true)
    times.went = performance.now()
    o.alight()
    if (o.me.on) o.me.walk(false)

    const destName = target.name ?? DEFAULT_TARGET.name
    const destYaw = target.yaw ?? DEFAULT_TARGET.yaw
    const streamP = warmSpot(target.x, target.z)
    const mapReadyP = o.ensureMap()

    // Reduced-motion path: crisp still-frame cross-fade straight onto the street, with a stage cue over the still (#385).
    if (still.matches) {
      const held = await captureStill()
      if (cancelled) return
      const stage = Object.assign(document.createElement('p'), { id: 'entry-stage', textContent: `Heading to ${destName}…` })
      stage.setAttribute('role', 'status')
      stage.setAttribute('aria-live', 'polite')
      document.body.append(held, stage)
      notifyShown()
      let waitTimer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<void>((r) => {
        waitTimer = setTimeout(r, 4500)
        stops.push(() => { clearTimeout(waitTimer); r(); stage.remove(); held.remove() })
      })
      await Promise.race([streamP, timedOut])
      clearTimeout(waitTimer)
      if (cancelled) return
      const seek = standSeeker(destYaw)
      let spot = seek()
      if (!spot) stage.textContent = `Bringing ${destName} in…`
      while (!spot) {
        await new Promise((r) => setTimeout(r, 250))
        if (cancelled) return
        spot = seek()
      }
      o.focus(null)
      o.setFov(openFov())
      spawnAtSpot(spot)
      hooks?.ready?.({ at: spot.at, yaw: spot.yaw })
      hooks?.landed?.({ at: spot.at, yaw: spot.yaw }, false)
      times.loaded = times.settled = performance.now()
      state = 'in'
      setGoing(false)
      if (hideChrome) arriving(false)
      if (entering) o.first.engage()
      furnishRealm()
      showTitle(destName, entering ? 'San Francisco' : '')
      hooks?.here?.()
      let fadeTimer: ReturnType<typeof setTimeout> | undefined
      await new Promise<void>((r) => {
        fadeTimer = setTimeout(r, 180)
        stops.push(() => { clearTimeout(fadeTimer); r() })
      })
      clearTimeout(fadeTimer)
      if (cancelled) return
      stage.remove()
      fadeOutStill(held)
      cancelRun = null
      return
    }

    // Give MAP1 a brief window (max 260 ms) to arrive before starting the lift so the 3D map is ready immediately.
    await Promise.race([mapReadyP, new Promise((r) => setTimeout(r, 260))])
    if (cancelled) return

    let streamDone = false
    void streamP.then(() => { streamDone = true; times.loaded ||= performance.now() })

    const startPose = { x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch, fov: o.fov() }
    const cam0 = fromMap
      ? { cx: fromMap.cx, cz: fromMap.cz, yaw: fromMap.yaw, tilt: fromMap.tilt, span: Math.max(fromMap.span, 240), extrude: fromMap.extrude }
      : { cx: (pose.x + target.x) * 0.5, cz: (pose.z + target.z) * 0.5, yaw: 0.45, tilt: 0.76, span: 1520, extrude: 1.0 }
    const cam1 = { cx: target.x, cz: target.z, yaw: destYaw, tilt: 0.94, span: 125, extrude: 1.0 }
    const dissolveHi = fromMap ? Math.max(220, Math.min(680, cam0.span * 0.86)) : 680
    const dissolveLo = Math.min(165, dissolveHi - 55)

    const sampleGroundM = () => {
      const gx = Math.round(target.x * M), gz = Math.round(target.z * M)
      const coreG = o.terrainAt(gx, gz) / M
      if (streamDone && Number.isFinite(coreG) && coreG >= 0) return coreG
      if (o.map?.data) return sampleElevation(o.map.data, target.x, target.z)
      return Math.max(0, coreG)
    }
    let groundM = sampleGroundM()

    const aspect = () => Math.max(0.4, (o.canvas.clientWidth || innerWidth) / Math.max(1, o.canvas.clientHeight || innerHeight))
    const buildMapCam = (cx: number, cz: number, yaw: number, tilt: number, span: number, extrude: number, tSec: number): MapCamera => ({
      cx, cz, yaw, tilt, span,
      style: 1,
      extrude,
      targetOffsetY: 0,
      playerX: target.x,
      playerZ: target.z,
      routeAlong: 0,
      routeFadeLen: 0,
      time: tSec,
      destActive: true,
      destX: target.x,
      destZ: target.z,
      night: clamp(1 - o.day(), 0, 1),
    })

    // Syncs the live raymarched + farModel camera pixel-for-pixel to `MapCamera`, offset by real terrain elevation.
    const syncWorldToMap = (cam: MapCamera) => {
      const { eye } = cameraMatrices(cam, aspect())
      const wantG = sampleGroundM()
      groundM += (wantG - groundM) * 0.12
      setPose([eye[0] * M, (eye[1] + groundM) * M, eye[2] * M], cam.yaw, clamp(cam.tilt - Math.PI / 2, -1.48, -0.1))
      o.setFov(36)
    }

    const LIFT_DUR = fromMap ? 0.0 : 0.55
    const DIVE_DUR = fromMap ? 1.95 : 2.05
    const SWING_DUR = 0.58

    await new Promise<void>((resolve) => {
      resolvePending = resolve
      let phase: 'lift' | 'dive' | 'swing' = fromMap ? 'dive' : 'lift'
      let began = performance.now()
      let cutRequested = false
      let swingFrom: { at: V3; yaw: number; pitch: number; fov: number } | null = null
      let spot: Spot | null = null
      const seek = standSeeker(destYaw)
      let titleShown = false

      const finish = () => {
        if (cancelled) { resolve(); return }
        resolvePending = null
        o.shot(null)
        o.focus(null)
        o.map?.setDive(null)
        setGoing(false)
        if (hideChrome) arriving(false)
        for (const s of stops.splice(0)) s()
        // (Only ever called once there is footing: the skip and the swing wait for it.)
        spawnAtSpot(spot!)
        hooks?.ready?.({ at: spot!.at, yaw: spot!.yaw })
        hooks?.landed?.({ at: spot!.at, yaw: spot!.yaw }, false)
        o.setFov(openFov())
        if (!titleShown) { titleShown = true; showTitle(destName, entering ? 'San Francisco' : '') }
        times.settled = performance.now()
        state = 'in'
        if (entering) o.first.engage()
        furnishRealm()
        cancelRun = null
        hooks?.here?.()
        resolve()
      }

      stops.push(skipping(times.went, !entering, (mouseClick) => {
        cutRequested = true
        if (mouseClick) void o.input.requestLock?.()
        if (streamDone && (spot ??= seek())) finish()
      }))

      // Lift endpoint = exact world pose of `cam0` so Lift → Map Dive has zero jump.
      const cam0Mat = cameraMatrices(buildMapCam(cam0.cx, cam0.cz, cam0.yaw, cam0.tilt, cam0.span, cam0.extrude, 0), aspect())
      const liftToAt: V3 = [cam0Mat.eye[0] * M, (cam0Mat.eye[1] + groundM) * M, cam0Mat.eye[2] * M]
      const liftToYaw = cam0.yaw
      const liftToPitch = clamp(cam0.tilt - Math.PI / 2, -1.48, -0.1)

      o.shot({
        after() {
          if (cancelled) return
          notifyShown()
          const now = performance.now()
          const elapsed = (now - began) / 1000

          if (phase === 'lift') {
            const u = clamp(elapsed / LIFT_DUR, 0, 1)
            const e = easeInOutCubic(u)
            const fromAt: V3 = [startPose.x * M, startPose.y * M, startPose.z * M]
            const mid = mix3(fromAt, liftToAt, e)
            mid[1] += Math.sin(e * Math.PI) * 1400
            setPose(mid, startPose.yaw + turnTo(startPose.yaw, liftToYaw) * e, startPose.pitch + (liftToPitch - startPose.pitch) * e)
            o.setFov(startPose.fov + (36 - startPose.fov) * e)
            if (o.map?.ready && u > 0.35) {
              const mapIn = smooth((u - 0.35) / 0.65)
              const liveCam0 = buildMapCam(cam0.cx, cam0.cz, cam0.yaw, cam0.tilt, cam0.span, cam0.extrude, now / 1000)
              o.map.setDive({ cam: liveCam0, opacity: mapIn, target: { x: target.x, z: target.z, name: destName } })
            }
            if (u >= 1) {
              phase = 'dive'
              began = now
            }
            return
          }

          if (phase === 'dive') {
            const rawU = clamp(elapsed / DIVE_DUR, 0, 1)
            const uPos = easeOutCubic(rawU)
            const span = cam0.span * Math.pow(cam1.span / cam0.span, easeInOutCubic(rawU))
            const cx = cam0.cx + (cam1.cx - cam0.cx) * uPos
            const cz = cam0.cz + (cam1.cz - cam0.cz) * uPos
            const yaw = cam0.yaw + turnTo(cam0.yaw, cam1.yaw) * easeInOutCubic(rawU)
            const tilt = cam0.tilt + (cam1.tilt - cam0.tilt) * smooth(rawU)
            const extrude = cam0.extrude + (cam1.extrude - cam0.extrude) * smooth(Math.min(1, rawU * 2.2))

            const cam = buildMapCam(cx, cz, yaw, tilt, span, extrude, now / 1000)
            syncWorldToMap(cam)

            if (o.map?.ready) {
              // Down and still no street to stand on: the map comes back over it while it comes in.
              const waiting = rawU >= 1 && !spot ? smooth((elapsed - DIVE_DUR - 0.3) / 0.6) : 0
              const mapOpacity = Math.max(waiting, span > dissolveHi ? 1 : span < dissolveLo ? 0 : smooth((span - dissolveLo) / (dissolveHi - dissolveLo)))
              if (mapOpacity > 0.005) {
                o.map.setDive({ cam, opacity: mapOpacity, target: { x: target.x, z: target.z, name: destName } })
              } else {
                o.map.setDive(null)
              }
            }

            if ((rawU >= 1 || cutRequested) && (streamDone || elapsed > DIVE_DUR + 2.4) && (spot ??= seek())) {
              o.map?.setDive(null)
              spawnAtSpot(spot)
              swingFrom = { at: [pose.x * M, pose.y * M, pose.z * M], yaw: pose.yaw, pitch: pose.pitch, fov: o.fov() }
              phase = 'swing'
              began = now
              if (!titleShown) { titleShown = true; showTitle(destName, entering ? 'San Francisco' : '') }
              if (cutRequested) finish()
            }
            return
          }

          const u = clamp(elapsed / SWING_DUR, 0, 1)
          const e = easeOutCubic(u)
          const targetEye = behindAt(spot!.at, spot!.yaw, spot!.pitch, 0)
          setPose(
            mix3(swingFrom!.at, targetEye, e),
            swingFrom!.yaw + turnTo(swingFrom!.yaw, spot!.yaw) * e,
            swingFrom!.pitch + (spot!.pitch - swingFrom!.pitch) * e,
          )
          o.setFov(swingFrom!.fov + (openFov() - swingFrom!.fov) * e)
          if (u >= 1) finish()
        },
      })
    })
  }

  // ── The arrival (#711): the map over downtown, then a few swift drops onto the player ──
  const runArrival = async (a: Arrival): Promise<void> => {
    o.jumped()
    cancelRun?.()
    o.ui?.fold(true)
    if (o.map?.picking) o.map.closeEntry()
    o.prewarmShared?.()
    let cancelled = false
    const stops: (() => void)[] = []
    let resolvePending: (() => void) | null = null
    const entering = !o.first.engaged
    const g = a.goal
    const arriving = (on: boolean) => document.documentElement.classList.toggle('arriving', on)
    // (Said once: when the map is shown, or else when the arrival ends or is cancelled before it was.)
    let toldShown = false
    const tellShown = () => { if (!toldShown) { toldShown = true; a.shown?.() } }
    const cleanup = () => {
      if (cancelled) return
      cancelled = true
      for (const s of stops.splice(0)) s()
      o.shot(null)
      o.focus(null)
      o.map?.setDive(null)
      setGoing(false)
      arriving(false)
      if (o.first.engaged) { o.setFov(openFov()); state = 'in' } else { getActiveAppHsm().releasePointerLock('entry-cancel'); o.setFov(o.home().fov); state = 'idle' }
      tellShown()
      a.abandoned?.()
      resolvePending?.()
      resolvePending = null
    }
    cancelRun = cleanup
    setGoing(true)
    arriving(true)
    times.went = performance.now()
    o.alight()
    if (o.me.on) o.me.walk(false)

    const streamP = warmSpot(g.x, g.z)
    let streamDone = false
    void streamP.then(() => { streamDone = true; times.loaded ||= performance.now() })
    // The arrival opens on the map: wait generously for `map.bin` on slow mobile connections while `#loading` stays up
    // (resolve early if `ensureMap()` itself reports fetch failure), falling back to the dive only if the map cannot load.
    let mapTimer: ReturnType<typeof setTimeout> | undefined
    const mapOk = await Promise.race([
      o.ensureMap().finally(() => { if (mapTimer !== undefined) clearTimeout(mapTimer) }),
      new Promise<false>((r) => { mapTimer = setTimeout(() => r(false), 25_000) }),
    ])
    if (cancelled) return
    if (!mapOk || !o.map?.ready) {
      cancelRun = null
      return runMapDive({ x: g.x, z: g.z, name: g.name, yaw: g.yaw }, undefined, {
        shown: a.shown,
        ready: a.ready,
        landed: a.landed,
        here: a.here,
        look: a.look,
      })
    }

    // Where they will be: the goal itself where a saved place has footing, else the nearest clear street place; and
    // what they are doing near there (a seat, a shop's front), found as soon as the tiles are in, so that the last
    // car is parked beside that.
    let stood: Spot | null = null, spotted = false, placeName: string | null = null
    // The street where they will be is drawn up close before the map gives way to it (streamed with the eye's own
    // focus, on the ground there): what is not, comes in all at once as they arrive.
    let holdAsked = false
    let holdDone = false
    let nearDone = false
    /** When the ground there was in, and how long (ms) the shops round it may take from then on before they do without. */
    let fineAt: number | null = null
    const AROUND_MOST = 4000
    const seek = footSeeker(g.x, g.z, g.yaw)
    const probeSpot = (forceSeek: boolean): Spot | null => {
      const gx = Math.round(g.x * M), gz = Math.round(g.z * M), f = g.exact ? footing(o.ground, gx, gz) : null
      if (f !== null) return { at: [gx, f, gz] as V3, yaw: g.yaw, pitch: DOWN }
      return forceSeek ? findStreetSpot(g.x, g.z, g.yaw) : seek()
    }
    /** Where they will stand, once verified fine footing is in; null until then (the drops wait for it). */
    const standing = (): Spot | null => {
      if (stood) return stood
      const fineReady = holdDone || streamDone || nearDone
      const st = probeSpot(fineReady)
      if (!st) return null
      if (!holdAsked) {
        holdAsked = true
        // Track underfoot tile readiness separately from full peripheral `warm()` streaming (#1071): kick off the
        // underfoot fine-tile `hold()` as soon as preliminary footing appears, but wait to cache `stood` (and call
        // `a.spot`/`a.ready`) until fine ground arrives so coarse packs never bake in a stale elevation.
        // A hold that failed is not ground that is ready: `streamDone` / `nearDone` can still say so for themselves.
        void Promise.resolve(o.hold(st.at[0], st.at[2])).then((held) => { holdDone = held }, () => {})
        void streamTarget(st.at[0] / M, st.at[2] / M, st.at[1] / M + 2).then((ok) => { if (ok) nearDone = true })
      }
      if (!fineReady) return null
      // Shops are built a few a frame: asked at once, a slow machine had no seat to sit on, and any other did not know
      // yet of the parasol behind one (#2504). The map waits for the same shops after this, so nobody waits longer.
      fineAt ??= performance.now()
      if (a.around?.({ at: st.at, yaw: st.yaw }) === false && performance.now() - fineAt < AROUND_MOST) return null
      const sp = a.spot?.({ at: st.at, yaw: st.yaw }, o.ground) ?? null
      spotted = !!sp
      placeName = sp?.name ?? null
      stood = sp ? { at: sp.at, yaw: sp.yaw, pitch: sp.pitch ?? DOWN } : { ...st, ...a.look?.(st.at) }
      a.ready?.({ at: stood.at, yaw: stood.yaw })
      return stood
    }
    const reduced = still.matches
    // The map never turns (a drifting opening, then drops straight down); the swing into the body turns to their facing.
    let plan: Drop[] = []
    const OPEN = reduced ? 1.0 : 1.3, OPEN_MOST = 2.6, SWING = 1.3, WAIT_MOST = 3.2
    /** The longest the loader is held over the map for the place and the game to be ready (s): past it, the map is shown as things are. */
    const HOLD_MOST = 45
    let yawNow = a.from.yaw
    const pinName = () => (placeName && g.pin && g.pin !== g.name ? `${g.pin} · ${placeName}` : g.pin ?? g.name)
    const aspect = () => Math.max(0.4, (o.canvas.clientWidth || innerWidth) / Math.max(1, o.canvas.clientHeight || innerHeight))
    const groundAt = (xM: number, zM: number) => {
      const c = o.terrainAt(Math.round(xM * M), Math.round(zM * M)) / M
      if (streamDone && Number.isFinite(c) && c >= 0) return c
      return o.map?.data ? sampleElevation(o.map.data, xM, zM) : Math.max(0, c)
    }
    let groundM = groundAt(a.from.cx, a.from.cz)
    const camOf = (c: Cam, t: number): MapCamera => ({
      cx: c.cx, cz: c.cz, yaw: c.yaw, tilt: c.tilt, span: c.span, style: 1, extrude: 1, targetOffsetY: 0,
      playerX: g.x, playerZ: g.z, routeAlong: 0, routeFadeLen: 0, time: t, destActive: true, destX: g.x, destZ: g.z,
      night: clamp(1 - o.day(), 0, 1),
    })
    const dissolveHi = DISSOLVE.hi, dissolveLo = DISSOLVE.lo
    /** Draws the map at a camera, and puts the world's eye exactly where the map's is (so the street is under it as it fades). */
    const show = (c: Cam, fade?: number) => {
      const cam = camOf(c, performance.now() / 1000)
      const { eye } = cameraMatrices(cam, aspect())
      groundM += (groundAt(c.cx, c.cz) - groundM) * 0.12
      setPose([eye[0] * M, (eye[1] + groundM) * M, eye[2] * M], c.yaw, clamp(c.tilt - Math.PI / 2, -1.48, -0.1))
      o.setFov(36)
      const shown = fade ?? (c.span > dissolveHi ? 1 : c.span < dissolveLo ? 0 : smooth((c.span - dissolveLo) / (dissolveHi - dissolveLo)))
      if (shown > 0.005) o.map!.setDive({ cam, opacity: shown, target: { x: g.x, z: g.z, name: pinName() } })
      else o.map!.setDive(null)
    }
    const between = (p: Cam, q: Cam, u: number): Cam => {
      const e = easeInOutCubic(u)
      return { cx: p.cx + (q.cx - p.cx) * e, cz: p.cz + (q.cz - p.cz) * e, yaw: p.yaw + turnTo(p.yaw, q.yaw) * e, tilt: p.tilt + (q.tilt - p.tilt) * e, span: p.span * Math.pow(q.span / p.span, e) }
    }
    show(a.from, 1)
    // Enter `'going'` only once the camera is placed at the overhead map (`show(a.from, 1)`), never while awaiting deferred `map.bin` (#840).
    state = 'going'

    await new Promise<void>((resolve) => {
      resolvePending = resolve
      // Segments: the opening (-1), each drop, then the swing into the body.
      let seg = -1, began = performance.now(), cutRequested = false, waited = 0, last = began
      // Until the map is shown (`a.shown`), the loader is over it: the map stands still under it, and the opening's
      // time starts once it is seen.
      let hidden = true
      /** Everything the player will need the moment they are down: ground to stand on, the street round it drawn, the squares built, the game loaded. */
      const ready = () => !a.playable || (!!standing() && (holdDone || streamDone || nearDone) && (a.settled?.() ?? true) && a.playable())
      let swingFrom: { at: V3; yaw: number; pitch: number; fov: number } | null = null
      /** Where the swoop's arc bends (homecoming.ts `swoopBend`): round what stands near the player (a trunk, a crown), not through it. */
      let bend: V3 | null = null, swoopEnd: V3 | null = null
      let spot: Spot | null = null
      const camAt = (i: number) => (i < 0 ? a.from : plan[i].to)
      // (Only called once there is footing: the last drop, the skip and the reduced path all wait for `standing()`.)
      const settle = () => {
        if (spot) return spot
        const base = standing()!
        // Re-validate live fine ground right before spawning so any post-ready tile refinement snaps cleanly (#1071).
        if (!spotted) {
          const liveY = footing(o.ground, base.at[0], base.at[2])
          if (liveY !== null) {
            base.at = [base.at[0], liveY, base.at[2]]
          } else {
            const refreshed = findStreetSpot(g.x, g.z, g.yaw)
            if (refreshed) {
              Object.assign(base, refreshed, a.look?.(refreshed.at))
            }
          }
        }
        return (spot = base)
      }
      const finish = () => {
        if (cancelled) { resolve(); return }
        resolvePending = null
        o.shot(null)
        o.focus(null)
        o.map?.setDive(null)
        setGoing(false)
        arriving(false)
        for (const s of stops.splice(0)) s()
        const sp = settle()
        if (!swingFrom) { spawnAtSpot(sp); a.landed?.({ at: sp.at, yaw: sp.yaw }, spotted) }
        // (Hurried along, the swoop's end at once: behind them, not left up where the map's camera was.)
        else if (swoopEnd) setPose(swoopEnd, sp.yaw, sp.pitch)
        o.setFov(openFov())
        showTitle(g.name, g.sub ?? placeName ?? '', 3200)
        times.settled = performance.now()
        state = 'in'
        if (entering) o.first.engage()
        furnishRealm()
        cancelRun = null
        tellShown()
        a.here?.()
        resolve()
      }
      const down = () => {
        o.map?.setDive(null)
        const sp = settle()
        // From where the map's camera is (before the body is set down, which puts the eye at the body's own).
        swingFrom = { at: [pose.x * M, pose.y * M, pose.z * M], yaw: pose.yaw, pitch: pose.pitch, fov: o.fov() }
        spawnAtSpot(sp)
        // (Already sitting, or at the shop, as the camera comes to them.)
        a.landed?.({ at: sp.at, yaw: sp.yaw }, spotted)
        const solid = (x: number, y: number, z: number) => !!o.ground.kind(Math.floor(x), Math.floor(y), Math.floor(z))
        swoopEnd = clearEye([sp.at[0], sp.at[1] + 16.5, sp.at[2]], behindAt(sp.at, sp.yaw, sp.pitch, 0), solid)
        bend = swoopBend(swingFrom.at, swoopEnd, [sp.at[0], sp.at[1] + 14, sp.at[2]], sp.yaw, solid).ctrl
        // This frame too is drawn from where the map's camera was, not from the body's eyes.
        setPose(swingFrom.at, swingFrom.yaw, swingFrom.pitch)
        seg = plan.length
        began = performance.now()
      }
      // (Not while the loader is held over the map: a tap there lands no one before what they need is in.)
      stops.push(skipping(times.went, false, (mouseClick) => { if (hidden) return; cutRequested = true; if (mouseClick) void o.input.requestLock?.(); if (standing()) { if (!swingFrom) down(); finish() } }))
      o.shot({
        after() {
          if (cancelled) return
          const now = performance.now(), t = (now - began) / 1000, dt = Math.min(0.1, (now - last) / 1000)
          last = now
          // Probe for real footing even while peripheral `warm` tiles are still streaming (#1071): `footSeeker`
          // rate-limits checks to 5 Hz and `footing()` never accepts unloaded ground.
          standing()
          if (seg === -1) {
            if (hidden) {
              show({ ...a.from, yaw: yawNow }, 1)
              // (The map has drawn over the canvas, and what the player will need is in: the loader and cover over the page may dissolve now.)
              if ((a.bootReady?.() ?? true) && ((t > 0.15 && ready()) || t > HOLD_MOST)) {
                hidden = false
                times.shown = now
                tellShown()
                began = now
              }
              return
            }
            // The opening: the map over downtown, drifting round a little as it waits (and finds where they will be).
            yawNow += 0.05 * dt
            show({ ...a.from, yaw: yawNow }, 1)
            if ((t >= OPEN && (stood || t >= OPEN_MOST)) || cutRequested) {
              plan = drops({ ...a.from, yaw: yawNow }, { x: g.x, z: g.z, yaw: yawNow }, reduced)
              seg = 0; began = now; a.drop?.(0)
            }
            return
          }
          if (seg < plan.length) {
            const d = plan[seg], from = seg === 0 ? { ...a.from, yaw: yawNow } : camAt(seg - 1)
            if (reduced) {
              // Still pictures, one after the next: no camera motion; the last fades into the street.
              const last = seg === plan.length - 1
              show(d.to, last ? 1 - smooth(t / 0.45) : 1)
            } else show(t < d.s ? between(from, d.to, t / d.s) : d.to)
            const done = t >= d.s + d.hold || (cutRequested && streamDone)
            // The last drop turns the map into the street: not before there is ground there to stand on (however long
            // that takes, the map held over it), nor before the street round it is drawn (at most WAIT_MOST more).
            const next = seg + 1
            const footed = !!standing()
            if (done && next === plan.length - 1 && (!footed || (!(nearDone && (a.settled?.() ?? true)) && waited < WAIT_MOST))) { if (footed) waited = Math.max(waited, t - d.s - d.hold); return }
            if (done && next < plan.length) { seg = next; began = now; a.drop?.(next); return }
            if (done && footed) {
              down()
              if (cutRequested || reduced) finish()
            }
            return
          }
          // The swoop: down an arc that comes in from above and behind them (round the trees and walls by them, not
          // through them: `bend`), the camera kept on their head all the way, and only at the end settling to the eye
          // behind them.
          const u = clamp(t / SWING, 0, 1), e = easeInOutCubic(u), sp = spot!, from = swingFrom!
          const at = bezier3(from.at, bend!, swoopEnd!, e)
          const head: V3 = [sp.at[0], sp.at[1] + 14, sp.at[2]]
          const dx = head[0] - at[0], dy = head[1] - at[1], dz = head[2] - at[2]
          const lookYaw = Math.atan2(dx, -dz), lookPitch = Math.atan2(dy, Math.max(1, Math.hypot(dx, dz)))
          const onto = smooth(u / 0.3), settled = smooth((u - 0.72) / 0.28)
          const yaw0 = from.yaw + turnTo(from.yaw, lookYaw) * onto, pitch0 = from.pitch + (lookPitch - from.pitch) * onto
          setPose(at, yaw0 + turnTo(yaw0, sp.yaw) * settled, pitch0 + (sp.pitch - pitch0) * settled)
          o.setFov(from.fov + (openFov() - from.fov) * e)
          if (u >= 1) finish()
        },
      })
    })
  }

  const arrive = (a: Arrival): Promise<void> => {
    if (activeRun) return activeRun
    const run = runArrival(a).finally(() => { activeRun = null })
    activeRun = run
    return run
  }

  /** The map, to choose a place from: in the realm its Visit dives there (minimap.ts `onVisit`). */
  const choose = () => { if (state === 'in' && o.map) o.map.toggle(true) }

  // ── Enter / Visit / Cancel / Back ──
  const enter = (target?: EntryTarget, fromMap?: MapCameraSnapshot): Promise<void> => {
    if (activeRun) return activeRun
    const run = runMapDive(target ?? DEFAULT_TARGET, fromMap).finally(() => { activeRun = null })
    activeRun = run
    return run
  }

  const visit = (x: number, z: number, name: string, cam?: MapCameraSnapshot, spot?: Arrival['spot']): Promise<void> => {
    if (activeRun) return activeRun
    // A trip from the map comes down as the arrival does (#711): from the map's own camera, in swift drops, to the
    // player on foot at the nearest clear street place once its tiles are in, never left flying over it (owner's
    // report, 2026-12-05: "abruptly placed in noclip above the location"). Without the map's camera it dives.
    const run = (cam && o.map?.ready
      ? runArrival({ goal: { x, z, yaw: cam.yaw, name, pin: name }, from: { cx: cam.cx, cz: cam.cz, yaw: cam.yaw, tilt: cam.tilt, span: cam.span }, spot })
      : runMapDive({ x, z, name }, cam)).finally(() => { activeRun = null })
    activeRun = run
    return run
  }

  const cancelDive = () => {
    cancelRun?.()
    cancelRun = null
  }

  const back = async (): Promise<void> => {
    cancelDive()
    o.map?.setDive(null)
    if (o.map?.open) o.map.toggle(false)
    warmSpotKey = ''
    warmSpotPromise = null
    if (state !== 'in') return
    state = 'leaving'
    o.alight()
    o.first.back()
    getActiveAppHsm().releasePointerLock('entry')
    if (o.me.on) o.me.walk(false)
    o.me.standOff = 0

    const home = o.home()
    const homeCells: V3 = [home.at[0] * M, home.at[1] * M, home.at[2] * M]
    o.focus(homeCells)
    void o.hold(Math.round(homeCells[0]), Math.round(homeCells[2]))

    if (still.matches) {
      const held = await captureStill()
      document.body.append(held)
      setPose(homeCells, home.yaw, home.pitch)
      o.setFov(home.fov)
      await new Promise((r) => setTimeout(r, 320))
      const nowHome = o.home()
      setPose([nowHome.at[0] * M, nowHome.at[1] * M, nowHome.at[2] * M], nowHome.yaw, nowHome.pitch)
      o.setFov(nowHome.fov)
      o.focus(null)
      state = 'idle'
      fadeOutStill(held)
      return
    }

    const fromAt: V3 = [pose.x * M, pose.y * M, pose.z * M]
    const fromYaw = pose.yaw, fromPitch = pose.pitch, fromFov = o.fov()
    const BACK_DUR = 1.45
    await new Promise<void>((resolve) => {
      const began = performance.now()
      const finish = () => {
        o.shot(null)
        o.focus(null)
        const nowHome = o.home()
        setPose([nowHome.at[0] * M, nowHome.at[1] * M, nowHome.at[2] * M], nowHome.yaw, nowHome.pitch)
        o.setFov(nowHome.fov)
        state = 'idle'
        resolve()
      }
      const stopSkip = skipping(began, false, () => { stopSkip(); finish() })
      o.shot({
        after() {
          const u = clamp((performance.now() - began) / 1000 / BACK_DUR, 0, 1)
          const e = easeInOutCubic(u)
          const at = mix3(fromAt, homeCells, e)
          at[1] += Math.sin(e * Math.PI) * 900
          setPose(at, fromYaw + turnTo(fromYaw, home.yaw) * e, fromPitch + (home.pitch - fromPitch) * e)
          o.setFov(fromFov + (home.fov - fromFov) * e)
          if (u >= 1) { stopSkip(); finish() }
        },
      })
    })
  }

  // Backquote (`) returns cleanly to the first view whenever playing on foot/flying.
  if (!o.tripsOnly) o.input.always('Backquote', (e) => {
    if (state !== 'in' || e.repeat || e.metaKey || e.ctrlKey || e.altKey || !o.input.live('moving')) return false
    e.preventDefault()
    void back()
    return true
  })

  const exploreApi: Explore = {
    get state() { return state },
    act() {
      if (state === 'idle') openPicker()
    },
    reframed() {
      // First-view reframing needs no arm-lean reset now that click 1 opens the map directly.
    },
    disarm: cancelPicker,
    go() { return enter() },
    back,
    get stand() { return resolvedStand },
    times,
  }

  return {
    get state() { return state },
    arrive,
    choose,
    enter,
    visit,
    cancelDive,
    back,
    syncUi() { if (state === 'in') furnishRealm() },
    explore: exploreApi,
  }
}
