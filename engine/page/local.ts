// A realm this page runs alone (#450): no page server, no world's process. Its record is in the page itself, a
// `<script type="application/json" id="realm">` that the static folder's build writes (sf/build.mjs, from
// sf/realm.json), so that a host of plain files serves it and nothing is asked for before the page knows where it is.
// A realm the server keeps (realms.ts, link.ts) says the same things of itself: a name, where one arrives, how it
// looks. A local realm adds which world it is (`world`) and what its visitors may do (`rules`).
//
// The rules are the realm's, not the address's: nothing in the query string turns them back on.
import type { Realm } from './link.ts'
import type { SignsFile } from './boards.ts'
import type { PackConfig } from './pack.ts'

export interface Rules {
  /**
   * Whether anything here may ask a model: making from words or pictures, a thing made drivable, rules and realms
   * written, people who answer by thinking, spells by prompt, the workshop's sessions. Off, the page never learns of a
   * helper (ask.ts) and shows no bar to type a wish on. Stage 2 of #450 turns it on for the realm's admin.
   */
  models: boolean
  /**
   * Whether a visitor here may make things in the page itself (#526, page/maker.ts): from what is kept, and with a model
   * another lane connects (`engine.making.model`). No helper and no world's server: only this page's own world. Absent
   * or false: off. `"preview"`: on only where the address has `?making=1`. True: on. It says nothing of `models`.
   */
  making?: boolean | 'preview'
  /**
   * Whether a visitor here may join a world on someone else's machine (#526, door.ts), and through which master
   * server it is found. A host learns the address of whoever joins it, and what it sends is drawn on this page, so a
   * link alone must never take a visitor into one. Absent or false: off, whatever the address says. `"preview"`: only
   * where the address has `?lobbies=1`, and then the master is the one the address names (`?master=`). `{ master }`:
   * on, through that master and no other.
   */
  lobbies?: false | 'preview' | { master: string }
}

export interface Local extends Realm {
  roadMaterial?: string
  id: string
  /** Which world it is: `bay` as `?bay=` says it (bay.ts). */
  world?: { bay?: string }
  rules: Rules
  /** Where people who join a server stand when its host names no place (#526, arrival.ts): a column (cells) and a facing (radians). */
  meet?: { at: [number, number]; yaw: number }
  /** Living things from a kept library, set down where the realm begins: each an address beside the page (sf/kept.mjs writes them). */
  kept?: { file: string; at: [number, number, number]; yaw?: number; /** Set down at the kerb of a street near `at`, not at it (main.ts `kerbside`). */ kerb?: boolean }[]
  /** Where the world's tiles come from: a release pointer beside the page (sf/release.md), read once a page load. */
  release?: string
  /** Build-inlined release pointer (sf/build.mjs), eliminating the cold-boot current.json RTT before manifest fetch. */
  pinned?: { version: number; release: string; manifest: string; rulesSha256?: string; buildings?: 1; /** A trial (sf/build.mjs `--houses`, `--traits`): its rules hold other houses than the release's, on purpose. Nothing with it ships. */ trial?: 1 }
  /** The eye's angle from top to bottom, degrees, where the address does not say. */
  fov?: number
  /**
   * Where the picture is taller than wide (a phone held upright, as the page opens), how the arrival looks instead:
   * its turn and tilt, radians, and its lens, degrees. Such a picture sees a strip a third as wide of what a wide one
   * does, and a realm whose first view is framed for a wide one may want that strip somewhere else.
   */
  upright?: { yaw?: number; pitch?: number; fov?: number }
  /** How far the picture is turned about the look, degrees clockwise: a photograph's camera has it (#423). */
  roll?: number
  /** The far model (far.ts): the folder beside the page its far.json is in. */
  far?: string
  /**
   * The realm's air (#450, march.ts `Air`): haze and cloud against the town's own, its sky by day, and the sun and
   * grade of the afternoon it is seen in until the hour is set. The SF realm's is the landing photograph's (#423).
   */
  air?: { haze?: number; clouds?: number; sky?: { zenith: [number, number, number]; horizon: [number, number, number] }; sun?: [number, number, number]; grade?: [number, number] }
  /** Its billboards and the banner its plane tows (boards.ts): sf/boards.json, put here by the build. */
  signs?: SignsFile
  /** The SHA-256 of the core this page's build came with, by which it knows whether a downloaded city can be played on it (offline.ts `openInstalledCity`). */
  core?: string
  /** Street life (street.ts): where its graphs of each square (`life/index.json`) and its kept vehicles (`cars/index.json`) are, beside the page. Its people take the place of the town's residents.
   * `junctions` names the city's junction graph among the bay's files (bay.ts `bayFile`; sf/build.mjs writes it), which a race asks for. */
  street?: { life: string; cars: string; junctions?: string }
  /** The release includes a complete packed San Francisco resident roster. */
  residentSkins?: boolean
  /** The packed character the player wears by default (#1059), when the release ships it: `sf-resident-roster.ts` `SF_PLAYER_SKIN`. */
  playerAvatar?: string
  /** Embedded Bay metadata (sf/build.mjs): landmarks and road-mark square table, avoiding extra Worker requests on load. */
  bay?: { heroes?: unknown[]; marksSquares?: string; /** Landmarks' far tiles that ship with the page (far-own.ts). */ far?: unknown[]; /** The landing alone (sf/landing.mjs), whose files are cut to what it shows of a rebuilt city: the digest of each, in place of the release's. */ cut?: Record<string, string>; /** The landing's as well: the few of the release's generated buildings its view can show, which its own rules end in. */ houses?: { bytes: number; sha256: string } }
  /** Release packs (sf/build.mjs, pack.ts): bundled small files under the release's packs/ folder. */
  packs?: PackConfig
  /** Shipped 5-tier sculpted VLOD1 vehicle packages under `sculpted/` (sf/build.mjs --sculpted-dir, #2161). */
  sculpted?: readonly {
    readonly id: string
    readonly format: 'vlod1'
    readonly base: { readonly url: string; readonly sha256: string; readonly bytes: number }
    readonly hi: { readonly url: string; readonly sha256: string; readonly bytes: number }
    readonly lods?: readonly { readonly url: string; readonly sha256: string; readonly bytes: number }[]
    readonly understructure?: { readonly url: string; readonly sha256: string; readonly bytes: number }
    readonly fit?: number
  }[]
  /** Git commit SHA of this realm build (sf/build.mjs), for tying telemetry & feedback to a deployed commit. */
  commit?: string
}

/** Rules where a page is in no local realm: as the engine's page always was. */
// The engine's own page is whoever runs it: a lobby is joined through the master its address names.
const OPEN: Rules = { models: true, making: false, lobbies: 'preview' }

function read(): Local | null {
  // A worker has no page: it is told what it needs in its own address (bay.ts `BAY`).
  const tag = typeof document === 'undefined' ? null : document.getElementById('realm')
  if (!tag?.textContent) return null
  const realm = JSON.parse(tag.textContent) as Local
  // Rules left unsaid are off: a realm turns on what it allows.
  realm.rules = { models: realm.rules?.models === true, making: realm.rules?.making === true ? true : realm.rules?.making === 'preview' ? 'preview' : false, lobbies: realm.rules?.lobbies === 'preview' ? 'preview' : typeof realm.rules?.lobbies === 'object' && realm.rules.lobbies && typeof realm.rules.lobbies.master === 'string' ? { master: realm.rules.lobbies.master } : false }
  return realm
}

/** The realm this page runs alone, or null where it is the engine's own page or a view of a world the server keeps. */
export const LOCAL: Local | null = read()
/** Set on the assembled public game by deploy/assemble.mjs. A URL cannot opt out of it. */
export const PUBLIC_RELEASE = typeof document !== 'undefined' && document.documentElement?.dataset?.publicRelease !== undefined

/** The public realm ignores server entry points and developer controls in shared links. */
export function realmQuery(search = location.search): URLSearchParams {
  const query = new URLSearchParams(search)
  if (PUBLIC_RELEASE) for (const key of ['shared', 'realm', 'boards', 'debug', 'status', 'headless', 'scenario']) query.delete(key)
  query.delete('join')
  if (JOIN) query.set('join', JOIN)
  return query
}

/** What this page may do: the local realm's rules, or everything. */
const realmRules = LOCAL?.rules ?? OPEN
// (On the public game a server is found through the master its deploy names (deploy/assemble.mjs), or not at all: a
// preview's rule, which reads the master from the address, is off there.)
export const RULES: Rules = PUBLIC_RELEASE && realmRules.lobbies === 'preview' ? { ...realmRules, lobbies: false } : realmRules
/** Whether this page makes things itself (`Rules.making`): the one place the address is read for it, and only for a preview. */
export const MAKING = RULES.making === true || (RULES.making === 'preview' && typeof location !== 'undefined' && new URLSearchParams(location.search).get('making') === '1')
/**
 * The master server a lobby is found through from this page (`Rules.lobbies`), or null where none may be joined. The
 * one place the address is read for it: in a realm's preview only with `?lobbies=1`; on the engine's own page always.
 */
export const MASTER: string | null = (() => {
  const l = RULES.lobbies
  if (!l) return null
  if (l !== 'preview') return l.master
  if (typeof location === 'undefined') return null
  const q = new URLSearchParams(location.search)
  return LOCAL && q.get('lobbies') !== '1' ? null : q.get('master')
})()
/**
 * Whether that master is one the address named, in a realm (a preview): not this site's, so whoever follows a link
 * here has not chosen it. Nothing is asked of it, or of a server found through it, until the visitor says so (main.ts).
 */
export const MASTER_NAMED = LOCAL !== null && RULES.lobbies === 'preview' && MASTER !== null

/**
 * The three words a server is known by, as the end of a link a friend sent: `/foggy-pelican-trolley`, which the site
 * serves this page at (deploy/public-routes.mjs `phraseRedirects`), or null where a path is something else. The same
 * shape the master gives them (services/master/src/phrase.rs). Typed by hand they may come with capitals or a last slash.
 */
export function phraseAt(path: string): string | null {
  const words = path.replace(/^\/|\/$/g, '').toLowerCase()
  return /^[a-z]{2,11}-[a-z]{2,11}-[a-z]{2,11}$/.test(words) ? words : null
}
/**
 * The server this page was opened to join (#2386), by its phrase, or null: from the page's own address, or `?join=` on a
 * page served somewhere else. Null where no server may be joined, so such a link just opens the city.
 */
export const JOIN: string | null = MASTER === null || typeof location === 'undefined' ? null
  : phraseAt(location.pathname) ?? phraseAt(new URLSearchParams(location.search).get('join') ?? '')
