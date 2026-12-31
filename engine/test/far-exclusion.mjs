// What a change of the world takes from the far model (page/edit-reactions.ts `excludeFar`). Past 500 m the skyline is
// the far model's; where the world was changed the coarse cells are drawn instead, and they are plain boxes. So a change
// may take no more of the skyline than can be seen of it (#2580): downtown stood as white slabs from SoMa because the
// awnings of its shops had come down, eight boxes of them and then whole tiles.
//
//   node test/far-exclusion.mjs
import { excludeFar } from '../page/edit-reactions.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const LIMIT = 8, SIZE = 5000
/** The renderer's side of it: what far.ts `applyEdit` keeps. */
const world = () => {
  const edits = [], seen = [], tiles = new Set()
  return {
    edits, seen, tiles,
    change(box) {
      const { index, box: b, also, tiles: t } = excludeFar(edits, LIMIT, SIZE, box)
      if (b) seen[index] = b
      if (also) seen[also.index] = also.box
      for (const k of t ?? []) tiles.add(k.join('_'))
    },
  }
}
const holds = (boxes, b) => boxes.some((e) => [0, 1, 2].every((i) => e[i] <= b[i] && e[i + 3] >= b[i + 3]))
const hole = (x, z, w = 60) => [x, 100, z, x + w, 100 + w, z + w]

{
  const w = world()
  for (let i = 0; i < 206; i++) w.change([529_000 + (i % 20) * 310, 60, 672_000 + Math.floor(i / 20) * 640, 529_027 + (i % 20) * 310, 61, 672_010 + Math.floor(i / 20) * 640])
  check(!w.edits.length && !w.tiles.size, '206 fallen awnings all over downtown take nothing of its skyline')
}
{
  const w = world()
  for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) w.change([1000 + x * 4, 100 + y * 4, 2000, 1004 + x * 4, 104 + y * 4, 2003])
  check(w.edits.length === 1 && holds(w.seen, [1000, 100, 2000, 1080, 180, 2003]), 'a wall shot away one small hole at a time is left to the cells once it shows')
  check(!w.tiles.size, '  and takes no tile')
}
{
  const w = world()
  const holes = Array.from({ length: 30 }, (_, i) => hole(10_000 + (i % 6) * 700, 20_000 + Math.floor(i / 6) * 700))
  for (const h of holes) w.change(h)
  check(w.edits.length <= LIMIT && holes.every((h) => holds(w.seen, h)), '30 big holes in one quarter are all left to the cells, in 8 boxes')
  check(!w.tiles.size, '  and take no tile')
  check(JSON.stringify(w.seen) === JSON.stringify(w.edits), '  and the renderer was told of every box that changed')
  const ground = w.edits.reduce((n, e) => n + (e[3] - e[0]) * (e[5] - e[2]), 0)
  check(ground < SIZE * SIZE, `  over less ground than one tile (${(100 * ground / SIZE / SIZE).toFixed(0)} % of it)`)
}
{
  const w = world()
  const holes = Array.from({ length: 12 }, (_, i) => hole(i * 40_000, (i % 3) * 40_000))
  for (const h of holes) w.change(h)
  const covered = (h) => holds(w.seen, h) || w.tiles.has(`${Math.floor(h[0] / SIZE)}_${Math.floor(h[2] / SIZE)}`)
  check(holes.every(covered), 'holes kilometres apart are never joined over the city between them, and none is lost')
  check(w.tiles.size === 4, '  the ones past the eighth take their own tile each')
}
if (failures.length) { console.error(`\nFAIL far-exclusion: ${failures.join('; ')}`); process.exit(1) }
console.log('far-exclusion ok')
