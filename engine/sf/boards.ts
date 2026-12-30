// The SF realm's billboards as data (#450): sf/boards.json says where each board stands, what it is and what it shows
// (page/boards.ts `SignsFile`), and sf/build.ts puts it in the page's record. This is the tool that file is made with.
//
//   node sf/boards.ts edit [--port 5935] [--no-build] [--dist dist-sf]
//       Builds the realm, serves it and prints an address ending `?boards=edit`: the realm with a panel to add a
//       board on the roof one is looking at (or on the next roof the rule proposes), to move, turn, size and word it,
//       and to save. Every change is seen at once; `save` writes sf/boards.json here and into the served page, so a
//       reload shows the file as it is.
//   node sf/boards.ts propose [--count 6] [--no-build]
//       Prints the roofs the rule proposes from the park's camera (level roof, at its edge, seen whole, facing the
//       eye), best first, as records without an id or content. An offer: nothing is written.
//   node sf/boards.ts seat <logo's id> --pixel x,y [--along metres] [--under 1.5] [--dist dist-sf]
//       Seats a logo on a tower of the skyline: on the wall of the far model seen at that pixel of the first picture
//       (1280 x 720, from the park), under the wall's top, in the middle of its level run, flush with it (30 cm proud
//       of its outermost part). Worked out from the built release's far tiles as files (sf/far/strike.ts), written to
//       sf/boards.json as the logo's `at`, `turn` and `building`, with how the wall lies behind the sign. No GPU.
//   node sf/boards.ts seat <logo's id> --roof --pixel x,y [--back 5] [--along metres]
//       Stands a logo on the roof of the tower seen at that pixel, `back` metres behind the wall it shows, turned to
//       face the park (`mount: "roof"`): a sign on a roof may be taller than the tower's wall is wide.
//   node sf/boards.ts check
//       Says what is wrong with sf/boards.json, if anything.
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Board } from '../page/boards.ts'

/**
 * A board as a file holds it, before `wrong` has looked at it: any field may be missing or of another kind. A field that
 * is compared at once is typed as what it is compared with; the rest are asked what they are first.
 */
export interface BoardRecord {
  /** The seat it stands on, and its seats by name: what each says is in SEAT. */
  on?: string
  roofs?: Record<string, object>
  id: string
  name: string
  type: string
  building: unknown
  at: unknown
  facing: number
  turn?: unknown
  mount?: string
  search?: number
  logo?: unknown
  /** One number, but for a digital board's [wide, high]. */
  size: number
  letters?: string
  content?: { text?: unknown; image?: unknown }
  colors?: { ground?: unknown; ink?: unknown }
  to?: unknown
  does?: unknown
  stand?: unknown
  upright?: { at?: unknown; size?: number; turn?: unknown }
  [field: string]: unknown
}
/** A banner's plane as a file holds it, before `wrong` has looked at it. */
export interface BannerRecord {
  id?: string
  content?: { text?: unknown; image?: unknown }
  around: unknown
  /** One number, or [half its length, half its breadth]. */
  radius: number
  height: number
  speed: number
  size: unknown
  dir?: unknown
  accent?: number
  upright?: object
}
/** sf/boards.json as it is on the disk, or as the page saved it, before `wrong` has looked at it. */
export interface SignsRecord { version: number; banner?: BannerRecord; banners?: BannerRecord[]; boards: BoardRecord[] }
/** A logo's board: it always has a mark, and one number for its size (`wrong`). */
type LogoBoard = Board & { logo: string; size: number }

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const FILE = join(root, 'sf', 'boards.json')
const arg = <F extends string | null | undefined = undefined>(name: string, fallback?: F): string | F => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback as F }
const has = (name: string) => process.argv.includes(`--${name}`)

/** What says where a board stands: a board with seats of its own (`roofs`) takes these from the one it is `on`. */
const SEAT = ['building', 'at', 'facing', 'turn', 'size', 'letters', 'lift', 'stand', 'upright']
/**
 * The file as the page has it: each board with seats of its own (`"on": "<seat>"`, `"roofs": { "<seat>": { building,
 * at, facing, … } }`) standing on the one it is on, and nothing of the others. Moving such a board back to a roof it
 * stood on before is one line: its `on`.
 */
export function seated<F extends { boards: { id: string; on?: string; roofs?: Record<string, object> }[] }>(file: F): F {
  if (!Array.isArray(file?.boards)) return file
  return { ...file, boards: file.boards.map((b) => { if (b?.on === undefined) return b; const { on, roofs, ...own } = b; return { ...own, ...(roofs?.[on] ?? {}) } }) }
}
/** A file the page saved (seated), put back as the file on disk has it: a board with seats keeps them, and what was changed of where it stands goes to the seat it is on. */
export function unseated(saved: SignsRecord, disk: SignsRecord | null): SignsRecord {
  return { ...saved, boards: saved.boards.map((b) => {
    // (By its id, or where it was given a new one in the editor, by what it does: a seated board whose id is gone and
    // that does the same. A board added where another was removed does nothing, and is not the one that was there.)
    const was = disk?.boards?.find((d) => d.id === b.id && d.on !== undefined) ?? (disk?.boards?.some((d) => d.id === b.id) || b.does === undefined ? undefined : disk?.boards?.find((d) => d.on !== undefined && d.does === b.does && d.type === b.type && !saved.boards.some((s) => s.id === d.id)))
    if (!was) return b
    const own = Object.fromEntries(Object.entries(b).filter(([k]) => !SEAT.includes(k))), seat = Object.fromEntries(SEAT.filter((k) => b[k] !== undefined).map((k) => [k, b[k]]))
    // (What was found has an `on`, and `own` is all of the board but its seat.)
    return { ...own, on: was.on, roofs: { ...was.roofs, [was.on!]: seat } } as BoardRecord
  }) }
}

/** What is wrong with a signs file, one line each: none if it can be laid. */
export function wrong(raw: SignsRecord): string[] {
  const out: string[] = [], whole = (v: unknown): v is number[] => Array.isArray(v) && v.every(Number.isFinite)
  if (raw?.version !== 1 || !Array.isArray(raw.boards)) return ['not a signs file: { "version": 1, "boards": [] }']
  for (const [i, b] of raw.boards.entries()) if (b?.on !== undefined && !(typeof b.on === 'string' && b.roofs?.[b.on] && typeof b.roofs[b.on] === 'object' && Object.values(b.roofs).every((r) => r && typeof r === 'object' && Object.keys(r).every((k) => SEAT.includes(k))))) out.push(`board ${i} (${b?.id ?? 'no id'}): it is on one of its own roofs, which say only ${SEAT.join(', ')}`)
  const file = seated(raw)
  const ids = new Set(['banner'])
  for (const [i, b] of file.boards.entries()) {
    const say = (what: string) => out.push(`board ${i} (${b?.id ?? 'no id'}): ${what}`)
    if (typeof b?.id !== 'string' || !/^[a-z0-9-]+$/.test(b.id)) say('its id is lower-case letters, digits and hyphens')
    else if (ids.has(b.id)) say('its id is taken')
    ids.add(b?.id)
    if (typeof b.name !== 'string' || !b.name.trim()) say('it has no name for a link to say')
    if (!['lettering', 'digital', 'logo', 'neon'].includes(b.type)) say('its type is lettering, digital, logo or neon')
    if (b.upright !== undefined && b.type !== 'neon') say('only a neon sign stands otherwise in an upright picture')
    if (!whole(b.building) || b.building.length !== 2) say('its building is a point on a roof: [x, z] in cells')
    if (!whole(b.at) || b.at.length !== 3) say('it stands at [x, y, z] in cells')
    if (![0, 1, 2, 3].includes(b.facing)) say('it faces 0 west, 1 north, 2 east or 3 south')
    if (b.type === 'logo') {
      if (typeof b.logo !== 'string' || !/^[a-z]+$/.test(b.logo)) say('a logo names its mark (page/logos.ts)')
      if (b.mount !== undefined && b.mount !== 'roof' && b.mount !== 'wall') say('a logo\'s mount is roof or wall')
      if (!(b.size > 0 && b.size <= (b.mount === 'roof' ? 60 : 40))) say('a logo\'s size is how tall its sign is, metres (60 at most on a roof, 40 on a wall)')
      if (b.search !== undefined && !(b.search > 0 && b.search <= 20)) say('a logo\'s search is how far from its seat its wall as cells is looked for, metres')
      if (b.turn !== undefined && !Number.isFinite(b.turn)) say('a logo\'s turn is where its face looks, degrees clockwise from north')
      if (typeof b.to !== 'string' || !/^https:\/\//.test(b.to)) say('a logo leads to an https address')
      continue
    }
    if (b.type === 'neon') {
      if (!(b.size > 0 && b.size <= 240)) say('a neon sign\'s size is how tall it is from its arrow\'s top to its point, metres (240 at most)')
      if (b.turn !== undefined && !Number.isFinite(b.turn)) say('a neon sign\'s turn is where its face looks, degrees clockwise from north')
      if (typeof b.content?.text !== 'string' || !b.content.text.trim()) say('a neon sign shows { text }: the word down its blade, or the word on its arrow and on a second line the words down its blade')
      if (b.to !== undefined && (typeof b.to !== 'string' || !b.to.startsWith('/'))) say('it leads to a path of the site, from /')
      if (b.does !== undefined && (b.does !== 'explore' || b.to !== undefined)) say('only a board that leads nowhere does something, and what it does is explore')
      if (b.stand !== undefined && !(whole(b.stand) && b.stand.length === 3 && b.does)) say('a board that does something may say where its visitor stands: [x, z] in cells and which way they look, degrees clockwise from north')
      const up = b.upright
      if (up !== undefined && !(up && typeof up === 'object' && Object.keys(up).every((k) => ['at', 'size', 'turn'].includes(k)) && (up.at === undefined || (whole(up.at) && up.at.length === 3)) && (up.size === undefined || (up.size > 0 && up.size <= 240)) && (up.turn === undefined || Number.isFinite(up.turn)))) say('a neon sign\'s upright says where it stands in an upright picture: any of at [x, y, z] in cells, size in metres (240 at most) and turn in degrees')
      continue
    }
    if (b.type === 'lettering' ? !(b.size > 0 && b.size <= 12) : !(whole(b.size) && b.size.length === 2 && b.size.every((v) => v >= 1.6 && v <= 40))) say('its size is a letter\'s height in metres (lettering) or [wide, high] in metres (digital)')
    if (b.type === 'lettering' ? typeof b.content?.text !== 'string' : typeof b.content?.text !== 'string' && typeof b.content?.image !== 'string') say('lettering shows { text }; a digital board { text } or { image }')
    if (b.colors !== undefined && !(b.type === 'digital' && typeof b.colors?.ink === 'string' && (typeof b.colors.ground === 'string' || (Array.isArray(b.colors.ground) && b.colors.ground.length === 2)))) say('colors are a digital board\'s: { ground: a colour or two, ink: a colour }')
    if (b.to !== undefined && (typeof b.to !== 'string' || !b.to.startsWith('/'))) say('it leads to a path of the site, from /')
    if (b.letters !== undefined && (b.type !== 'lettering' || !['display', 'compact'].includes(b.letters))) say('a lettering board\'s letters are the face\'s display or compact set')
    if (b.does !== undefined && (b.does !== 'explore' || b.type !== 'lettering' || b.to !== undefined)) say('only a lettering board that leads nowhere does something, and what it does is explore')
    if (b.stand !== undefined && !(whole(b.stand) && b.stand.length === 3 && b.does)) say('a board that does something may say where its visitor stands: [x, z] in cells and which way they look, degrees clockwise from north')
  }
  const t = file.banner
  const checkBanner = (b: BannerRecord, label: string, needsContent: boolean) => {
    if (b?.upright !== undefined && (typeof b.upright !== 'object' || 'content' in b.upright)) out.push(`${label}'s upright is the round flown where the picture is taller than wide: any of around, radius, bearing, height, rise, speed, size, start`)
    if (b?.dir !== undefined && b.dir !== 1 && b.dir !== -1) out.push(`${label}'s dir is 1 or -1`)
    if (b?.accent !== undefined && (!Number.isInteger(b.accent) || b.accent < 1 || b.accent > 255)) out.push(`${label}'s accent is a palette colour index (1..255)`)
    const hasContent = !needsContent || typeof b.content?.text === 'string' || typeof b.content?.image === 'string'
    if (!(whole(b.around) && (b.radius > 0 || (whole(b.radius) && b.radius.length === 2 && b.radius.every((v) => v > 0))) && b.height > 0 && b.speed > 0 && whole(b.size) && hasContent)) out.push(`${label} needs ${needsContent ? 'content, ' : ''}around [x, z], radius (one, or [half its length, half its breadth] with a bearing), height, speed and size [long, high]`)
  }
  if (t) checkBanner(t, 'the banner', true)
  if (file.banners !== undefined) {
    if (!Array.isArray(file.banners)) out.push('banners is an array of extra banner planes')
    else for (const [i, extra] of file.banners.entries()) {
      const label = `extra banner ${i} (${extra?.id ?? 'no id'})`
      if (typeof extra?.id !== 'string' || !/^[a-z0-9-]+$/.test(extra.id)) out.push(`${label}: its id is lower-case letters, digits and hyphens`)
      else if (ids.has(extra.id)) out.push(`${label}: its id is taken`)
      else ids.add(extra.id)
      if (extra && typeof extra === 'object') checkBanner(extra, label, false)
    }
  }
  return out
}

/** The realm's record in a built page, with these signs in it. Its Brotli copy would be the old page: taken away. */
function into(dist: string, file: SignsRecord) {
  const page = join(dist, 'sf', 'index.html'), html = readFileSync(page, 'utf8'), tag = /(<script type="application\/json" id="realm">)([\s\S]*?)(<\/script>)/
  if (!tag.test(html)) throw new Error(`${page} has no realm record: build it (node sf/build.ts)`)
  writeFileSync(page, html.replace(tag, (_, a: string, json: string, c: string) => a + JSON.stringify({ ...JSON.parse(json), signs: file }).replace(/</g, '\\u003c') + c))
  rmSync(`${page}.br`, { force: true })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [what] = process.argv.slice(2), dist = join(root, arg('dist', 'dist-sf'))
  if (what === 'check') {
    const said = wrong(JSON.parse(readFileSync(FILE, 'utf8')))
    console.log(said.length ? said.join('\n') : 'sf/boards.json can be laid')
    process.exit(said.length ? 1 : 0)
  }
  if (what === 'seat') {
    const id = process.argv[3], file: { boards: Board[] } = JSON.parse(readFileSync(FILE, 'utf8')) /* `check` and the page's save see that it is one */, b = file.boards.find((b): b is LogoBoard => b.id === id && b.type === 'logo')
    if (!b || !arg('pixel', null)) { console.error('node sf/boards.ts seat <logo\'s id> --pixel x,y [--along metres] [--under 1.5]'); process.exit(1) }
    const { striker, seat, stand } = await import('./far/strike.ts'), { MARKS } = await import('../page/logos.ts')
    const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8')), realm = JSON.parse(readFileSync(join(root, 'sf', 'realm.json'), 'utf8'))
    const [px, py] = arg('pixel')!.split(',').map(Number)
    if (has('roof')) {
      const s = stand(striker(join(dist, 'sf', dirname(pointer.manifest))), realm, px, py, b.size * MARKS[b.logo].wide, { back: Number(arg('back', '5')), along: Number(arg('along', '0')) })
      if (!s) { console.error('no tower is seen at that pixel'); process.exit(1) }
      Object.assign(b, { mount: 'roof', building: [s.at[0], s.at[2]], at: s.at, turn: s.turn })
      delete b.search
      writeFileSync(FILE, JSON.stringify(file, null, 2) + '\n')
      console.log(`${id}: stands on the roof at ${s.at} (${Math.round(s.top)} m, ${Math.round(s.far)} m from the park) facing ${s.turn} degrees; under its width the roof is ${(s.level[0] / 10).toFixed(1)} to ${(s.level[1] / 10).toFixed(1)} m from its foot`)
      process.exit(0)
    }
    const s = seat(striker(join(dist, 'sf', dirname(pointer.manifest))), realm, px, py, b.size, b.size * MARKS[b.logo].wide, { along: Number(arg('along', '0')), under: Number(arg('under', '1.5')) })
    if (!s?.at) { console.error(s ? `the wall there is level for ${s.short} m under a top at ${s.top} m: too short for a sign ${b.size * MARKS[b.logo].wide} m wide` : 'no wall is seen at that pixel'); process.exit(1) }
    Object.assign(b, { building: [s.at[0], s.at[2]], at: s.at, turn: s.turn })
    writeFileSync(FILE, JSON.stringify(file, null, 2) + '\n')
    console.log(`${id}: seated at ${s.at} looking ${s.turn} degrees, under a top at ${Math.round(s.top)} m on a run of ${s.run} m; the wall is ${(s.lies.least! / 10).toFixed(2)} to ${(s.lies.most! / 10).toFixed(2)} m behind it (the middle point ${(s.lies.middle! / 10).toFixed(2)} m)`) // (The wall runs the sign's whole width, so there is wall behind it.)
    process.exit(0)
  }
  if (what !== 'edit' && what !== 'propose') { console.error('node sf/boards.ts edit | propose | seat | check'); process.exit(1) }
  if (!has('no-build')) {
    const built = spawnSync(process.execPath, [join(root, 'sf', 'build.ts'), '--out', dist], { cwd: root, encoding: 'utf8' })
    if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
  }
  const { plain } = await import('../player/serve.mjs')
  if (what === 'edit') {
    // The page's save: PUT /sf/boards.json.
    const extra = (req: IncomingMessage, res: ServerResponse) => {
      // (A request to a server always has an address.)
      if (req.method !== 'PUT' || new URL(req.url!, 'http://x').pathname !== '/sf/boards.json') return false
      let body = ''
      req.on('data', (c: string) => { body += c })
      req.on('end', () => {
        try {
          const file = unseated(JSON.parse(body), JSON.parse(readFileSync(FILE, 'utf8'))), said = wrong(file)
          if (said.length) { res.writeHead(422, { 'Content-Type': 'text/plain' }); return res.end(said.join('\n')) }
          writeFileSync(FILE, JSON.stringify(file, null, 2) + '\n')
          into(dist, seated(file))
          console.log(`saved: ${file.boards.length} boards (${file.boards.map((b) => b.id).join(', ')})`)
          res.writeHead(204); res.end()
        } catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end(String((e as Error).message)) }
      })
      return true
    }
    // @ts-expect-error -- player/serve.mjs is JavaScript, and its default (`extra = null`) reads as the only thing it takes
    const site = await plain(dist, '127.0.0.1', Number(arg('port', '5935')), { extra })
    console.log(`edit the billboards at ${site.url}/sf/index.html?boards=edit   (^C to stop)`)
  } else {
    const { chromium } = await import('playwright'), { CHROME, turn } = await import('../test/kit.mjs')
    const site = await plain(dist, '127.0.0.1', 0, {}), back = await turn(), browser = await chromium.launch(CHROME)
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage()
      await page.goto(`${site.url}/sf/index.html`)
      await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine.boards, null, { timeout: 300_000 })
      await page.waitForTimeout(3000)
      console.log(JSON.stringify(await page.evaluate((n) => globalThis.engine.boards!.propose(n) /* waited for above */, Number(arg('count', '6'))), null, 1))
    } finally { await browser.close(); site.stop(); back() }
  }
}
