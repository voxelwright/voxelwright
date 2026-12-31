// What stands in San Francisco at a height of its own, for the check a building selection has to pass
// (engine/sf/placed-things.ts, #2580). Name this file to the build: `--placed-things`. Whatever is put in the city at a
// fixed height belongs in the list.
import { readFileSync } from 'node:fs'
import { seated } from '../../../../engine/sf/boards.ts'
import { ofCells, settling, type PlacedThing } from '../../../../engine/sf/placed-things.ts'
import { things } from '../../../../engine/page/eggs-things.ts'
import type { Board } from '../../../../engine/page/boards.ts'
import type { CoreExports } from '../../../../engine/page/core-abi.d.ts'
import type { Hud } from '../../../../engine/page/hud.ts'
import type { Input } from '../../../../engine/page/input.ts'
import type { View } from '../../../../engine/page/march/types.ts'
import type { Pieces } from '../../../../engine/page/pieces/types.ts'
import type { Lettering, Size } from '../../../../engine/page/typeface.ts'
import { boardEdit, type BoardRecord } from './ad-boards/board.ts'
import { PLACED } from './ad-boards/placed.ts'
import { checkPad, HELIPADS } from './flight/pads.ts'

/** Node's globals with the little of a page's address that the boards' modules read as they load. */
type Addressed = typeof globalThis & { location?: { search: string; href: string } }

/** An AI billboard, by its record. (`boardEdit` gives the edit's kind and count first, then boxes of seven.) */
export function billboard(b: BoardRecord) {
  // A big one has a beam and its walkways 3 under its panel.
  return ofCells(`billboard ${b.id}`, boardEdit(b, [0, 0]).words.slice(2), b.kind === 'kiosk' ? b.base : b.base - 3, 7)
}

/** Everything of the city's own, from the records the page is built with. */
export async function placedThings(): Promise<PlacedThing[]> {
  const out: PlacedThing[] = []

  // The boards' own modules read the page's address as they load: they get an empty one, for that long.
  const address = Object.getOwnPropertyDescriptor(globalThis, 'location')
  if (!address) (globalThis as Addressed).location = { search: '', href: 'http://localhost/' }
  try {
    const { shape } = await import('../../../../engine/page/boards.ts')
    const { lettering } = await import('../../../../engine/page/typeface.ts')
    for (const b of seated(JSON.parse(readFileSync(new URL('../../../../engine/sf/boards.json', import.meta.url), 'utf8')) as { boards: Board[] }).boards) {
      if (b.type !== 'lettering' && b.type !== 'digital') continue
      // Its letters are of one set or the other by the screen it is seen on and by the page's address. A phone lays the
      // compact set in cells of its own size, so that is another sign, on other posts.
      for (const [size, device] of b.type === 'lettering' ? [['display', 'desktop'], ['compact', 'desktop'], ['compact', 'phone']] satisfies [Size | null, 'desktop' | 'phone'][] : [[null, 'desktop']] satisfies [Size | null, 'desktop' | 'phone'][]) {
        const s = shape(b, (b.content as { text?: string }).text ?? '', (size && await lettering(size)) as Lettering | undefined, device) /* null for a cabinet, whose face is a picture */, runs: number[] = []
        for (let i = 0; i < s.runs.length; i += 5) { const [x0, x1, y, z] = s.runs.slice(i, i + 4); runs.push(x0, x1, y, y + 1, z, z + 1) }
        out.push(ofCells(`board ${b.id}${size ? ` (${size}, ${device})` : ''}`, runs, s.middle[1] - s.high / 2 - 2))
      }
    }
  } finally {
    if (!address) delete (globalThis as Addressed).location
  }

  for (const b of PLACED) out.push(billboard(b))

  // One frame of the page's own things with the eye at each: they settle on the ground there, or do not.
  // The page's parts are stand-ins, each with only what `things` asks of it for one frame.
  const none = { add: () => ({ destroy() {} }) }
  const list = (core: CoreExports | null, eye: [number, number, number] | null) => {
    const all = things({ hasMedia: true, pieces: none as unknown as Pieces /* only `add` is asked */, hud: {} as Hud, input: { live: () => false } as unknown as Input /* only `live` is asked */, view: () => ({ eye, forward: [0, 0, -1] }) as unknown as View /* only these two are asked, and only in a frame, which has an eye */, feet: () => null,
      ground: (x, z) => core ? core.roof_at(Math.round(x), Math.round(z)) : NaN, touch: () => false, look: () => 0, words: () => '', use() {} })
    if (core) all.frame(0)
    return all.list
  }
  for (const t of list(null, null)) {
    const a = (t.facing * Math.PI) / 180, across = Math.abs(Math.cos(a)), along = Math.abs(Math.sin(a))
    // Its foot, not the box it turns in: a thing's corner may hang over a step where its middle does not.
    const size = [t.size[0] * across + t.size[2] * along, t.size[1], t.size[0] * along + t.size[2] * across]
    out.push(settling(`thing ${t.id}`, t.at, size, core => list(core, t.at).find(({ id }) => id === t.id)!.at[1]))
  }

  for (const [site, { x, z }] of Object.entries(HELIPADS)) {
    out.push({
      id: `pad ${site}`, box: [x - 60, z - 60, x + 61, z + 61],
      look: (core) => ({ held: [checkPad({ loaded: () => true, world_under: core.world_under, world_kind: core.world_kind }, site as keyof typeof HELIPADS) !== null], clear: [] }),
    })
  }
  return out
}
