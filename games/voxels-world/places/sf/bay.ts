// SF's release uses 10 cm cells east of UTM zone 10's central meridian,
// counted south from 4,250 km northing. Only this adapter interprets its square names.
import { BASE, FRAME, SQUARES, STREAM, forgetFar, forgetNames, loadNames, nearBox, where, type Names } from '../../../../engine/page/bay.ts'
import { latLon } from '../../../../engine/runtime/utm.ts'
import type { GeoRef } from '../../../../engine/page/recorder.ts'

export function projectCell(x: number, z: number): Partial<GeoRef> {
  const ll = latLon(x, z, FRAME)
  return { ...tileOf(x, z), ...(ll ? { latLon: [ll.lat, ll.lon] } : {}) }
}

/** Level-0 tile key (`tx_tz`) and SF 1 km square name (`E_N`) for a cell coordinate in the Bay frame. */
export function tileOf(x: number, z: number, tileSize = 2500): { tile: string; square: string } {
  const tx = Math.floor(x / tileSize), tz = Math.floor(z / tileSize)
  const eKm = Math.floor((500000 + x / 10) / 1000 * 10) / 10
  const nKm = Math.floor((4250000 - z / 10) / 1000 * 10) / 10
  return { tile: `0/${tx}_${tz}`, square: `${eKm.toFixed(1)}_${nKm.toFixed(1)}` }
}
const squareBox = (square: string): [number, number, number, number] | null => {
  const [e, n] = square.split('_').map(Number)
  if (!Number.isFinite(e) || !Number.isFinite(n)) return null
  const x0 = Math.round((e * 1000 - 500000) * 10), z1 = Math.round((4250000 - n * 1000) * 10)
  return [x0, z1 - 10000, x0 + 10000, z1]
}
export const names = async (nearAt?: readonly [number, number], margin = 1200): Promise<Names[]> => {
  const src = STREAM ? await where() : null
  const entries = src ? src.names : SQUARES.map((square) => ({ square, url: `${BASE}${square}.json` }))
  const wanted = nearAt ? entries.filter((e) => nearBox(squareBox(e.square), nearAt[0], nearAt[1], margin)) : entries
  return (await Promise.all(wanted.map((e) => loadNames(e.url, e.square, src?.manifest)))).filter((n): n is Names => !!n)
}

/** The road a feature names for a while in place of the nearest way (`nameRoad`), and the label's repaint. */
let namedRoad: string | null = null
let repaintWhere: (() => void) | null = null
/**
 * Names the road in the place's label bottom left until called with null (the intro's chase, #712: the map's ways
 * have no deck or carriageway, so on the elevated I-80 the nearest way is a street under it, and on 101 South it is
 * the northbound side). The name replaces the whole line, the nearest address too, and is shown at once.
 */
export function nameRoad(name: string | null): void {
  const next = name?.trim() || null
  if (next === namedRoad) return
  namedRoad = next
  repaintWhere?.()
}

/**
 * Where one is, said as a map would: the street underfoot and the nearest address, bottom left, with whose data the
 * place is made from. `at` is the eye's place in cells. Nothing here says who lives anywhere: the data does not.
 */
export async function whereabouts(at: () => [number, number], /** Whose else the place is made from (the far model's, far.ts). */ more: readonly string[] = [], /** Who shows the credits instead of the line under the street's name (first.ts): given each, said once. */ said?: (credits: string[]) => void, /** Optional gate (e.g. `nearPicture`) to defer `names-*.pack` fetches until after first picture. */ ready?: Promise<void>): Promise<void> {
  const src = STREAM ? await where() : null
  const entries = (src ? src.names : SQUARES.map((square) => ({ square, url: `${BASE}${square}.json` }))).map((e) => ({ ...e, box: squareBox(e.square) }))
  const label = document.createElement('div')
  label.id = 'where'
  label.style.cssText = 'position:fixed;left:16px;bottom:14px;font:600 15px system-ui,sans-serif;color:#fff;text-shadow:0 1px 3px #000c;pointer-events:none;z-index:5'
  const credit = document.createElement('div')
  credit.style.cssText = 'font:400 10px system-ui,sans-serif;opacity:.75;margin-top:2px'
  const line = document.createElement('div')
  // (The line is rewritten every half second: into its own text node, and only when the words change. A replaced text
  // node is a child list change, and one under the page restyled about sixty elements of other panels, #974.)
  const lineText = line.appendChild(document.createTextNode(''))
  const say = (words: string) => { if (lineText.data !== words) lineText.data = words }
  label.append(line, ...(said ? [] : [credit]))
  document.body.append(label)
  // Loaded lazily per square round the eye (155 squares citywide: never fetch them all at start).
  const loaded = new Map<string, { data: Names; box: [number, number, number, number] | null; near: Map<string, Names['addresses']> }>()
  const asked = new Set<string>()
  const ensure = (x: number, z: number): Promise<unknown>[] => {
    const coming: Promise<unknown>[] = []
    for (const e of entries) {
      if (asked.has(e.square) || !nearBox(e.box, x, z, 600)) continue
      asked.add(e.square)
      coming.push(loadNames(e.url, e.square, src?.manifest).then((data) => {
        if (!data) { asked.delete(e.square); return }
        const near = new Map<string, Names['addresses']>()
        for (const a of data.addresses) { const key = `${a[0] >> 8},${a[1] >> 8}`; const list = near.get(key); if (list) list.push(a); else near.set(key, [a]) }
        loaded.set(e.square, { data, box: e.box, near })
      }))
    }
    return coming
  }
  // Who the place is made from: the release's credits where there is one (they name every source in it, already in
  // manifest.json with zero extra fetches), else the initial square's and the planet's; with `more`, each said once.
  const credits = src?.credits ?? null
  if (credits) {
    const each = [...new Set([...credits, ...more])].filter(Boolean)
    if (said) said(each); else credit.textContent = each.join('; ')
  }
  if (ready) await ready
  const initial = at()
  const firstBatch = ensure(initial[0], initial[1])
  if (!credits) {
    if (firstBatch.length) await Promise.all(firstBatch)
    const fallbackCredits = [...[...loaded.values()].map((s) => s.data.credit), ...(STREAM ? ['© OpenStreetMap contributors, Overture Maps Foundation; terrain: Mapterhorn'] : [])]
    // (Whole, as written: first.ts cuts them where a "; " stands outside brackets, credits.ts.)
    const each = [...new Set([...fallbackCredits, ...more])].filter(Boolean)
    if (said) said(each); else credit.textContent = each.join('; ')
  }
  const update = () => {
    const [x, z] = at()
    ensure(x, z)
    forgetFar(loaded, x, z, (square, url) => { asked.delete(square); forgetNames(url) }, entries)
    if (namedRoad !== null) { say(namedRoad); return }
    let street = '', least = 400 ** 2
    let address: Names['addresses'][number] | null = null, best = 300 ** 2
    for (const s of loaded.values()) {
      if (!nearBox(s.box, x, z, 600)) continue
      for (const w of s.data.ways) for (let i = 1; i < w.line.length; i++) {
        const [ax, az] = w.line[i - 1], [bx, bz] = w.line[i], dx = bx - ax, dz = bz - az
        const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1))), far = (x - ax - dx * t) ** 2 + (z - az - dz * t) ** 2
        if (far < least) { least = far; street = s.data.names[w.name] }
      }
      for (let pz = (z >> 8) - 1; pz <= (z >> 8) + 1; pz++) for (let px = (x >> 8) - 1; px <= (x >> 8) + 1; px++) for (const a of s.near.get(`${px},${pz}`) ?? []) {
        const far = (a[0] - x) ** 2 + (a[1] - z) ** 2
        if (far < best) { best = far; address = a }
      }
    }
    const neat = (s: string) => s.replace(/\b0?(\d+)(St|Nd|Rd|Th)\b/g, (_, n: string, suf: string) => n + suf.toLowerCase())
    say([street, address ? `${address[2]} ${address[3]}` : ''].filter(Boolean).map(neat).join(' · '))
  }
  repaintWhere = update
  void Promise.all(firstBatch).then(update)
  setInterval(update, 500)
}
