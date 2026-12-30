#!/usr/bin/env node
// A person's file -> the parts it names -> one GLB -> a pack the game loads (#2498). Every heavy step goes through the machine's queue.
//
//   node engine/factory/people/make.ts PERSON.json WORK_DIR [--only head,hair,jacket] [--wear top=puffer,under=] [--name NAME] [--ship]
//
//   --only   the parts to build again; without it all that this pack wears. `--only none` just puts the finished parts together.
//   --wear   another part in a slot for this pack (README.md, "Another jacket").
//   --ship   the pack goes to engine/sf/characters/ and its manifest. Without it: WORK_DIR/pack/.
//
// VW_PEOPLE_PY names the Python with the packages README.md lists; ~/.village/engine/player-2498/.venv is the workstation's.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HERE = fileURLToPath(new URL('.', import.meta.url)), ENGINE = resolve(HERE, '../..')
const { values: ask, positionals: [file, work] } = parseArgs({
  allowPositionals: true,
  options: {
    only: { type: 'string', default: '', description: 'the parts to build again' },
    wear: { type: 'string', default: '', description: 'another part in a slot' },
    name: { type: 'string', default: '', description: 'what the pack is called' },
    ship: { type: 'boolean', default: false, description: 'write the pack into engine/sf/characters/' },
  },
})
if (!file || !work) {
  console.error('node engine/factory/people/make.ts PERSON.json WORK_DIR [--only PART,...] [--wear SLOT=PART,...] [--name NAME] [--ship]')
  process.exit(2)
}
/** What is read here of a person's file (README.md): `parts` by name, and those they wear, from the skin out. */
interface Person { name: string; parts: Record<string, unknown>; wears: string[] }
const who: Person = JSON.parse(readFileSync(file, 'utf8')), py = process.env.VW_PEOPLE_PY ?? join(homedir(), '.village/engine/player-2498/.venv/bin/python')
if (!existsSync(py)) throw new Error(`no Python at ${py}: set VW_PEOPLE_PY (engine/factory/people/README.md says what it needs)`)
const garments = Object.keys(who.parts), all = ['head', 'hair', ...garments]
const wear = ask.wear.split(',').filter(Boolean), changed = new Map(wear.map((w) => w.split('=') as [string, string])) // SLOT=PART, as the usage line has it
const worn = ['head', 'hair', ...garments.filter((g) => who.wears.includes(g) || [...changed.values()].includes(g))]
const only = ask.only === 'none' ? [] : ask.only ? ask.only.split(',') : worn
for (const p of only) if (!all.includes(p)) throw new Error(`${file} has no part "${p}"; it has ${all.join(', ')}`)
mkdirSync(join(work, 'pack'), { recursive: true })

const run = (cmd: string, argv: string[]) => {
  const r = spawnSync(cmd, argv, { stdio: 'inherit' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}
const queued = (label: string, ram: number, argv: string[]) => run(process.execPath, [join(ENGINE, 'heavy.mjs'), 'cpu', '--label', `people-${label}`, '--ram', String(ram), '--', py, ...argv])
// Hair is measured from the finished head, so the head comes first.
if (only.includes('head')) queued('head', 5000, [join(HERE, 'head.py'), file, work])
if (only.includes('hair')) queued('hair', 5000, [join(HERE, 'hair.py'), file, work])
const clothes = only.filter((p) => garments.includes(p))
if (clothes.length) queued('clothes', 4000, [join(HERE, 'garment.py'), file, work, ...clothes])

const name = ask.name || who.name, glb = join(work, `${name}.glb`)
run(py, [join(HERE, 'assemble.py'), file, work, glb, ...wear])
run(process.execPath, [join(ENGINE, 'sf/character-dress.ts'), glb, '--rig', join(ENGINE, 'sf/characters/style-c.chr'), '--name', name, ...(ask.ship ? ['--ship'] : ['--out-dir', join(work, 'pack')])])
