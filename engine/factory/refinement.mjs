// Only the selected car inputs and outputs go to the artist. The rest of a job
// includes request records, logs and provider details that should stay put.
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { JOB_ID, sniff } from './store.mjs'
import { REPO } from './workflow.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const model = 'gpt-6.3-astra'

export function prepareRefinement(job, data, { markings = [], studies = [] } = {}) {
  if (!JOB_ID.test(job.id) || !['review', 'added'].includes(job.status)) throw new Error('Refine a completed Factory job in review or in the garage')
  if (!Array.isArray(markings) || markings.some(s => typeof s !== 'string' || !s.trim() || s.length > 160)) throw new Error('Expected short in-game lettering and location descriptions')
  if (!Array.isArray(studies) || studies.some(p => typeof p !== 'string')) throw new Error('Expected local reference image paths')
  const { brand, photos, lengthMm } = job.inputs
  const files = id => job.steps.find(s => s.id === id)?.files
  if (!photos.length || !files('assemble')?.car || !files('mesh')?.glb) throw new Error('Missing photos or Factory meshes')
  const sources = new Map(), inventory = []
  function add(name, src, picture = false) {
    if (!src || !existsSync(src)) throw new Error(`Missing refinement input ${name}`)
    const bytes = readFileSync(src)
    if (!bytes.length) throw new Error(`Empty refinement input ${name}`)
    if (picture) {
      const kind = sniff(bytes)
      if (!['png', 'jpeg', 'webp'].includes(kind)) throw new Error(`Expected a picture for ${name}`)
      name += '.' + (kind === 'jpeg' ? 'jpg' : kind)
    }
    if (sources.has(name) || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(name) || name.includes('..')) throw new Error('Invalid refinement filename')
    sources.set(name, src)
    inventory.push({ path: name, bytes: bytes.length, sha256: hash(bytes) })
  }
  photos.forEach((p, i) => add('originals/photo-' + (i + 1), p, true))
  studies.forEach((p, i) => add('studies/view-' + (i + 1), p, true))
  for (const step of job.steps) {
    if (step.kind === 'image' && step.status !== 'skipped') add('sheets/' + step.id, step.files?.image, true)
  }
  const cut = files('cut')
  if (cut) for (const kind of ['ref', 'views', 'key']) {
    for (const view of ['front', 'left', 'rear', 'right']) add(kind + '/' + view, join(cut[kind], view + '.png'), true)
  }
  if (brand) {
    const badge = files('badge')?.image ?? brand.badge
    const icon = join(REPO, 'engine/page/brands', brand.id + '-icon.webp')
    const shipped = !files('badge') && badge?.endsWith('/engine/sf/badges/' + brand.id + '.png') && existsSync(icon)
    add('brand/emblem', shipped ? icon : badge, true)
    if (shipped && existsSync(badge)) add('brand/metal', badge, true)
  }
  const asm = files('assemble'), pack = files('pack')
  add('source/raw.glb', files('mesh').glb)
  if (files('fair')) add('source/fair.glb', files('fair').glb)
  // Assembly can fair the cut body again before baking the exterior. Using
  // the earlier full mesh here would put ripples back into a repaired panel.
  const bakeSource = join(dirname(asm.car), 'work', 'body-faired.glb')
  if (existsSync(bakeSource)) add('source/body-faired.glb', bakeSource)
  add('source/car.glb', asm.car)
  add('source/car.json', asm.manifest)
  if (asm.core) add('source/car-core.json', asm.core)
  if (pack?.pack) add('source/car.bin', pack.pack)
  if (pack?.phone) add('source/car.phone.bin', pack.phone)
  if (asm.wheelgate) for (const file of ['wheel.bin', 'wheel.json']) add('source/' + file, join(dirname(asm.car), file))
  job.review?.renders.forEach((p, i) => add('baseline/render-' + (i + 1), p, true))
  add('brief.md', join(REPO, 'engine/factory/refine.md'))
  const manifest = JSON.stringify({ job: job.id, model, name: job.title, lengthMm, brand: brand?.name, markings, files: inventory }, null, 2) + '\n'
  const parent = join(data, 'refinements', job.id), dir = join(parent, hash(manifest))
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const tmp = existsSync(dir) ? null : mkdtempSync(join(parent, '.building-'))
  try {
    // Refuse a partial or altered copy, including a retry that changed the
    // source while the bundle was being copied. Never replace an artist's work.
    for (const { path, sha256 } of inventory) {
      const dst = join(tmp ?? dir, path)
      if (tmp) {
        mkdirSync(dirname(dst), { recursive: true })
        copyFileSync(sources.get(path), dst, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      }
      if (hash(readFileSync(dst)) !== sha256) throw new Error(`Refinement input changed: ${path}`)
    }
    if (tmp) {
      writeFileSync(join(tmp, 'manifest.json'), manifest)
      renameSync(tmp, dir)
    } else if (readFileSync(join(dir, 'manifest.json'), 'utf8') !== manifest) throw new Error('Refinement manifest changed')
    return { model, reasoningEffort: 'persistent', dir, brief: join(dir, 'brief.md'), manifest: join(dir, 'manifest.json'), car: join(dir, 'source/car.glb') }
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  }
}
