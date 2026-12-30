// The capture spec for the lamp gates (#584): `node sf/gates/night-shots.ts <id>... --out <dir>` writes one workbench
// spec per car (`<id>-lights.json`: the four night shots and the daylight front and rear of `sf/workbench-shots.ts`),
// to run with `node sf/workbench.ts run <dir>/<id>-lights.json --out <captures>`. Its frames are what
// `night-lamps.ts`, `night-spill.ts` and `lamp-signature.mjs` read.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HERO_VEHICLES } from '../hero-vehicles.ts'
import { PODIUM_SHOTS, nightShots } from '../workbench-shots.ts'
import type { WorkbenchShot } from '../shapes.ts'

/** The livery whose light bar and strobes a car's night shots wear: only the patrol has one. */
export const NIGHT_VARIANT: Readonly<Record<string, string | undefined>> = Object.freeze({ patrol: 'patrol' })
/** The daylight shots the signature gate reads: the podium's white front and rear. */
export const DAY_SHOT_NAMES = Object.freeze(['podium-white-front', 'podium-white-rear'])

/** A workbench spec: the car, and the pictures to take of it. */
export interface LightsSpec { name: string; assetId: string; shots: WorkbenchShot[] }

/** The workbench spec (`{ name, assetId, shots }`) that captures car `id` for the lamp gates. */
export function lightsSpec(id: string): LightsSpec {
  if (!Object.hasOwn(HERO_VEHICLES, id)) throw new Error(`"${id}" is not a hero vehicle (${Object.keys(HERO_VEHICLES).join(', ')})`)
  // workbench-shots.ts freezes its shots one by one, which loses their type: they are `WorkbenchShot`s. Both of
  // `DAY_SHOT_NAMES` are podium shots.
  return { name: `${id}-lights`, assetId: id, shots: [...nightShots(NIGHT_VARIANT[id]), ...DAY_SHOT_NAMES.map((n) => (PODIUM_SHOTS as readonly WorkbenchShot[]).find((s) => s.name === n)!)] as WorkbenchShot[] }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const at = args.indexOf('--out')
  if (at < 0 || !args[at + 1]) throw new Error('usage: node sf/gates/night-shots.ts <id>... --out <dir>')
  const out = resolve(args[at + 1])
  const ids = args.filter((a, i) => i !== at && i !== at + 1)
  mkdirSync(out, { recursive: true })
  for (const id of ids) {
    const file = join(out, `${id}-lights.json`)
    writeFileSync(file, JSON.stringify(lightsSpec(id), null, 2))
    console.log(file)
  }
}
