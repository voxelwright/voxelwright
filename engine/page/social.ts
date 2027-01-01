// Client-side RDR2/GTA 6 social interaction & living-city status HUD (#164).
//
// Obeys .agents/skills/game-hud/SKILL.md:
//   - Zero clutter at rest: completely hidden (`hidden`, `display: none`, `pointer-events: none`)
//     when no NPC/resident is within 6 m (60 cells) in the forward 70° view cone, or while driving,
//     typing, in the first view, viewing the map, or opening a menu/wheel.
//   - Living-city Heat / Witness pill auto-hides completely when `heat === 0` and no witness is reporting.
//   - Never overlaps the character's box (`avoidBoxes`) or phone safe areas.
//   - Instant 0 ms local barks for solo/offline SF pedestrians + authoritative `POST /world/social`
//     and lightweight `GET /world/city` polling on shared worlds.
import { actions, formatKeyCode } from './actions.ts'
import type { Hud } from './hud.ts'
import type { Input } from './input.ts'
import { HUD_SCALE_EVENT, hudZoom } from './hud-shell.ts'
import type { Person } from './people.ts'

/** Maximum interaction distance in world cells (10 cm per cell => 60 cells = 6.0 m). */
export const SOCIAL_RANGE_CELLS = 60
/** How long after a greeting has left the screen its key is still meant for it (ms): a press lands 200 to 500 ms after what was seen, and under this key is a car by valet (#3216). */
export const LATE_GREETING_MS = 500
/** How far off they may be by then (cells): out of reach at 6 m, and as far again as the two walk or run apart in that time. */
const LATE_RANGE_CELLS = 90
/**
 * Somebody right beside the runner is outside the view cone, which is measured from the body, and still near the middle
 * of the picture, which the eye behind and to the right of the body takes (#2061). `closeInPicture` finds them when the
 * cone has nobody. `in` is asked of somebody new and `out` of whoever has the prompt, so that it does not come and go at an edge.
 */
export const SOCIAL_CLOSE = {
  /** How far from the body (cells), and how far off to the side of the picture's middle (the tangent: 12° and 15°). */
  range: { in: 15, out: 18 }, side: { in: 0.213, out: 0.268 },
  /** How far round from the way the body looks (the cosine: 85° and 90°). Further round they are behind the body. */
  round: { in: 0.0872, out: 0 },
  /** Nobody else may be so near (cells): with two it could be either. */
  alone: { in: 22, out: 20 },
  /** How much higher or lower they may stand (cells), and how far up or down the picture they may be (of half its height). */
  rise: { in: 10, out: 12 }, high: { in: 0.9, out: 1 },
  /** How high up them is looked for (cells). */
  chest: 11,
} as const
/** Full forward view cone angle in degrees (±35° from forward). */
export const SOCIAL_CONE_DEG = 70
/** Maximum vertical height difference in cells (3.5 m) so roof/below-floor NPCs are excluded. */
export const SOCIAL_MAX_DY_CELLS = 35
/** Lightweight polling interval for `GET /world/city` on shared worlds (ms). */
export const SOCIAL_POLL_MS = 2500
/** Conflict-free contextual keys (all declared in `engine/page/keys.ts` OWN/YIELDED, never FREE). */
export const SOCIAL_KEYS = {
  greet: 'KeyG',
  antagonize: 'KeyH',
  defuse: 'KeyF',
} as const

const COS_HALF_CONE = Math.cos(((SOCIAL_CONE_DEG * 0.5) * Math.PI) / 180)
const ESCALATION_WINDOW_SEC = 30
const NEIGHBORHOOD_TONES = ['aloof', 'friendly', 'hurried', 'cynical', 'defensive'] as const

export type NeighborhoodTone = (typeof NEIGHBORHOOD_TONES)[number]
export type SocialAction = 'greet' | 'antagonize' | 'defuse' | 'intimidate' | 'apologize' | 'bribe'

export interface SocialCandidate {
  /** Shared-world actorId (`<rule>/<id>`) or local pedestrian id (`local:<seed>`). */
  id: string
  /** Display name shown on the contextual prompt pill. */
  name: string
  /** Feet position in world cells (10 cm). */
  at: readonly [number, number, number]
  /** True when backed by a live shared-world actor (`POST /world/social`). */
  remote: boolean
  /** Pedestrian/resident seed for deterministic barks & 3D overhead speech pills. */
  seed?: number
  /** Optional district/neighborhood name for tone modulation. */
  district?: string
}

export interface SocialObserver {
  /** Player feet (or eye) position in world cells (10 cm). */
  at: readonly [number, number, number]
  /** Horizontal forward vector or 3D camera forward vector. */
  forward?: readonly [number, number, number]
  /** Yaw in radians (0 = north / -z, +π/2 = east / +x); used when `forward` is omitted or vertical. */
  yaw?: number
}

/** The eye that takes the picture, as `View` (march.ts) has it. */
export interface SocialEye {
  readonly eye: readonly [number, number, number]
  readonly forward: readonly [number, number, number]
  readonly right: readonly [number, number, number]
  readonly up: readonly [number, number, number]
  /** tan(half the vertical angle). */
  readonly tanHalf: number
}

/** What the page knows of somebody close beside the runner, for `closeInPicture` and after it. */
export interface SocialClose {
  /** The eye of the picture on the screen. */
  eye(): SocialEye
  /** Whom the last picture drew near the eye, and where: somebody of a shared world by `who`, one of the page's street by seed. */
  drawn(): readonly { readonly seed: number; readonly who?: string; readonly at: readonly [number, number, number] }[]
  /** Whether somebody of a shared world is on their feet as last told, before the fall is drawn. */
  standing(who: SocialCandidate): boolean
  /** Whether nothing solid stands between the eye and them. Asked of one person a frame at the most. */
  clear(eye: readonly [number, number, number], feet: readonly [number, number, number]): boolean
}

export interface SocialTarget {
  candidate: SocialCandidate
  distanceCells: number
  distanceM: number
  angleDeg: number
  isWitness: boolean
}

export interface WitnessInfo {
  witnessId: string
  crimeId?: string
  kind?: string
  state?: string
  method?: string
  pos?: readonly [number, number, number]
  remainingMs?: number
}

export interface CityStatus {
  heat: number
  witnesses: readonly WitnessInfo[]
  dominantMood: string
  panicRatio: number
  updatedAt: number
}

export interface LocalBark {
  text: string
  tone: NeighborhoodTone
  mood: string
  moodDelta: number
  trustDelta: number
  escalateToMind: boolean
  outcome: string
  step: number
  ms: number
}

export interface SocialResult {
  actorId: string
  name: string
  action: SocialAction
  bark: LocalBark
  trust: number
  mood: string
  intercepted: boolean
  escalateToMind: boolean
  remote: boolean
}

export interface HudBox {
  left: number
  top: number
  right: number
  bottom: number
}

export interface SocialWorldLink {
  /** World HTTP base path (e.g. `/world` or `/realm/<id>/world`). */
  base: string
  /** Local player's id in the shared world. */
  me: string
  /** Local player's display name. */
  name(): string
  /** Fetch function (direct or through WebRTC door). */
  fetch(path: string, init?: RequestInit): Promise<Response>
}

export interface SocialOptions {
  /** Optional HUD layer to mount the auto-hiding social panel inside (`hud.panel('social')`). */
  hud?: Pick<Hud, 'panel' | 'heard'> | null
  /** Optional direct mount element (used in tests or standalone mounts). */
  mount?: HTMLElement | null
  /** Optional input stack to bind contextual `G` / `H` / `F` keys cleanly. */
  input?: Pick<Input, 'push'> | null
  /** Shared-world connection for `POST /world/social` and `GET /world/city`, or null for solo/offline play. */
  world?: SocialWorldLink | null
  /** Returns current player observer position & look direction (world cells). */
  observer: () => SocialObserver | null
  /** Returns current remote/shared-world candidate NPCs. */
  candidates?: () => readonly SocialCandidate[]
  /** Returns whether social prompts and keys must be hidden/disabled (e.g. driving, typing, first view, map). */
  disabled?: () => boolean
  /** Optional per-key suppression check (e.g. `KeyG` when holding/reaching a made thing in `hands.ts`). */
  suppressKey?: (code: string) => boolean
  /** Optional character body boxes to avoid overlapping (`playHud.parts()`). */
  avoidBoxes?: () => readonly HudBox[] | null | undefined
  /** Current weather label (`'clear' | 'rain' | 'fog' | 'night'`) for local contextual barks. */
  weather?: () => 'clear' | 'rain' | 'fog' | 'night'
  /** Current district/neighborhood label for local tone selection. */
  district?: () => string
  /** Whether free-text Talk / Mind input is available in this world. */
  canTalk?: () => boolean
  /** Whether somebody is knocked down, dead or riding: a greeting pressed just too late is not said to them (#3216). */
  isAway?: (who: SocialCandidate) => boolean
  /** What it takes to greet somebody close beside the runner who is outside the cone (#2061). Left out, nobody is. */
  close?: SocialClose
  /** Invoked when an exchange hits `escalateToMind: true` (e.g. 3rd Greet or high-tension confrontation). */
  onEscalateToMind?: (target: SocialTarget, result: SocialResult) => void
  /** Invoked when the player clicks the `[↵] Talk` nudge to open/focus the Talk input. */
  openTalk?: (target: SocialTarget, result: SocialResult | null) => void
  /** A confirmed bark that explicitly laughs, at the speaker's feet in cells. */
  onLaugh?: (at: readonly [number, number, number]) => void
  /** Optional clock override (ms) for deterministic tests. */
  now?: () => number
  /** Polling interval override (ms). Defaults to `SOCIAL_POLL_MS` (2500 ms). */
  pollMs?: number
}

export interface SocialController {
  /** Per-frame update: target lock, visibility, witness alert, and body-box avoidance. */
  frame(nowMs?: number): void
  /** Trigger a social action against the currently locked target (or an explicit target). */
  act(action: SocialAction, explicit?: SocialTarget | null): Promise<SocialResult | null>
  /** Poll `GET /world/city` immediately on shared worlds. */
  pollCity(): Promise<CityStatus | null>
  /** Observe local pedestrian/resident arrays during `folk.draw` and inject active 0 ms overhead speech pills. */
  observeLocal(list: readonly Person[]): void
  /** Read any active timed local speech line for a pedestrian seed. */
  speechFor(seed: number, nowMs?: number): string
  /** Inject city status directly (useful for deterministic tests or server push hooks). */
  setCityStatus(status: Partial<CityStatus>): void
  /** Currently target-locked NPC within 6 m & 70° cone, or null. */
  readonly target: SocialTarget | null
  /** Latest living-city Heat & Witness status. */
  readonly status: CityStatus
  /** Latest social interaction result. */
  readonly lastResult: SocialResult | null
  /** Whether the contextual prompt is currently shown. */
  readonly promptVisible: boolean
  /** Whether the living-city Heat / Witness status pill is currently shown. */
  readonly statusVisible: boolean
  /** Mounted DOM root container. */
  readonly root: HTMLElement | null
  /** Cleanly unmount DOM, stop timers, and pop the input mode. */
  destroy(): void
}

// ── Neighborhood Tone & Browser-Safe 0 ms Bark Engine ────────────────────────
// Mirrors `engine/rules/barks.ts` with zero Node/server imports so it runs natively
// in browsers under `serve.ts` (`OPEN = ['probe', 'page']`) and offline SF builds.

const DISTRICT_TONES: Readonly<Record<string, NeighborhoodTone>> = {
  'financial district': 'aloof',
  fidi: 'aloof',
  'pacific heights': 'aloof',
  marina: 'aloof',
  'nob hill': 'aloof',
  mission: 'friendly',
  'noe valley': 'friendly',
  'inner sunset': 'friendly',
  'north beach': 'friendly',
  castro: 'friendly',
  soma: 'hurried',
  'market street': 'hurried',
  'union square': 'hurried',
  embarcadero: 'hurried',
  downtown: 'hurried',
  tenderloin: 'cynical',
  'civic center': 'cynical',
  haight: 'cynical',
  'haight-ashbury': 'cynical',
  dogpatch: 'defensive',
  bayview: 'defensive',
  industrial: 'defensive',
  docks: 'defensive',
}

/** Map a district/street label or tone name to one of the 5 neighborhood tones. */
export function localDistrictTone(districtOrTone?: string | null): NeighborhoodTone {
  const raw = String(districtOrTone ?? '').trim().toLowerCase()
  if (!raw) return 'hurried'
  if ((NEIGHBORHOOD_TONES as readonly string[]).includes(raw)) return raw as NeighborhoodTone
  if (raw in DISTRICT_TONES) return DISTRICT_TONES[raw]
  for (const [name, tone] of Object.entries(DISTRICT_TONES)) {
    if (raw.includes(name)) return tone
  }
  return 'hurried'
}

function pickDet(list: readonly string[], seed: string): string {
  if (!list.length) return ''
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return list[h % list.length]
}

const WEATHER_TAGS: Readonly<Record<string, Readonly<Record<NeighborhoodTone, string>>>> = {
  rain: {
    aloof: 'Lovely drizzle for ruining a coat.',
    friendly: 'Stay dry out here, yeah?',
    hurried: 'Rain always doubles the commute.',
    cynical: 'Wet sidewalks, slick tempers.',
    defensive: 'Rain hides too much on this block.',
  },
  fog: {
    aloof: 'Karl is back right on schedule.',
    friendly: 'Thick marine layer today, huh?',
    hurried: 'Can barely see the crosswalk in this fog.',
    cynical: 'Fog rolls in and everyone forgets how to walk.',
    defensive: 'Stay where I can see you in this mist.',
  },
  night: {
    aloof: 'Late hour to be lingering.',
    friendly: 'Quiet night on the strip.',
    hurried: 'Trying to catch the last owl bus.',
    cynical: 'Nothing good opens after midnight around here.',
    defensive: 'Keep moving, it is late.',
  },
}

const BARK_LINES = {
  greet_1: {
    aloof: ['Mmm. Good day.', 'Afternoon. Excuse me.', 'Yes? Hello.'],
    friendly: ['Hey there! Good seeing a friendly face.', 'Morning, neighbor! How is it going?', 'Hey! Beautiful day out here.'],
    hurried: ['Hey—sorry, running late.', 'Morning, gotta dash.', 'Hi there, catching the train.'],
    cynical: ['Yeah, yeah, hey.', 'What do you want? Oh, just saying hi.', 'Alright, alright. Hey.'],
    defensive: ['Keep your distance. Evening.', 'Hey. You from around here?', 'Yeah? Make it quick.'],
  },
  greet_2: {
    aloof: ['Well, you certainly have manners. Good day to you.', 'Refreshing to meet someone polite on this avenue.', 'Alright, I appreciate the courtesy.'],
    friendly: ['Haha, I like your energy! Have a great one out there.', 'Always room for a decent chat on this block.', 'You are alright, neighbor—stay well!'],
    hurried: ['Okay, okay, you got a smile out of me. Take care!', 'Appreciate the check-in, really.', 'Thanks—needed a breather anyway.'],
    cynical: ['Huh. Most folks here just stare at their phones. Fair enough.', 'Alright, maybe today is not a total wash.', 'You are persistent—I respect it.'],
    defensive: ['Fair enough, no trouble then. Good day.', 'Alright, you seem square. Watch your step out here.', 'Okay, we are cool. Take it easy.'],
  },
  greet_3: {
    aloof: ['Since you insist on a proper conversation, what is on your mind?', 'You have my attention—speak your piece.'],
    friendly: ['Tell you what, I have a minute—what is the word around town?', 'You seem like you have a story to tell. Go on!'],
    hurried: ['Alright, the bus can wait one minute—what did you want to talk about?', 'Go ahead, you caught me while I am stopped.'],
    cynical: ['Third time is a conversation. Alright, lay it on me.', 'Okay, spill it—what are we actually talking about?'],
    defensive: ['You have been talking a lot. Speak plain—what do you need?', 'Alright, I am listening. Say what you came to say.'],
  },
  antagonize_1: {
    aloof: ['Excuse me? Mind your tone.', 'Do not speak to me like that.', 'How terribly rude. Walk on.'],
    friendly: ['Whoa, hey—no need for that.', 'Easy there, what is eating you?', 'Come on now, keep it civil.'],
    hurried: ['I do not have time for this—move!', 'Watch your mouth and get out of my way.', 'Seriously? Not today.'],
    cynical: ['Yeah, real tough. Keep walking.', 'Save the attitude for somebody who cares.', 'Big talk on a public sidewalk.'],
    defensive: ['Try saying that again and see what happens.', 'Back off. Right now.', 'Watch yourself, friend.'],
  },
  antagonize_2: {
    aloof: ['That is quite enough. Leave me alone or I am calling this in.', 'Step back right now—you are making a scene.'],
    friendly: ['Hey, I warned you! Back off before someone calls the cops.', 'Stop pushing it! I am not looking for trouble.'],
    hurried: ['Get out of my face! Somebody get a cop over here!', 'Touch me and I am dialing dispatch right now.'],
    cynical: ['You really want to start something right here? Think twice.', 'Keep barking and I will make it everyone else\'s problem too.'],
    defensive: ['Last warning—take one more step and we have a problem.', 'You picked the wrong block to test me.'],
  },
  antagonize_3: {
    confront: ['Alright, you asked for it—square up!', 'That is it! I am not backing down from you!'],
    flee: ['Stay away from me! Help!', 'Forget this—I am getting out of here!'],
    report: ['That does it—I am calling the police right now!', 'Hello, dispatch? Somebody is threatening people on the street!'],
  },
  defuse: {
    aloof: ['Hmph. Apology noted. Good day.', 'Very well. Let us both move on.'],
    friendly: ['Hey, no hard feelings! We all have rough mornings.', 'All good, neighbor—breathe easy.'],
    hurried: ['Fine, fine, forget it. Just watch it next time.', 'Yeah, whatever—we are good.'],
    cynical: ['Smart move backing off. Later.', 'Alright, no harm done. Keep moving.'],
    defensive: ['Good choice. Keep walking and we stay square.', 'Alright, cool it then. Move along.'],
  },
  intercept: [
    'Alright, alright—I did not see a thing! Just leave me alone!',
    'Okay, okay! Phone is away—I am walking out of here!',
  ],
} as const

export interface LocalExchangeState {
  mode: 'neutral' | 'greet' | 'antagonize'
  step: number
  trust: number
  lastAt: number
}

/** Deterministic 0 ms browser-safe Greet / Antagonize / Defuse state machine for solo/offline play. */
export function createLocalBarks({ escalationWindow = ESCALATION_WINDOW_SEC } = {}) {
  const exchanges = new Map<string, LocalExchangeState>()

  return {
    interact({
      actorId = 'npc',
      subjectId = 'player',
      action = 'greet' as SocialAction,
      district = 'downtown',
      weather = 'clear' as 'clear' | 'rain' | 'fog' | 'night',
      courage = 0.5,
      now = 0,
      seed = 0,
    }: {
      actorId?: string
      subjectId?: string
      action?: SocialAction
      district?: string
      weather?: 'clear' | 'rain' | 'fog' | 'night'
      courage?: number
      now?: number
      seed?: number
    } = {}): { bark: LocalBark; trust: number; state: LocalExchangeState } {
      const pairKey = `${actorId}|${subjectId}`
      let ex = exchanges.get(pairKey)
      if (!ex || now - ex.lastAt > escalationWindow) {
        ex = { mode: 'neutral', step: 0, trust: ex?.trust ?? 0, lastAt: now }
      }

      const tone = localDistrictTone(district)
      let resolved: 'greet' | 'antagonize' | 'defuse' | 'intimidate' = 'greet'
      let step = 1

      if (action === 'intimidate') {
        resolved = 'intimidate'
        ex.mode = 'antagonize'
        ex.step = 2
        step = 2
      } else if (action === 'defuse' || action === 'apologize' || (action === 'greet' && ex.mode === 'antagonize')) {
        resolved = 'defuse'
        ex.mode = 'neutral'
        ex.step = 0
        step = 1
      } else if (action === 'antagonize') {
        resolved = 'antagonize'
        ex.mode = 'antagonize'
        ex.step = Math.min(3, ex.step + 1)
        step = ex.step
      } else {
        resolved = 'greet'
        ex.mode = 'greet'
        ex.step = Math.min(3, ex.step + 1)
        step = ex.step
      }

      const key = `${actorId}:${subjectId}:${resolved}:${step}:${seed}`
      let bark: LocalBark

      if (resolved === 'intimidate') {
        bark = {
          text: pickDet(BARK_LINES.intercept, key),
          tone,
          mood: 'alarmed',
          moodDelta: -3,
          trustDelta: -4,
          escalateToMind: true,
          outcome: 'flee',
          step: 2,
          ms: 0,
        }
      } else if (resolved === 'defuse') {
        bark = {
          text: pickDet(BARK_LINES.defuse[tone], key),
          tone,
          mood: 'calm',
          moodDelta: 2,
          trustDelta: 1,
          escalateToMind: false,
          outcome: 'defused',
          step: 1,
          ms: 0,
        }
      } else if (resolved === 'antagonize') {
        if (step === 1) {
          bark = {
            text: pickDet(BARK_LINES.antagonize_1[tone], key),
            tone,
            mood: 'annoyed',
            moodDelta: -2,
            trustDelta: -2,
            escalateToMind: false,
            outcome: 'warn',
            step: 1,
            ms: 0,
          }
        } else if (step === 2) {
          bark = {
            text: pickDet(BARK_LINES.antagonize_2[tone], key),
            tone,
            mood: 'angry',
            moodDelta: -3,
            trustDelta: -3,
            escalateToMind: true,
            outcome: 'defensive',
            step: 2,
            ms: 0,
          }
        } else {
          const outcome = (tone === 'defensive' || courage >= 0.72)
            ? 'confront'
            : (tone === 'aloof' || tone === 'hurried' || courage >= 0.4)
              ? 'report'
              : 'flee'
          bark = {
            text: pickDet(BARK_LINES.antagonize_3[outcome], key),
            tone,
            mood: outcome === 'flee' ? 'alarmed' : 'angry',
            moodDelta: -4,
            trustDelta: -4,
            escalateToMind: true,
            outcome,
            step: 3,
            ms: 0,
          }
        }
      } else {
        const weatherNote = WEATHER_TAGS[weather]?.[tone] ?? ''
        if (step === 1) {
          const base = pickDet(BARK_LINES.greet_1[tone], key)
          const spoken = weatherNote && base.length + weatherNote.length + 1 <= 195 ? `${base} ${weatherNote}` : base
          const warmStart = ex.trust >= 4
          bark = {
            text: warmStart ? `${spoken} Good to see you again.` : spoken,
            tone,
            mood: warmStart ? 'warm' : 'calm',
            moodDelta: 1,
            trustDelta: 1,
            escalateToMind: false,
            outcome: 'chat',
            step: 1,
            ms: 0,
          }
        } else if (step === 2) {
          bark = {
            text: pickDet(BARK_LINES.greet_2[tone], key),
            tone,
            mood: 'warm',
            moodDelta: 1,
            trustDelta: 2,
            escalateToMind: false,
            outcome: 'warm',
            step: 2,
            ms: 0,
          }
        } else {
          bark = {
            text: pickDet(BARK_LINES.greet_3[tone], key),
            tone,
            mood: 'warm',
            moodDelta: 1,
            trustDelta: 1,
            escalateToMind: true,
            outcome: 'converse',
            step: 3,
            ms: 0,
          }
        }
      }

      ex.trust = Math.max(-10, Math.min(10, ex.trust + bark.trustDelta))
      ex.lastAt = now
      exchanges.set(pairKey, ex)
      return { bark, trust: ex.trust, state: { ...ex } }
    },

    stateOf(actorId: string, subjectId = 'player', now?: number): LocalExchangeState {
      const ex = exchanges.get(`${actorId}|${subjectId}`)
      if (!ex) return { mode: 'neutral', step: 0, trust: 0, lastAt: 0 }
      if (now !== undefined && now - ex.lastAt > escalationWindow) {
        return { mode: 'neutral', step: 0, trust: ex.trust, lastAt: ex.lastAt }
      }
      return { ...ex }
    },

    clear(): void {
      exchanges.clear()
    },
  }
}

// ── Target Acquisition & Forward Cone Selection ──────────────────────────────

/**
 * Picks the best facing NPC/resident within `rangeCells` (default 60 = 6 m) and forward `coneDeg`
 * (default 70°). Prefers active reporting witnesses and candidates closest to the player's gaze.
 */
export function selectSocialTarget(
  observer: SocialObserver,
  candidates: readonly SocialCandidate[],
  opts: {
    rangeCells?: number
    coneDeg?: number
    maxDyCells?: number
    witnessIds?: ReadonlySet<string>
  } = {},
): SocialTarget | null {
  const range = opts.rangeCells ?? SOCIAL_RANGE_CELLS
  const cosHalf = opts.coneDeg !== undefined
    ? Math.cos(((opts.coneDeg * 0.5) * Math.PI) / 180)
    : COS_HALF_CONE
  const maxDy = opts.maxDyCells ?? SOCIAL_MAX_DY_CELLS
  const witnessIds = opts.witnessIds

  let fx = 0
  let fz = -1
  if (observer.forward) {
    const hl = Math.hypot(observer.forward[0], observer.forward[2])
    if (hl > 1e-4) {
      fx = observer.forward[0] / hl
      fz = observer.forward[2] / hl
    } else if (Number.isFinite(observer.yaw)) {
      fx = Math.sin(observer.yaw!)
      fz = -Math.cos(observer.yaw!)
    }
  } else if (Number.isFinite(observer.yaw)) {
    fx = Math.sin(observer.yaw!)
    fz = -Math.cos(observer.yaw!)
  }

  let best: SocialTarget | null = null
  let bestScore = Infinity

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]
    const dx = c.at[0] - observer.at[0]
    const dy = Math.abs(c.at[1] - observer.at[1])
    const dz = c.at[2] - observer.at[2]
    if (dy > maxDy) continue
    const dist = Math.hypot(dx, dz)
    if (dist > range || dist < 0.5) continue
    const cosAngle = (dx * fx + dz * fz) / dist
    if (cosAngle < cosHalf) continue
    const isWitness = witnessIds ? witnessIds.has(c.id) : false
    const score = dist * (1.25 - 0.25 * cosAngle) - (isWitness ? 8 : 0)
    if (score < bestScore) {
      bestScore = score
      const clampedCos = Math.max(-1, Math.min(1, cosAngle))
      best = {
        candidate: c,
        distanceCells: dist,
        distanceM: Number((dist / 10).toFixed(2)),
        angleDeg: Number(((Math.acos(clampedCos) * 180) / Math.PI).toFixed(1)),
        isWitness,
      }
    }
  }

  return best
}

/**
 * Whoever stands alone close beside the body and near the middle of the picture, for when `selectSocialTarget` has nobody.
 * `held` is the id that has the prompt now; `counts` says who may be greeted at all, and is asked only of those so near.
 */
export function closeInPicture(
  observer: SocialObserver,
  candidates: readonly SocialCandidate[],
  eye: SocialEye,
  held: string | null,
  counts: (who: SocialCandidate) => boolean,
): SocialTarget | null {
  let only: SocialCandidate | null = null, onlyOff = 0
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!
    const off = Math.hypot(c.at[0] - observer.at[0], c.at[2] - observer.at[2])
    if (!(off >= 0.5 && off <= SOCIAL_CLOSE.alone.in) || Math.abs(c.at[1] - observer.at[1]) > SOCIAL_MAX_DY_CELLS || !counts(c)) continue
    // (Someone new at the edge takes the prompt from nobody who has it.)
    if (off > SOCIAL_CLOSE.alone.out && held !== null && c.id !== held) continue
    if (only) return null
    only = c; onlyOff = off
  }
  if (!only) return null
  const edge = only.id === held ? 'out' : 'in', [x, y, z] = only.at
  if (onlyOff > SOCIAL_CLOSE.range[edge] || Math.abs(y - observer.at[1]) > SOCIAL_CLOSE.rise[edge]) return null
  const f = eye.forward, level = Math.hypot(f[0], f[2])
  if (level < 1e-4) return null
  const round = ((x - observer.at[0]) * f[0] + (z - observer.at[2]) * f[2]) / (level * onlyOff)
  if (round < SOCIAL_CLOSE.round[edge]) return null
  const dx = x - eye.eye[0], dy = y + SOCIAL_CLOSE.chest - eye.eye[1], dz = z - eye.eye[2]
  const ahead = dx * f[0] + dy * f[1] + dz * f[2]
  const side = Math.abs(dx * eye.right[0] + dy * eye.right[1] + dz * eye.right[2])
  const high = Math.abs(dx * eye.up[0] + dy * eye.up[1] + dz * eye.up[2])
  if (ahead <= 0 || side > ahead * SOCIAL_CLOSE.side[edge] || high > ahead * eye.tanHalf * SOCIAL_CLOSE.high[edge]) return null
  return {
    candidate: only,
    distanceCells: onlyOff,
    distanceM: Number((onlyOff / 10).toFixed(2)),
    angleDeg: Number(((Math.acos(Math.max(-1, Math.min(1, round))) * 180) / Math.PI).toFixed(1)),
    isWitness: false,
  }
}

// ── Scoped Auto-Hiding HUD Styles (game-hud/SKILL.md compliant) ──────────────

const STYLE_ID = 'vw-social-style'
const SOCIAL_CSS = /* css */ `
[data-panel="social"] {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 7;
  font-family: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
}
html:is(.first, .driving, .riding, .choosing, .drawer, .map-open) [data-panel="social"],
html:has(#ask.open, #realm.open, #radio-picker[open]) [data-panel="social"] {
  display: none !important;
}
[data-panel="social"] [hidden] {
  display: none !important;
  opacity: 0 !important;
  pointer-events: none !important;
}

/* Top-center living-city Heat / Witness alert pill (auto-hidden completely when calm). */
.vw-city-status {
  position: absolute;
  left: 50%;
  top: max(18px, calc(env(safe-area-inset-top, 0px) + 12px));
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  background: rgba(16, 21, 30, 0.84);
  border: 1.5px solid rgba(255, 168, 64, 0.48);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-shadow: 0 6px 22px rgba(0, 0, 0, 0.34);
  color: #f4f7fb;
  font: 600 12px/1.2 inherit;
  letter-spacing: 0.02em;
  pointer-events: none;
  white-space: nowrap;
  max-width: calc(calc(100vw / var(--hud-scale, 1)) - 120px);
  overflow: hidden;
  transition: opacity 0.2s ease-out;
}
.vw-city-heat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(255, 86, 64, 0.22);
  border: 1px solid rgba(255, 110, 88, 0.55);
  color: #ff9c8e;
  font: 700 11px/1.1 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: 0.05em;
}
.vw-city-heat[data-level="4"],
.vw-city-heat[data-level="5"] {
  background: rgba(235, 52, 46, 0.34);
  border-color: rgba(255, 96, 84, 0.8);
  color: #ffd0ca;
}
.vw-city-witness {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #ffd57a;
  font: 600 12px/1.1 inherit;
}
.vw-city-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #ffaa2b;
  box-shadow: 0 0 8px rgba(255, 170, 43, 0.85);
  flex: none;
}

/* Instant 0 ms speech feedback pill (auto-fades & hides at rest). */
.vw-social-bark {
  position: absolute;
  left: 50%;
  bottom: calc(max(80px, env(safe-area-inset-bottom, 0px) + 74px));
  transform: translateX(-50%);
  display: inline-flex;
  align-items: baseline;
  gap: 7px;
  max-width: min(440px, calc(calc(100vw / var(--hud-scale, 1)) - 40px));
  padding: 7px 13px;
  border-radius: 10px;
  background: rgba(14, 19, 28, 0.88);
  border: 1px solid rgba(124, 148, 184, 0.38);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-shadow: 0 6px 22px rgba(0, 0, 0, 0.34);
  color: #eef3fa;
  font: 500 13px/1.35 inherit;
  pointer-events: none;
  transition: opacity 0.2s ease-out;
}
.vw-social-bark-who {
  font-weight: 700;
  color: #9ec5ff;
  white-space: nowrap;
  flex: none;
}
.vw-social-bark[data-mood="angry"] .vw-social-bark-who,
.vw-social-bark[data-mood="alarmed"] .vw-social-bark-who {
  color: #ff9c8e;
}
.vw-social-bark-text {
  overflow-wrap: anywhere;
}

/* Contextual RDR2-style prompt pill (only visible when facing an NPC within 6 m). */
.vw-social-prompt {
  position: absolute;
  left: 50%;
  bottom: max(22px, calc(env(safe-area-inset-bottom, 0px) + 16px));
  transform: translate(calc(-50% + var(--soc-dx, 0px)), var(--soc-dy, 0px));
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px 5px 11px;
  border-radius: 999px;
  background: rgba(16, 22, 32, 0.84);
  border: 1.5px solid rgba(108, 134, 174, 0.44);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  box-shadow: 0 8px 26px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.1);
  color: #f0f4fa;
  pointer-events: auto;
  white-space: nowrap;
  max-width: calc(calc(100vw / var(--hud-scale, 1)) - 24px);
  transition: opacity 0.18s ease-out;
}
@media (pointer: coarse) and (orientation: landscape) {
  .vw-social-prompt {
    padding: 4px 6px 4px 9px;
    gap: 4px;
  }
  .vw-social-who {
    padding-right: 5px;
    margin-right: 1px;
    font-size: 11.5px;
  }
  .vw-social-btn {
    padding: 4px 8px;
    font-size: 11.5px;
  }
}
.vw-social-prompt[data-witness="true"] {
  border-color: rgba(255, 170, 48, 0.72);
}
.vw-social-who {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding-right: 6px;
  margin-right: 2px;
  border-right: 1px solid rgba(255, 255, 255, 0.14);
  font: 700 12px/1.1 inherit;
  color: #dbe6f5;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.vw-social-prompt[data-witness="true"] .vw-social-who {
  color: #ffd57a;
}
.vw-social-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 0;
  border-radius: 999px;
  padding: 5px 10px 5px 7px;
  background: rgba(232, 238, 248, 0.1);
  color: #f0f4fa;
  font: 600 12px/1 inherit;
  cursor: pointer;
  touch-action: manipulation;
  transition: background 0.12s ease-out;
}
.vw-social-btn:hover {
  background: rgba(232, 238, 248, 0.2);
}
.vw-social-btn[data-act="antagonize"] {
  background: rgba(235, 82, 66, 0.18);
  color: #ffc2ba;
}
.vw-social-btn[data-act="antagonize"]:hover {
  background: rgba(235, 82, 66, 0.3);
}
.vw-social-btn[data-act="intercept"] {
  background: rgba(255, 168, 42, 0.24);
  color: #ffe09e;
}
.vw-social-btn[data-act="talk"] {
  background: rgba(58, 122, 255, 0.28);
  color: #dcebff;
}
.vw-social-kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.14);
  border: 1px solid rgba(255, 255, 255, 0.2);
  font: 700 10.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: #ffffff;
}

@media (pointer: coarse) {
  .vw-social-prompt {
    top: auto;
    bottom: calc(env(safe-area-inset-bottom, 0px) + 72px);
    left: calc(50% - 14px);
    padding: 3px 6px 3px 9px;
    gap: 4px;
  }
  .vw-social-btn {
    min-height: 44px;
    padding: 0 10px;
    font-size: 12.5px;
  }
  .vw-social-kbd {
    display: none;
  }
  .vw-social-bark {
    top: auto;
    bottom: calc(env(safe-area-inset-bottom, 0px) + 128px);
  }
}
@media (pointer: coarse) and (orientation: landscape) {
  .vw-social-prompt {
    bottom: calc(env(safe-area-inset-bottom, 0px) + 14px);
    left: 50%;
    max-width: calc(calc(100vw / var(--hud-scale, 1)) - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 290px);
  }
  .vw-social-bark {
    bottom: calc(env(safe-area-inset-bottom, 0px) + 68px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .vw-city-status,
  .vw-social-bark,
  .vw-social-prompt,
  .vw-social-btn {
    transition: none !important;
  }
}
`

function ensureStyle(doc: Document): void {
  if (!doc.head || doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = SOCIAL_CSS
  doc.head.append(style)
}

// The bars along the foot of the picture (the tools, then the ask bar over them).
const BAR_SELECTORS = ['#tools', '#ask']
const BLOCKER_SELECTORS = [
  '#aim',
  '#minimap',
  '#where',
  '#ask-row',
  '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive)',
  '#realm .held',
  '[data-panel="summon"] button',
  '[data-panel="phone-trigger"]',
  '[data-panel="radio-trigger"]',
  '#realm .time-stop-pill',
  '#notices p',
  '[data-panel="phone-toast"].show .ph-island',
]
/** Every element the lists above could come to match, whatever state it is in: what a page change is judged against. */
const PAGE_CANDIDATES = [...BAR_SELECTORS, ...BLOCKER_SELECTORS.map((s) => s.replace('.show ', ' '))].join(', ')
/** How long measured boxes are kept when nothing says they moved (a move no mutation or resize tells of). */
export const SOCIAL_LAYOUT_MAX_AGE_MS = 500

/** The page's boxes as last measured, CSS px on screen. `prompt` is where the pill stands with no shift. */
interface Measured {
  prompt: HudBox
  bars: HudBox[]
  blockers: HudBox[]
  aimTop: number
  zoom: number
}

const boxOf = (b: DOMRect): HudBox => ({ left: b.left, top: b.top, right: b.right, bottom: b.bottom })
const setHidden = (el: HTMLElement, hidden: boolean): boolean => (el.hidden === hidden ? false : ((el.hidden = hidden), true))
const setText = (el: HTMLElement, text: string): boolean => (el.textContent === text ? false : ((el.textContent = text), true))
const setData = (el: HTMLElement, name: string, value: string): boolean => (el.dataset[name] === value ? false : ((el.dataset[name] = value), true))

function rectsMeet(a: HudBox, b: HudBox, pad = 6): boolean {
  return a.left < b.right + pad && a.right > b.left - pad && a.top < b.bottom + pad && a.bottom > b.top - pad
}

/**
 * Creates the self-contained client-side social interaction & living-city HUD controller.
 */
export function createSocial(opts: SocialOptions): SocialController {
  const clock = opts.now ?? (() => Date.now())
  const pollMs = opts.pollMs ?? SOCIAL_POLL_MS
  const barks = createLocalBarks()

  // Local pedestrian observation cache (populated during folk.draw via observeLocal).
  const localCandidates = new Map<string, { candidate: SocialCandidate; seenAt: number; frame: number; down: boolean }>()
  const localSpeech = new Map<number, { text: string; until: number }>()
  // Tracks actors that were recently antagonized (remote or local) so `[F] Defuse` appears cleanly.
  const antagonized = new Map<string, number>()
  // Tracks actors that have reached `escalateToMind` so `[↵] Talk` surfaces cleanly.
  const escalated = new Map<string, number>()

  let status: CityStatus = {
    heat: 0,
    witnesses: [],
    dominantMood: 'calm',
    panicRatio: 0,
    updatedAt: 0,
  }
  let witnessSet = new Set<string>()
  let target: SocialTarget | null = null
  /** Whether `target` is somebody `beside` the runner: G and H are for them and nothing else is, and no greeting comes late to them (#2061). */
  let aside = false
  /** Who the greeting was for when it last left the screen, and when. */
  let lost: { target: SocialTarget; at: number } | null = null
  /** The frame under way, and the last one in which the page told who is on the street: somebody not seen in that one is gone. */
  let frames = 0, toldIn = 0
  /** Whom the page told of in that one, for `beside`. */
  const told: (readonly Person[])[] = []
  let lastResult: SocialResult | null = null
  let barkVisibleUntil = 0
  let barkSpeaker = ''
  let barkText = ''
  let barkMood = 'calm'
  let promptVisible = false
  let statusVisible = false
  let destroyed = false
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let pollInFlight: Promise<CityStatus | null> | null = null
  let seedCounter = 0
  let actSeq = 0

  // ── Mount minimal auto-hiding DOM overlay ──
  const root: HTMLElement | null = opts.mount ?? opts.hud?.panel('social') ?? null
  const doc = root?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (doc && root) ensureStyle(doc)

  let lastObsAt: [number, number, number] | null = null
  let statusEl: HTMLElement | null = null
  let heatBadge: HTMLElement | null = null
  let witnessBadge: HTMLElement | null = null
  let witnessTextEl: HTMLElement | null = null

  let barkEl: HTMLElement | null = null
  let barkWhoEl: HTMLElement | null = null
  let barkTextEl: HTMLElement | null = null

  let promptEl: HTMLElement | null = null
  let whoEl: HTMLElement | null = null
  let greetBtn: HTMLButtonElement | null = null
  let greetKbdEl: HTMLElement | null = null
  let antagonizeBtn: HTMLButtonElement | null = null
  let secondaryBtn: HTMLButtonElement | null = null
  let secondaryKbdEl: HTMLElement | null = null
  let secondaryLabelEl: HTMLElement | null = null
  let talkBtn: HTMLButtonElement | null = null

  const makeBtn = (
    d: Document,
    act: string,
    keyText: string,
    labelText: string,
    onClick: () => void,
  ): { btn: HTMLButtonElement; kbd: HTMLElement; label: HTMLElement } => {
    const btn = d.createElement('button')
    btn.type = 'button'
    btn.className = 'vw-social-btn'
    btn.dataset.act = act
    const kbd = d.createElement('kbd')
    kbd.className = 'vw-social-kbd'
    kbd.textContent = keyText
    const label = d.createElement('span')
    label.textContent = labelText
    btn.append(kbd, label)
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      onClick()
      btn.blur?.()
    })
    return { btn, kbd, label }
  }

  if (doc && root) {
    // 1. Living-city Heat / Witness alert pill
    statusEl = doc.createElement('div')
    statusEl.className = 'vw-city-status'
    statusEl.setAttribute('role', 'status')
    statusEl.setAttribute('aria-live', 'polite')
    statusEl.hidden = true

    heatBadge = doc.createElement('span')
    heatBadge.className = 'vw-city-heat'
    heatBadge.hidden = true

    witnessBadge = doc.createElement('span')
    witnessBadge.className = 'vw-city-witness'
    witnessBadge.hidden = true
    const dot = doc.createElement('span')
    dot.className = 'vw-city-dot'
    dot.setAttribute('aria-hidden', 'true')
    witnessTextEl = doc.createElement('span')
    witnessBadge.append(dot, witnessTextEl)

    statusEl.append(heatBadge, witnessBadge)

    // 2. Instant 0 ms speech feedback pill
    barkEl = doc.createElement('div')
    barkEl.className = 'vw-social-bark'
    barkEl.setAttribute('role', 'status')
    barkEl.setAttribute('aria-live', 'polite')
    barkEl.hidden = true
    barkWhoEl = doc.createElement('span')
    barkWhoEl.className = 'vw-social-bark-who'
    barkTextEl = doc.createElement('span')
    barkTextEl.className = 'vw-social-bark-text'
    barkEl.append(barkWhoEl, barkTextEl)

    // 3. Contextual RDR2-style prompt pill
    promptEl = doc.createElement('div')
    promptEl.className = 'vw-social-prompt'
    promptEl.setAttribute('role', 'group')
    promptEl.setAttribute('aria-label', 'Social actions')
    promptEl.hidden = true

    whoEl = doc.createElement('span')
    whoEl.className = 'vw-social-who'

    const g = makeBtn(doc, 'greet', actions.glyph('grab', 'keyboard'), 'Greet', () => { if (atPress()) void self.act('greet') })
    greetBtn = g.btn
    greetKbdEl = g.kbd
    const h = makeBtn(doc, 'antagonize', 'H', 'Antagonize', () => { if (atPress()) void self.act('antagonize') })
    antagonizeBtn = h.btn
    const f = makeBtn(doc, 'defuse', formatKeyCode(SOCIAL_KEYS.defuse), 'Defuse', () => {
      const cur = target
      if (!cur) return
      void self.act(cur.isWitness ? 'intimidate' : 'defuse', cur)
    })
    secondaryBtn = f.btn
    secondaryKbdEl = f.kbd
    secondaryLabelEl = f.label
    secondaryBtn.hidden = true

    const t = makeBtn(doc, 'talk', '\u21b5', 'Talk', () => {
      if (!target) return
      if (opts.openTalk) opts.openTalk(target, lastResult)
      else if (lastResult) opts.onEscalateToMind?.(target, lastResult)
    })
    talkBtn = t.btn
    talkBtn.hidden = true

    promptEl.append(whoEl, greetBtn, antagonizeBtn, secondaryBtn, talkBtn)
    root.append(statusEl, barkEl, promptEl)
  }

  const isDisabled = (): boolean => {
    if (destroyed) return true
    if (opts.disabled?.()) return true
    if (typeof globalThis !== 'undefined') {
      const eng = (globalThis as { engine?: { walkIn?: { inside?: boolean }; me?: { on?: boolean; aloft?: boolean; carEntryPose?: unknown }; billows?: { stats?: { activeBlasts?: number } } } }).engine
      if (eng?.walkIn?.inside) return true
      if (eng?.me && (!eng.me.on || eng.me.aloft || eng.me.carEntryPose)) return true
      if ((eng?.billows?.stats?.activeBlasts ?? 0) > 0) return true
    }
    if (typeof document !== 'undefined') {
      const ae = document.activeElement
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || (ae as HTMLElement).isContentEditable)) {
        return true
      }
    }
    return false
  }

  const canDefuseActor = (actorId: string, nowSec: number): boolean => {
    const until = antagonized.get(actorId)
    if (until !== undefined && nowSec <= until) return true
    const ex = barks.stateOf(actorId, opts.world?.me ?? 'player', nowSec)
    return ex.mode === 'antagonize' && ex.step > 0
  }

  const isEscalatedActor = (actorId: string, nowSec: number): boolean => {
    const until = escalated.get(actorId)
    return until !== undefined && nowSec <= until
  }

  // ── Where the page's pieces stand (#1880) ──
  // Measured when something says they may have moved, not every frame: a frame that only places the pill reads no
  // layout. Without the observers (a stand-in page) they are measured every time.
  let measured: Measured | null = null
  let measuredAt = 0
  let layoutStale = true
  let watching = false
  /** The shift the pill wears, in its own CSS px. */
  let shiftX = 0, shiftY = 0
  let candidates: Element[] = []
  /** The pieces themselves, asked for again only when the page changes: an old measure re-reads their boxes alone. */
  let pieces: { bars: Element[]; blockers: Element[]; aim: Element | null } | null = null
  const stale = () => { layoutStale = true; pieces = null }

  const holds = (el: Element): boolean => {
    if (promptEl && el.contains(promptEl)) return true
    for (let i = 0; i < candidates.length; i++) if (el.contains(candidates[i]!)) return true
    return false
  }
  const brings = (node: Node): boolean => {
    const el = node as Element
    if (typeof el.matches !== 'function') return false
    return el.matches(PAGE_CANDIDATES) || el.querySelector(PAGE_CANDIDATES) !== null || holds(el)
  }
  const anyElement = (nodes: ArrayLike<Node>): boolean => {
    for (let i = 0; i < nodes.length; i++) if ((nodes[i] as Node).nodeType === 1) return true
    return false
  }
  // (Looked at while the pieces are kept, however stale their boxes are: a resize says nothing of a new piece.)
  const judge = (records: readonly MutationRecord[]): void => {
    for (let i = 0; i < records.length && pieces; i++) {
      const r = records[i]!
      const t = r.target as Element
      // (The pill's and its neighbours' own writes: renderDom says those itself.)
      if (promptEl?.contains(t) || statusEl?.contains(t) || barkEl?.contains(t)) continue
      if (r.type === 'attributes') {
        if (r.oldValue === t.getAttribute(r.attributeName!)) continue
        if (t.matches(PAGE_CANDIDATES) || holds(t)) stale()
      } else if (anyElement(r.addedNodes) || anyElement(r.removedNodes)) {
        // (Text swapped under a piece changes its size, which the resize observer sees.)
        if (holds(t) || Array.from(r.addedNodes).some(brings) || Array.from(r.removedNodes).some(brings)) stale()
      }
    }
  }
  const mutations = typeof MutationObserver === 'function' && doc?.documentElement ? new MutationObserver(judge) : null
  const resizes = typeof ResizeObserver === 'function' && mutations ? new ResizeObserver(() => remeasure()) : null
  const sized = new Set<Element>()
  /** (Only what is new is observed: each `observe` is answered once, so observing again would measure every frame.) */
  const watchSizes = (els: readonly Element[]) => {
    if (!resizes) return
    for (const el of sized) if (!els.includes(el)) { resizes.unobserve(el); sized.delete(el) }
    for (const el of els) if (!sized.has(el)) { sized.add(el); resizes.observe(el) }
  }
  const remeasure = () => { layoutStale = true }
  /** A scroll, a transition or an animation counts where it can move a piece; the pieces stay the same ones. */
  const moved = (e: Event) => {
    const t = e.target as Element
    if (typeof t.matches !== 'function' || t.matches(PAGE_CANDIDATES) || holds(t)) remeasure()
  }
  /**
   * Whether something that ends is moving a piece now, a transition or an animation, begun before the pill came up or
   * after: while one is, the boxes are read every frame. Asked only as they are read.
   */
  const gliding = (): boolean => (doc?.getAnimations?.() ?? []).some((a) => {
    const effect = a.effect as KeyframeEffect | null
    const t = effect?.target
    return a.playState === 'running' && !!t && effect.getTiming().iterations !== Infinity && (t.matches(PAGE_CANDIDATES) || holds(t))
  })
  const view = doc?.defaultView ?? (typeof window === 'undefined' ? null : window)
  const PAGE_EVENTS = ['scroll', 'transitionrun', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'fullscreenchange'] as const
  const VIEW_EVENTS = ['resize', 'orientationchange', HUD_SCALE_EVENT] as const
  /** The observers run only while the pill is up: a page with no one to speak to pays nothing for them. */
  const watch = (on: boolean): void => {
    if (!mutations || !doc || on === watching) return
    watching = on
    stale()
    if (on) {
      mutations.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true })
      for (const e of PAGE_EVENTS) doc.addEventListener?.(e, moved, { capture: true, passive: true })
      for (const e of VIEW_EVENTS) view?.addEventListener?.(e, stale, { passive: true })
    } else {
      mutations.disconnect()
      resizes?.disconnect()
      sized.clear()
      candidates = []
      pieces = null
      for (const e of PAGE_EVENTS) doc.removeEventListener?.(e, moved, true)
      for (const e of VIEW_EVENTS) view?.removeEventListener?.(e, stale)
    }
  }

  const each = (sel: string): Element[] => (typeof doc?.querySelectorAll === 'function'
    ? [...doc.querySelectorAll(sel)]
    : (doc?.querySelector?.(sel) ? [doc.querySelector(sel)!] : []))

  const findPieces = () => {
    const bars: Element[] = []
    for (const sel of BAR_SELECTORS) {
      const el = doc?.querySelector?.(sel)
      if (el) bars.push(el)
    }
    const blockers: Element[] = []
    for (const sel of BLOCKER_SELECTORS) blockers.push(...each(sel))
    if (watching) {
      candidates = each(PAGE_CANDIDATES)
      watchSizes([promptEl!, ...candidates])
    }
    return { bars, blockers, aim: doc?.querySelector?.('#aim') ?? null }
  }

  /** Reads only: every box in one pass, before anything is written. */
  const measure = (): Measured | null => {
    const r = promptEl!.getBoundingClientRect?.()
    if (!r || r.width <= 0 || r.height <= 0) return null
    const zoom = hudZoom(promptEl!)
    // (As it would stand with no shift: the shift is a translate, so it comes straight off the box.)
    const x = shiftX * zoom, y = shiftY * zoom
    const prompt: HudBox = { left: r.left - x, top: r.top - y, right: r.right - x, bottom: r.bottom - y }
    // (With no observers to say the page changed, the pieces are asked for every time.)
    const found = (watching && pieces) || (pieces = findPieces())
    const bars: HudBox[] = []
    for (const node of found.bars) {
      const b = (node as HTMLElement).getBoundingClientRect?.()
      if (b && b.width > 0 && b.height > 0) bars.push(boxOf(b))
    }
    const blockers: HudBox[] = []
    for (const node of found.blockers) {
      const el = node as HTMLElement & { checkVisibility?: (o?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => boolean }
      if (!el || el.hidden || el.closest?.('[hidden]')) continue
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
      const b = el.getBoundingClientRect?.()
      if (b && b.width > 1 && b.height > 1) blockers.push(boxOf(b))
    }
    const aim = (found.aim as HTMLElement | null)?.getBoundingClientRect?.()
    return { prompt, bars, blockers, aimTop: aim && aim.width > 0 ? aim.top : 0, zoom }
  }

  /** Writes the shift, only when it is not the one worn. */
  const shift = (x: number, y: number): void => {
    if (x === shiftX && y === shiftY) return
    shiftX = x
    shiftY = y
    promptEl!.style.setProperty('--soc-dx', `${x}px`)
    promptEl!.style.setProperty('--soc-dy', `${y}px`)
  }

  let coarse: MediaQueryList | null = null

  const applyAvoidance = (nowMs: number): void => {
    if (!promptEl || promptEl.hidden) return
    watch(true)
    // (What was written this frame is not yet delivered to the observer.)
    const pending = mutations?.takeRecords?.()
    if (pending?.length) judge(pending)
    if (!watching || layoutStale || !measured || nowMs - measuredAt >= SOCIAL_LAYOUT_MAX_AGE_MS || nowMs < measuredAt) {
      measured = measure()
      measuredAt = nowMs
      layoutStale = measured === null || (watching && gliding())
    }
    if (!measured) return
    const { zoom } = measured
    const box: HudBox = { ...measured.prompt }
    // The bars along the foot of the picture are not covered: the prompt stands above them.
    let lift = 0
    for (const b of measured.bars) {
      if (b.left >= box.right || b.right <= box.left || b.top >= box.bottom - lift) continue
      lift = box.bottom - b.top + 8
    }
    if (lift > 0) { box.top -= lift; box.bottom -= lift }
    /** Stands the pill so far from where the lift alone leaves it, screen px. */
    const place = (dx: number, dy: number): void => shift(dx / zoom, (dy - lift) / zoom)
    const bodyBoxes: HudBox[] = [...(opts.avoidBoxes?.() ?? [])]
    const blockers: HudBox[] = [...bodyBoxes, ...measured.blockers]
    const hitting = blockers.filter((b) => rectsMeet(box, b, 8))
    if (!hitting.length) return place(0, 0)

    const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280
    const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 720
    const rightHit = Math.max(...hitting.map((b) => b.right))
    const leftHit = Math.min(...hitting.map((b) => b.left))
    const topHit = Math.min(...hitting.map((b) => b.top))
    const bottomHit = Math.max(...hitting.map((b) => b.bottom))

    const lowBlockers = blockers.filter((b) => b.bottom > vh * 0.55)
    const highRowDy = lowBlockers.length
      ? Math.floor(Math.min(...lowBlockers.map((b) => b.top)) - 14 - box.bottom)
      : 0
    const leftLow = blockers.filter((b) => b.bottom > vh * 0.55 && b.right < vw * 0.45)
    const leftLowRight = leftLow.length ? Math.max(...leftLow.map((b) => b.right)) : 0
    const leftLiftDy = leftLow.length ? Math.floor(Math.min(...leftLow.map((b) => b.top)) - 14 - box.bottom) : 0
    const rightLow = blockers.filter((b) => b.bottom > vh * 0.55 && b.left > vw * 0.55)
    const rightLowLeft = rightLow.length ? Math.min(...rightLow.map((b) => b.left)) : 0
    const rightLiftDy = rightLow.length ? Math.floor(Math.min(...rightLow.map((b) => b.top)) - 14 - box.bottom) : 0
    const { aimTop } = measured
    const topBlockers = blockers.filter((b) => b.bottom < vh * 0.45)
    const topChromeBottom = topBlockers.length ? Math.max(...topBlockers.map((b) => b.bottom)) : 0

    // By touch the middle of the picture is the player's (#1276): a prompt that has to move never lands in it.
    coarse ??= typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)') : null
    const byTouch = coarse?.matches === true
    const middle: HudBox | null = byTouch ? { left: vw / 4, right: (vw * 3) / 4, top: vh / 3, bottom: (vh * 2) / 3 } : null
    const inMiddle = (b: HudBox) => middle !== null && rectsMeet(b, middle, 0)
    // Upright, the free places left are in the top band: at the right, just under whatever stands above them.
    const topBandShifts: [number, number][] = byTouch && vh > vw
      ? topBlockers.map((b) => b.bottom).sort((a, b) => a - b).map((under) => [Math.floor(vw - 14 - box.right), Math.ceil(under + 8 - box.top)] as [number, number])
      : []

    // Try shifting in the bottom lane clear of the player and bottom corner buttons first, then beside/above/below (portrait clear lanes above body & aim), then fallback strictly off bodyBoxes.
    const portraitShifts: [number, number][] = vh > vw
      ? [
          [0, Math.ceil(bottomHit + 8 - box.top)],
          [Math.round(14 - box.left), Math.ceil(bottomHit + 8 - box.top)],
          [Math.round(14 - box.left), Math.round(vh * 0.84 - box.top)],
          [0, Math.round(Math.max(topChromeBottom + 14, vh * 0.22) - box.top)],
        ]
      : []
    const shifts: [number, number][] = [
      ...portraitShifts,
      [Math.ceil(rightHit + 22 - box.left), 0],
      [Math.floor(leftHit - 22 - box.right), 0],
      [Math.ceil(rightHit + 12 - box.left), 0],
      [Math.floor(leftHit - 12 - box.right), 0],
      ...(leftLowRight > 0 ? [[Math.ceil(leftLowRight + 8 - box.left), 0] as [number, number]] : []),
      ...(rightLowLeft > 0 ? [[Math.floor(rightLowLeft - 8 - box.right), 0] as [number, number]] : []),
      [Math.floor(leftHit - 12 - box.right), leftLiftDy],
      [Math.round(16 - box.left), leftLiftDy],
      [Math.ceil(rightHit + 12 - box.left), rightLiftDy],
      [0, Math.floor(topHit - 14 - box.bottom)],
      ...(aimTop > 0 ? [[0, Math.floor(aimTop - 16 - box.bottom)] as [number, number]] : []),
      [0, Math.round(Math.max(topChromeBottom + 16, vh * 0.24) - box.top)],
      [0, Math.ceil(bottomHit + 10 - box.top)],
      [Math.floor(leftHit - 14 - box.right), Math.floor(topHit - 14 - box.bottom)],
      [Math.ceil(rightHit + 14 - box.left), Math.floor(topHit - 14 - box.bottom)],
      ...(highRowDy < 0 ? [[0, highRowDy] as [number, number]] : []),
      ...topBandShifts,
    ]
    for (const [dx, dy] of shifts) {
      const moved: HudBox = {
        left: box.left + dx,
        right: box.right + dx,
        top: box.top + dy,
        bottom: box.bottom + dy,
      }
      if (moved.left < 10 || moved.right > vw - 10 || moved.top < 10 || moved.bottom > vh - 10) continue
      if (!inMiddle(moved) && !blockers.some((b) => rectsMeet(moved, b, 6))) return place(dx, dy)
    }
    // Never leave the prompt over the character's box: fall back to the safest viewport position outside all bodyBoxes.
    for (const [dx, dy] of shifts) {
      const moved: HudBox = {
        left: box.left + dx,
        right: box.right + dx,
        top: box.top + dy,
        bottom: box.bottom + dy,
      }
      if (moved.left < 10 || moved.right > vw - 10 || moved.top < 10 || moved.bottom > vh - 10) continue
      if (!inMiddle(moved) && !bodyBoxes.some((b) => rectsMeet(moved, b, 8))) return place(dx, dy)
    }
    place(0, 0)
  }

  const renderDom = (nowMs: number): void => {
    const off = isDisabled()
    const nowSec = nowMs / 1000

    // 1. Living-city Heat & Witness status pill (strictly hidden when calm or disabled)
    const hasHeat = status.heat > 0
    const hasWitness = status.witnesses.length > 0
    statusVisible = !off && (hasHeat || hasWitness)
    let changed = false
    if (statusEl) {
      changed = setHidden(statusEl, !statusVisible) || changed
      if (statusVisible) {
        if (heatBadge) {
          changed = setHidden(heatBadge, !hasHeat) || changed
          if (hasHeat) {
            changed = setData(heatBadge, 'level', String(Math.min(5, Math.max(1, Math.round(status.heat))))) || changed
            changed = setText(heatBadge, `HEAT ${Math.round(status.heat)}/5`) || changed
          }
        }
        if (witnessBadge && witnessTextEl) {
          changed = setHidden(witnessBadge, !hasWitness) || changed
          if (hasWitness) {
            const count = status.witnesses.length
            // (F is a key's: a pad has no button for it, and is not told of one. #382)
            const key = doc?.documentElement?.dataset?.input === 'pad' ? '' : ` [${formatKeyCode(SOCIAL_KEYS.defuse)}]`
            changed = setText(witnessTextEl, count > 1
              ? `${count} witnesses reporting…${key}`
              : `Witness reporting…${key}`) || changed
          }
        }
      }
    }

    // 2. Instant speech feedback pill
    const showBark = !off && barkText.length > 0 && nowMs < barkVisibleUntil
    if (barkEl) {
      changed = setHidden(barkEl, !showBark) || changed
      if (showBark) {
        changed = setData(barkEl, 'mood', barkMood) || changed
        if (barkWhoEl) changed = setText(barkWhoEl, barkSpeaker) || changed
        if (barkTextEl) changed = setText(barkTextEl, barkText) || changed
      }
    }

    // 3. Contextual RDR2-style prompt pill (strictly hidden when no target or disabled)
    const cur = off ? null : target
    promptVisible = cur !== null
    if (promptEl) {
      changed = setHidden(promptEl, !promptVisible) || changed
      if (!cur) watch(false)
      else {
        changed = setData(promptEl, 'witness', cur.isWitness ? 'true' : 'false') || changed
        if (whoEl) changed = setText(whoEl, cur.candidate.name) || changed
        const showDefuse = canDefuseActor(cur.candidate.id, nowSec)
        const showSecondary = !aside && (cur.isWitness || showDefuse)
        if (secondaryBtn && secondaryLabelEl) {
          changed = setHidden(secondaryBtn, !showSecondary) || changed
          if (showSecondary) {
            changed = setData(secondaryBtn, 'act', cur.isWitness ? 'intercept' : 'defuse') || changed
            changed = setText(secondaryLabelEl, cur.isWitness ? 'Intercept' : 'Defuse') || changed
          }
        }
        if (talkBtn) {
          const canTalk = opts.canTalk ? opts.canTalk() : Boolean(opts.openTalk || opts.onEscalateToMind)
          changed = setHidden(talkBtn, !(canTalk && !aside && isEscalatedActor(cur.candidate.id, nowSec))) || changed
        }
      }
    }
    if (changed) stale()
    if (cur) applyAvoidance(nowMs)
  }

  const showBarkLine = (who: string, text: string, mood: string, seed: number | undefined, nowMs: number): void => {
    const clean = text.trim()
    if (!clean) return
    const duration = Math.max(3800, Math.min(8500, clean.length * 65))
    barkSpeaker = who
    barkText = clean
    barkMood = mood || 'calm'
    barkVisibleUntil = nowMs + duration
    if (seed !== undefined) {
      localSpeech.set(seed, { text: clean, until: nowMs + duration })
    }
  }

  const collectCandidates = (nowMs: number): SocialCandidate[] => {
    const merged: SocialCandidate[] = []
    const seen = new Set<string>()
    const remote = opts.candidates?.() ?? []
    for (let i = 0; i < remote.length; i++) {
      const c = remote[i]
      if (!c || seen.has(c.id)) continue
      seen.add(c.id)
      merged.push(c)
    }
    for (const [id, entry] of localCandidates) {
      if (nowMs - entry.seenAt > 250) {
        localCandidates.delete(id)
        continue
      }
      if (seen.has(id)) continue
      seen.add(id)
      merged.push(entry.candidate)
    }
    return merged
  }

  /** Somebody of the page's own street as the last frame told of them, on their feet; nobody if it did not. */
  const onStreet = (id: string): SocialCandidate | undefined => {
    const local = localCandidates.get(id)
    return local && local.frame === toldIn && frames - toldIn <= 1 && !local.down ? local.candidate : undefined
  }

  /** The one just lost as they are now, or null if they are not to be greeted: gone, far off, on another floor, in a car, down or dead. */
  const stillAbout = (who: SocialTarget): SocialTarget | null => {
    const { id, remote } = who.candidate
    const me = opts.observer()
    const now = remote ? opts.candidates?.().find((c) => c?.id === id) : onStreet(id)
    if (!now || !me || opts.isAway?.(now)) return null
    const far = Math.hypot(now.at[0] - me.at[0], now.at[2] - me.at[2])
    return far > LATE_RANGE_CELLS || Math.abs(now.at[1] - me.at[1]) > SOCIAL_MAX_DY_CELLS ? null : { ...who, candidate: now, distanceCells: far, distanceM: Number((far / 10).toFixed(2)) }
  }

  const counts = (who: SocialCandidate): boolean => (who.remote ? opts.close!.standing(who) : onStreet(who.id) !== undefined) && !opts.isAway?.(who)
  /** Whether the page told of two people by this one's seed: which of them was drawn is not known. */
  const twice = (who: SocialCandidate): boolean => {
    let n = 0
    for (const list of told) for (const p of list) if (p.seed === who.seed && ++n > 1) return true
    return false
  }
  /** Somebody close beside the runner whom the cone leaves out (#2061), when it has nobody: seen in the picture, and nothing else wants the keys. */
  const beside = (close: SocialClose, obs: SocialObserver, near: readonly SocialCandidate[], held: string | null, nowMs: number): SocialTarget | null => {
    // (Where they are drawn: the street may have them elsewhere, as while they walk back to their place.)
    const here: SocialCandidate[] = []
    for (const d of near.length ? close.drawn() : []) {
      const id = d.who ?? `local:${d.seed}`, who = near.find((c) => c.id === id)
      if (who) here.push({ ...who, at: d.at })
    }
    if (!here.length) return null
    const eye = close.eye(), found = closeInPicture(obs, here, eye, held, counts)
    if (!found) return null
    const who = found.candidate
    // (G is still for whoever the cone has just lost: nobody else comes up under that press, #3216.)
    if (lost && lost.target.candidate.id !== who.id && nowMs - lost.at < LATE_GREETING_MS) return null
    // (Nor where the prompt would name a key that is something else's now: a thing in the hand or in reach, or offered.)
    if (opts.suppressKey?.(actions.codeOf('grab')) || opts.suppressKey?.(SOCIAL_KEYS.antagonize)) return null
    return !(!who.remote && twice(who)) && close.clear(eye.eye, who.at) ? found : null
  }

  /** Who has the prompt as a key goes down: nobody, if the one beside the runner has fallen, got into a car or gone since the frame. */
  const atPress = (): SocialTarget | null => (aside && target && !counts(target.candidate) ? null : target)

  // Push a non-solid mode on `input` so G/H/F only trigger when a target is actively locked, and G for a moment after.
  const popInput = opts.input?.push({
    name: 'social',
    key(code, e) {
      const cur = atPress()
      if (e?.repeat || isDisabled() || (!cur && !lost)) return false
      if (opts.suppressKey?.(code)) return false
      if (!cur) {
        if (!lost || !actions.matches('grab', code) || clock() - lost.at >= LATE_GREETING_MS) return false
        const late = stillAbout(lost.target)
        // (One press, whoever is left to greet: the next is the page's own.)
        lost = null
        if (late) void self.act('greet', late)
        return true
      }
      if (actions.matches('grab', code)) {
        // (Somebody the cone has just lost and who is beside the runner now: this was the one press for them.)
        lost = null
        void self.act('greet')
        return true
      }
      if (code === SOCIAL_KEYS.antagonize) {
        void self.act('antagonize')
        return true
      }
      if (code === SOCIAL_KEYS.defuse && !aside) {
        const nowSec = clock() / 1000
        if (cur.isWitness) {
          void self.act('intimidate')
          return true
        }
        if (canDefuseActor(cur.candidate.id, nowSec)) {
          void self.act('defuse')
          return true
        }
      }
      return false
    },
  }) ?? null

  const unsubActions = actions.onChange(() => {
    if (greetKbdEl) greetKbdEl.textContent = actions.glyph('grab', 'keyboard')
    if (secondaryKbdEl) secondaryKbdEl.textContent = formatKeyCode(SOCIAL_KEYS.defuse)
    stale()
    renderDom(clock())
  })

  const applyCitySnapshot = (raw: Record<string, unknown>, nowMs: number): CityStatus => {
    const heat = Number.isFinite(raw.heat) ? Math.max(0, Number(raw.heat)) : 0
    const witnesses = Array.isArray(raw.witnesses)
      ? (raw.witnesses as WitnessInfo[]).filter((w) => w && typeof w.witnessId === 'string')
      : []
    const moodObj = (raw.mood && typeof raw.mood === 'object' ? raw.mood : {}) as Record<string, unknown>
    status = {
      heat,
      witnesses,
      dominantMood: typeof moodObj.dominant === 'string' ? moodObj.dominant : 'calm',
      panicRatio: Number.isFinite(moodObj.panicRatio) ? Number(moodObj.panicRatio) : 0,
      updatedAt: nowMs,
    }
    witnessSet = new Set(witnesses.map((w) => w.witnessId))
    return status
  }

  const self: SocialController = {
    get target() { return target },
    get status() { return status },
    get lastResult() { return lastResult },
    get promptVisible() { return promptVisible },
    get statusVisible() { return statusVisible },
    get root() { return root },

    setCityStatus(next) {
      const nowMs = clock()
      status = {
        heat: next.heat ?? status.heat,
        witnesses: next.witnesses ?? status.witnesses,
        dominantMood: next.dominantMood ?? status.dominantMood,
        panicRatio: next.panicRatio ?? status.panicRatio,
        updatedAt: next.updatedAt ?? nowMs,
      }
      witnessSet = new Set(status.witnesses.map((w) => w.witnessId))
      renderDom(nowMs)
    },

    observeLocal(list) {
      const nowMs = clock()
      const obs = opts.observer()
      if (toldIn !== frames) told.length = 0
      toldIn = frames
      if (!isDisabled() && obs) {
        if (opts.close && !destroyed) told.push(list)
        // Refresh nearby local pedestrians within 90 cells (9 m) for target-lock scanning.
        const distLabel = opts.district?.() ?? ''
        for (let i = 0; i < list.length; i++) {
          const p = list[i]
          if (p.inCar) { localCandidates.delete(`local:${p.seed}`); continue }
          const dx = p.at[0] - obs.at[0]
          const dz = p.at[2] - obs.at[2]
          if (dx * dx + dz * dz > 90 * 90) { localCandidates.delete(`local:${p.seed}`); continue }
          // Guard against observing the player's own figure at the exact observer origin.
          if (dx * dx + dz * dz < 4) continue
          const id = `local:${p.seed}`
          localCandidates.set(id, {
            seenAt: nowMs,
            frame: frames,
            // (Up to 0.3 they are sitting up, people.ts.)
            down: (p.down ?? 0) > 0.3,
            candidate: {
              id,
              name: p.name?.trim() || 'Resident',
              at: p.at,
              remote: false,
              seed: p.seed,
              district: distLabel,
            },
          })
        }
      }
      // Inject active 0 ms speech pills directly onto local Person figures for 3D overhead rendering.
      if (localSpeech.size > 0) {
        for (let i = 0; i < list.length; i++) {
          const p = list[i]
          const line = localSpeech.get(p.seed)
          if (!line) continue
          if (nowMs >= line.until) {
            localSpeech.delete(p.seed)
            continue
          }
          if (!p.says) (p as { says?: string }).says = line.text
        }
      }
    },

    speechFor(seed, nowMs = clock()) {
      const line = localSpeech.get(seed)
      if (!line) return ''
      if (nowMs >= line.until) {
        localSpeech.delete(seed)
        return ''
      }
      return line.text
    },

    frame(nowMs = clock()) {
      if (destroyed) return
      if (isDisabled()) {
        localCandidates.clear()
        told.length = 0
        target = null
        lost = null
        lastObsAt = null
        renderDom(nowMs)
        return
      }
      const obs = opts.observer()
      if (obs && lastObsAt) {
        const jump = Math.hypot(obs.at[0] - lastObsAt[0], obs.at[1] - lastObsAt[1], obs.at[2] - lastObsAt[2])
        if (jump > 120) {
          localCandidates.clear()
          target = null
          lost = null
          barkText = ''
          barkVisibleUntil = 0
        }
      }
      lastObsAt = obs ? [obs.at[0], obs.at[1], obs.at[2]] : null
      frames++
      const held = target?.candidate.id ?? null, had = aside ? null : target
      const near = obs ? collectCandidates(nowMs) : []
      target = obs ? selectSocialTarget(obs, near, { witnessIds: witnessSet }) : null
      if (target) lost = null
      else if (had) lost = { target: had, at: nowMs }
      aside = false
      if (!target && obs && opts.close) {
        target = beside(opts.close, obs, near, held, nowMs)
        aside = target !== null
      }
      renderDom(nowMs)
    },

    pollCity() {
      if (destroyed || !opts.world) return Promise.resolve(null)
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return Promise.resolve(null)
      if (pollInFlight) return pollInFlight
      pollInFlight = (async () => {
        try {
          const res = await opts.world!.fetch(`${opts.world!.base}/city`)
          if (destroyed || !res.ok) return null
          const json = await res.json() as Record<string, unknown>
          if (destroyed) return null
          const next = applyCitySnapshot(json, clock())
          // Re-evaluate target witness flag & render status pill immediately.
          if (target) {
            target = { ...target, isWitness: !aside && witnessSet.has(target.candidate.id) }
          }
          renderDom(clock())
          return next
        } catch {
          return null
        } finally {
          pollInFlight = null
        }
      })()
      return pollInFlight
    },

    async act(action, explicit) {
      if (destroyed) return null
      const locked = explicit ?? target
      if (!locked) return null
      const nowMs = clock()
      const nowSec = nowMs / 1000
      const c = locked.candidate
      const district = c.district || opts.district?.() || 'downtown'
      const weather = opts.weather?.() ?? 'clear'
      const seed = ++seedCounter
      const seq = ++actSeq

      // 1. Instant 0 ms local resolution (authoritative offline; instant preview online).
      const localRes = barks.interact({
        actorId: c.id,
        subjectId: opts.world?.me ?? 'player',
        action,
        district,
        weather,
        now: nowSec,
        seed,
      })

      if (action === 'antagonize') {
        antagonized.set(c.id, nowSec + ESCALATION_WINDOW_SEC)
      } else if (action === 'defuse' || action === 'apologize' || localRes.bark.outcome === 'defused') {
        antagonized.delete(c.id)
      }

      const localOutcome: SocialResult = {
        actorId: c.id,
        name: c.name,
        action,
        bark: localRes.bark,
        trust: localRes.trust,
        mood: localRes.bark.mood,
        intercepted: action === 'intimidate' && locked.isWitness,
        escalateToMind: localRes.bark.escalateToMind,
        remote: false,
      }

      showBarkLine(c.name, localRes.bark.text, localRes.bark.mood, c.seed, nowMs)
      if (localOutcome.escalateToMind) {
        escalated.set(c.id, nowSec + ESCALATION_WINDOW_SEC)
      }
      lastResult = localOutcome
      renderDom(nowMs)

      // 2. If offline or targeting a local SF pedestrian, we're done in 0 ms!
      if (!opts.world || !c.remote) {
        if (/\b(?:ha(?:ha)+|heh)\b/i.test(localRes.bark.text)) opts.onLaugh?.(c.at)
        if (localOutcome.escalateToMind) {
          opts.onEscalateToMind?.(locked, localOutcome)
        }
        return localOutcome
      }

      // 3. Shared world: authoritative `POST /world/social` round-trip.
      try {
        const res = await opts.world.fetch(`${opts.world.base}/social`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            by: opts.world.me,
            actorId: c.id,
            action,
            seed,
            ...(district ? { district } : {}),
          }),
        })
        if (destroyed || seq !== actSeq) return null
        if (!res.ok) return localOutcome
        const data = await res.json() as {
          actorId?: string
          name?: string
          action?: SocialAction
          bark?: LocalBark
          trust?: number
          mood?: string
          intercepted?: boolean
          escalateToMind?: boolean
        }
        if (destroyed || seq !== actSeq) return null
        const authBark: LocalBark = data.bark ?? localRes.bark
        const authResult: SocialResult = {
          actorId: data.actorId ?? c.id,
          name: data.name ?? c.name,
          action: data.action ?? action,
          bark: authBark,
          trust: Number.isFinite(data.trust) ? Number(data.trust) : localRes.trust,
          mood: data.mood ?? authBark.mood,
          intercepted: data.intercepted === true,
          escalateToMind: data.escalateToMind === true,
          remote: true,
        }
        lastResult = authResult
        showBarkLine(authResult.name, authBark.text, authResult.mood, c.seed, clock())
        if (/\b(?:ha(?:ha)+|heh)\b/i.test(authBark.text)) opts.onLaugh?.(c.at)
        if (authResult.intercepted) {
          witnessSet.delete(c.id)
          status = {
            ...status,
            witnesses: status.witnesses.filter((w) => w.witnessId !== c.id),
          }
          if (target && target.candidate.id === c.id) {
            target = { ...target, isWitness: false }
          }
        }
        if (authResult.escalateToMind) {
          escalated.set(c.id, clock() / 1000 + ESCALATION_WINDOW_SEC)
          opts.onEscalateToMind?.(locked, authResult)
        }
        renderDom(clock())
        // Refresh live city telemetry after witness interception or high-tension escalation.
        if (authResult.intercepted || authResult.escalateToMind) {
          void self.pollCity()
        }
        return authResult
      } catch {
        return destroyed || seq !== actSeq ? null : localOutcome
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      popInput?.()
      unsubActions()
      watch(false)
      statusEl?.remove()
      barkEl?.remove()
      promptEl?.remove()
      localCandidates.clear()
      localSpeech.clear()
      antagonized.clear()
      escalated.clear()
      target = null
      promptVisible = false
      statusVisible = false
    },
  }

  // Start lightweight `/world/city` polling ONLY on shared worlds.
  if (opts.world && pollMs > 0) {
    pollTimer = setInterval(() => {
      if (!isDisabled()) void self.pollCity()
    }, pollMs)
    if (typeof pollTimer === 'object' && pollTimer && 'unref' in pollTimer) {
      ;(pollTimer as { unref(): void }).unref()
    }
  }

  return self
}
