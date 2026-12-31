// Lamp mirror check (#584, defect m21): a car's two lamps of a pair cover the same area in its reviewed masks.
//
// The night frames' bloom (sf/gates/night-lamps.ts) caught two cars whose lamps differ side to side (the pious's right
// headlamp bloomed twice its left, the furia's left tail lamp was a smaller pair of rings). Both came from the mask
// stage, not the source or the bake: the traced lamps were mirrored, the cut turned them lopsided, and the bake drew
// what the mask said. This reads the five reviewed masks before a bake and refuses a car whose lamps are lopsided:
// per front, rear and top view, the lamp pixels on one side of the car's axis against the other.
//
//   node engine/sf/lamp-mirror.ts [<id>...]     the committed masks of those cars (default: every folder under masks/)
//
// The bake calls `lampMirrorFault` through `reviewedHeroRecipe` (sf/hero-bake.mjs) and hero-mask-draft.mjs calls it after
// the cut, so a lopsided mask is refused where it is made and where it is used.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MASK_ID, decodeSemanticMask } from './asset-masks.ts'
import type { DecodedMask, LampAllowances, MaskManifest } from './asset-masks.ts'

/** The lamp pixels of a view: on each side of the car's axis, the smaller over the larger, the least that may be, and whether there are enough to read. */
export interface LampReading { a: number; b: number; ratio: number; min: number; read: boolean }

/** The views read: the car's axis runs down the middle column of the front and rear, the middle row of the top. The side views are one mask (the bake draws the right from the left). */
export const MIRROR_VIEWS = ['front', 'rear', 'top']
/**
 * The least the smaller side's lamp area may be of the larger's. Source: the committed masks of 2026-12-05 before this
 * check (front / rear / top): the cars whose night frames read level (patrol, polygon, suv, steiner, richter) are
 * .92-1.00; the pious (front .75, top .82) and furia (rear .74) are the two the bloom gate caught (.49 and .20).
 */
export const MIN_LAMP_MIRROR = 0.85
/** A view with fewer lamp pixels than this on both sides is not read (a view where the lamps are edge-on, such as the polygon's top). */
export const MIN_LAMP_PIXELS = 60

/**
 * The lamp pixels on each side of the axis of one decoded mask `{ W, H, mask }`: `{ a, b, ratio }`, `a` the first half
 * (left columns of the front and rear, first rows of the top), `ratio` the smaller over the larger, 1 when neither side has any.
 */
export function lampSides({ W, H, mask }: DecodedMask, view: string) {
  let a = 0, b = 0
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (mask[y * W + x] !== MASK_ID.LAMP) continue
      if (view === 'top' ? y < H / 2 : x < W / 2) a++
      else b++
    }
  }
  const hi = Math.max(a, b)
  return { a, b, ratio: hi ? Math.min(a, b) / hi : 1 }
}

/**
 * A view's limit: `MIN_LAMP_MIRROR`, or a reviewed allowance, `lampMirror: { <view>: { min, why } }` in the car's
 * trace.json (copied into its mask.json by hero-mask-draft.mjs), for a car whose real lamps differ side to side. An
 * allowance without a reason is refused.
 */
export function lampMirrorLimit(allow: LampAllowances | null | undefined, view: string) {
  const one = allow?.[view]
  if (!one) return MIN_LAMP_MIRROR
  if (!(one.min >= 0 && one.min <= 1) || !String(one.why ?? '').trim()) throw new Error(`lampMirror.${view} needs a min between 0 and 1 and a why`)
  return one.min
}

/** `{ <view>: { a, b, ratio, min, read } }` for the masks `{ front, rear, top }` (each `{ W, H, mask }`); a missing view is skipped. */
export function lampMirror(masks: Record<string, DecodedMask>, allow: LampAllowances | null = null) {
  const out: Record<string, LampReading> = {}
  for (const view of MIRROR_VIEWS) {
    if (!masks[view]) continue
    const s = lampSides(masks[view], view)
    out[view] = { ...s, min: lampMirrorLimit(allow, view), read: s.a + s.b >= MIN_LAMP_PIXELS }
  }
  return out
}

/** The message for a car whose lamps differ side to side, or null: one clause per view under its limit. */
export function lampMirrorFault(masks: Record<string, DecodedMask>, allow: LampAllowances | null = null, id = 'car') {
  const faults = Object.entries(lampMirror(masks, allow))
    .filter(([, r]) => r.read && r.ratio < r.min)
    .map(([view, r]) => `${view} ${r.a} against ${r.b} lamp pixels (${r.ratio.toFixed(2)}, least ${r.min})`)
  return faults.length
    ? `${id}: the masks' lamps differ side to side: ${faults.join('; ')}. A lamp pair is two of the same lamp: fix its trace (trace.json) and cut again; where the real car's lamps differ, give the view a reviewed lampMirror allowance with a why.`
    : null
}

/** The decoded masks of a committed masks folder. */
export function readMasksDir(dir: string) {
  const masks: Record<string, DecodedMask> = {}
  for (const view of MIRROR_VIEWS) {
    const file = join(dir, `${view}.png`)
    if (existsSync(file)) masks[view] = decodeSemanticMask(readFileSync(file))
  }
  return masks
}

async function main(argv: string[]) {
  const root = fileURLToPath(new URL('./masks/', import.meta.url))
  const ids = argv.length ? argv : readdirSync(root).filter((n) => existsSync(join(root, n, 'mask.json'))).sort()
  let bad = 0
  for (const id of ids) {
    const manifest: MaskManifest = JSON.parse(readFileSync(join(root, id, 'mask.json'), 'utf8'))
    const masks = readMasksDir(join(root, id))
    const r = lampMirror(masks, manifest.lampMirror)
    const fault = lampMirrorFault(masks, manifest.lampMirror, id)
    console.log(`${id.padEnd(8)} ${Object.entries(r).map(([v, x]) => `${v} ${x.a}/${x.b} ${x.read ? x.ratio.toFixed(2) : 'n/a'}`).join('  ')}${fault ? '  FAIL' : ''}`)
    if (fault) { bad++; console.error(fault) }
  }
  process.exitCode = bad ? 1 : 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2))
