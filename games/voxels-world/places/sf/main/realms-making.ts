// Realms, making, wishes, kept ghost, portal window, realm wheel, and measurement flight extracted from `engine/page/main.ts` (#140, #220, #243, #244, #264, #526).
import type { DamageOrigin, PlayerDamage } from '../../../../../engine/page/damage-events.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import type { Gpu, Offscreen } from '../../../../../engine/probe/gpu.ts'
import { cadence, type Report } from '../../../../../engine/probe/tell.ts'
import type { Ask as AskPayload, Asker, asker as askerFn, later as laterFn } from '../../../../../engine/page/ask.ts'
import type { AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import { underfoot } from '../../../../../engine/page/bay.ts'
import { fallenTrees } from '../../../../../engine/page/fallen-trees.ts'
import { furniture } from '../../../../../engine/page/street-furniture.ts'
import type { Cleave } from '../../../../../engine/page/cleave.ts'
import type { Connect } from '../../../../../engine/page/connect.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Door } from '../../../../../engine/page/door.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { Gather, gather as gatherFn } from '../../../../../engine/page/gather.ts'
import type { BlastFlashState } from '../../../../../engine/page/glow.ts'
import type { Grass } from '../../../../../engine/page/grass.ts'
import type { GroundTrails } from '../../../../../engine/page/ground-trails.ts'
import type { BrickSurfacePass } from '../../../../../engine/page/brick-surface.ts'
import type { WindFieldPass } from '../../../../../engine/page/wind-field.ts'
import type { ClothBanners } from '../../../../../engine/page/cloth-banners.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Kept, kept as keptFn } from '../../../../../engine/page/kept.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living } from '../../../../../engine/page/living.ts'
import { MAKING, RULES } from '../../../../../engine/page/local.ts'
import type { Model } from '../../../../../engine/page/maker.ts'
import type { Making, making as makingFn } from '../../../../../engine/page/making.ts'
import { bounded, marcher, type Marcher, type Moon, type View } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { people as peopleFn, townsfolk as townsfolkFn } from '../../../../../engine/page/people.ts'
import type { CharacterRenderer } from '../../../../../engine/page/character-renderer.ts'
import { FALLBACK_RESIDENT_ROSTER } from '../../../../../engine/page/sf-resident-roster.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Pose, Realms, realms as realmsFn } from '../../../../../engine/page/realms.ts'
import type { CompatHarness } from './compat-global.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import type { Things } from '../../../../../engine/page/things.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { Wheel } from '../../../../../engine/page/wheel.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import { sharedHour } from '../../../../../engine/page/weather.ts'
import { World } from '../../../../../engine/page/world.ts'
import { takesBlows } from './knocked-out.ts'
import { FINE, M, type Core } from '../../../../../engine/page/main/types.ts'

export type GazeFn = () => {
  eye: [number, number, number]
  toward: [number, number, number]
  feet?: [number, number, number]
}

export type PortalGate = Awaited<ReturnType<typeof import('../../../../../engine/page/portal.ts').portal>>
export type PortalDrawFn = (
  encoder: GPUCommandEncoder,
  to: Offscreen,
  v: View,
  time: number,
  timing?: GPURenderPassTimestampWrites,
  velocity?: GPUTextureView | null,
) => boolean
export type PortalLightsFn = (sink: LocalLightSink) => void

export interface RealmsMakingDeps {
  readonly recoveryBusy: () => boolean
  readonly damagePlayer: (hit: PlayerDamage, from: DamageOrigin) => void
  readonly query: URLSearchParams
  readonly core: Core
  readonly getInner: () => Core
  readonly world: World
  readonly march: Marcher
  readonly far: Link | null
  readonly joined: Door | null
  readonly over: Hud
  readonly controls: Input
  readonly me: Me
  readonly alive: Living
  readonly tempo: { rate: number }
  readonly folkClock: { now: () => number }
  readonly setWorldHour: (fn: (() => number) | null) => void
  readonly pose: Pose
  readonly view: () => View
  readonly first: First | null
  readonly others: { readonly name: string } | null
  readonly debris: Crumbs
  readonly smoke: Puffs
  readonly falling: Pieces
  readonly roadTracks: Tracks
  readonly carWheels: Wheels
  readonly moving: Map<number, Piece>
  readonly asked: boolean[]
  readonly shocks: Shock[]
  readonly cuts: { at: [number, number, number]; radius: number }[]
  readonly placedLamps: { x: number; y: number; z: number; r: number; g: number; b: number; range: number }[]
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly ownLook: { readonly hour: number | null; readonly rain: number }
  readonly realmLook: { grade: [number, number] | null; tint: [number, number, number] }
  readonly setHour: (h: number | null) => void
  readonly jumpEye: (to: Partial<Pose>) => void
  readonly resetTaa: () => void
  readonly mover: { postMessage(ask: Ask): void }
  readonly force: number
  readonly make: (edit: Edit, at: [number, number, number]) => void | Promise<boolean>
  readonly put: () => void
  readonly taken: (edit: Edit) => boolean | Promise<boolean>
  readonly change: (edit: Edit, farToo?: boolean) => void
  readonly struck: (at: readonly [number, number, number], radius: number, seen?: boolean) => void
  readonly settle: (told: unknown) => Promise<void>
  readonly blockIfShielded: () => boolean
  readonly getResetInProgress: () => boolean
  readonly getMoverAge: () => number
  readonly getTelemetry: () => Pick<Recorder, 'noteUnreplayableEdit' | 'edit'> | null
  readonly getShadow: () => { postMessage(msg: unknown): void } | null
  readonly getLying: () => readonly { piece: Piece; shown: number }[]
  readonly clearLying: () => void
  readonly clearPutting: () => void
  readonly getCleave: () => Pick<Cleave, 'clear'> | null
  readonly getRewind: () => Pick<Rewind, 'end' | 'forget'> | null
  readonly getRubble: () => Pick<AvbdRubble, 'clear'> | null
  readonly getGrass: () => Pick<Grass, 'clear'> | null
  readonly getGroundTrails?: () => Pick<GroundTrails, 'clear'> | null
  readonly getBrickSurface?: () => Pick<BrickSurfacePass, 'reset'> | null
  readonly getWindField?: () => Pick<WindFieldPass, 'reset'> | null
  readonly getClothBanners?: () => Pick<ClothBanners, 'clear'> | null
  readonly setGrassNeedsRefresh: (refresh: boolean) => void
  readonly setLastBlast: (blast: BlastFlashState | null) => void
  readonly getHeard: () => number
  readonly setHeard: (heard: number) => void
  readonly incrementWaiting: () => void
  readonly setWaiting: (waiting: number) => void
  readonly setBodies: (bodies: number) => void
  readonly setBurning: (burning: number) => void
  readonly setRunning: (running: boolean) => void
  readonly setFlames: (flames: Float32Array<ArrayBuffer>) => void
  readonly setAdopted: (adopted: boolean) => void
  readonly later: typeof laterFn
  readonly asker: typeof askerFn
  readonly made: Things
  readonly making: typeof makingFn
  readonly gather: typeof gatherFn
  readonly kept: typeof keptFn
  readonly realms: typeof realmsFn
}

export interface RealmsMakingController {
  readonly gaze: GazeFn
  readonly makesHere: boolean
  readonly makingSeam: { model: Model | null }
  readonly wishes: Asker
  readonly wish: Making
  readonly gathering: Gather
  readonly ghost: Kept
  readonly began: Pose
  readonly realm: Realms | null
  readonly beginRealm: () => void
  enterRealm: (id: string) => void
  readonly connecting: () => Promise<Connect>
  readonly ignite: (radius?: number) => Promise<{ at: [number, number, number]; t: number; material: number; colour: number } | null>
}

/** Register the matching mover release in the placement's own turn.
 * The paged writer checks FINE atomically. Ordinary sectors check it here. */
export async function layMakerEdit(deps: RealmsMakingDeps, edit: Edit, at: [number, number, number]) {
  if (deps.getResetInProgress()) return false
  deps.getTelemetry()?.noteUnreplayableEdit('lay')
  if (edit.words[0] < 3 || deps.world.paged) return deps.make(edit, at) ?? true
  deps.put()
  const accepted = deps.taken(edit)
  if (!(typeof accepted === 'boolean' ? accepted : await accepted)) return false
  deps.incrementWaiting()
  deps.mover.postMessage({ edit: edit.words, after: deps.getHeard(), release: at } satisfies Ask)
  return true
}

/** Wires making, wishes, kept ghost, realms transitions, remote echoes, and `ignite`. */
export function createRealmsAndMaking(deps: RealmsMakingDeps): RealmsMakingController {
  const {
    query, core, getInner, world, march, far, joined, over, controls, me, alive, tempo,
    folkClock, setWorldHour, pose, view, first, others, debris, smoke, falling, roadTracks,
    carWheels, moving, asked, shocks, cuts, placedLamps, spoiled, ownLook, realmLook, setHour,
    jumpEye, resetTaa, mover, force, put, change, struck, settle, blockIfShielded,
    getResetInProgress, getMoverAge, getTelemetry, getShadow, getLying, clearLying,
    clearPutting, getCleave, getRewind, getRubble, getGrass, getGroundTrails, getBrickSurface, getWindField, getClothBanners, setGrassNeedsRefresh,
    setLastBlast, setHeard, setWaiting, setBodies, setBurning,
    setRunning, setFlames, setAdopted, later, asker, made, making, gather, kept, realms,
  } = deps

  // What a rule says this person's body can do, and how fast the world goes (rules/bodies.ts): the world's clock is
  // everyone's but those a rule spares, who move as they always did while all else slows.
  // The world confirms shared contacts. A page applies only the blows addressed to its own body.
  if (far) far.onblow = takesBlows({ me, live: () => far.live, busy: deps.recoveryBusy, hurt: deps.damagePlayer })
  if (far) far.onbodies = (b) => { tempo.rate = b.clock.rate; me.clock = b.clock.spare.includes(far.me) ? 1 : b.clock.rate; me.can = b.can[far.me] ?? {}; me.limbs = b.figure?.[far.me] ?? {}; const to = b.seat?.[far.me] ?? null; if (to !== seatedOn) { seatedOn = to; const thing = to ? alive.things.find((t) => t.ref === to) : null; if (thing) alive.mount(thing); else if (alive.riding) alive.mount(null) } }
  /** The living thing a rule has seated this page's person on (its record's id), as last told. */
  let seatedOn: string | null = null
  if (query.get('walk') === '1') me.walk(true)
  if (far) getActiveSimClock().setShared(true, far.clock)
  if (far) setWorldHour(() => sharedHour(march) ?? far.realm.look?.hour ?? 11)
  /** How this page has a thing made (ask.ts): the ask bar, the wand and the checks all ask through this. */
  /** Where this page's eye is and looks, in whole cells: what an ask is asked from. */
  const gaze: GazeFn = () => { const v = view(), f = me.on ? me.feet : null; return { eye: [Math.round(v.eye[0]), Math.round(v.eye[1]), Math.round(v.eye[2])], toward: [v.forward[0], v.forward[1], v.forward[2]], ...(f ? { feet: [Math.round(f.at[0]), Math.round(f.at[1]), Math.round(f.at[2])] as [number, number, number] } : {}) } }
  // A realm the page runs alone, whose rules allow it (local.ts `making`): things are made in the page itself, by the
  // engine's own maker (page/maker.ts), fetched once the bar is first used in the realm. Elsewhere: the helper.
  // In a lobby joined through a door (#526) the same: the maker asks the world on the host's machine, as this page's person.
  const makesHere = MAKING && (!far || !!joined)
  /** The model the maker asks (`engine.making.model`: { system, prompt, pictures } to { text }): the visitor's own, through page/connect.ts, set below; null: none, and the bar says so. */
  const makingSeam: { model: Model | null } = { model: null }
  const wishes = makesHere ? later(() => import('../../../../../engine/page/maker.ts').then(({ pageMaker }) => pageMaker({
      core, made, alive, eye: gaze, by: () => joined?.you ?? 'visitor', hud: over, ...(joined ? { lobby: { fetch: joined.fetch, may: () => joined.may() } } : {}), shelf: new URL('shelf/', location.href).href, core_url: new URL('../../../../../engine/page/core.wasm', import.meta.url).href, hold: (x, z) => underfoot(getInner(), x, z), model: () => makingSeam.model,
      lay: (edit, at) => layMakerEdit(deps, edit, at),
    }))) : asker(gaze, () => others?.name ?? 'someone')
  /** What becomes of a wish: asked, and shown at its place as it goes (making.ts). */
  /** How one steps into a realm that was just made: a portal to it, once there is one (set below); until then the page is opened there. */
  let enterRealm = (id: string) => { const to = new URLSearchParams(location.search); to.set('realm', id); to.delete('shared'); location.assign(`${location.pathname}?${to}`) }
  /** The line to type on, opened with a new realm's words begun and the caret after them: from the wheel, and again when a realm was asked for with nothing said of it. */
  const beginRealm = () => { over.line.show(); const line = document.querySelector<HTMLInputElement>('#line'); if (line) { line.value = 'Create a realm called '; line.dispatchEvent(new Event('input', { bubbles: true })); line.focus(); line.setSelectionRange(line.value.length, line.value.length) } }
  // Words that say only that a realm is wanted are not sent to be made: the line stays, in the same turn of the keys, so that what is typed next is its idea.
  over.line.take((ask, dry) => {
    if (ask.picture || ask.link || !/\brealm\b/i.test(ask.wish ?? '') || (ask.wish ?? '').replace(/\b(please|create|make|new|start|open|build|imagine|a|an|the|realm|called|named|me|us)\b/gi, '').replace(/[^\p{L}\p{N}]+/gu, '')) return false
    if (dry) return true
    over.notice('Say what the realm is: a name, a place, what happens there', 6000)
    queueMicrotask(beginRealm)
    return true
  })
  const wish = making(over, wishes, gaze, (id) => enterRealm(id), () => setTimeout(beginRealm, 0))
  // The visitor's own AI (#526, page/connect.ts): asked for what nothing kept answers, fetched the first time it is needed.
  let connected: Promise<Connect> | null = null
  let asking: AskPayload | null = null
  if (makesHere) wish.on((stage, ask) => { if (stage.stage === 'asking') asking = ask; else if (stage.stage === 'done' && ask === asking) asking = null })
  const connecting = () => (connected ??= import('../../../../../engine/page/connect.ts').then(({ connect }) => connect({ hud: over, input: controls, wish, asking: () => asking }), (e) => { connected = null; throw e }))
  if (makesHere) {
    const model: Model = (q, tell) => connecting().then((c) => c.ask(q, tell))
    model.ready = (ask) => connecting().then((c) => c.ready(ask))
    makingSeam.model = model
  }
  /** What is seen at the place meanwhile: the world's loose cells gathering there (gather.ts). */
  const gathering = gather(debris, smoke, wish, made)
  // What is kept, shown as a ghost where it would stand while its words are typed (#220).
  const ghost = kept(over, wishes, falling, wish)
  over.line.starters = ['a market stall with a striped awning', 'a red telephone box', 'a park bench under a lamp', 'a fountain']
  // What the bar says Enter will do is what making will do with the words (making.ts `says`).
  over.line.means = (text) => wish.says(text)
  // A realm whose rules allow no models has no bar to type a wish on (local.ts): spells from the kept library are cast with the wand.
  // One that makes things in the page has it once the visitor is in the realm, starting from what is kept.
  const askBar = document.querySelector<HTMLElement>('#ask')
  if (!RULES.models && !makesHere) askBar?.style.setProperty('display', 'none')
  if (makesHere) { over.line.starters = []; first?.during(() => { askBar?.style.setProperty('display', 'none'); return () => askBar?.style.removeProperty('display') }) }
  over.line.onask = (ask) => {
    if (makesHere) return void wish(ask)
    if (!RULES.models) return over.notice('Nothing is made from words in this realm', 5000)
    // Things are made in a world that is kept and shared; and by a helper on the asker's own machine.
    if (!far) return over.notice('Things are made in a shared world: open this page with ?shared=1', 7000)
    if (!wishes.known) return over.notice('To make things, run node helper.ts on your machine and open the address it prints', 9000)
    void wish(ask)
  }
  // ── Realms (#264) ───────────────────────────────────────────────────────
  // Stepping from the world this page is in to another that the server keeps, with no loading (realms.ts). `leave`
  // is everything this file holds of a world: bodies on their way and lying, cells waiting to be put, fire and
  // water, the made things' records, the edits the sectors and this thread's core were told of.
  const began: Pose = { ...pose }
  let afoot = false, heldKeys: string[] = []
  const realm = far ? realms({
    far, began, ...(joined ? { land: (a: unknown) => void settle(a) } : {}),
    leave: (trade) => {
      resetTaa()
      // On foot, the body is taken up first: its own core is about to forget the world it stands on, and it is set down again on arriving.
      afoot = me.on
      // Taking the body up lets go of every key (input.ts `push`): those held to move are held still when it is set down.
      const moveCodes = [
        actions.codeOf('moveForward'),
        actions.codeOf('moveLeft'),
        actions.codeOf('moveBack'),
        actions.codeOf('moveRight'),
        actions.codeOf('sprint'),
        'ShiftRight',
      ]
      heldKeys = afoot ? moveCodes.filter((code) => controls.held(code)) : []
      if (afoot) me.walk(false)
      getShadow()?.postMessage({ forget: true })
      for (const piece of moving.values()) piece.destroy()
      for (const l of getLying()) l.piece.destroy()
      moving.clear(); furniture.clear(); fallenTrees.clear(); clearLying(); clearPutting(); asked.length = 0; shocks.length = 0; cuts.length = 0; placedLamps.length = 0
      roadTracks.clear(); carWheels.clear(); getCleave()?.clear(); getRewind()?.end(); getRewind()?.forget(); getRubble()?.clear(); smoke.clear(); debris.clear(); getGrass()?.clear(); getGroundTrails?.()?.clear(); getBrickSurface?.()?.reset(); getWindField?.()?.reset(); getClothBanners?.()?.clear(); setGrassNeedsRefresh(true); setLastBlast(null)
      setHeard(0); setWaiting(0); setBodies(0); setBurning(0); setRunning(false); setFlames(new Float32Array(0))
      for (const id of [...made.all.keys()]) made.heard({ by: '', gone: id }, false)
      // The sun's maps are drawn again where the old world's edits were, once those sectors have been made again.
      if (trade) { trade(); setAdopted(true) } else for (const e of world.swap([])) spoiled.push({ box: e.box })
      core.world_forget()
    },
    came: () => { setAdopted(false) },
    // On foot the body is set down where it is to be, and the eye put back where it rides: it stays there until the body is made.
    place: (to, body) => { jumpEye(body ?? to); if (afoot) { afoot = false; me.walk(true); for (const code of heldKeys) dispatchEvent(new KeyboardEvent('keydown', { code })) } jumpEye(to) },
    arrival: (a) => ({ x: a.at[0] / M, y: (a.at.length === 3 ? a.at[1] : core.roof_at(a.at[0], a.at[a.at.length - 1])) / M + 1.65, z: a.at[a.at.length - 1] / M, yaw: a.yaw, pitch: a.pitch }),
    // (A world with a sky of its own has the hour and the rain from that, shared-sky.ts.)
    look: (l) => { if (l?.sky === undefined) { setHour(l?.hour !== undefined ? l.hour : ownLook.hour); march.rain = l?.rain ?? ownLook.rain } realmLook.grade = l?.grade ?? null; realmLook.tint = l?.tint ?? [1, 1, 1] },
    made: () => ({ shown: far.live && world.levels.every((l) => l.whole.high.every((h, a) => h - l.whole.low[a] >= l.grid[a] / 2)), near: far.live && world.levels.slice(0, 3).every((l) => l.whole.high.every((h, a) => h - l.whole.low[a] === l.grid[a])) && world.stats.stale === 0, whole: far.live && world.stats.wanted === 0 && world.stats.stale === 0, sectors: world.stats.made, edits: world.done().length }),
  }) : null
  if (far) far.onecho = (echo, live) => {
    if (echo.blast || echo.edit) asked.push(echo.by === far.me)
    made.heard(echo, live)
    if (echo.blast) struck(echo.blast, echo.radius ?? force, live)
    else if (echo.edit && echo.box) { getTelemetry()?.noteUnreplayableEdit('echo'); put(); change({ words: Int32Array.from(echo.edit), box: echo.box }) }
  }

  /** Sets alight what can burn round what is straight ahead. Returns where, or null for sky. */
  const ignite = async (radius = 4) => {
    if (getResetInProgress() || blockIfShielded()) return null
    const age = getMoverAge(), v = view(), hit = await march.pick(v)
    if (!hit || getResetInProgress() || getMoverAge() !== age) return null
    const at = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit.t + 1))) as [number, number, number]
    getTelemetry()?.edit({ op: 'ignite', at, radius })
    // The answer says how many cells burn, which is what keeps the mover asked from then on.
    mover.postMessage({ ignite: at, radius, tick: 0 } satisfies Ask)
    return { at, ...hit }
  }

  return {
    gaze,
    makesHere,
    makingSeam,
    wishes,
    wish,
    gathering,
    ghost,
    began,
    realm,
    beginRealm,
    get enterRealm() { return enterRealm },
    set enterRealm(fn: (id: string) => void) { enterRealm = fn },
    connecting,
    ignite,
  }
}

export interface PortalFlightDeps {
  readonly gpu: Gpu
  readonly device: GPUDevice
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly far: Link | null
  readonly realm: Realms | null
  readonly world: World
  readonly march: Marcher
  readonly pose: Pose
  readonly began: Pose
  readonly eyeFine: (at: readonly [number, number, number]) => readonly [number, number, number]
  readonly people: typeof peopleFn
  readonly loadCharacters?: () => Promise<{ readonly createCharacterRenderer: (device: GPUDevice, march: Marcher) => CharacterRenderer }>
  readonly getCharPbrLod?: () => 'low' | 'med' | 'high'
  readonly onPortalCharRenderer?: (renderer: CharacterRenderer) => void
  readonly townsfolk: typeof townsfolkFn
  readonly core: Pick<Core, 'feet_at' | 'roof_at' | 'paving_at' | 'world_kind'>
  readonly folkClock: { readonly now: () => number }
  readonly ownLook: { readonly hour: number | null; readonly rain: number }
  readonly sunOf: (h: number | null) => { sun: [number, number, number]; rawSun: [number, number, number]; day: number; low: number }
  readonly directOf: (y: number) => number
  readonly moonFor: (day: number, rawSunY: number, moon?: Moon) => Moon
  readonly setPaused: (on: boolean) => void
  readonly me: Pick<Me, 'feet' | 'view'>
  readonly over: Hud
  readonly controls: Input
  readonly beginRealm: () => void
  readonly getEnterRealm: () => (id: string) => void
  readonly setEnterRealm: (fn: (id: string) => void) => void
  readonly joined: Door | null
  readonly getFlags: () => number
  readonly setPortalToggle: (fn: (() => void) | null) => void
  readonly setPortalDraw: (fn: PortalDrawFn | null) => void
  readonly setPortalLights: (fn: PortalLightsFn | null) => void
  readonly flying: boolean
  readonly report: Report
  readonly post: (stage: string) => Promise<boolean>
  readonly street: { x: number; y: number; z: number }
  readonly view: () => View
  readonly getFrameMs: () => number
  readonly getGpuMs: () => number
  readonly getScale: () => number
  readonly watchers: Set<(gap: number) => void>
  readonly setSaying: (text: string) => void
  readonly blast: (radius?: number, spark?: boolean) => Promise<{ t: number; material: number } | null>
  readonly getWaiting: () => number
  readonly loose: () => number
  readonly getLyingCount: () => number
  readonly getPuttingCount: () => number
  readonly fell: { readonly pieces: number; readonly cells: number; readonly ms: number; readonly worstMs: number; readonly most: number }
  readonly compat: CompatHarness
}

export interface PortalFlightResult {
  readonly gate: PortalGate | null
  readonly wheel: Wheel | null
  readonly portalToggle: (() => void) | null
  readonly portalDraw: PortalDrawFn | null
  readonly portalLights: PortalLightsFn | null
}

/** Creates the experimental portal window, binds `KeyP` / `Shift+Tab` realm wheel, and runs measurement flight if requested. */
export async function bootPortalAndFlight(deps: PortalFlightDeps): Promise<PortalFlightResult> {
  const {
    gpu, device, query, canvas, far, realm, world, march, pose, began, eyeFine,
    people, loadCharacters, getCharPbrLod, onPortalCharRenderer, townsfolk, core, folkClock, ownLook, sunOf, directOf, moonFor, setPaused,
    me, over, controls, beginRealm, getEnterRealm, setEnterRealm, joined, getFlags,
    setPortalToggle, setPortalDraw, setPortalLights, flying, report, post, street,
    view, getFrameMs, getGpuMs, getScale, watchers, setSaying, blast, getWaiting,
    loose, getLyingCount, getPuttingCount, fell,
  } = deps

  // The portal (#264, portal.ts), an experiment: a second world like this one, marched into a window.
  // Made last, and the page goes on without it if it cannot be: nothing else waits on it.
  const gate = far && realm ? await import('../../../../../engine/page/portal.ts').then(({ portal }) => portal({
    gpu, far, realms: realm, world, march, pose, began,
    make: () => {
      const w = new World(device, { ...world.options, furnitureAsCells: true, workers: bounded(query.get('portalworkers'), world.options.workers, 1, 8, true) })
      if (FINE !== 1) { const up = w.update.bind(w); w.update = (e) => up(eyeFine(e)) }
      return w
    },
    // The other world's own marcher: made again, as this one's is, when that world comes to hold finer cells (#372).
    marcher: async (w) => { const m = await marcher(device, gpu.sceneFormat, w, true); w.onFine = () => void m.reshade((wgsl) => wgsl); return m },
    people: async (m) => {
      const f = await people(device, gpu.sceneFormat, m)
      if (loadCharacters) {
        const { createCharacterRenderer } = await loadCharacters()
        const r = createCharacterRenderer(device, m)
        const initialLod = getCharPbrLod?.()
        if (initialLod) r.setPbrLod(initialLod)
        onPortalCharRenderer?.(r)
        r.setResidentRoster(FALLBACK_RESIDENT_ROSTER)
        for (const slug of FALLBACK_RESIDENT_ROSTER) void r.load(slug).catch(() => {})
        f.characters = r
      }
      return f
    },
    residents: (look, taken) => query.get('people') === '0' ? () => [] : townsfolk(core, () => look()?.hour ?? 11, () => look()?.rain ?? 0, () => folkClock.now(), [], taken),
    light: (m, l) => { const s = sunOf(l?.hour !== undefined ? l.hour : ownLook.hour); m.light(s.sun, s.day, s.low, directOf(s.rawSun[1])); m.moon = moonFor(s.day, s.rawSun[1]) },
    pause: (on) => { setPaused(on) },
    feet: () => me.feet,
    riding: (to) => { if (to) me.view = to; return me.view },
    kind: (x, y, z) => core.world_kind(x, y, z),
    ground: (x, z) => core.roof_at(x, z),
    notice: (text) => over.notice(text, 5000),
  })).catch((e: unknown) => { console.warn(`no portal: ${e instanceof Error ? e.message : String(e)}`); return null }) : null
  let portalToggle: (() => void) | null = null
  let ring: Wheel | null = null
  // P opens a window to the selected realm (from a realm: to home) and closes it; on a phone, a button.
  if (gate) {
    const { wheel } = await import('../../../../../engine/page/wheel.ts')
    portalToggle = () => { void gate.toggle() }
    setPortalToggle(portalToggle)
    const onPortalKey = () => { void gate.toggle(); return true }
    let boundPortalCode = actions.codeOf('portal')
    let unbindPortal: (() => void) | void = controls.always(boundPortalCode, onPortalKey)
    const buttons = over.panel('realms')
    buttons.style.cssText = 'position:absolute;right:16px;top:64px;display:flex;flex-direction:column;gap:10px;pointer-events:auto'
    const button = document.createElement('button')
    button.type = 'button'; button.textContent = 'Portal'; button.title = `Open or close a portal (${actions.glyph('portal', 'keyboard')})`
    button.style.cssText = 'font:600 14px system-ui;padding:10px 14px;border-radius:999px;border:0;background:rgba(20,22,28,.72);color:#fff'
    button.onclick = () => void gate.toggle()
    // Shift+Tab shows the wheel of realms: picking one selects it and opens a window to it; its last entry makes a new realm from words.
    const currentRing = wheel({
      hud: over, input: controls, realms: realm!, canvas,
      lead: (id) => void gate.lead(id),
      create: beginRealm,
    })
    ring = currentRing
    // Stepping in leaves the person free to walk: the line they typed the realm on is put away.
    setEnterRealm((id) => { over.line.hide(); realm!.selected = id; void gate.lead(id) })
    // (Shift+Tab: Tab alone is the tool wheel's, play-hud.ts.)
    const onRealmWheelKey = (e: KeyboardEvent) => { if (!e.shiftKey) return false; e.preventDefault(); void currentRing.toggle(); return true }
    let boundWheelCode = actions.codeOf('toolWheel')
    let unbindWheel: (() => void) | void = controls.always(boundWheelCode, onRealmWheelKey)
    const realmsButton = button.cloneNode() as HTMLButtonElement
    realmsButton.textContent = 'Realms'; realmsButton.title = `Pick or make a realm (Shift+${actions.glyph('toolWheel', 'keyboard')})`
    realmsButton.onclick = () => void currentRing.toggle()
    actions.onChange(() => {
      button.title = `Open or close a portal (${actions.glyph('portal', 'keyboard')})`
      const nextPortal = actions.codeOf('portal')
      if (nextPortal !== boundPortalCode) {
        unbindPortal?.()
        boundPortalCode = nextPortal
        unbindPortal = controls.always(boundPortalCode, onPortalKey)
      }
      realmsButton.title = `Pick or make a realm (Shift+${actions.glyph('toolWheel', 'keyboard')})`
      const nextWheel = actions.codeOf('toolWheel')
      if (nextWheel !== boundWheelCode) {
        unbindWheel?.()
        boundWheelCode = nextWheel
        unbindWheel = controls.always(boundWheelCode, onRealmWheelKey)
      }
    })
    // Shown on a desktop too, small in the corner: they say that there are keys for these. Not in a lobby (#526): a
    // door keeps realms for its admins (door.ts `ROUTES`), who have the keys, and a visitor is shown nothing they
    // would only be refused; on a phone the two lay over the Charge key there.
    if (!joined) buttons.append(button, realmsButton)
    deps.compat.attach({ wheel: currentRing, enterRealm: (id: string) => getEnterRealm()(id) })
  }
  const portalDraw: PortalDrawFn | null = gate ? (encoder, to, v, time, timing, velocity) => { gate.walk(); return gate.draw(encoder, to, v, getFlags(), time, timing, velocity) } : null
  const portalLights: PortalLightsFn | null = gate ? (sink) => gate.emitLights(sink) : null
  setPortalDraw(portalDraw)
  setPortalLights(portalLights)
  deps.compat.attach({ portal: gate })

  if (flying) {
    // The flight is long and nobody touches the screen: ask that it stay on.
    try { await (navigator as Navigator & { wakeLock?: { request(kind: 'screen'): Promise<unknown> } }).wakeLock?.request('screen') } catch { report.notes.push('no wake lock') }
    if (!('wakeLock' in navigator)) report.notes.push('no wake lock here')
    report.base = await cadence()
    report.env.canvas = [canvas.width, canvas.height]
    await post('start')
    const { flight } = await import('../../../../../engine/page/flight.ts')
    await flight({
      gpu: { ...gpu, format: gpu.sceneFormat }, world, march, pose, view, street, report, post,
      canvas: () => [canvas.width, canvas.height],
      pause: (on) => { setPaused(on) },
      now: () => ({ frameMs: getFrameMs(), gpuMs: getGpuMs(), scale: getScale() }),
      watch: (each) => { watchers.add(each); return () => watchers.delete(each) },
      say: (text) => { setSaying(text) },
      // The flight measures breaking by itself, as it did before there was fire.
      blast: (radius) => blast(radius, false),
      falling: () => ({ settling: getWaiting() > 0, dropping: loose() + getLyingCount() + getPuttingCount(), pieces: fell.pieces, cells: fell.cells, ms: fell.ms, stepMs: fell.worstMs, most: fell.most }),
      breaks: query.get('breaks') !== '0',
      seconds: Number(query.get('seconds') ?? 40),
    })
    setSaying('Measured and sent. Fly where you like')
  }

  return { gate, wheel: ring, portalToggle, portalDraw, portalLights }
}
