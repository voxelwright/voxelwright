// Everyone else in a shared world (#218): each person at a page and each agent in a seat is the
// one figure (people.ts), where the world says they are, facing as they face, with their name over
// their head and what they say under it for a few seconds. A resident of the town that a rule took
// as its actor is that same figure still (`was`): the same clothes, the same step, where it stood. This page says where its own eyes are
// ten times a second, under the name it was given (`?name=`, else the one it used last, else a
// guest's), and what is typed on the ask bar (hud.ts) is said. Names and words are text that whoever is
// there typed: they are drawn as letters and listed, and nothing here acts on them.
import type { CarDoorsTold } from './car-told.ts'
import type { Hud } from './hud.ts'
import { WORLD } from './bay.ts'
import { LOCAL } from './local.ts'
import { isSkin, mySkin, onSkin } from './player-look.ts'
import { SF_PLAYER_SKIN } from './sf-resident-roster.ts'
import { type Help, helpTold, type Link, type Someone } from './link.ts'
import { actTold, type Act } from './act.ts'
import { figureActs, IS, type Deed, type FigureActs } from './figure-told.ts'
import type { Doing, People, Person, PersonCarEntryAnim } from './people.ts'
import { runningAt, strideAt } from './people.ts'
import { personTrack, type PersonTrack } from './person-track.ts'
import { moveOf, NAMED, type Move } from './moves.ts'
import { save } from './save.ts'
import { colourOf, seedOf } from '../rules/player-colour.mjs'
export { colourOf, seedOf }
import { towardGhost } from './ghost-look.ts'

interface Other { /** Drawn at a car's door (car-told.ts), and not where the world has them. */ door?: boolean; /** How far the head is turned to whoever spoke last (radians to the right), brought round gently. */ glance: number; who: Someone; /** Where they are drawn, from the places told (person-track.ts). */ track: PersonTrack; /** What they do, as it is played (figure-told.ts). */ acts: FigureActs; /** What people.ts is given of them: one object for as long as they are here, filled in anew each frame. */ person: Person; /** The body they say they wear, once it is known for one there is: the player's default until then. */ skin: string; now: Doing; then: Doing; struck: NonNullable<Person['struck']>; stride: number; walking: number; down: number; flinch: number; heard: number; says: string; until: number; pace: number; /** The move it is in: which setting, the move, when it began (seconds on the world's clock), its aim; and the one before, while this takes over. */ doing: { n: number; move: Move; since: number; aim?: [number, number, number] } | null; before: { move: Move; since: number; aim?: [number, number, number] } | null }

/** Whoever is at a car's door is drawn as of about this long ago: how long what is told of it is on its way (ms). */
const AT_DOORS = 100
/** Someone else as whoever aims at them needs to know (#2447): where they are drawn now and by which number, how far in the past that is (ms), and whether a player's shot is nothing to them. */
export interface Aimed { readonly by: string; readonly seed: number; /** Their figure, for a ray to meet. */ readonly person: Person; readonly at: readonly [number, number, number]; readonly riding?: string; /** The world's time they are drawn as of, ms. */ readonly seen: number; readonly passive: boolean; /** Knocked out. */ readonly out: boolean }
/** Someone else who lies knocked out and can be helped up (rules/help.mjs): where their middle is drawn, which way they lie, and who is at it. */
export interface Fallen { readonly by: string; readonly name: string; readonly at: readonly [number, number, number]; readonly yaw: number; readonly help: Help }
/** Someone else in this world as they are shown now: what the map, the list of who is here and a check read of them. */
export interface Here {
  /** What the world knows them by (link.ts `Someone.by`), and the name over their head: text someone typed. */
  readonly by: string; readonly name: string
  /** Their feet as drawn (cells; the same array while they are here, filled in anew each frame) and how they face. */
  readonly at: readonly [number, number, number]; readonly yaw: number
  /** The living thing that carries them, by its record's id. */
  readonly riding?: string
  /** Whether they are at the wheel of it, not in another seat. */
  readonly drives: boolean
  /** Passive (rules/passive.mjs): players cannot hurt them, nor they players. And how much of a ghost they are drawn as, 0 to 1. */
  readonly passive: boolean; readonly ghost: number
  /** Passive still, and about to be no more. */
  readonly ends: boolean
  /** Whether someone plays them (a page), not a seat an agent holds nor a rule's actor. */
  readonly player: boolean
  /** The body they say they wear (player-look.ts), and the one drawn now: another while its file is on its way, null where nobody has drawn them by one. */
  readonly skin: string; readonly wears: string | null
  /** What is in their hand as they are drawn (null for nothing), whether it is raised and how far up it points (radians), and what has been played of them so far. */
  readonly holds: string | null; readonly aims: boolean; readonly pitch: number
  readonly played: { readonly shot: number; readonly swing: number; readonly reload: number }
  /** What their body is drawn doing. `down` lies on the ground. */
  readonly doing: { readonly crouch: boolean; readonly aloft: boolean; readonly falling: boolean; readonly canopy: boolean; readonly down: boolean; readonly rising: boolean; readonly vault: boolean; readonly phone: boolean }
  /** On their way through a car's door as they are drawn (car-told.ts): how far they are with it, the seat and the side; null otherwise. */
  readonly door: Pick<PersonCarEntryAnim, 'phase' | 'seat' | 'side'> | null
  /** The number their figure goes by, for its joints (character-renderer.ts `drawnJoints`). */
  readonly seed: number
  /** Their own colour (`#rrggbb`), for a mark on the map, their name and their place in a list: the same on every page. */
  readonly colour: string
}
/** Someone who is passive, or on the way there or back: what everyone who draws them, or shoots, has to know of it in every frame. */
export interface Ghostly { readonly by: string; /** The thing they drive, by its record's id. */ readonly drives: string | undefined; readonly passive: boolean; readonly ghost: number }
/** Whether this realm draws players by bodies of their own (player-look.ts): the city does, the game's own page and a view of its world alike. */
const BODIES = !!(LOCAL?.playerAvatar || WORLD?.release)

/** Whether the world says someone is passive: 1 is on, 2 is about to end, and nothing else is anything. */
const passiveOf = (who: Someone): boolean => who.passive === 1 || who.passive === 2

/** Asked to think, someone shows dots that come and go. */
const DOTS = ['.', '..', '...']

/** No move at all: what a body comes to rest in. */
const REST: Move = { keys: [{ t: 0 }], hold: true }

export function presence(far: Link, folk: People, hud: Hud, eye: () => { at: [number, number, number]; yaw: number; frame?: readonly [number, number, number, number]; emote?: { readonly n: number; readonly name: string; readonly over?: number }; act?: Act }, taken: Set<number>): { /** A shot, a swing or a reload of someone else, at the moment they are drawn doing it, and the number their figure goes by: for its flash, its round and its sound. */ ondeed: ((deed: Deed, seed: number) => void) | null; /** Draws whoever is on their way into a car or out of one (car-told.ts). */ cars: CarDoorsTold | null; readonly count: number; readonly name: string; say(text: string): void; standing(): readonly (readonly [number, number, number])[]; where(by: string): readonly [number, number, number] | null; ghosts(out: Ghostly[]): void; driven(ref: string): boolean; everyone(): readonly Here[]; /** Every player among them, for a shot at one (rules/hits.mjs). This page's own list: read it, do not keep it. */ aimed(): readonly Aimed[]; /** Whoever of them lies there and can be helped up (rules/help.mjs). This page's own list too. */ fallen(): readonly Fallen[]; named(by: string): string } {
  const asked = new URLSearchParams(location.search).get('name')
  let kept = ''
  try { kept = save.prefs.getItem('village.name') ?? '' } catch { /* a page that may keep nothing */ }
  const name = (asked || kept || `guest ${far.me.slice(0, 3)}`).slice(0, 24)
  try { if (asked) save.prefs.setItem('village.name', name) } catch { /* the same */ }
  const others = new Map<string, Other>()
  let spoke: { by: string; at: readonly [number, number, number]; until: number } | null = null
  far.onhere = (who) => {
    // A resident a rule took is this body now: the town's rule leaves them out until the body goes.
    if (who.gone) { const was = others.get(who.by)?.who.was; if (was !== undefined) taken.delete(was); others.delete(who.by); self.cars?.gone(who.by); return }
    if (typeof who.was === 'number') taken.add(who.was)
    const o = others.get(who.by)
    const track = o?.track ?? personTrack(), seed = who.was ?? seedOf(who.name || who.by)
    track.hear(who, far.clock() * 1000)
    const acts = o?.acts ?? figureActs()
    // (Checked again here: the server is whoever keeps this lobby.)
    const clock = far.clock() * 1000
    acts.hear(actTold(who.act) ?? undefined, Math.abs((who.t ?? NaN) - clock) < 86_400_000 ? who.t! : clock)
    if (o && isSkin(who.skin)) o.skin = who.skin
    if (o) { o.who = who; o.person.seed = seed; o.heard = performance.now() }
    else others.set(who.by, { glance: 0, who, track, acts, person: { at: track.at, yaw: 0, seed }, skin: isSkin(who.skin) ? who.skin : SF_PLAYER_SKIN, now: { move: REST, t: 0 }, then: { move: REST, t: 0 }, struck: { t: 0, way: [0, 0, 0] }, stride: who.stride ?? 0, walking: 0, down: 0, flinch: 0, heard: performance.now(), says: '', until: 0, pace: 0, doing: null, before: null })
  }
  /** A body's move as it was last told: a new setting takes over from the one before; told of none, it comes to rest from whatever it was in. */
  const moved_ = (o: Other) => {
    const m = o.who.move
    if (!m) { if (o.doing && o.doing.move !== REST) { o.before = o.doing; o.doing = { n: -1, move: REST, since: far.clock() } } return }
    if (o.doing?.n === m.n) { o.doing.aim = m.aim; return }
    // Keys come with the first telling of a move that has no name and once a second after: until they do, it waits.
    // (A clip's name is known once the donor pack has loaded: until then it waits too.)
    const move = m.name ? moveOf(m.name) : m.keys
    if (!move) return
    o.before = o.doing
    o.doing = { n: m.n, move, since: m.since / 1000, aim: m.aim }
  }
  // Which body this page's person wears is said when it changes and once a second: the world keeps it, and one telling may be lost.
  let skinAt = -Infinity
  /** Whom this page's person helps up: the panel names them, and their own name would lie over the two of them. */
  let helped: string | undefined
  onSkin(() => { skinAt = -Infinity })
  setInterval(() => {
    const e = eye(), now = performance.now(), say = BODIES && now - skinAt >= 1000
    helped = e.act?.h
    if (say) skinAt = now
    far.here(e.at, e.yaw, name, e.frame, e.emote, say ? mySkin() : undefined, e.act)
  }, 100)

  // What was said lately is listed in a corner, and the ask bar is the line to say something on (hud.ts).
  hud.line.placeholder = `Say something as ${name}`
  far.onsaid = (v) => {
    // A voice carries thirty metres (world.mjs EARSHOT): further off it is not heard here, whoever said it.
    const e = eye().at
    if (Math.hypot(v.at[0] - e[0], v.at[1] - e[1], v.at[2] - e[2]) > 300 + 20) return
    const o = others.get(v.by)
    if (o) { o.says = v.text; o.until = performance.now() + Math.max(5000, v.text.length * 90) }
    // Whoever is near looks at whoever spoke, for a few seconds.
    spoke = { by: v.by, at: v.at, until: performance.now() + Math.max(3500, v.text.length * 70) }
    hud.heard(`${v.name}: ${v.text}`)
  }
  const say = (text: string) => { if (text.trim()) far.say(name, text.trim().slice(0, 200)) }
  hud.line.onsubmit = say

  const shown: Person[] = []
  let last = performance.now(), drawn = last
  const plays = (by: string, o: Other) => !by.includes('/') && !o.who.seat && o.who.was === undefined
  /** While nobody is drawn (the full map is over the picture), they go on moving for whoever reads `everyone`: by the places told alone, as what carries them is not moved on either. */
  const goOn = () => {
    const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000)
    if (now - drawn < 150 || now - last < 4) return
    last = now
    for (const [by, o] of others) if (now - o.heard > 5000) { if (o.who.was !== undefined) taken.delete(o.who.was); others.delete(by); self.cars?.gone(by) } else o.track.draw(far.clock() * 1000, dt)
  }
  folk.from.push((_view, seconds) => {
    const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000), clock = far.clock()
    last = drawn = now
    shown.length = 0
    self.cars?.step(dt)
    for (const [by, o] of others) {
      // A page says where it is ten times a second and a seat at least once: unheard of for five, they have gone.
      if (now - o.heard > 5000) { if (o.who.was !== undefined) taken.delete(o.who.was); others.delete(by); self.cars?.gone(by); continue }
      // Where they were a little ago on the world's clock, between two of the places told, however unevenly those came.
      const { track, person } = o
      track.draw(clock * 1000, dt, o.who.riding === undefined ? undefined : far.carrier?.(o.who.riding))
      // How it walks goes by how fast they went from place to place, not by how the drawing gets there; how far it has stepped, by the ground it was drawn over.
      const pace = track.speed
      o.pace += (pace - o.pace) * Math.min(1, dt * 6)
      // A runner's stride is longer than a walker's: the feet stay where they are put at any pace.
      if (!track.riding) o.stride += track.moved / strideAt(o.pace)
      // It walks when it is moving along the ground at about a walk, whoever moves it. A body the world moves may run (a rule's actor, to 40 m/s) and is not walking while it is in the air, nor is anyone carried; a page faster than a walk is flying.
      o.walking += ((pace > 3 && pace < (o.who.seat ? 420 : 60) && !track.aloft && !track.riding ? 1 : 0) - o.walking) * Math.min(1, dt * 8)
      o.acts.step(clock * 1000 - track.behind, dt)
      const lies = o.who.down || o.acts.is(IS.down)
      o.down += ((lies ? 1 : 0) - o.down) * Math.min(1, dt * (lies ? 7 : 2.2))
      o.flinch += ((o.who.flinch ? 1 : 0) - o.flinch) * Math.min(1, dt * (o.who.flinch ? 14 : 3))
      moved_(o)
      // The head turns to whoever spoke last within eight metres, as far as a head turns; the speaker's own stays.
      let look = 0
      if (spoke && now < spoke.until && spoke.by !== by && !o.who.down) {
        const dx = spoke.at[0] - track.at[0], dz = spoke.at[2] - track.at[2]
        if (Math.hypot(dx, dz) < 80) { look = Math.atan2(dx, -dz) - track.yaw; look -= Math.round(look / (Math.PI * 2)) * Math.PI * 2; look = Math.abs(look) > 2.2 ? 0 : Math.max(-1.1, Math.min(1.1, look)) }
      }
      o.glance += (look - o.glance) * Math.min(1, dt * 6)
      let doing: Doing | undefined, was: Doing | undefined, struck: Person['struck']
      if (o.doing) {
        doing = o.now; doing.move = o.doing.move; doing.t = clock - o.doing.since; doing.aim = o.doing.aim
        if (o.before) { was = o.then; was.move = o.before.move; was.t = clock - o.before.since; was.aim = o.before.aim }
      }
      if (o.who.struck) { struck = o.struck; struck.t = clock - o.who.struck.t / 1000; struck.way = o.who.struck.way; struck.force = o.who.struck.force }
      person.yaw = track.yaw; person.frame = track.frame
      person.sfResident = Boolean(WORLD?.release && o.who.was !== undefined)
      person.avatar = BODIES && o.who.was === undefined ? o.skin : undefined
      person.stride = o.stride; person.walking = o.walking; person.running = runningAt(o.pace); person.pace = o.pace
      person.down = o.down; person.flinch = o.flinch; person.glance = o.glance; person.struck = struck
      person.time = seconds; person.name = by === helped ? undefined : o.who.name; person.colour = plays(by, o) ? colourOf(by) : undefined; person.look = o.who.look
      // Asked to think (#264), it shows that it has heard and is about to speak: dots that come and go, until its words do.
      person.says = o.who.thinking ? DOTS[Math.floor(now / 350) % 3] : now < o.until ? o.says : ''
      person.move = doing; person.moveName = o.who.move?.name; person.was = was
      person.inCar = doing?.move === NAMED.drive
      person.passenger = person.inCar && o.who.sits !== undefined
      // (Someone passive already when they came is a ghost from the first.)
      person.ghost = person.ghost === undefined ? (passiveOf(o.who) ? 1 : 0) : towardGhost(person.ghost, passiveOf(o.who), dt)
      if (o.who.was === undefined && !o.who.seat) o.acts.wear(person, dt, track.riding || !!person.look?.carry || (!!doing && doing.move !== REST), (deed) => self.ondeed?.(deed, person.seed))
      o.door = !!self.cars && o.who.was === undefined && !o.who.seat && self.cars.wear(by, person, actTold(o.who.act) ?? undefined, track.at, o.who.riding, dt)
      shown.push(person)
    }
    return shown
  })
  const stood: [number, number, number][] = []
  const here: Here[] = []
  /** Where a shot meets them: where the world has them; at a car's door, where they are drawn there. In the car already, by the car. */
  const aimedAt = (o: Other): Pick<Aimed, 'at' | 'riding' | 'seen'> => (!o.door ? { at: o.track.at, riding: o.who.riding, seen: o.track.seen }
    // (What they do there is drawn as it is told, and not a while behind it as where people walk is.)
    : { at: o.person.at, riding: !o.person.carEntry || o.person.carEntry.phase === 'open' || o.person.carEntry.phase === 'pull' ? undefined : o.who.riding ?? actTold(o.who.act)?.c?.[0], seen: Math.max(o.track.seen, far.clock() * 1000 - AT_DOORS) })
  const targets: Aimed[] = [], lying: Fallen[] = []
  const fallen = () => {
    lying.length = 0
    for (const [by, o] of others) if (o.who.help && plays(by, o)) { const help = helpTold(o.who.help); if (help) lying.push({ by, name: o.who.name, at: o.track.at, yaw: o.track.yaw, help }) }
    return lying
  }
  const aimed = () => {
    targets.length = 0
    for (const [by, o] of others) if (plays(by, o)) targets.push({ by, seed: o.person.seed, person: o.person, ...aimedAt(o), passive: passiveOf(o.who), out: o.acts.is(IS.out) })
    return targets
  }
  const self = { aimed, fallen, named: (by: string) => others.get(by)?.who.name ?? '', ondeed: null as ((deed: Deed, seed: number) => void) | null, cars: null as CarDoorsTold | null, get count() { return others.size }, name, say, /** Where everyone else stands now, as they are shown: the town's residents go round them. */ standing: () => { stood.length = 0; for (const o of others.values()) stood.push(o.track.at); return stood }, /** Where someone is shown now (their feet), by the name the world knows them by: for what is heard on them (#247). */ where: (by: string) => others.get(by)?.track.at ?? null, /** Those who are passive or drawn as a ghost: nobody, most of the time, and then it costs nothing. The list is the caller's. */ ghosts: (out: Ghostly[]) => { out.length = 0; for (const [by, o] of others) { const passive = passiveOf(o.who), ghost = o.person.ghost ?? 0; if (passive || ghost > 0) out.push({ by, drives: o.who.sits === undefined ? o.who.riding : undefined, passive, ghost }) } }, /** Whether someone else is at the wheel of a thing, by its record's id. */ driven: (ref: string) => { for (const o of others.values()) if (o.who.riding === ref && o.who.sits === undefined) return true; return false }, /** Everyone else here as they are shown now. The list is this page's own: read it, do not keep it. */ everyone: () => { goOn(); here.length = 0; for (const [by, o] of others) here.push({ by, name: o.who.name, at: o.track.at, yaw: o.track.yaw, riding: o.who.riding, drives: o.who.riding !== undefined && o.who.sits === undefined, passive: passiveOf(o.who), ends: o.who.passive === 2, ghost: o.person.ghost ?? 0, skin: o.skin, wears: folk.characters?.avatarFor(o.person) ?? null, holds: o.acts.tool, aims: o.acts.raised, pitch: o.acts.pitch, played: o.acts.played, doing: { crouch: !!o.person.crouching, aloft: !!o.person.aloft, falling: o.acts.is(IS.falling), canopy: (o.person.canopy ?? 0) > 0, down: o.down > 0.5, rising: !!o.person.gettingUp, vault: !!o.person.vaulting, phone: (o.person.reading ?? 0) > 0 }, door: o.person.carEntry ?? null, seed: o.person.seed, player: plays(by, o), colour: colourOf(by) }); return here } }
  return self
}
