// Engine plugins (#264, the WORKSHOP lane): something new a rule can hear or do, as a folder that a running game
// picks up. A rule is text from anyone and runs in a box; a plugin is the engine's own code, from this checkout's
// `plugins/` folder and from nowhere else: no request carries one, and no model's or person's text becomes one.
//
//   plugins/<name>/world.ts    what the world's process needs: one file, `export default (world) => ({does, ...})`
//   plugins/<name>/page.ts     what a page needs, if anything: `export default (page) => ({state, once, close})`
//   plugins/<name>/guide.txt   its lines of the guide (the RULES part): what a model writes rules from
//   plugins/<name>/check.ts    its check: `node plugins/<name>/check.ts`, run by `node test/all.mjs --only plugins`
//
// world.ts and check.ts may each be JavaScript instead (world.mjs, check.mjs), never both.
//
// The world's side (`world.ts`). The function is given the world's doors and answers with any of:
//   does      {name: (rule, want, now, wrong) => {}}   what a rule may ask for: `world.<name>({fields})` in a rule
//             comes here as `want`. Check every field as if it came from a stranger: it did.
//   dropped   (ruleId) => {}   a rule was taken out: forget what was its
//   state     () => any        what to hand the next version of this plugin when it is picked up again (`world.was`)
//   close     () => {}         it is being replaced or taken away: stop timers
//   recored   () => {}         the core was swapped for another build (serve.ts `coreLook`): set again what was set in it
// The doors (`world`): builds (rules/built.ts), core() (the core's exports, as they are now: ask each time, never keep it), folk (everyone with a body, by name), living(id) (a living thing's current position, or null), text (cleans what someone wrote), tell (says where a
// body is to pages), release (lets a taken resident go), look and stand (the world's cells), tall, happen(event, e)
// (every rule that listens hears it), hear(ruleId, event, e) (one rule hears it), pages.state(any) (this plugin's
// page side on every page is given it, late joiners too: latest wins) and pages.once(any) (given to pages there now,
// kept for nobody), and was (what the last version handed on).
//
// Picked up while the game runs: the server reads the folder again when told (`POST /plugins/look`, which carries
// nothing), each world's process imports what changed (by the hash of its text, so the module is new to Node) and
// swaps its entries in, and each page imports the page side when the world's stream says so. A plugin that does
// not load leaves the version that was there in place, and says why (`GET /plugins`).
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Does, World, WorldPlugin } from './plugins/doors.ts'
import type { CoreBuild, OpenWorld, PluginFound, PluginLoad } from './serve/world-host.ts'

const NAME = /^[a-z0-9][a-z0-9-]{0,23}$/, DOES = /^[a-z][a-zA-Z0-9]{0,23}$/
/** The most plugins a server looks at, and the most guide text one may add (characters). */
const PLUGINS_MOST = 64, GUIDE_MOST = 6000
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12)

/** A plugin folder's module by its stem, `.mjs` or `.ts`; null without one. Both at once is a mistake: throws. */
export function moduleOf(folder: string, stem: string): string | null {
  const there = [`${stem}.mjs`, `${stem}.ts`].filter((file) => existsSync(join(folder, file)))
  if (there.length > 1) throw new Error(`it has both ${there.join(' and ')}: delete one`)
  return there[0] ?? null
}

/** For the server: the plugins in a folder as they are on disk now: [{name, world, page, guide}], world and page the hash of each side's text ('' if it has none). */
export function found(dir: string): PluginFound[] {
  const out: PluginFound[] = []
  if (!existsSync(dir)) return out
  let active = 0
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.') || !statSync(join(dir, name)).isDirectory()) continue
    const read = (file: string) => { try { return readFileSync(join(dir, name, file), 'utf8') } catch { return null } }
    let module: string | null = null, both = ''
    try { module = moduleOf(join(dir, name), 'world') } catch (e) { both = (e as Error).message }
    const world = read(module ?? 'world.ts'), page = read('page.ts'), guide = (read('guide.txt') ?? '').replace(/\s+$/, '')
    if (world === null && page === null) continue
    if (!NAME.test(name)) {
      out.push({ name: name.slice(0, 48), world: '', page: '', guide: '', error: 'a plugin folder name is lower-case letters, digits and dashes, up to 24' })
      continue
    }
    if (active >= PLUGINS_MOST) {
      out.push({ name, world: '', page: '', guide: '', error: `too many plugins: at most ${PLUGINS_MOST} are loaded` })
      continue
    }
    active++
    const p = { name, world: world === null ? '' : hash(world), page: page === null ? '' : hash(page), guide: guide.slice(0, GUIDE_MOST), error: '' }
    // One file a side: a helper beside it would not be new to Node when the plugin is picked up again.
    if (both) p.error = both
    else if (world !== null && /(from|import)\s*\(?\s*['"]\.\//.test(world)) p.error = `${module} imports a file from its own folder: a plugin\'s world side is one file (it may import from the engine: ../../)`
    else if (guide.length > GUIDE_MOST) p.error = `guide.txt is ${guide.length} characters and may be at most ${GUIDE_MOST}`
    // The guide's reader (make/rules.ts) drops lines that begin POST or GET, and ends RULES at a line of capitals.
    else if (guide && guide.split('\n').some((l) => /^\s*(POST|GET) /.test(l) || /^[A-Z][A-Z ]*[A-Z]$/.test(l) || !l.trim())) p.error = 'guide.txt has a blank line, a heading in capitals or a line that begins POST or GET: a model writing rules would not be shown it'
    out.push(p)
  }
  return out
}

/** What a plugin's world side says to its page side: its state (the latest wins), something said once, or that the plugin is gone. */
export interface PluginSays { plugin: string; state?: unknown; once?: unknown; gone?: true }
/** What a rule may ask for, by name. It is the world's own table, whose entries may ask more of a rule than a plugin's do: here names are only put in and taken out. */
export interface DoesTable { keys(): Iterable<string>; set(name: string, does: Does[string]): unknown; delete(name: string): unknown }
/** What `plugger` is given of the world. */
export interface PluggerOptions { does: DoesTable; dir: string; doors: Omit<World, 'pages' | 'was'>; post: (said: { page: PluginSays }) => void }
/** A plugin's default export (`world.ts`). */
type Factory = (world: World) => WorldPlugin | null | undefined
/** What a plugin answered with, and the names it adds to `does`. */
interface Made { api: WorldPlugin; names: string[] }
/** A plugin that is in: its version, and how it was made. */
interface Loaded extends Made { v: string; factory: Factory }

/**
 * For a world's process: what loads plugins into it and swaps them while it runs.
 * @param does   the table of what a rule may ask for (world.ts): plugins add to it, and may not take a name that is there
 * @param dir    the plugins folder
 * @param doors  what a plugin is given of the world (above), but for `pages` and `was`
 * @param post   says something to the server
 */
export function plugger({ does, dir, doors, post }: PluggerOptions) {
  /** By name: the version, how it was made, what it answered with, and the names it added to `does`. */
  const loaded = new Map<string, Loaded>()
  const builtin = new Set(does.keys())
  const make = (name: string, factory: Factory, was: unknown): Made => {
    const api = factory({ ...doors, was, pages: { state: (state: unknown) => post({ page: { plugin: name, state } }), once: (once: unknown) => post({ page: { plugin: name, once } }) } }) ?? {}
    const names = Object.keys(api.does ?? {})
    for (const n of names) {
      if (!DOES.test(n) || typeof api.does![n] !== 'function') throw new Error(`"${String(n).slice(0, 24)}" is not a name and a function: does is {name: (rule, want, now, wrong) => {}}`)
      if (builtin.has(n) || [...loaded].some(([other, l]) => other !== name && l.names.includes(n))) throw new Error(`"${n}" is already something a rule can do here`)
    }
    return { api, names }
  }
  const put = (name: string, v: string, factory: Factory, made: Made) => { for (const n of made.names) does.set(n, made.api.does![n]); loaded.set(name, { v, factory, ...made }) }
  const take = (name: string): unknown => { const old = loaded.get(name); if (!old) return undefined; let was: unknown; try { was = old.api.state?.(); old.api.close?.() } catch { /* its own trouble */ } for (const n of old.names) does.delete(n); loaded.delete(name); return was }
  return {
    /** The plugins as they should now be: [{name, v}]. What changed is imported and swapped in, what is gone is taken out. Answers how each went: [{name, v, does, ms, error}]. */
    async load(list: readonly { name: string; v: string }[]): Promise<(PluginLoad & { name: string })[]> {
      const out: (PluginLoad & { name: string })[] = []
      for (const name of [...loaded.keys()]) if (!list.some((p) => p.name === name)) { take(name); post({ page: { plugin: name, gone: true } }) }
      for (const { name, v } of list) {
        const old = loaded.get(name), began = performance.now()
        if (old?.v === v) { out.push({ name, v, does: old.names, ms: 0, error: '' }); continue }
        let error = ''
        try {
          const file = moduleOf(join(dir, name), 'world') ?? 'world.ts'
          // (Any module may be there: that this is a function is seen on the next line, and what it answers with by `make`.)
          const factory: Factory = (await import(`${pathToFileURL(join(dir, name, file)).href}?v=${v}`)).default
          if (typeof factory !== 'function') throw new Error(`${file} has no default export that is a function`)
          // The old one hands on what it has and makes way; if the new one cannot be made, the old one is made again.
          const was = take(name)
          try { put(name, v, factory, make(name, factory, was)) } catch (e) { if (old) put(name, old.v, old.factory, make(name, old.factory, was)); throw e }
        } catch (e) { error = String((e as Error | null)?.message ?? e).slice(0, 300) }
        const now = loaded.get(name)
        out.push({ name, v: now?.v ?? '', does: now?.names ?? [], ms: Number((performance.now() - began).toFixed(1)), error })
      }
      return out
    },
    /** The core was swapped for another build: each plugin that set something in the old one sets it in the new. */
    recored() { for (const l of loaded.values()) try { l.api.recored?.() } catch { /* its own trouble */ } },
    /** A rule was taken out: each plugin forgets what was its. */
    dropped(ruleId: string) { for (const l of loaded.values()) try { l.api.dropped?.(ruleId) } catch { /* its own trouble */ } },
  }
}

/** How the swap of the core went in one realm: `error` says why it was not done. */
export interface RealmSwapped extends Omit<Awaited<ReturnType<OpenWorld['swap']>>, 'all'> { realm: string; all?: number }

// Swapping drops moving bodies. On retry or rollback, leave each realm
// already running these bytes alone, including its pending page receipts.
export async function swapChangedRealms(realms: ReadonlyMap<string, { id: string; world: Pick<OpenWorld, 'coreVersion' | 'swap' | 'notifyCore'> | null }>, build: CoreBuild) {
  const worlds: RealmSwapped[] = []
  for (const r of realms.values()) if (r.world && r.world.coreVersion !== build.core) {
    const world = r.world, went = await world.swap(build.bytes)
    worlds.push({ realm: r.id, ...went })
    if (!went.error) world.notifyCore(build)
  }
  return worlds
}
