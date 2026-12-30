// @ts-nocheck
// Reference identity (#584): do a car's real photographs show the car it is built from?
//
//   node engine/sf/ref-identity.ts <id> [--python <bin>] [--model <hf id>] [--json out.json] [--metadata-only]
//                                   [--photos-dir <dir with credits.json>]  read another set of photos (an old one, to see it fail)
//   node engine/sf/ref-identity.ts --all
//
// The patrol is a Chevrolet Camaro SS (its source mesh and generated refs), but its six "real" photos were Ford Mustang
// GTs, and a wheel-fit pass then took the Mustang's tyres as the car's. Nothing compared the photos with the car. This
// does, by two independent signals, and exits 1 when either fails:
//
//   (b) metadata: each photo's Commons title (`credits.json`) must name the declared car's model. A title that names
//       a different model from the list below (a Mustang for a Camaro) is a fault; a title that names no car at all
//       (`DSC 0139`) is `unnamed` and is not a fault, but at least half of a car's photos must name it.
//   (a) image: SigLIP (zero shot, CPU) scores every photo and every render of the car (the generated refs and the
//       `<id>-v1/views`) against `CANDIDATES`, the real cars plus their near rivals. A photo whose top model is not
//       the renders' top model fails, and the car fails when a third of its photos do. The scorer is
//       `ref_identity.py`, so this is a refs-stage check, run when a car's refs change, not part of `check`.
//
// Only credited photos and generated images are read, never a car's uploaded media.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const BENCH = join(homedir(), '.village', 'engine', 'asset-bench')
export const SIGLIP_MODEL = 'google/siglip-base-patch16-224'

/**
 * Every car the check can tell apart: the eight real ones and their near rivals (a pony-car photo must not pass for a
 * Camaro just because both are coupes). `names` are the title words that name it (matched whole, case-insensitive).
 */
export const CANDIDATES = Object.freeze([
  { key: 'camaro', text: 'Chevrolet Camaro', names: ['camaro'] },
  { key: 'mustang', text: 'Ford Mustang', names: ['mustang'] },
  { key: 'challenger', text: 'Dodge Challenger', names: ['challenger'] },
  { key: 'charger', text: 'Dodge Charger', names: ['charger'] },
  { key: 'corvette', text: 'Chevrolet Corvette', names: ['corvette'] },
  { key: 'gt-r', text: 'Nissan GT-R', names: ['gt-r', 'gtr'] },
  { key: '911', text: 'Porsche 911', names: ['911', '992', '991'] },
  { key: 'r8', text: 'Audi R8', names: ['r8'] },
  { key: 'f-type', text: 'Jaguar F-Type', names: ['f-type'] },
  { key: 'vantage', text: 'Aston Martin Vantage', names: ['vantage'] },
  { key: 'db11', text: 'Aston Martin DB11', names: ['db11'] },
  { key: 'diablo', text: 'Lamborghini Diablo', names: ['diablo'] },
  { key: 'countach', text: 'Lamborghini Countach', names: ['countach'] },
  { key: 'murcielago', text: 'Lamborghini Murcielago', names: ['murcielago', 'murciélago'] },
  { key: 'f40', text: 'Ferrari F40', names: ['f40'] },
  { key: 'testarossa', text: 'Ferrari Testarossa', names: ['testarossa'] },
  { key: '720s', text: 'McLaren 720S', names: ['720s'] },
  { key: 'prius', text: 'Toyota Prius', names: ['prius'] },
  { key: 'camry', text: 'Toyota Camry', names: ['camry'] },
  { key: 'civic', text: 'Honda Civic', names: ['civic'] },
  { key: 'ioniq', text: 'Hyundai Ioniq', names: ['ioniq'] },
  { key: 'rav4', text: 'Toyota RAV4', names: ['rav4'] },
  { key: 'crv', text: 'Honda CR-V', names: ['cr-v', 'crv'] },
  { key: 'cx5', text: 'Mazda CX-5', names: ['cx-5', 'cx5'] },
  { key: 'forester', text: 'Subaru Forester', names: ['forester'] },
  { key: 'x3', text: 'BMW X3', names: ['x3'] },
  { key: 'x5', text: 'BMW X5', names: ['x5'] },
  { key: 'q5', text: 'Audi Q5', names: ['q5'] },
  { key: 'glc', text: 'Mercedes-Benz GLC', names: ['glc'] },
  { key: 'cybertruck', text: 'Tesla Cybertruck', names: ['cybertruck'] },
  { key: 'model3', text: 'Tesla Model 3', names: ['model 3'] },
  { key: 'f150', text: 'Ford F-150', names: ['f-150', 'f150'] },
  { key: 'r1t', text: 'Rivian R1T', names: ['r1t'] },
  { key: 'silverado', text: 'Chevrolet Silverado', names: ['silverado'] },
])

/**
 * What each hero's photographs must show: `key` is its `CANDIDATES` entry, `car` the make and model in words. The
 * single owner of this fact (the registry's `wheels.oem.car`, where it exists, is checked against it).
 */
export const REAL_CARS = Object.freeze({
  suv: { key: 'x3', car: 'BMW X3', make: 'BMW' },
  patrol: { key: 'camaro', car: 'Chevrolet Camaro', make: 'Chevrolet' },
  steiner: { key: '911', car: 'Porsche 911', make: 'Porsche' },
  pious: { key: 'prius', car: 'Toyota Prius', make: 'Toyota' },
  rove: { key: 'rav4', car: 'Toyota RAV4', make: 'Toyota' },
  polygon: { key: 'cybertruck', car: 'Tesla Cybertruck', make: 'Tesla' },
  furia: { key: 'diablo', car: 'Lamborghini Diablo', make: 'Lamborghini' },
  adler: { key: 'vantage', car: 'Aston Martin Vantage', make: 'Aston Martin' },
})

/** Where each car's renders (its split source's own views) are, beside its refs. */
const VIEWS_OF = { suv: 'richter-k3-v2' }

const MIN_NAMED_SHARE = 0.5
const MAX_WRONG_SHARE = 1 / 3

const wordRe = (w: string) => new RegExp(`(^|[^a-z0-9])${w.toLowerCase().replace(/[-.+]/g, '\\$&').replace(/ /g, '[ -]?')}($|[^a-z0-9])`)

/** The candidates a title names (by their model words). */
export function namedCars(title) {
  const t = String(title ?? '').toLowerCase()
  return CANDIDATES.filter((c) => c.names.some((n) => wordRe(n).test(t))).map((c) => c.key)
}

/** One photo title against the car it must show: `ok`, `unnamed` (names no car at all) or `wrong` (names other cars). */
export function titleVerdict(title, key: string) {
  const named = namedCars(title)
  if (named.includes(key)) return { status: 'ok', named }
  if (named.length === 0) return { status: 'unnamed', named }
  return { status: 'wrong', named }
}

/**
 * Metadata faults for a car's credits (`[{ file, title }]`): every wrong title, and a car whose photos mostly do not
 * name it. `oemCar`, when the registry has one, must name the declared car's model too (the wheel-fit pass picked a
 * different car's tyres from the photos; an `oem.car` naming another model than the one built is the same mistake).
 */
export function metadataFaults(id: string, credits, oemCar) {
  const real = REAL_CARS[id]
  if (!real) return [`no real car is declared for "${id}" in REAL_CARS`]
  const faults: string[] = []
  const verdicts = credits.map((c) => ({ file: c.file, title: c.title, ...titleVerdict(c.title, real.key) }))
  for (const v of verdicts) if (v.status === 'wrong') faults.push(`${v.file} is titled "${v.title}": it names ${v.named.join(', ')}, not the ${real.car}`)
  const named = verdicts.filter((v: { status: string }) => v.status === 'ok').length
  if (verdicts.length && named / verdicts.length < MIN_NAMED_SHARE) faults.push(`only ${named} of ${verdicts.length} photo titles name the ${real.car} (at least ${MIN_NAMED_SHARE * 100}% must)`)
  if (oemCar && !namedCars(oemCar).includes(real.key)) faults.push(`the registry's wheels.oem.car "${oemCar}" does not name the ${real.car}`)
  return faults
}

/** The renders' consensus: the candidate with the highest mean probability over `probs` (one row per image). */
export function consensus(probs) {
  const mean = CANDIDATES.map((_, j) => probs.reduce((s, r) => s + r[j], 0) / probs.length)
  const top = mean.indexOf(Math.max(...mean))
  return { key: CANDIDATES[top].key, mean }
}

/**
 * Image faults: `photos` and `renders` are `[{ file, probs }]`. A photo is wrong when its top candidate is not the
 * renders' consensus; the car fails when more than a third of its photos are, or when the renders' consensus is not the
 * declared car (the renders themselves would be of another car).
 */
export function imageVerdict(id: string, photos, renders) {
  const real = REAL_CARS[id]
  const faults: string[] = []
  const ref = consensus(renders.map((r) => r.probs))
  if (ref.key !== real.key) faults.push(`the renders read as ${ref.key}, not the declared ${real.car}`)
  const top = (p: number[]) => CANDIDATES[p.indexOf(Math.max(...p))].key
  const rows = photos.map((p) => ({ file: p.file, top: top(p.probs), ofRef: p.probs[CANDIDATES.findIndex((c) => c.key === ref.key)] }))
  const wrong = rows.filter((r: { top: string }) => r.top !== ref.key)
  if (photos.length && wrong.length / photos.length > MAX_WRONG_SHARE) {
    faults.push(`${wrong.length} of ${photos.length} photos read as another car than the renders' ${ref.key}: ${wrong.map((r) => `${r.file} -> ${r.top}`).join(', ')}`)
  }
  return { faults, rendersTop: ref.key, rows, wrong: wrong.length }
}

const IMG = /\.(png|jpe?g|webp)$/i
const list = (dir: string, keep = () => true) => (existsSync(dir) ? readdirSync(dir).filter((f) => IMG.test(f) && keep(f)).sort().map((f) => join(dir, f)) : [])

/** A car's credited photos, its generated refs and its source's views. */
export function collectRefs(id: string, refsDir: string, photosDir: string | undefined) {
  const found = photosDir ? join(photosDir, 'credits.json') : ['photos', 'web'].map((d) => join(refsDir, d, 'credits.json')).find(existsSync)
  const credits = found ? JSON.parse(readFileSync(found, 'utf8')).filter((c: { file: string }) => existsSync(join(dirname(found), c.file))) : []
  const photos = credits.map((c: { file: string }) => ({ ...c, path: join(dirname(found), c.file) }))
  const viewsDir = join(BENCH, `${VIEWS_OF[id] ?? `${id}-v1`}`, 'views')
  // The same render often sits in `generated/` and in the views: read each once.
  const seen = new Set<string>()
  const renders = [
    ...list(join(refsDir, 'generated')),
    ...list(photosDir ?? join(refsDir, 'photos'), (f: string) => f.startsWith('gen-')),
    ...list(viewsDir),
  ].filter((f) => { const h = createHash('sha1').update(readFileSync(f)).digest('hex'); return !seen.has(h) && seen.add(h) })
  return { credits: photos, photos, renders }
}

const PYTHONS = [
  process.env.VW_REF_IDENTITY_PYTHON,
  join(BENCH, '..', 'bay', 'evidence-venv', 'bin', 'python'),
  join(homedir(), '.cache', 'vw-fix', 'ref-identity', 'venv', 'bin', 'python'),
].filter(Boolean)

/** SigLIP over `paths`: one probability row per image, in `CANDIDATES` order. */
export function siglip(paths, { python, model = SIGLIP_MODEL }: { python?: string; model?: string } = {}) {
  const bin = python ?? PYTHONS.find(existsSync)
  if (!bin) throw new Error(`no python with torch and transformers: set VW_REF_IDENTITY_PYTHON or build the facade-evidence venv (.agents/skills/facade-evidence); looked in ${PYTHONS.join(', ')}`)
  const labels = CANDIDATES.map((c) => `a photo of a ${c.text}`)
  const r = spawnSync(bin, ['-I', join(dirname(fileURLToPath(import.meta.url)), 'ref_identity.py')], { input: JSON.stringify({ model, labels, images: paths }), encoding: 'utf8', maxBuffer: 1 << 26 })
  if (r.status !== 0) throw new Error(`ref_identity.py failed: ${(r.stderr ?? '').split('\n').slice(-6).join('\n')}`)
  return JSON.parse(r.stdout).probs
}

/** One car's full reading: metadata and image. */
export async function readCar(id: string, { python, model, metadataOnly = false, photosDir }: { python?: string; model?: string; photosDir?: string; metadataOnly?: boolean } = {}) {
  const { heroVehicle } = await import('./hero-vehicles.ts')
  const hero = heroVehicle(id)
  if (!hero) throw new Error(`no hero "${id}"`)
  const refs = collectRefs(id, hero.refs, photosDir)
  const meta = metadataFaults(id, refs.credits, hero.wheels?.oem?.car)
  const titles = refs.credits.map((c) => ({ file: c.file, title: c.title, ...titleVerdict(c.title, REAL_CARS[id].key) }))
  const out = { id, car: REAL_CARS[id].car, titles, metadataFaults: meta, photos: refs.photos.length, renders: refs.renders.length }
  if (metadataOnly) return { ...out, faults: meta }
  const probs = siglip([...refs.photos.map((p) => p.path), ...refs.renders], { python, model })
  const toRows = (items: string[], offset: number) => items.map((it: string, i: number) => ({ file: basename(typeof it === 'string' ? it : it.path), probs: probs[offset + i] }))
  const photoRows = toRows(refs.photos, 0), renderRows = toRows(refs.renders, refs.photos.length)
  const image = imageVerdict(id, photoRows, renderRows)
  const topK = (p) => CANDIDATES.map((c, j) => [c.key, p[j]]).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(', ')
  return { ...out, rendersTop: image.rendersTop, photoReadings: photoRows.map((p) => ({ file: p.file, top: topK(p.probs) })), renderReadings: renderRows.map((p) => ({ file: p.file, top: topK(p.probs) })), imageFaults: image.faults, faults: [...meta, ...image.faults] }
}

function print(r) {
  console.log(`${r.id} (${r.car}): ${r.faults.length ? 'FAIL' : 'pass'}  [${r.photos} photos, ${r.renders} renders${r.rendersTop ? `, renders read as ${r.rendersTop}` : ''}]`)
  for (const t of r.titles) console.log(`  title ${t.status.padEnd(7)} ${t.file}: ${t.title}`)
  for (const p of r.photoReadings ?? []) console.log(`  photo  ${p.file}: ${p.top}`)
  for (const p of r.renderReadings ?? []) console.log(`  render ${p.file}: ${p.top}`)
  for (const f of r.faults) console.log(`  FAULT ${f}`)
}

async function main(argv: string[]) {
  const flag = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : null }
  const ids = argv.includes('--all') ? Object.keys(REAL_CARS) : argv.filter((a) => !a.startsWith('--') && REAL_CARS[a])
  if (!ids.length) throw new Error(`usage: ref-identity.ts <${Object.keys(REAL_CARS).join('|')}>|--all [--python bin] [--model id] [--json out] [--metadata-only] [--photos-dir dir]`)
  const results = []
  for (const id of ids) {
    const r = await readCar(id, { python: flag('python') ?? undefined, model: flag('model') ?? undefined, photosDir: flag('photos-dir') ?? undefined, metadataOnly: argv.includes('--metadata-only') })
    print(r)
    results.push(r)
  }
  if (flag('json')) writeFileSync(flag('json'), `${JSON.stringify(results, null, 2)}\n`)
  return results.some((r) => r.faults.length) ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (err) => { console.error(err.stack ?? err); process.exit(1) })
}
