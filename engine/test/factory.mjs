// The Car Factory (#1028) holds without fal, Python or Blender: every shipped workflow is whole; overlays version and
// forks follow their parent; and one job runs a small workflow (engine/test/fixtures/factory) end to end against a
// mocked fal queue, through the same runner and HTTP API the page and the MCP tools use. It proves the promises the
// factory makes about money and restarts:
//   - an unchanged step is reused, and a retry pays for nothing that did not change;
//   - a workflow edit reruns that step and the steps after it, and nothing else;
//   - after a restart a paid step waits on the request it already sent, and one cut off while sending is never resent;
//   - a request fal ended with an error is sent again on retry, not waited on forever;
//   - a failing stage stops only the steps after it, and a retry from it finishes the car;
//   - Add puts the car in the garage and where the game reads it;
//   - the API refuses other hosts, cross-site pages and changes without the page's origin or the token.
//
//   node test/factory.mjs

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { estimate, listBases, resolveWorkflow, workflowFaults } from '../factory/workflow.mjs'
import { badgeHashes, createRunner, gateRows } from '../factory/runner.mjs'
import { generatedPicture } from '../factory/agy.mjs'
import { checkLiveResourceHeadroom, checkLocalMeshPrereqs, normalizeLocalMeshParams, probeLiveResources, runLocalMesh, validateCanonicalGlb } from '../factory/local-mesh.mjs'
import { createFactory, createHttp, missingPackages } from '../factory/server.mjs'
import { callTool, handle } from '../factory/mcp.mjs'
import { QUEUE } from '../factory/fal.mjs'

const here = new URL('.', import.meta.url).pathname
const BASES = join(here, 'fixtures/factory/workflows')
const ok = (msg) => console.log(`  ok   ${msg}`)

// ---- shipped workflows ----
for (const base of listBases()) {
  const faults = workflowFaults(resolveWorkflow(base.id, undefined, () => null))
  assert.deepEqual(faults, [], `workflow ${base.id} does not hold:\n  ${faults.join('\n  ')}`)
}
const car = resolveWorkflow('car', undefined, () => null)
assert.equal(estimate(car).total, 0.75)
assert.equal(estimate(car).paid, 1, 'only the mesh uses fal')
assert.equal(estimate(car).subscription, 3, 'sheet plus two edits, with the badge optional')
assert.equal(estimate(car).dropIn, 0)
for (const step of ['nowheels', 'key']) assert.deepEqual(car.nodes.find((n) => n.id === step).images, ['{sheet.image}'])
assert.deepEqual(car.nodes.map((n) => n.id), ['badge', 'sheet', 'nowheels', 'key', 'cut', 'mesh', 'fair', 'assemble', 'pack'])
assert.equal(car.nodes.find((n) => n.id === 'mesh').views, '{cut.views}')
const carLocal = resolveWorkflow('car-local', undefined, () => null)
assert.equal(estimate(carLocal).total, 0, 'car-local has zero fal cost')
assert.equal(estimate(carLocal).paid, 0, 'car-local has zero paid fal calls')
assert.equal(estimate(carLocal).subscription, 3, 'car-local uses subscription image steps')
assert.equal(estimate(carLocal).local, 1, 'car-local runs one automated local GPU mesh step')
assert.equal(estimate(carLocal).dropIn, 0, 'car-local needs no manual mesh drop-in')
const localMeshNode = carLocal.nodes.find((n) => n.id === 'mesh')
assert.equal(localMeshNode.provider, 'local')
assert.equal(localMeshNode.model, 'pixal3d-geom')
assert.equal(localMeshNode.slot, 'heavy')
assert.equal(localMeshNode.params.resolution, 1536)
assert.equal(localMeshNode.params.fovDeg, 2)
assert.equal(localMeshNode.params.seed, 42)
assert.equal(localMeshNode.params.sparseProjection, true)
assert.equal(localMeshNode.params.lowVram, true)
assert.equal(localMeshNode.params.stripInnerShell, 'auto')
assert.equal(localMeshNode.params.blenderClean, true)
assert.equal(localMeshNode.params.symmetrize, true)
assert.equal(localMeshNode.params.blenderThreads, 4)
assert.ok(carLocal.nodes.every((n) => n.provider !== 'fal'), 'car-local has zero fal fallback')
const localAsmArgs = carLocal.nodes.find((n) => n.id === 'assemble').args
assert.ok(localAsmArgs.includes('--reduce') && localAsmArgs[localAsmArgs.indexOf('--reduce') + 1] === 'fast', 'car-local assemble uses --reduce fast')
assert.ok(localAsmArgs.includes('--rear-hardware'), 'car-local assemble passes --rear-hardware by default (#2095)')
assert.ok(localAsmArgs.includes('--recessed-optics'), 'car-local assemble passes --recessed-optics by default (#2097)')
assert.ok(!localAsmArgs.includes('--sam-snap'), 'car-local assemble keeps --sam-snap opt-in/off by default (#2097)')
assert.ok(!localAsmArgs.includes('--delight'), 'car-local assemble keeps --delight opt-in/off by default (#2097)')
const hostedAsmArgs = car.nodes.find((n) => n.id === 'assemble').args
assert.ok(!hostedAsmArgs.includes('--rear-hardware') && !hostedAsmArgs.includes('--recessed-optics') && !hostedAsmArgs.includes('--delight') && !hostedAsmArgs.includes('--sam-snap'), 'hosted car assemble keeps local SOTA flags opt-in/off')
assert.ok(carLocal.nodes.find((n) => n.id === 'fair').args.includes('--unified'), 'car-local fair uses --unified')
assert.ok(car.nodes.find((n) => n.id === 'fair').args.includes('--continuous'), 'hosted car fair keeps --continuous')
const carLocalReplay = resolveWorkflow('car-local-replay', undefined, () => null)
const replayAsmArgs = carLocalReplay.nodes.find((n) => n.id === 'assemble').args
assert.ok(!replayAsmArgs.includes('--rear-hardware') && !replayAsmArgs.includes('--recessed-optics') && !replayAsmArgs.includes('--delight') && !replayAsmArgs.includes('--sam-snap'), 'car-local-replay assemble keeps local SOTA flags opt-in/default-off (#1970)')
assert.ok(carLocalReplay.nodes.find((n) => n.id === 'fair').args.includes('--unified'), 'car-local-replay fair uses --unified')
assert.equal(estimate(carLocalReplay).total, 0, 'car-local-replay has zero fal cost')
assert.equal(estimate(carLocalReplay).paid, 0)
assert.equal(estimate(carLocalReplay).subscription, 0)
assert.equal(estimate(carLocalReplay).local, 0)
assert.equal(carLocalReplay.nodes.find((n) => n.id === 'mesh').provider, 'import')
assert.ok(carLocalReplay.nodes.every((n) => n.provider !== 'fal' && n.provider !== 'agy'), 'car-local-replay is strictly offline import')
const { args: asmArgs, deps: asmDeps } = car.nodes.find(n => n.id === 'assemble')
// The queue may skip the entire assembler. Each renderer input must also
// invalidate the outer step, or a shader edit can leave old pictures valid.
const graph = JSON.parse(readFileSync(join(here, '../sf/assemble/nodes.json')))
const gameUses = graph.nodes.find(n => n.name === 'game').uses
// Check direct imports in the vehicle pass too. Comparing only the two
// dependency lists would miss a new shader omitted from both.
const pass = ['husk-view', 'husk-materials', 'husk-mips', 'oracle-glb', 'wheels', 'wheel-pack',
  'vehicle-finishes', 'vehicle-surface', 'lights', 'tube-lights', 'workbench-lights', 'normal-oct']
for (const file of ['studio.mjs', ...pass.map(name => '../../page/' + name + '.ts')]) {
  const source = readFileSync(join(here, '../sf/assemble', file), 'utf8')
  for (const [, path] of source.matchAll(/^import\s+(?!type\b)(?:[^'";]*?\s+from\s+)?['"]([./][^'"]+)['"]/gm)) {
    const dep = path.startsWith('/') ? '../..' + path : posix.join(posix.dirname(file), path)
    assert.ok(gameUses.includes(dep), 'untracked ' + file + ' import ' + dep)
  }
}
for (const file of gameUses) {
  const input = posix.join('engine/sf/assemble', file)
  assert.ok(asmDeps.some(dep => input === dep || input.startsWith(dep + '/')), 'untracked game input ' + input)
}
assert.deepEqual(asmArgs.slice(0, 2), ['--route', 'uncut'])
assert.ok(!asmArgs.includes('--glass') && asmArgs.includes('--key-views') && asmArgs.includes('--ref-views'), 'assemble runs the default uncut route with key and ref views')
ok(`${listBases().length} shipped workflow(s) hold; the car workflow is $${estimate(car).total} a car (${estimate(car).paid} paid calls)`)

const broken = (f) => { const w = structuredClone(car); f(w); return workflowFaults(w) }
assert.ok(broken((w) => { w.nodes.find((n) => n.id === 'cut').program = 'engine/factory/programs/nope.py' }).some((f) => f.includes('is missing')))
assert.ok(broken((w) => { w.nodes.find((n) => n.id === 'sheet').images = ['{nowheels.image}'] }).some((f) => f.includes('is no earlier node')))
assert.ok(broken((w) => { w.nodes.find((n) => n.id === 'sheet').images = ['{badge.image}'] }).some((f) => f.includes('runs only when')))
assert.ok(broken((w) => { w.nodes.find((n) => n.id === 'mesh').model = 'no-such-model' }).some((f) => f.includes('is none of')))
const brokenLocal = (f) => { const w = structuredClone(carLocal); f(w); return workflowFaults(w) }
assert.ok(brokenLocal((w) => { w.nodes.find((n) => n.id === 'mesh').model = 'tripo-h35' }).some((f) => f.includes('is none of')))
assert.ok(brokenLocal((w) => { w.nodes.find((n) => n.id === 'mesh').params.resolution = 100 }).some((f) => f.includes('resolution')))
assert.ok(brokenLocal((w) => { w.nodes.find((n) => n.id === 'mesh').params.fovDeg = 0 }).some((f) => f.includes('fovDeg')))
assert.ok(brokenLocal((w) => { w.nodes.find((n) => n.id === 'mesh').params.stripInnerShell = 'bogus' }).some((f) => f.includes('stripInnerShell')))
assert.ok(brokenLocal((w) => { w.nodes.find((n) => n.id === 'mesh').params.blenderClean = false; w.nodes.find((n) => n.id === 'mesh').params.symmetrize = true }).some((f) => f.includes('symmetrize')))
assert.ok(brokenLocal((w) => { w.nodes.find((n) => n.id === 'mesh').params.minOuterFaces = -1 }).some((f) => f.includes('minOuterFaces')))
assert.ok(broken((w) => { w.nodes.find((n) => n.id === 'mesh').model = 'pixal3d-geom' }).some((f) => f.includes('is none of')))
ok('a missing program, a step read before it runs, an optional step read by a plain one, bad local params and mismatched provider/models each fault')

{ // A job's or a step's status is also a class on its pill, dot or row: a rule that starts with a status name styles
  // every element with that status. `.review` once laid out the review panel and stretched every "ready for review" pill.
  const css = readFileSync(join(here, '../factory/public/app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const statuses = ['queued', 'running', 'waiting', 'review', 'failed', 'cancelled', 'added', 'pending', 'done', 'skipped']
  const bare = [...css.matchAll(new RegExp(`(?:^|[\\s,{}>+~])\\.(${statuses.join('|')})(?![\\w-])`, 'g'))].map((m) => m[1])
  assert.deepEqual(bare, [], `the page's CSS styles a status by itself (.${bare.join(', .')}): name layout classes apart from statuses`)
  ok('no CSS rule styles a status class by itself')
}

{ // the status names engine/'s packages a checkout has not installed (the assembler's reduce step calls them)
  const repo = mkdtempSync(join(tmpdir(), 'vw-factory-pkg-'))
  mkdirSync(join(repo, 'engine/node_modules/meshoptimizer'), { recursive: true })
  writeFileSync(join(repo, 'engine/package.json'), JSON.stringify({ dependencies: { meshoptimizer: '1', mikktspace: '1' } }))
  writeFileSync(join(repo, 'engine/node_modules/meshoptimizer/package.json'), '{}')
  assert.deepEqual(missingPackages(repo), ['mikktspace'])
  rmSync(repo, { recursive: true, force: true })
  ok('the status names engine packages that are not installed')
}

{ // uncut gate.json rows (glass_iou, lamps, wheel_fit, paint_reflection, crease, tail_lamp_shape) are read without duplicating component gate files
  const out = mkdtempSync(join(tmpdir(), 'vw-factory-uncut-gates-'))
  mkdirSync(join(out, 'gates'), { recursive: true })
  writeFileSync(join(out, 'gate.json'), JSON.stringify({
    route: 'uncut',
    rows: {
      glass_iou: { pass: true, why: 'glass IoU holds in every view that shows glass' },
      lamps: { pass: false, why: 'under 250.0 cm2: tail side_a_cm2' },
      wheel_fit: { pass: true, why: 'every wheel sits in its arch, one ground plane' },
      paint_reflection: { pass: true, why: 'paint reflection lines stray at most 15 mm (p95) in every view' },
      crease: { pass: false, why: "the painted car keeps at least 80% of the packed car's crease turn" },
      tail_lamp_shape: { pass: true, why: "each side's tail lamp has the reference lamp's shape" },
    },
    PASS: false,
  }))
  writeFileSync(join(out, 'wheelgate.json'), JSON.stringify({ pass: true }))
  writeFileSync(join(out, 'gates', 'maskgate.json'), JSON.stringify({ PASS: true }))
  writeFileSync(join(out, 'gates', 'lampgate.json'), JSON.stringify({ PASS: false }))
  writeFileSync(join(out, 'gates', 'lampshape.json'), JSON.stringify({ PASS: true }))
  const rows = gateRows(out)
  assert.deepEqual(rows.map((r) => [r.row, r.pass]), [
    ['glass_iou', true],
    ['lamps', false],
    ['wheel_fit', true],
    ['paint_reflection', true],
    ['crease', false],
    ['tail_lamp_shape', true],
  ])
  assert.ok(rows.every((r) => r.gate === 'uncut' && typeof r.why === 'string' && r.why.length > 0))
  rmSync(out, { recursive: true, force: true })
  ok('uncut gate rows read all six rows (glass_iou, lamps, wheel_fit, paint_reflection, crease, tail_lamp_shape) with reasons and no duplicates')
}

// ---- the sheet cutter (when the assembler's Python is here) ----
// A drawn contact shadow as dark as the tyres joins them where the assembler's wheel finder looks; the cut step fails
// on it in seconds instead of the assembler failing minutes later (the Rove, December 2026).
const envPython = process.env.VW_ASSEMBLE_PYTHON
const python = envPython || join(homedir(), '.village/engine/assemble/venv/bin/python')
if (envPython && !existsSync(python)) assert.fail(`VW_ASSEMBLE_PYTHON points to missing Python: ${python}`)
if (existsSync(python)) {
  const scratch = mkdtempSync(join(tmpdir(), 'vw-factory-cut-'))
  const draw = `
import sys
from PIL import Image, ImageDraw
for name, shadow in (('clean', False), ('shadow', True)):
    im = Image.new('RGB', (800, 450), (128, 128, 128)); d = ImageDraw.Draw(im)
    for cx, cy in ((0, 0), (400, 0), (0, 225), (400, 225)):
        d.rectangle((cx + 60, cy + 120, cx + 340, cy + 180), fill=(235, 235, 235))
        if shadow: d.rectangle((cx + 70, cy + 196, cx + 330, cy + 205), fill=(30, 30, 30))
        for wx in (110, 290): d.ellipse((cx + wx - 30, cy + 145, cx + wx + 30, cy + 205), fill=(15, 15, 15))
    im.save(sys.argv[1] + '/' + name + '.png')
# A long transit vehicle puts the column gap left of the central 40% of the sheet.
for name, start in (('bus', 220), ('overlap', 160)):
    im = Image.new('RGB', (800, 450), (128, 128, 128)); d = ImageDraw.Draw(im)
    for y in (50, 275):
        d.rectangle((30, y, 170, y + 125), fill='white')
        d.rectangle((start, y, 770, y + 125), fill='white')
    im.save(sys.argv[1] + '/' + name + '.png')
`
  const made = spawnSync(python, ['-I', '-c', draw, scratch], { encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  const cut = (name) => spawnSync(python, ['-I', '-B', join(here, '../factory/programs/cut_sheet.py'), join(scratch, `${name}.png`), join(scratch, name)], { cwd: scratch, encoding: 'utf8' })
  const clean = cut('clean'), shadowed = cut('shadow')
  assert.equal(clean.status, 0, clean.stderr)
  assert.deepEqual(['front', 'left', 'rear', 'right'].map((v) => existsSync(join(scratch, 'clean', `${v}.png`))), [true, true, true, true])
  assert.equal(shadowed.status, 1)
  assert.match(shadowed.stderr, /in the left view a dark ground shadow joins the wheels/)
  const bus = cut('bus')
  assert.equal(bus.status, 0, bus.stderr)
  const report = JSON.parse(readFileSync(join(scratch, 'cut.json'), 'utf8'))
  assert.ok(report.split[0][0] > 170 && report.split[0][1] < 220)
  assert.deepEqual(report.crossing, [0, 0])
  assert.match(cut('overlap').stderr, /no clear split line/)
  rmSync(scratch, { recursive: true, force: true })
  ok('the cutter separates long transit profiles and refuses overlapping views')
  ok('the cutter cuts a clean 2x2 sheet and refuses one whose ground shadow joins the wheels')
  // Thin factory wrapper for 4-view de-lighting (#2097)
  const dScratch = mkdtempSync(join(tmpdir(), 'vw-factory-delight-'))
  const dIn = join(dScratch, 'in'), dOut = join(dScratch, 'out'), dPass = join(dScratch, 'pass')
  mkdirSync(dIn, { recursive: true })
  const mkViews = `
import sys, numpy as np
from PIL import Image
im = np.full((128, 192, 3), 128, np.uint8)
im[24:104, 24:168] = (200, 28, 32)
im[56:64, 40:152] = (248, 240, 240)
for v in ('front', 'left', 'rear', 'right'):
    Image.fromarray(im, 'RGB').save(sys.argv[1] + '/' + v + '.png')
`
  const mk = spawnSync(python, ['-I', '-c', mkViews, dIn], { encoding: 'utf8' })
  assert.equal(mk.status, 0, mk.stderr)
  const dlRun = spawnSync(python, ['-I', '-B', join(here, '../factory/programs/delight_views.py'), dIn, dOut, join(dScratch, 'delight.json'), '--mode', 'lab'], { encoding: 'utf8' })
  assert.equal(dlRun.status, 0, dlRun.stderr)
  const dlRep = JSON.parse(readFileSync(join(dScratch, 'delight.json'), 'utf8'))
  assert.equal(dlRep.mode, 'lab')
  assert.ok(dlRep.pixels_delit > 0 && dlRep.mean_hue_delta_srgb <= 3.0)
  const dlNo = spawnSync(python, ['-I', '-B', join(here, '../factory/programs/delight_views.py'), dIn, dPass, join(dScratch, 'pass.json'), '--no-delight'], { encoding: 'utf8' })
  assert.equal(dlNo.status, 0, dlNo.stderr)
  assert.equal(JSON.parse(readFileSync(join(dScratch, 'pass.json'), 'utf8')).mode, 'passthrough')
  assert.ok(readFileSync(join(dIn, 'front.png')).equals(readFileSync(join(dPass, 'front.png'))))
  rmSync(dScratch, { recursive: true, force: true })
  ok('delight_views.py de-lights 4 views in lab mode with <= 3 sRGB hue shift and passes through under --no-delight')
} else console.log(`  skip the sheet cutter: no assembler Python at ${python} (set VW_ASSEMBLE_PYTHON)`)

// ---- a factory on a scratch data folder, fal mocked ----
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
const GLB = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(16)])
// failNext: fal ends the next request FAILED. dropNext: fal takes the next request but its answer is lost.
// media: pictures come from fal's media host, fileFail times answering 503. resultBusy: the result answers 429. hold: in progress.
const fal = { submits: [], polls: [], failNext: false, failed: new Set(), dropNext: false, media: false, fileFail: 0, resultBusy: 0, hold: false }
const MEDIA = 'https://v3.fal.media'
let seq = 0
async function falFetch(url, opts = {}) {
  const u = new URL(url)
  if (u.origin === MEDIA) {
    assert.equal(opts.headers?.Authorization, undefined, 'a result file is fetched without the key')
    if (fal.fileFail > 0) { fal.fileFail--; return new Response('busy', { status: 503 }) }
    return new Response(PNG, { status: 200 })
  }
  assert.equal(u.origin, QUEUE, `the key goes only to fal's queue (asked ${u.origin})`)
  assert.equal(opts.headers?.Authorization, 'Key test-key')
  assert.equal(opts.headers?.['X-Fal-Store-IO'], '0')
  const json = (o) => new Response(JSON.stringify(o), { status: 200 })
  if (opts.method === 'POST') {
    const id = `r${++seq}`
    fal.submits.push({ endpoint: u.pathname.slice(1), id })
    if (fal.failNext) { fal.failed.add(id); fal.failNext = false }
    if (fal.dropNext) { fal.dropNext = false; throw new TypeError('fetch failed') }
    return json({ request_id: id, status_url: `${QUEUE}/q/requests/${id}/status`, response_url: `${QUEUE}/q/requests/${id}` })
  }
  const [, id, status] = u.pathname.match(/requests\/([\w-]+)(\/status)?$/)
  if (status) { fal.polls.push(id); return json({ status: fal.failed.has(id) ? 'FAILED' : fal.hold ? 'IN_PROGRESS' : 'COMPLETED' }) }
  if (fal.resultBusy > 0) { fal.resultBusy--; return new Response('slow down', { status: 429 }) }
  const mesh = id === 'r-live' || fal.submits.find((s) => s.id === id)?.endpoint.startsWith('tripo')
  return json(mesh ? { model_mesh: { url: `data:model/gltf-binary;base64,${GLB.toString('base64')}` } } : { images: [{ url: fal.media ? `${MEDIA}/files/sheet.png` : `data:image/png;base64,${PNG.toString('base64')}` }] })
}
const meshLib = {
  loadViewDataUris: () => ({}),
  buildProviderPayload: () => ({ endpoint: 'tripo3d/h3.5/multiview-to-3d', body: {} }),
  extractModelOutputUrls: (_m, r) => ({ glbUrl: r.model_mesh.url }),
}

const data = mkdtempSync(join(tmpdir(), 'vw-factory-test-'))
const opts = { data, flags: { workbenchDir: join(data, 'wb') }, fetchImpl: falFetch, keyFn: () => 'test-key', mesh: meshLib, bases: BASES }
let factory = createFactory(opts)
factory.runner.recover()

const until = async (id, want, ms = 20_000) => {
  const end = Date.now() + ms
  for (;;) {
    const job = factory.runner.job(id)
    if ([want].flat().includes(job.status)) return job
    if (Date.now() > end) throw new Error(`job ${id} is ${job.status}, not ${want}:\n${job.events.map((e) => e.msg).join('\n')}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
const submits = (endpoint) => fal.submits.filter((s) => s.endpoint === endpoint).length

try {
  for (const name of ['Jäger', 'JAGER', 'Ja\u0308ger']) {
    const make = factory.store.addBrand({ name })
    assert.equal(make.id, 'jager')
    assert.equal(make.name, 'Jäger')
    assert.ok(make.shipped && existsSync(make.badge))
  }
  assert.equal(factory.store.listBrands().filter(b => b.id === 'jager').length, 1)
  ok('the official Jäger badge is reused across keyboard spellings')

  // A new brand with no badge draws one; the job waits on the step that takes a dropped-in file.
  const photo = factory.store.saveUpload(PNG).id
  let job = factory.runner.createJob({ workflow: 'tiny', inputs: { photos: [photo], brand: { name: 'Acme Motors' } }, by: 'test' })
  const id = job.id
  job = await until(id, 'waiting')
  assert.equal(job.nodes.edit.status, 'waiting')
  assert.deepEqual([submits('fal-ai/nano-banana-pro'), submits('fal-ai/nano-banana-pro/edit')], [1, 1], 'the badge and the sheet were each sent once')
  assert.ok(factory.store.brand('acme-motors')?.badge, 'the drawn badge is kept as the new brand\'s')
  ok('a new brand draws its badge once and keeps it; the job waits on the step that takes a file')

  // The dropped-in file moves it on to review, with the gate rows and renders read from the assembler's folder.
  factory.runner.importStep(id, 'edit', factory.store.saveUpload(Buffer.concat([PNG, Buffer.from('edit')])).id, { by: 'test' })
  job = await until(id, 'review')
  assert.equal(submits('tripo3d/h3.5/multiview-to-3d'), 1)
  assert.equal(job.review.rows.length, 2)
  assert.deepEqual(job.review.rows.filter((r) => !r.pass).map((r) => r.row), ['wheels_round'])
  assert.equal(job.review.pics.length, 1)
  assert.equal(JSON.parse(readFileSync(join(factory.runner.nodeDir(job, 'assemble'), 'out/car.json'), 'utf8')).lengthMm, 4600, 'programs get CAR_MM')
  // #1373: the drawn badge is kept for the brand, not in the job's inputs (fixed when the job was made); the assembler still gets it.
  assert.equal(job.inputs.brand.badge, null)
  assert.equal(JSON.parse(readFileSync(join(factory.runner.nodeDir(job, 'assemble'), 'out/car.json'), 'utf8')).badge, join(factory.runner.nodeDir(job, 'badge'), 'badge.png'), 'the assembler gets the drawn badge')
  ok('a dropped-in file runs the rest; review carries 2 gate rows (1 failing, first) and the renders; the assembler gets the job\'s drawn badge')

  // Sent back unchanged: every step is reused and nothing is paid for again.
  const before = fal.submits.length
  factory.runner.retry(id, { by: 'test' })
  job = await until(id, 'review')
  assert.equal(fal.submits.length, before, 'a retry with nothing changed sends nothing')
  assert.ok(job.snapshot.nodes.filter((n) => job.nodes[n.id].status === 'done').every((n) => job.nodes[n.id].reused), 'every step reused')
  ok('a retry with nothing changed reuses every step and sends nothing')

  // An edit to one step's settings reruns that step and the ones after it, and nothing else.
  factory.editWorkflow('tiny', { node: 'mesh', change: { params: { textureQuality: 'detailed' } }, note: 'cheaper mesh', by: 'test' })
  assert.equal(factory.editWorkflow('tiny', { node: 'mesh', change: { params: { textureQuality: 'detailed' } }, by: 'test' }).versions, 1, 'an edit that changes nothing makes no version')
  factory.runner.retry(id, { latest: true, by: 'test' })
  job = await until(id, 'review')
  assert.equal(job.workflow.version, 1)
  assert.equal(submits('tripo3d/h3.5/multiview-to-3d'), 2, 'the edited mesh step was sent again')
  assert.equal(submits('fal-ai/nano-banana-pro/edit'), 1, 'the sheet before it was not')
  assert.deepEqual(['sheet', 'edit'].map((n) => job.nodes[n].reused), [true, true])
  assert.deepEqual(['mesh', 'fair', 'assemble', 'pack'].map((n) => job.nodes[n].reused), [false, false, false, false])
  ok('an edit to the mesh step reruns it and the steps after it; the sheet and the dropped-in file are reused')

  // Versions and forks: version 0 is the base; a fork follows its parent's later edits.
  factory.forkWorkflow('tiny', { name: 'glass trial', by: 'test' })
  factory.editWorkflow('tiny', { node: 'sheet', change: { prompt: 'A sheet, four views' }, by: 'test' })
  assert.equal(resolveWorkflow('tiny-glass-trial', undefined, factory.store.readOverlay, BASES).nodes.find((n) => n.id === 'sheet').prompt, 'A sheet, four views', 'a fork follows its parent')
  assert.equal(resolveWorkflow('tiny', 0, factory.store.readOverlay, BASES).nodes.find((n) => n.id === 'mesh').params.textureQuality, 'extreme', 'version 0 is the base')
  factory.editWorkflow('tiny', { node: 'sheet', change: { prompt: 'A sheet of this car' }, by: 'test' })
  assert.equal(factory.store.readOverlay('tiny').versions.at(-1).overrides.sheet, undefined, 'a change back to the base value leaves the overlay')
  assert.throws(() => factory.editWorkflow('tiny', { node: 'fair', change: { program: 'x.mjs' } }), /not editable/)
  ok('versions keep each edit, version 0 is the base, a fork follows its parent, and a program cannot be swapped by an edit')

  // A failing stage stops the steps after it; a retry from it finishes the car.
  process.env.FACTORY_TEST_FAIL = 'fair'
  factory.runner.retry(id, { from: 'fair', by: 'test' })
  job = await until(id, 'failed')
  assert.equal(job.nodes.fair.status, 'failed')
  assert.match(job.nodes.fair.error, /failing on purpose/)
  assert.deepEqual(['assemble', 'pack'].map((n) => job.nodes[n].status), ['pending', 'pending'])
  delete process.env.FACTORY_TEST_FAIL
  factory.runner.retry(id, { from: 'fair', by: 'test' })
  job = await until(id, 'review')
  process.env.FACTORY_TEST_FAIL = 'assemble'
  factory.runner.retry(id, { from: 'assemble', by: 'test' })
  job = await until(id, 'failed')
  assert.match(job.nodes.assemble.error, /^exited 1\nnode wheels failed \(exit 1\) after 5 ms\nTraceback[^\n]*\nKeyError: 'front'/, 'a failure inside the assembler leads with the failing stage and its log')
  const asmDetail = factory.jobDetail(id).assembler
  assert.deepEqual(asmDetail.filter((a) => a.failed).map((a) => a.name), ['wheels'], 'the assembler step marks which of its nodes failed')
  assert.equal(new Set(asmDetail.map((a) => a.name)).size, asmDetail.length, 'assembler nodes are filtered to one route with no duplicate names')
  assert.ok(asmDetail.some((a) => a.name === 'maskgate') && !asmDetail.some((a) => a.name === 'openings'), 'default assembler detail follows the uncut route')
  delete process.env.FACTORY_TEST_FAIL
  factory.runner.retry(id, { from: 'assemble', by: 'test' })
  job = await until(id, 'review')
  ok('a failing stage fails the job with its log tail and blocks only what reads it; inside the assembler it names the stage and its log; a retry finishes the car')

  // fal ending a request with an error: a retry sends a new request instead of waiting on the dead one.
  fal.failNext = true
  const sheets = submits('fal-ai/nano-banana-pro/edit')
  factory.runner.retry(id, { from: 'sheet', by: 'test' })
  job = await until(id, 'failed')
  assert.match(job.nodes.sheet.error, /ended FAILED/)
  factory.runner.retry(id, { by: 'test' })
  job = await until(id, ['waiting', 'review'])
  assert.equal(submits('fal-ai/nano-banana-pro/edit'), sheets + 2, 'the failed request was sent again, once')
  factory.runner.importStep(id, 'edit', factory.store.saveUpload(Buffer.concat([PNG, Buffer.from('edit')])).id, { by: 'test' })
  await until(id, 'review')
  ok('a request fal ended with FAILED is sent again on retry, not waited on')

  // fal answered, but the file did not come down (its media host busy), or the result said 429: a retry waits on the
  // same request and fetches the answer again. One request, paid once, in the spend.
  const SHEET = 'fal-ai/nano-banana-pro/edit', dropEdit = () => factory.runner.importStep(id, 'edit', factory.store.saveUpload(Buffer.concat([PNG, Buffer.from(`edit${seq}`)])).id, { by: 'test' })
  let n0 = submits(SHEET), spent0 = factory.runner.summary(job).cost
  fal.media = true; fal.fileFail = 1
  factory.runner.retry(id, { from: 'sheet', by: 'test' })
  job = await until(id, 'failed')
  assert.match(job.nodes.sheet.error, /fal file: HTTP 503/)
  factory.runner.retry(id, { by: 'test' })
  job = await until(id, ['waiting', 'review'])
  fal.resultBusy = 1
  factory.runner.retry(id, { from: 'sheet', by: 'test' })
  job = await until(id, 'failed')
  assert.match(job.nodes.sheet.error, /HTTP 429/)
  factory.runner.retry(id, { by: 'test' })
  job = await until(id, ['waiting', 'review'])
  fal.media = false
  assert.equal(submits(SHEET), n0 + 2, 'two takes, one request each')
  assert.equal(factory.runner.summary(job).cost, Math.round((spent0 + 0.3) * 100) / 100, 'the spend counts both takes, each once')
  dropEdit(); job = await until(id, 'review')
  ok('an answer whose file or result did not come down is fetched again on retry, not paid for again; the spend counts every take once')

  // fal took a request but its answer was lost: a plain retry does not resend it; a new take from that step does.
  n0 = submits(SHEET)
  fal.dropNext = true
  factory.runner.retry(id, { from: 'sheet', by: 'test' })
  job = await until(id, 'failed')
  assert.match(job.nodes.sheet.error, /may have taken this request and may bill it\. Run again from here/)
  factory.runner.retry(id, { by: 'test' })
  job = await until(id, 'failed')
  assert.equal(submits(SHEET), n0 + 1, 'a plain retry sent nothing')
  factory.runner.retry(id, { from: 'sheet', by: 'test' })
  job = await until(id, ['waiting', 'review'])
  assert.equal(submits(SHEET), n0 + 2, 'the new take sent one request')
  dropEdit(); job = await until(id, 'review')
  ok('a request whose answer was lost while sending fails; only a new take from that step sends it again')

  // Stop, then Retry at once: refused while the stopped step winds down; then the retry picks up the same request.
  n0 = submits(SHEET)
  fal.hold = true
  factory.runner.retry(id, { from: 'sheet', by: 'test' })
  for (let t = Date.now(); !factory.runner.job(id).nodes.sheet.remote?.requestId; await new Promise((r) => setTimeout(r, 20))) if (Date.now() - t > 5000) throw new Error('the sheet was never sent')
  factory.runner.cancel(id, { by: 'test' })
  assert.throws(() => factory.runner.retry(id, { by: 'test' }), /still stopping/)
  for (let t = Date.now(); factory.runner.running().some((k) => k.startsWith(`${id}/`)); await new Promise((r) => setTimeout(r, 20))) if (Date.now() - t > 5000) throw new Error('the stop never finished')
  fal.hold = false
  factory.runner.retry(id, { by: 'test' })
  job = await until(id, ['waiting', 'review'])
  assert.equal(submits(SHEET), n0 + 1, 'the retry waited on the request the stopped take had sent')
  dropEdit(); job = await until(id, 'review')
  ok('a retry right after a stop is refused until the step has stopped, then picks up the request it had sent')

  // The assembler keeps its folder on a retry, so it can skip its own fresh nodes.
  writeFileSync(join(data, 'jobs', id, 'nodes', 'assemble', 'kept.txt'), 'x')
  factory.runner.retry(id, { from: 'assemble', by: 'test' })
  job = await until(id, 'review')
  assert.ok(existsSync(join(data, 'jobs', id, 'nodes', 'assemble', 'kept.txt')), 'an incremental step keeps its folder')
  ok('an incremental program step (the assembler) keeps its folder on a retry')

  // A restart: a paid step with a request id waits on it; one cut off while sending fails and is not resent.
  const job2 = factory.runner.createJob({ workflow: 'tiny', inputs: { photos: [photo] }, by: 'test' })
  await until(job2.id, 'waiting')
  factory.runner.importStep(job2.id, 'edit', factory.store.saveUpload(Buffer.concat([PNG, Buffer.from('edit')])).id, { by: 'test' })
  await until(job2.id, 'review')
  const doc = factory.store.readJob(job2.id)
  Object.assign(doc.nodes.mesh, { status: 'running', lastKey: null, remote: { endpoint: 'tripo3d/h3.5/multiview-to-3d', key: doc.nodes.mesh.key, requestId: 'r-live', statusUrl: `${QUEUE}/q/requests/r-live/status`, responseUrl: `${QUEUE}/q/requests/r-live` } })
  for (const n of ['fair', 'assemble', 'pack']) doc.nodes[n].status = 'pending'
  rmSync(join(data, 'jobs', job2.id, 'nodes', 'mesh', 'raw.glb'))
  doc.status = 'running'
  factory.store.writeJob(doc)
  const job3 = factory.runner.createJob({ workflow: 'tiny', inputs: { photos: [photo], name: 'cut off' }, by: 'test' })
  await until(job3.id, 'waiting')
  const doc3 = factory.store.readJob(job3.id)
  Object.assign(doc3.nodes.sheet, { status: 'running', lastKey: null, remote: { endpoint: 'fal-ai/nano-banana-pro/edit', key: doc3.nodes.sheet.key, sending: new Date().toISOString() } })
  doc3.nodes.edit.status = 'pending'
  doc3.status = 'running'
  factory.store.writeJob(doc3)
  const sent = fal.submits.length
  factory = createFactory(opts)
  factory.runner.recover()
  const back = await until(job2.id, 'review')
  const cut = await until(job3.id, 'failed')
  assert.equal(fal.submits.length, sent, 'nothing was sent again after the restart')
  assert.match(cut.nodes.sheet.error, /while sending/)
  assert.equal(back.nodes.mesh.reused, false, 'the mesh step took the answer to the request it had already sent')
  assert.ok(fal.polls.includes('r-live'))
  ok('after a restart a paid step waits on its saved request, and one cut off while sending fails without being resent')

  // #1373: every badge a brand can have reaches the assembler, and a branded job whose picture is gone fails with the reason
  // instead of making the car unbranded. (fal and the assembler are stand-ins: this proves what the factory hands over; the badge
  // stage's own handling of each picture is engine/sf/assemble/badgegate.py --selftest.)
  const badgeRun = async (brand, want = 'review') => {
    const j = factory.runner.createJob({ workflow: 'tiny', inputs: { photos: [photo], brand }, by: 'test' })
    await until(j.id, 'waiting')
    factory.runner.importStep(j.id, 'edit', factory.store.saveUpload(Buffer.concat([PNG, Buffer.from('edit')])).id, { by: 'test' })
    const done = await until(j.id, want)
    const out = join(factory.runner.nodeDir(done, 'assemble'), 'out/car.json')
    return { job: done, badge: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')).badge : undefined }
  }
  assert.equal((await badgeRun({ id: 'richter' })).badge, 'richter', 'a shipped brand goes by its id (the stage reads its flat icon)')
  assert.equal((await badgeRun({ id: 'jager' })).badge, 'jager')
  const icons = mkdtempSync(join(data, 'emblems-'))
  for (const id of ['jager', 'richter']) writeFileSync(join(icons, id + '-icon.webp'), 'front')
  const stag = join(icons, 'jager-rear.webp')
  writeFileSync(stag, 'stag')
  const originalMarks = badgeHashes('jager', icons), otherMarks = badgeHashes('richter', icons)
  writeFileSync(stag, 'revised stag')
  const newMarks = badgeHashes('jager', icons)
  assert.equal(newMarks.badge, originalMarks.badge)
  assert.notEqual(newMarks.rearBadge, originalMarks.rearBadge, 'editing only the stag invalidates assembly')
  assert.deepEqual(badgeHashes('richter', icons), otherMarks)
  assert.deepEqual(Object.keys(badgeHashes(stag, icons)), ['badge'], 'a custom picture remains a single input')
  rmSync(stag)
  assert.throws(() => badgeHashes('jager', icons), /ENOENT/)
  ok('the assembler key tracks both Jäger emblems and leaves other makes alone')
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1])
  for (const [name, pic] of [['Cutout Motors', PNG], ['Photo Motors', JPEG]]) {
    const r = await badgeRun({ name, badge: factory.store.saveUpload(pic).id })
    assert.ok(r.badge && r.badge === factory.store.brand(r.job.inputs.brand.id).badge && existsSync(r.badge), `${name}: the uploaded picture goes as a path`)
  }
  assert.equal((await badgeRun(null)).badge, '', 'no brand: no badge')
  // A file dropped in on the finished badge step replaces the drawn one for this job, although the brand keeps the first picture.
  const drawn = await badgeRun({ name: 'Redrawn Motors' })
  const kept = factory.store.brand('redrawn-motors').badge
  const replacement = Buffer.concat([PNG, Buffer.from('cut-out')])
  factory.runner.importStep(drawn.job.id, 'badge', factory.store.saveUpload(replacement).id, { by: 'test' })
  const redone = await until(drawn.job.id, 'review')
  const handed = JSON.parse(readFileSync(join(factory.runner.nodeDir(redone, 'assemble'), 'out/car.json'), 'utf8')).badge
  assert.deepEqual(readFileSync(handed), replacement, 'the assembler runs again with the replacement badge, not the brand\'s stored one')
  assert.notDeepEqual(readFileSync(kept), replacement)
  const ghost = factory.store.addBrand({ name: 'Ghost Motors', badgeFile: (() => { const f = join(data, 'ghost.png'); writeFileSync(f, PNG); return f })() })
  rmSync(ghost.badge)
  const lost = await badgeRun({ id: 'ghost-motors' }, 'failed')
  assert.equal(lost.badge, undefined, 'the assembler did not run')
  assert.match(lost.job.nodes.assemble.error, /the brand Ghost Motors has no badge picture to build on the car/)
  ok('a shipped brand goes by id, an uploaded PNG or JPEG by its path, none without a brand; a replaced badge step wins over the stored picture; a brand whose picture is gone fails the assembler with the reason')

  // The podium: the pack goes where the workbench's ?husk= reads it, before Add.
  // Before it sends anyone there it asks the engine server whether the podium can show the car.
  const engine = { routes: true }
  const fakeEngine = createServer((q, r) => {
    const rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/workbench\/asset\//, '')
    const file = join(data, 'wb', rel)
    if (!engine.routes || !q.url.startsWith('/workbench/asset/')) { r.writeHead(404); return r.end('not here') }
    if (!existsSync(file)) { r.writeHead(404); return r.end('asset not found') }
    r.writeHead(200); r.end(readFileSync(file))
  })
  await new Promise((r) => fakeEngine.listen(0, '127.0.0.1', r))
  factory.config.engine = `http://127.0.0.1:${fakeEngine.address().port}`
  await assert.rejects(factory.runner.podium(id), /has no rove\.json/, 'no staged Rove to stand the pack in')
  writeFileSync(join(data, 'wb', 'rove.json'), '{}')
  engine.routes = false
  await assert.rejects(factory.runner.podium(id), /runs without its workbench/, 'an engine server without --studio')
  engine.routes = true
  const pod = await factory.runner.podium(id)
  assert.ok(existsSync(join(data, 'wb', 'husk', `${pod.name}.bin`)) && pod.url.includes(`stage=workbench`) && pod.url.endsWith(`husk=${pod.name}`))

  // When a job emits its own 10 cm coarse core (`car-core.json`), podium works WITHOUT `rove.json` and passes `&asset=`,
  // while `add()` refuses any job whose `coarse_core` gate failed (#1213).
  const asmNode = factory.runner.job(id).snapshot.nodes.find((n) => n.assembler)
  asmNode.out.core = 'out/car-core.json'
  const asmOutDir = join(factory.runner.nodeDir(factory.runner.job(id), 'assemble'), 'out')
  writeFileSync(join(asmOutDir, 'car-core.json'), JSON.stringify({ name: 'acme', size: [44, 15, 18], looks: [] }))
  rmSync(join(data, 'wb', 'rove.json'), { force: true })
  const podOwn = await factory.runner.podium(id)
  assert.ok(existsSync(join(data, 'wb', `${podOwn.name}.json`)), 'podium staged the car\'s own car-core.json')
  assert.ok(podOwn.url.includes(`&asset=${encodeURIComponent(`/workbench/asset/${podOwn.name}.json`)}`), `podium URL passes own asset: ${podOwn.url}`)
  await new Promise((r) => fakeEngine.close(r))
  await assert.rejects(factory.runner.podium(id), /No engine server answers/, 'no engine server')
  ok(`the podium copy is ${pod.name}.bin, opened with ?stage=workbench&husk= (and &asset= when car-core.json exists); no server, no workbench routes or no staged Rove/core each say so instead`)

  // Failing coarse_core gate blocks Add to game; clearing it lets Add copy `<name>.json` alongside `<name>.bin`.
  const reviewRows = factory.runner.job(id).review.rows
  for (const row of ['cabin', 'entry']) {
    assert.throws(() => factory.runner.add(id), new RegExp(row + ' gate'), 'missing ' + row)
    reviewRows.push({ gate: 'uncut', row, pass: false })
    assert.throws(() => factory.runner.add(id), new RegExp(row + ' gate'), 'failed ' + row)
    reviewRows.at(-1).pass = true
  }
  reviewRows.push({ gate: 'uncut', row: 'coarse_core', pass: false, why: 'no_fine_skin: fine look present' })
  assert.throws(() => factory.runner.add(id, { by: 'test', carId: 'Acme Blocked' }), /coarse-core gate/)
  reviewRows.pop()
  assert.throws(() => factory.runner.add(id), /both device packs/)
  const packNode = factory.runner.job(id).snapshot.nodes.find(n => n.out?.pack)
  packNode.out.phone = 'car.phone.bin'
  writeFileSync(join(factory.runner.nodeDir(factory.runner.job(id), packNode.id), packNode.out.phone), 'phone')

  // Add: the car goes to the garage and to the workbench's husk folder (plus `<name>.json` coarse core).
  assert.throws(() => factory.runner.portraitsArgs(id), /must be added/)
  job = factory.runner.add(id, { by: 'test', carId: 'acme_test' })
  assert.equal(job.status, 'added')
  for (const f of ['acme_test.bin', 'acme_test.json', 'car.glb', 'car.json', 'car-meta.json', 'pics/car-side.png', 'badge.png']) assert.ok(existsSync(join(data, 'garage', 'acme_test', f)), `garage has ${f}`)
  assert.ok(existsSync(join(data, 'wb', 'husk', 'acme_test.bin')), 'the workbench reads it with ?husk=acme_test')
  assert.equal(readFileSync(job.car.phone, 'utf8'), 'phone')
  assert.ok(existsSync(join(data, 'wb', 'acme_test.json')), 'the workbench has the car\'s own coarse core')
  const pArgs = factory.runner.portraitsArgs(id, { outDir: join(data, 'valet-out'), rolesDir: join(data, 'roles-out'), check: true })
  assert.ok(pArgs.args.includes('--husk') && pArgs.args.includes(join(data, 'garage', 'acme_test', 'acme_test.bin')) && pArgs.args.includes('--core') && pArgs.args.includes('--check'))
  let activePortraits = 0, maxPortraits = 0
  await Promise.all([
    factory.runner.portraits(id, {
      outDir: join(data, 'valet-out'),
      rolesDir: join(data, 'roles-out'),
      runProgram: async () => {
        activePortraits++
        maxPortraits = Math.max(maxPortraits, activePortraits)
        await new Promise((r) => setTimeout(r, 25))
        activePortraits--
        return 'ok'
      },
    }),
    factory.runner.portraits(id, {
      outDir: join(data, 'valet-out'),
      rolesDir: join(data, 'roles-out'),
      runProgram: async () => {
        activePortraits++
        maxPortraits = Math.max(maxPortraits, activePortraits)
        await new Promise((r) => setTimeout(r, 25))
        activePortraits--
        return 'ok'
      },
    }),
  ])
  assert.equal(maxPortraits, 1, 'concurrent portraits() calls serialize against the shared workbench daemon')
  const ranPortraits = await factory.runner.portraits(id, { outDir: join(data, 'valet-out'), rolesDir: join(data, 'roles-out'), runProgram: async () => 'ok' })
  assert.equal(ranPortraits.id, 'acme_test')
  assert.equal(factory.runner.job(id).car.portraits.outDir, join(data, 'valet-out'))
  assert.throws(() => factory.runner.retry(id), /added to the game/)
  ok('Add blocks failed coarse-core gates and puts the pack, coarse core, car, renders and badge in the garage and workbench; portraitsArgs/portraits target the added pack')

  // The HTTP API: the page by its origin, agents by the token, nobody else.
  const token = 'test-token'
  const server = createServer(createHttp(factory, { token, hosts: new Set() }))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const host = `127.0.0.1:${port}`
  const hosts = new Set([host])
  server.removeAllListeners('request')
  server.on('request', createHttp(factory, { token, hosts }))
  const base = `http://${host}`
  const req = (path, init = {}) => fetch(base + path, init).then(async (r) => ({ status: r.status, body: await r.text() }))
  assert.equal((await req('/api/status')).status, 200)
  // fetch drops a Host header, so this one goes by node:http (a DNS-rebinding page arrives with its own host name).
  const rebound = await new Promise((r, j) => request({ host: '127.0.0.1', port, path: '/api/status', headers: { Host: 'evil.example' } }, (res) => { res.resume(); r(res.statusCode) }).on('error', j).end())
  assert.equal(rebound, 403, 'another host name')
  assert.equal((await req('/api/jobs', { method: 'POST', body: '{}' })).status, 403, 'a change with neither the origin nor the token')
  assert.equal((await req('/api/jobs', { method: 'POST', body: '{}', headers: { Origin: 'https://evil.example' } })).status, 403, 'a change from another origin')
  assert.equal((await req('/api/status', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403, 'a read from another site')
  assert.equal((await req('/api/jobs', { method: 'POST', body: '{"workflow":"tiny","inputs":{}}', headers: { Origin: base } })).status, 400, 'the page reaches the API and is told what is missing')
  assert.equal((await req('/kit/fonts/..%2F..%2Fpackage.json')).status, 404, 'no path out of the kit')
  assert.equal((await req(`/api/jobs/${id}/files/..%2F..%2Fdaemon.json`)).status, 404, 'no path out of a job')
  assert.equal((await req(`/api/jobs/${id}/nodes/..%2F..%2F${job2.id}%2Fnodes%2Fmesh/log`)).status, 404, 'a step log is read only for a step of that job')
  // The same intent twice (a form sent again after its answer was lost) gets the first job back, not a second car.
  const ask = () => req('/api/jobs', { method: 'POST', body: JSON.stringify({ workflow: 'tiny', intent: 'test-intent-1', inputs: { photos: [photo] } }), headers: { Origin: base, 'Content-Type': 'application/json' } })
  const [first, second] = [JSON.parse((await ask()).body), JSON.parse((await ask()).body)]
  assert.equal(first.id, second.id, 'one job for one intent')
  factory.runner.cancel(first.id, { by: 'test' })
  assert.match((await req('/')).body, /Car Factory/)
  ok('the API refuses other hosts, cross-site reads, and changes without the page\'s origin or the token; files stay in their folders; one intent makes one job')

  // The MCP tools speak the same API with the token.
  const daemon = { url: `${base}/`, token }
  const list = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {})
  assert.ok(list.result.tools.some((t) => t.name === 'factory_car_create'))
  assert.ok(list.result.tools.some((t) => t.name === 'factory_sculpt_inspect'))
  const invalid = await handle({ id: 2, method: 'tools/call', params: {
    name: 'factory_sculpt_inspect', arguments: { file: join(data, 'photo.png') },
  } }, { data, daemon: {}, fetchImpl: () => assert.fail('sculpt checks are local') })
  assert.ok(invalid.result.isError)
  assert.match(invalid.result.content[0].text, /Expected a Blender file/)
  const wf = await callTool('factory_workflow', { id: 'tiny' }, { data, daemon })
  assert.equal(wf.nodes.find((n) => n.id === 'mesh').params.textureQuality, 'detailed')
  const agentJob = await callTool('factory_job', { id }, { data, daemon })
  assert.equal(agentJob.status, 'added')
  assert.ok(agentJob.review.renders.every((p) => existsSync(p)), 'an agent gets paths it can open')
  const refine = (args = {}) => callTool('factory_job_refinement', { id, ...args }, { data, daemon })
  const beforeRefine = JSON.stringify(factory.runner.job(id))
  const bodyWork = join(agentJob.steps.find(s => s.id === 'assemble').files.car, '..', 'work')
  mkdirSync(bodyWork, { recursive: true })
  writeFileSync(join(bodyWork, 'body-faired.glb'), 'normal map source')
  const bundle = await refine(), inventory = JSON.parse(readFileSync(bundle.manifest))
  assert.equal(readFileSync(join(bundle.dir, 'source/body-faired.glb'), 'utf8'), 'normal map source')
  assert.equal(bundle.model, 'gpt-6.3-astra')
  assert.equal(bundle.reasoningEffort, 'persistent')
  assert.equal((await refine()).dir, bundle.dir, 'a repeated handoff reuses the same inputs')
  assert.deepEqual(readFileSync(bundle.car), readFileSync(agentJob.steps.find(s => s.id === 'assemble').files.car))
  for (const file of ['originals/photo-1.png', 'sheets/sheet.png', 'sheets/edit.png', 'brand/emblem.png',
    'source/raw.glb', 'source/fair.glb', 'source/car.glb', 'source/car.json', 'source/car.bin', 'baseline/render-1.png', 'brief.md']) {
    assert.ok(inventory.files.some(f => f.path === file && f.sha256.length === 64), file)
  }
  assert.ok(!JSON.stringify(inventory).includes(data) && !inventory.files.some(f => /request|log/.test(f.path)))
  const more = await refine({ markings: ['Rear model name'], studies: [agentJob.inputs.photos[0]] })
  assert.notEqual(more.dir, bundle.dir)
  assert.ok(existsSync(join(more.dir, 'studies/view-1.png')))
  await assert.rejects(refine({ studies: [bundle.car] }), /Expected a picture/)
  await assert.rejects(refine({ id: first.id }), /completed Factory job/)
  writeFileSync(bundle.car, 'artist changed the snapshot')
  await assert.rejects(refine(), /input changed/)
  assert.equal(JSON.stringify(factory.runner.job(id)), beforeRefine)
  assert.deepEqual(readFileSync(more.car), readFileSync(agentJob.steps.find(s => s.id === 'assemble').files.car))
  ok('private refinement includes originals, all images, badge and models, detects edits and leaves the job alone')
  const bad = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'factory_job_retry', arguments: { id } } }, { data, daemon })
  assert.equal(bad.result.isError, true)
  ok('the MCP tools read the same jobs and workflows through the API, and report refusals as tool errors')
  server.close()

  // A stream can name a convincing path in its reply, or have no successful image tool call.
  const makePng = (w, h) => {
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
    const crc = (buf) => {
      let c = 0xffffffff
      for (const byte of buf) { c ^= byte; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0) }
      return (c ^ 0xffffffff) >>> 0
    }
    const chunk = (tag, body) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(body.length, 0)
      const type = Buffer.from(tag, 'ascii')
      const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(Buffer.concat([type, body])), 0)
      return Buffer.concat([len, type, body, sum])
    }
    const row = Buffer.alloc(1 + w * 4)
    const idat = deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
  }
  const makeJpeg = (w, h) => {
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 0x01, 0x01, 0x11, 0x00])
    return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])])
  }
  const makeWebp = (w, h) => {
    const buf = Buffer.alloc(25)
    buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(17, 4); buf.write('WEBP', 8, 'latin1')
    buf.write('VP8L', 12, 'latin1'); buf.writeUInt32LE(5, 16); buf[20] = 0x2f
    buf.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 21)
    return buf
  }
  const sha256 = (b) => createHash('sha256').update(b).digest('hex')
  const conversation = '11111111-2222-4333-8444-555555555555'
  const streams = [
    { event: 'init', conversation_id: conversation },
    { event: 'step_update', step_update: { state: 'DONE', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'image-generator' }] } } },
    { event: 'result', result: { status: 'SUCCESS', conversation_id: conversation, response: '/unrelated/photo.png' } },
  ]
  const stream = (entries) => entries.map((e) => JSON.stringify(e)).join('\n')
  const convDir = join(data, conversation)
  const image = join(convDir, 'output.png')
  mkdirSync(convDir)
  // Zero valid files -> throws.
  assert.throws(() => generatedPicture(stream(streams), 0, data))
  writeFileSync(join(convDir, 'notes.txt'), 'not an image')
  assert.throws(() => generatedPicture(stream(streams), 0, data))
  // Symlink alone -> throws.
  symlinkSync(factory.store.uploadPath(photo), image)
  assert.throws(() => generatedPicture(stream(streams), 0, data))
  rmSync(image)
  // Single valid file -> returns bytes + metadata.
  writeFileSync(image, PNG)
  const single = generatedPicture(stream(streams), 0, data)
  assert.deepEqual(single.bytes, PNG)
  assert.equal(single.drawCount, 1)
  assert.equal(single.width, 1)
  assert.equal(single.height, 1)
  assert.equal(single.sha256, sha256(PNG))
  // Stale file alone -> throws.
  assert.throws(() => generatedPicture(stream(streams), Date.now() + 10_000, data))
  // Failed / incomplete / corrupt streams -> throw.
  assert.throws(() => generatedPicture(stream([streams[0], streams[2]]), 0, data))
  assert.throws(() => generatedPicture(stream([streams[0], streams[1], { event: 'result', result: { status: 'ERROR', conversation_id: conversation } }]), 0, data))
  assert.throws(() => generatedPicture(stream([streams[0], { event: 'step_update', step_update: { state: 'DONE', tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'other' }] } } }, streams[2]]), 0, data))
  assert.throws(() => generatedPicture('{bad-json', 0, data))

  // #1996 multi-draw: 2+ valid fresh files select newest + accurate drawCount, dimensions, and sha256.
  const imgOlder = makePng(64, 36)
  const imgNewer = makePng(1344, 756)
  const olderPath = join(convDir, 'draw-1.png')
  const newerPath = join(convDir, 'draw-2.png')
  rmSync(image)
  writeFileSync(olderPath, imgOlder)
  writeFileSync(newerPath, imgNewer)
  const tBase = Date.now() / 1000
  utimesSync(olderPath, tBase - 10, tBase - 10)
  utimesSync(newerPath, tBase - 2, tBase - 2)
  const multi = generatedPicture(stream(streams), (tBase - 20) * 1000, data)
  assert.deepEqual(multi.bytes, imgNewer)
  assert.equal(multi.drawCount, 2)
  assert.equal(multi.width, 1344)
  assert.equal(multi.height, 756)
  assert.equal(multi.sha256, sha256(imgNewer))

  // Timestamp tie: identical mtimeMs breaks deterministically by filename (descending).
  const tieA = makeJpeg(320, 180)
  const tieB = makeWebp(640, 360)
  rmSync(olderPath); rmSync(newerPath)
  const tiePathA = join(convDir, 'draw-a.jpg')
  const tiePathB = join(convDir, 'draw-b.webp')
  writeFileSync(tiePathA, tieA)
  writeFileSync(tiePathB, tieB)
  utimesSync(tiePathA, tBase - 3, tBase - 3)
  utimesSync(tiePathB, tBase - 3, tBase - 3)
  const tied = generatedPicture(stream(streams), (tBase - 20) * 1000, data)
  assert.deepEqual(tied.bytes, tieB)
  assert.equal(tied.drawCount, 2)
  assert.equal(tied.width, 640)
  assert.equal(tied.height, 360)
  assert.equal(tied.sha256, sha256(tieB))

  // Stale file alongside a fresh file: stale is excluded, fresh is selected with drawCount 1.
  utimesSync(tiePathA, tBase - 60, tBase - 60)
  const withStale = generatedPicture(stream(streams), (tBase - 10) * 1000, data)
  assert.deepEqual(withStale.bytes, tieB)
  assert.equal(withStale.drawCount, 1)

  // Security & corrupt candidates fail closed even alongside a valid fresh image.
  symlinkSync(factory.store.uploadPath(photo), join(convDir, 'evil.png'))
  assert.throws(() => generatedPicture(stream(streams), (tBase - 10) * 1000, data), /did not return/)
  rmSync(join(convDir, 'evil.png'))
  writeFileSync(join(convDir, 'corrupt.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]))
  assert.throws(() => generatedPicture(stream(streams), (tBase - 10) * 1000, data), /did not return/)
  rmSync(join(convDir, 'corrupt.png'))
  const hardTarget = join(data, 'hardlink-target.png')
  writeFileSync(hardTarget, PNG)
  linkSync(hardTarget, join(convDir, 'hardlink.png'))
  assert.throws(() => generatedPicture(stream(streams), (tBase - 10) * 1000, data), /did not return/)
  rmSync(join(convDir, 'hardlink.png'))
  ok('subscription handles multi-draw, deterministic timestamp ties, dimensions, and rejects symlinks, hardlinks, stale/corrupt files, and failed streams')

  // Real workflow image definitions. Make cut a copy so the mesh can prove a key-only edit is free.
  const bases = join(data, 'bases')
  mkdirSync(bases)
  const branch = structuredClone(car)
  branch.nodes = branch.nodes.slice(0, 6)
  Object.assign(branch.nodes[4], { tool: 'node', program: 'engine/test/fixtures/factory/step.mjs',
    args: ['copy', '{nowheels.image}', '{dir}/views', '{key.image}'], out: { views: 'views' } })
  branch.nodes[5].provider = 'import'
  writeFileSync(join(bases, 'car.json'), JSON.stringify(branch))
  const fresh = createFactory({ data: join(data, 'subscription'), bases, flags: { offline: true } })
  factory = fresh
  const subRequest = { workflow: 'car', inputs: { photos: [fresh.store.saveUpload(PNG).id] } }
  const offline = fresh.runner.createJob(subRequest)
  assert.match((await until(offline.id, 'failed')).nodes.sheet.error, /offline/)
  const calls = [], releases = []
  let failSheet = false
  const sheetImg = makePng(1344, 756)
  const sheetDigest = sha256(sheetImg)
  const imageProvider = async ({ onSubmit, prompt, params }) => {
    onSubmit()
    calls.push(prompt)
    if (failSheet && prompt.includes('2×2 studio sheet')) throw new Error('interrupted image request')
    if (calls.length === 2 || calls.length === 3) await new Promise((r) => releases.push(r))
    if (prompt.includes('2×2 studio sheet')) {
      return {
        bytes: sheetImg,
        drawCount: 2,
        sha256: sheetDigest,
        requestedSize: { resolution: params?.resolution ?? null, aspect_ratio: params?.aspect_ratio ?? null },
        actualSize: { width: 1344, height: 756 },
      }
    }
    return PNG
  }
  const restart = () => {
    factory = { store: fresh.store, runner: createRunner({ store: fresh.store, bases, imageProvider }) }
    factory.runner.recover()
  }
  restart()
  const id2 = offline.id
  factory.runner.retry(id2)
  await new Promise((r) => setImmediate(r))
  assert.equal(releases.length, 2, 'both edits started before either finished')
  releases.forEach((r) => r())
  await until(id2, 'waiting')
  factory.runner.importStep(id2, 'mesh', fresh.store.saveUpload(GLB).id)
  const done2 = await until(id2, 'review')
  assert.equal(done2.nodes.sheet.drawCount, 2)
  assert.equal(done2.nodes.sheet.sha256, sheetDigest)
  assert.deepEqual(done2.nodes.sheet.requestedSize, { resolution: '2K', aspect_ratio: '16:9' })
  assert.deepEqual(done2.nodes.sheet.actualSize, { width: 1344, height: 756 })
  assert.equal(done2.nodes.nowheels.drawCount, 1)
  assert.deepEqual(done2.nodes.nowheels.actualSize, { width: 1, height: 1 })
  // Metadata persists across daemon restart & step reuse, and exposes through MCP forAgent.
  restart()
  const reloaded = fresh.store.readJob(id2)
  assert.equal(reloaded.nodes.sheet.drawCount, 2)
  assert.deepEqual(reloaded.nodes.sheet.actualSize, { width: 1344, height: 756 })
  const mcpJob = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'factory_job', arguments: { id: id2 } } }, {
    data: join(data, 'subscription'),
    daemon: { url: 'http://127.0.0.1:1/', token: 'x' },
    fetchImpl: async () => new Response(JSON.stringify({ ...reloaded, summary: factory.runner.summary(reloaded) }), { status: 200 }),
  })
  const mcpParsed = JSON.parse(mcpJob.result.content[0].text)
  const mcpSheet = mcpParsed.steps.find((s) => s.id === 'sheet')
  assert.equal(mcpSheet.drawCount, 2)
  assert.deepEqual(mcpSheet.actualSize, { width: 1344, height: 756 })
  assert.equal(mcpSheet.sha256, sheetDigest)
  factory.runner.retry(id2, { from: 'key' })
  const afterKeyRetry = await until(id2, 'review')
  assert.equal(afterKeyRetry.nodes.mesh.reused, true)
  assert.equal(afterKeyRetry.nodes.sheet.drawCount, 2)
  assert.deepEqual(afterKeyRetry.nodes.sheet.actualSize, { width: 1344, height: 756 })
  assert.equal(calls.length, 4)
  const accepted = fresh.store.readJob(id2)
  const saved = join(factory.runner.nodeDir(accepted, 'sheet'), accepted.snapshot.nodes.find(n => n.id === 'sheet').out.image)
  writeFileSync(saved, Buffer.alloc(sheetImg.length))
  factory.runner.retry(id2)
  assert.match((await until(id2, 'failed')).nodes.sheet.error, /saved file changed/)
  assert.equal(calls.length, 4, 'a changed file must not start a new subscription request')
  writeFileSync(saved, sheetImg)
  factory.runner.retry(id2)
  assert.equal((await until(id2, 'review')).nodes.sheet.reused, true)
  // A fresh take that fails clears stale image metadata instead of carrying over take 1's dimensions/draws.
  failSheet = true
  factory.runner.retry(id2, { from: 'sheet' })
  const failedSheet = await until(id2, 'failed')
  assert.equal(failedSheet.nodes.sheet.drawCount, undefined)
  assert.equal(failedSheet.nodes.sheet.actualSize, undefined)
  assert.equal(failedSheet.nodes.sheet.sha256, undefined)
  failSheet = false
  factory.runner.retry(id2, { from: 'sheet' })
  await until(id2, 'review')
  const crash = fresh.store.readJob(id2)
  crash.status = 'running'
  Object.assign(crash.nodes.key, { status: 'running', unsure: true, lastKey: null })
  fresh.store.writeJob(crash)
  restart()
  await until(id2, 'failed')
  factory.runner.retry(id2)
  await until(id2, 'failed')
  assert.equal(calls.length, 8, 'plain retry must not replay the interrupted edit')
  ok('subscription is disabled offline, edits overlap, image metadata persists/reconciles across reload/retry, mask-only changes reuse the mesh and restart cannot send twice')

  // ---- #1970 local Pixal3D mesh provider: prereqs, heavy.mjs orchestration, provenance, failure/interruption & replay ----
  const makeCanonicalGlb = (tag = 'ok', { webp = false, missingNormal = false } = {}) => {
    const pos = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer)
    const nrm = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]).buffer)
    const uv = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1]).buffer)
    const idx = Buffer.from(new Uint32Array([0, 1, 2]).buffer)
    const imgBytes = Buffer.concat([PNG, Buffer.from(tag)])
    const pad4 = (b) => (b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]) : b)
    const parts = []
    const bvs = []
    let off = 0
    const put = (b) => {
      const p = pad4(b)
      const i = bvs.length
      bvs.push({ buffer: 0, byteOffset: off, byteLength: b.length })
      parts.push(p)
      off += p.length
      return i
    }
    const attrs = { POSITION: 0, TEXCOORD_0: 2 }
    if (!missingNormal) attrs.NORMAL = 1
    const gltf = {
      asset: { version: '2.0', generator: 'factory-test' },
      ...(webp ? { extensionsUsed: ['EXT_texture_webp'] } : {}),
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'body', mesh: 0 }],
      meshes: [{ name: 'body', primitives: [{ attributes: attrs, indices: 3, material: 0 }] }],
      materials: [{ name: 'body', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      textures: [{ source: 0 }],
      images: [{ bufferView: 4, mimeType: webp ? 'image/webp' : 'image/png' }],
      accessors: [
        { bufferView: put(pos), componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: put(nrm), componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: put(uv), componentType: 5126, count: 3, type: 'VEC2' },
        { bufferView: put(idx), componentType: 5125, count: 3, type: 'SCALAR' },
      ],
      bufferViews: [...bvs],
      buffers: [{ byteLength: 0 }],
    }
    gltf.images[0].bufferView = put(imgBytes)
    gltf.bufferViews = bvs
    const bin = Buffer.concat(parts)
    gltf.buffers[0].byteLength = bin.length
    let js = Buffer.from(JSON.stringify(gltf), 'utf8')
    if (js.length % 4) js = Buffer.concat([js, Buffer.alloc(4 - (js.length % 4), 0x20)])
    const header = Buffer.alloc(20)
    header.write('glTF', 0, 'ascii')
    header.writeUInt32LE(2, 4)
    header.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8)
    header.writeUInt32LE(js.length, 12)
    header.writeUInt32LE(0x4E4F534A, 16)
    const binHead = Buffer.alloc(8)
    binHead.writeUInt32LE(bin.length, 0)
    binHead.writeUInt32LE(0x004E4942, 4)
    return Buffer.concat([header, js, binHead, bin])
  }

  // Canonical GLB validator accepts valid PNG GLB and rejects corrupt, WebP, or bare GLBs.
  const validGlb = makeCanonicalGlb('v1')
  const glbCheck = validateCanonicalGlb(validGlb)
  assert.equal(glbCheck.vertices, 3)
  assert.equal(glbCheck.triangles, 1)
  assert.equal(glbCheck.mimeType, 'image/png')
  assert.throws(() => validateCanonicalGlb(Buffer.from('not-a-glb')), /not a valid GLB/)
  assert.throws(() => validateCanonicalGlb(makeCanonicalGlb('webp', { webp: true })), /EXT_texture_webp/)
  assert.throws(() => validateCanonicalGlb(makeCanonicalGlb('bare', { missingNormal: true })), /NORMAL/)
  assert.throws(() => validateCanonicalGlb(validGlb.subarray(0, validGlb.length - 8)), /header mismatch/)

  // Real pixal_prepare_views.py check when assembler Python is present (CPU-only, negligible RAM).
  if (existsSync(python)) {
    const pvDir = mkdtempSync(join(data, 'pixal-views-test-'))
    const pvIn = join(pvDir, 'in'), pvOut = join(pvDir, 'out')
    mkdirSync(pvIn, { recursive: true })
    const mkViews = `
import sys
from PIL import Image, ImageDraw
d = sys.argv[1]
for name, w, h, rect in (('front', 491, 397, (108, 91, 447, 310)), ('left', 853, 397, (45, 93, 800, 312)), ('rear', 491, 359, (110, 54, 444, 270)), ('right', 853, 359, (46, 57, 802, 277))):
    im = Image.new('RGB', (w, h), (128, 128, 128))
    ImageDraw.Draw(im).rectangle(rect, fill=(210, 40, 40))
    im.save(d + '/' + name + '.png')
`
    const madeV = spawnSync(python, ['-I', '-c', mkViews, pvIn], { encoding: 'utf8' })
    assert.equal(madeV.status, 0, madeV.stderr)
    const prepRun = spawnSync(python, ['-I', '-B', join(here, '../factory/programs/pixal_prepare_views.py'), pvIn, pvOut, '--fov-deg', '20'], { encoding: 'utf8' })
    assert.equal(prepRun.status, 0, prepRun.stderr)
    const tf = JSON.parse(readFileSync(join(pvOut, 'transforms.json'), 'utf8'))
    assert.equal(tf.frames.length, 4)
    assert.ok(Math.abs(tf.camera_angle_x - (20 * Math.PI) / 180) < 1e-9)
    assert.ok(Math.abs(Math.abs(tf.frames[0].transform_matrix[1][3]) - 3.119205) < 1e-4)
    for (const f of tf.frames) assert.ok(existsSync(join(pvOut, f.file_path)))
    ok('pixal_prepare_views.py produces 4 centered RGBA views and canonical set-a transforms.json (fov=20, d=3.119)')
  }

  // Prerequisite failure fails fast with actionable message and zero execCmd invocations.
  const stubRoot = mkdtempSync(join(data, 'local-prereq-'))
  const stubViews = join(stubRoot, 'views')
  mkdirSync(stubViews, { recursive: true })
  for (const v of ['front', 'left', 'rear', 'right']) writeFileSync(join(stubViews, `${v}.png`), PNG)
  const missingCfg = {
    localMeshPython: join(stubRoot, 'missing-venv/bin/python'),
    localMeshModel: join(stubRoot, 'missing-model'),
    localMeshPixalDir: join(stubRoot, 'missing-pixal'),
    localMeshNafDir: join(stubRoot, 'missing-naf'),
    python: join(stubRoot, 'missing-asm/bin/python'),
    blender: join(stubRoot, 'missing-blender'),
  }
  const preFail = checkLocalMeshPrereqs({ config: missingCfg, viewsDir: stubViews })
  assert.equal(preFail.ok, false)
  assert.ok(preFail.missing.some((m) => m.name.includes('Pixal3D zero-nvdiffrast venv')))
  let execCallsOnFail = 0
  await assert.rejects(
    runLocalMesh({
      model: 'pixal3d-geom',
      params: localMeshNode.params,
      viewsDir: stubViews,
      outDir: join(stubRoot, 'out-missing'),
      config: missingCfg,
      execCmd: async () => { execCallsOnFail++; return { code: 0, stdout: '', stderr: '' } },
    }),
    /missing prerequisites.*VW_LOCAL_MESH_PYTHON.*No paid fallback will be attempted/,
  )
  assert.equal(execCallsOnFail, 0, 'missing prerequisites must fail before running any command')

  // Direct runLocalMesh test with stubbed execCmd: verifies heavy.mjs submit ml --exclusive + wait (with 124 poll)
  // + repair_geom + canonical_import + blender_clean + provenance, plus failure/nvdiffrast/corrupt/cancel cleanup!
  const fakeEnvRoot = join(stubRoot, 'fake-install')
  const fakeCfg = {
    localMeshPython: join(fakeEnvRoot, 'venv-clean/bin/python'),
    localMeshModel: join(fakeEnvRoot, 'model'),
    localMeshPixalDir: join(fakeEnvRoot, 'Pixal3D'),
    localMeshNafDir: join(fakeEnvRoot, 'NAF'),
    localMeshHome: join(fakeEnvRoot, 'home'),
    python: join(fakeEnvRoot, 'asm-venv/bin/python'),
    blender: join(fakeEnvRoot, 'blender'),
    systemPython: join(fakeEnvRoot, 'python3'),
  }
  for (const d of [join(fakeEnvRoot, 'venv-clean/bin'), fakeCfg.localMeshModel, fakeCfg.localMeshPixalDir, fakeCfg.localMeshNafDir, join(fakeEnvRoot, 'asm-venv/bin')]) {
    mkdirSync(d, { recursive: true })
  }
  for (const f of [fakeCfg.localMeshPython, join(fakeCfg.localMeshPixalDir, 'inference_mv.py'), fakeCfg.python, fakeCfg.blender, fakeCfg.systemPython]) {
    writeFileSync(f, '')
  }
  const fakePipelineJson = join(fakeCfg.localMeshModel, 'pipeline_mv.json')
  writeFileSync(fakePipelineJson, JSON.stringify({ args: { rembg_model: { name: 'BiRefNet' } } }))
  const rembgFail = checkLocalMeshPrereqs({ config: fakeCfg, viewsDir: stubViews })
  assert.equal(rembgFail.ok, false, 'unpatched pipeline_mv.json with rembg_model must be rejected')
  assert.ok(rembgFail.missing.some((m) => m.name.includes('rembg_model')))
  writeFileSync(fakePipelineJson, JSON.stringify({ args: { rembg_model: null } }))

  function healthyResources() {
    return {
      memAvailableMiB: 16384,
      swapFreeMiB: 8192,
      cgroupCurrentMiB: 4096,
      cgroupLimitMiB: 22528,
      cgroupHeadroomMiB: 18432,
      psiSomeAvg10: 0.4,
      psiLine: 'some avg10=0.40 avg60=0.20 avg300=0.10 total=100',
      vramFreeMiB: 21500,
      vramTotalMiB: 24564,
      vramUsedMiB: 3064,
    }
  }

  // Live host RAM (/proc/meminfo + cgroup + PSI) and nvidia-smi VRAM preflight checks (100% mocked, zero GPU).
  {
    const parsed = probeLiveResources({
      readText: (p) => {
        if (p === '/proc/meminfo') return 'MemTotal: 32768000 kB\nMemAvailable: 14336000 kB\nSwapFree: 4096000 kB\n'
        if (p === '/proc/self/cgroup') return '0::/user.slice/app-t3code-agents.slice/agent.scope\n'
        if (p.endsWith('/memory.current')) return String(14 * 1024 * 1024 * 1024)
        if (p.endsWith('/memory.stat')) return 'anon 8589934592\ninactive_file 6442450944\n'
        if (p.endsWith('/memory.high')) return String(22 * 1024 * 1024 * 1024)
        if (p.endsWith('/memory.max')) return String(26 * 1024 * 1024 * 1024)
        if (p === '/proc/pressure/memory') return 'some avg10=1.25 avg60=0.50 avg300=0.10 total=42\n'
        throw new Error(`unexpected read ${p}`)
      },
      queryVram: () => ({ freeMiB: 21000, totalMiB: 24564, usedMiB: 3564 }),
    })
    assert.equal(parsed.memAvailableMiB, 14000)
    assert.equal(parsed.cgroupInactiveFileMiB, 6144)
    assert.equal(parsed.cgroupHeadroomMiB, 14336, 'cgroup headroom subtracts reclaimable inactive_file cache')
    assert.equal(parsed.psiSomeAvg10, 1.25)
    assert.equal(parsed.vramFreeMiB, 21000)
    assert.equal(checkLiveResourceHeadroom({ params: localMeshNode.params, probe: () => parsed }).ok, true)

    // Unsafe 16-19 GiB VRAM window must be refused for a 20,000 MiB job, and minFreeVramMb < vramMb rejected.
    for (const unsafeVram of [16000, 18500, 19500]) {
      const check = checkLiveResourceHeadroom({
        params: localMeshNode.params,
        probe: () => ({ ...healthyResources(), vramFreeMiB: unsafeVram }),
      })
      assert.equal(check.ok, false, `unsafe ${unsafeVram} MiB free VRAM must be refused`)
      assert.ok(check.problems.some((s) => s.includes(`${unsafeVram} MiB GPU VRAM free`)))
    }
    assert.equal(
      checkLiveResourceHeadroom({ params: localMeshNode.params, probe: () => ({ ...healthyResources(), vramFreeMiB: 20500 }) }).ok,
      true,
      '20500 MiB free VRAM meets threshold',
    )
    assert.throws(
      () => normalizeLocalMeshParams({ vramMb: 20000, minFreeVramMb: 16000 }),
      /minFreeVramMb \(16000\) must be >= vramMb \(20000\)/,
    )

    // Low VRAM blocks submission before heavy.mjs is invoked.
    let calledOnLowVram = 0
    await assert.rejects(
      runLocalMesh({
        model: 'pixal3d-geom',
        params: localMeshNode.params,
        viewsDir: stubViews,
        outDir: join(stubRoot, 'out-low-vram'),
        config: fakeCfg,
        probeResources: () => ({ ...healthyResources(), vramFreeMiB: 9000 }),
        execCmd: async () => { calledOnLowVram++; return { code: 0, stdout: '', stderr: '' } },
      }),
      (err) => err.retryable === true && /only 9000 MiB GPU VRAM free/.test(err.message) && /no paid fallback/.test(err.message),
    )
    assert.equal(calledOnLowVram, 0, 'low VRAM preflight must block before heavy.mjs submit')

    // Low host RAM blocks submission before heavy.mjs is invoked.
    await assert.rejects(
      runLocalMesh({
        model: 'pixal3d-geom',
        params: localMeshNode.params,
        viewsDir: stubViews,
        outDir: join(stubRoot, 'out-low-ram'),
        config: fakeCfg,
        probeResources: () => ({ ...healthyResources(), memAvailableMiB: 4096 }),
        execCmd: async () => { throw new Error('should not execute on low RAM') },
      }),
      (err) => err.retryable === true && /only 4096 MiB host RAM available/.test(err.message),
    )

    // Low cgroup headroom and high memory PSI each block submission.
    const cgCheck = checkLiveResourceHeadroom({ params: localMeshNode.params, probe: () => ({ ...healthyResources(), cgroupHeadroomMiB: 3000 }) })
    assert.equal(cgCheck.ok, false)
    assert.ok(cgCheck.problems.some((s) => s.includes('cgroup memory headroom')))
    const psiCheck = checkLiveResourceHeadroom({ params: localMeshNode.params, probe: () => ({ ...healthyResources(), psiSomeAvg10: 42.5 }) })
    assert.equal(psiCheck.ok, false)
    assert.ok(psiCheck.problems.some((s) => s.includes('PSI')))
    const noGpuCheck = checkLiveResourceHeadroom({ params: localMeshNode.params, probe: () => ({ ...healthyResources(), vramFreeMiB: null }) })
    assert.equal(noGpuCheck.ok, false)
    assert.ok(noGpuCheck.problems.some((s) => s.includes('nvidia-smi')))
  }

  const runStubbedLocal = async (scenario = 'ok', abortCtrl = null, paramOverrides = {}) => {
    const outDir = join(stubRoot, `out-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
    const commands = []
    let waitPolls = 0
    const mergedParams = { ...localMeshNode.params, ...paramOverrides }
    const expectSym = mergedParams.blenderClean !== false && mergedParams.symmetrize !== false
    const execCmd = async (cmd, args, opts = {}) => {
      commands.push({ cmd, args })
      if (args.some((a) => String(a).endsWith('pixal_prepare_views.py'))) {
        const dst = args[args.length - 3]
        mkdirSync(dst, { recursive: true })
        writeFileSync(join(dst, 'views-meta.json'), JSON.stringify({ fov_deg: 20, camera_distance: 3.119205, seconds: 0.4 }))
        return { code: 0, stdout: '{}', stderr: '' }
      }
      if (args[1] === 'submit' && args[2] === 'ml') {
        assert.ok(args.includes('--exclusive'), 'GPU ML job must be submitted with --exclusive')
        assert.ok(args.includes('--vram') && args[args.indexOf('--vram') + 1] === '20000')
        return { code: 0, stdout: JSON.stringify({ id: 'heavy-ml-123' }) + '\n', stderr: '' }
      }
      if (args[1] === 'wait' && args[2] === 'heavy-ml-123') {
        waitPolls++
        if (scenario === 'cancel') {
          abortCtrl.abort()
          return { code: 143, stdout: '', stderr: 'terminated' }
        }
        if (waitPolls === 1) return { code: 124, stdout: 'still going', stderr: '' }
        if (scenario === 'gpu-fail') return { code: 3, stdout: '', stderr: 'only 8000 MiB of GPU video memory free' }
        const gpuDir = join(outDir, 'gpu')
        writeFileSync(join(gpuDir, 'c-shell.glb'), GLB)
        writeFileSync(join(gpuDir, 'run.json'), JSON.stringify({
          requested_resolution: 1536,
          actual_resolution: 1536,
          tokens: 22618,
          ss_tokens: 2147,
          generate_s: 66.5,
          torch_peak_MiB: 7225,
          host: { VmHWM: 20468, VmSwap: 512 },
          forbidden_modules: scenario === 'nvdiffrast' ? ['nvdiffrast.torch'] : [],
          nvdiffrast_spec: scenario === 'nvdiffrast' ? 'ModuleSpec(name="nvdiffrast")' : 'None',
          files: { 'a-raw.glb': 'a'.repeat(64), 'shape-latent.npz': 'b'.repeat(64) },
        }))
        writeFileSync(join(gpuDir, 'c-shell.json'), JSON.stringify({
          resolution: 1536,
          seconds: 5.2,
          sha256: 'c'.repeat(64),
          nvdiff_modules: [],
        }))
        writeFileSync(join(gpuDir, 'gpu-report.json'), JSON.stringify({
          geom: { seconds: 68.1, process_peak_MiB: 11200, card_peak_MiB: 13200 },
          shell: { seconds: 5.2, process_peak_MiB: 6400, card_peak_MiB: 8200 },
          process_peak_MiB: 11200,
          card_peak_MiB: 13200,
        }))
        return { code: 0, stdout: 'done', stderr: '' }
      }
      if (args[1] === 'cancel' && args[2] === 'heavy-ml-123') {
        return { code: 0, stdout: 'cancelled', stderr: '' }
      }
      if (args.some((a) => String(a).endsWith('repair_geom.py'))) {
        const outGlb = args[args.length - 3]
        const rep = args[args.length - 1]
        writeFileSync(outGlb, GLB)
        writeFileSync(rep, JSON.stringify({ triangles_out: 998000, boundary_edges: 0, nonmanifold_edges: 0, seconds: 2.8 }))
        return { code: 0, stdout: '{}', stderr: '' }
      }
      if (args.some((a) => String(a).endsWith('canonical_import.py'))) {
        assert.ok(args.includes('--strip-inner-shell'))
        const scriptIdx = args.findIndex((a) => String(a).endsWith('canonical_import.py'))
        const outGlb = args[scriptIdx + 2]
        const rep = args[args.indexOf('--report') + 1]
        const hasViews = args.includes('--views')
        if (hasViews && expectSym) {
          assert.ok(args.includes('--nose=+x') && args.includes('--up=+y'), 'post-symmetrize 4-view projection must lock +x nose and +y up')
          assert.ok(args.includes('--min-faces') && args[args.indexOf('--min-faces') + 1] === '600000', 'post-symmetrize projection must pass --min-faces 600000')
          writeFileSync(outGlb, scenario === 'corrupt-glb' ? Buffer.from('corrupt-bytes') : validGlb)
          writeFileSync(rep, JSON.stringify({ texture_source: 'projected_4view_png', topology: { boundary_edges: 0, nonmanifold_edges: 0 }, seconds: 1.4 }))
        } else if (hasViews) {
          assert.ok(args.includes('--nose=-z'), 'non-symmetrized canonical pass must convert -z nose with views')
          assert.ok(args.includes('--min-faces') && args[args.indexOf('--min-faces') + 1] === '600000', 'non-symmetrized projection must pass --min-faces 600000')
          writeFileSync(outGlb, validGlb)
          writeFileSync(rep, JSON.stringify({ texture_source: 'projected_4view_png', topology: { boundary_edges: 0, nonmanifold_edges: 0 }, seconds: 2.5 }))
        } else {
          assert.ok(args.includes('--nose=-z'), 'initial canonical frame pass must convert -z nose')
          writeFileSync(outGlb, validGlb)
          writeFileSync(rep, JSON.stringify({ texture_source: 'fallback_neutral_png', topology: { boundary_edges: 0, nonmanifold_edges: 0 }, seconds: 2.1 }))
        }
        return { code: 0, stdout: '{}', stderr: '' }
      }
      if (args.some((a) => String(a).endsWith('blender_clean.py'))) {
        assert.equal(args.includes('--symmetrize'), expectSym, 'blender_clean --symmetrize must match symmetrize param')
        const dash = args.indexOf('--')
        const outGlb = args[dash + 2]
        const rep = args[args.indexOf('--report') + 1]
        writeFileSync(outGlb, !expectSym && scenario === 'corrupt-glb' ? Buffer.from('corrupt-bytes') : validGlb)
        writeFileSync(rep, JSON.stringify({ after: { boundary_edges: 0, nonmanifold_edges: expectSym ? 12 : 0 }, seconds: 6.4 }))
        return { code: 0, stdout: '{}', stderr: '' }
      }
      throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
    }
    const res = await runLocalMesh({
      model: 'pixal3d-geom',
      params: mergedParams,
      viewsDir: stubViews,
      outDir,
      config: fakeCfg,
      signal: abortCtrl?.signal,
      probeResources: healthyResources,
      execCmd,
    })
    return { res, outDir, commands }
  }

  const goodLocal = await runStubbedLocal('ok')
  assert.ok(existsSync(join(goodLocal.outDir, 'raw.glb')))
  assert.ok(!existsSync(join(goodLocal.outDir, 'raw.glb.part')))
  assert.equal(goodLocal.res.sha256, glbCheck.sha256)
  assert.equal(goodLocal.res.provenance.model, 'pixal3d-geom')
  assert.equal(goodLocal.res.provenance.seed, 42)
  assert.equal(goodLocal.res.provenance.requestedResolution, 1536)
  assert.equal(goodLocal.res.provenance.actualResolution, 1536)
  assert.equal(goodLocal.res.provenance.zeroNvdiffrast, true)
  assert.equal(goodLocal.res.provenance.heavyJobId, 'heavy-ml-123')
  assert.equal(goodLocal.res.provenance.preflight.vramFreeMiB, 21500)
  assert.equal(goodLocal.res.provenance.preflight.memAvailableMiB, 16384)
  assert.equal(goodLocal.res.provenance.ramPeakMiB, 20468)
  assert.equal(goodLocal.res.provenance.vramPeakMiB, 11200)
  assert.ok(Array.isArray(goodLocal.res.provenance.licenceChain) && goodLocal.res.provenance.licenceChain.length >= 5)
  assert.equal(goodLocal.res.provenance.timings.geomS, 66.5)
  assert.equal(goodLocal.res.provenance.timings.shellS, 5.2)
  assert.equal(goodLocal.res.provenance.timings.blenderCleanS, 6.4)
  assert.equal(goodLocal.res.provenance.symmetrize, true)
  assert.equal(goodLocal.res.provenance.minOuterFaces, 600000)
  assert.equal(goodLocal.commands.filter((c) => c.args.some((a) => String(a).endsWith('repair_geom.py'))).length, 2, 'symmetrize path runs repair_geom before canonical_import and again after blender --symmetrize')
  assert.equal(goodLocal.commands.filter((c) => c.args.some((a) => String(a).endsWith('canonical_import.py'))).length, 2, 'symmetrize path runs canonical_import for frame+strip and again for 4-view projection')
  assert.equal(goodLocal.res.provenance.topology.textureSource, 'projected_4view_png')
  assert.equal(goodLocal.res.provenance.timings.symRepairS, 2.8)
  assert.equal(goodLocal.res.provenance.timings.projectViewsS, 1.4)
  assert.deepEqual(JSON.parse(readFileSync(join(goodLocal.outDir, 'provenance.json'), 'utf8')).sha256, glbCheck.sha256)

  // Non-symmetrized path (symmetrize: false) and legacy params with only blenderClean: false
  assert.equal(normalizeLocalMeshParams({ blenderClean: false }).symmetrize, false, 'legacy blenderClean: false without explicit symmetrize defaults symmetrize to false')
  const noSymLocal = await runStubbedLocal('ok', null, { symmetrize: false })
  assert.equal(noSymLocal.res.provenance.symmetrize, false)
  assert.equal(noSymLocal.commands.filter((c) => c.args.some((a) => String(a).endsWith('repair_geom.py'))).length, 1, 'symmetrize: false runs repair_geom once')
  assert.equal(noSymLocal.commands.filter((c) => c.args.some((a) => String(a).endsWith('canonical_import.py'))).length, 1, 'symmetrize: false runs canonical_import once')
  assert.equal(noSymLocal.res.provenance.timings.symRepairS, 0)
  assert.equal(noSymLocal.res.provenance.timings.projectViewsS, 0)

  await assert.rejects(runStubbedLocal('gpu-fail'), /exited 3[\s\S]*8000 MiB/)
  await assert.rejects(runStubbedLocal('nvdiffrast'), /zero-nvdiffrast policy/)
  await assert.rejects(runStubbedLocal('corrupt-glb'), /not a valid GLB/)
  const cancelCtrl = new AbortController()
  let cancelledHeavy = false
  const cancelOut = join(stubRoot, 'out-cancel-check')
  await assert.rejects(
    runLocalMesh({
      model: 'pixal3d-geom',
      params: localMeshNode.params,
      viewsDir: stubViews,
      outDir: cancelOut,
      config: fakeCfg,
      signal: cancelCtrl.signal,
      probeResources: healthyResources,
      execCmd: async (_cmd, args) => {
        if (args.some((a) => String(a).endsWith('pixal_prepare_views.py'))) {
          const dst = args[args.length - 3]
          mkdirSync(dst, { recursive: true })
          writeFileSync(join(dst, 'views-meta.json'), JSON.stringify({ fov_deg: 20, camera_distance: 3.119205, seconds: 0.1 }))
          return { code: 0, stdout: '{}', stderr: '' }
        }
        if (args[1] === 'submit') return { code: 0, stdout: JSON.stringify({ id: 'heavy-ml-cancel' }) + '\n', stderr: '' }
        if (args[1] === 'wait') { cancelCtrl.abort(); return { code: 143, stdout: '', stderr: '' } }
        if (args[1] === 'cancel' && args[2] === 'heavy-ml-cancel') { cancelledHeavy = true; return { code: 0, stdout: '', stderr: '' } }
        return { code: 0, stdout: '', stderr: '' }
      },
    }),
    /stopped/,
  )
  assert.equal(cancelledHeavy, true, 'aborting local mesh cancels the queued/running heavy.mjs ticket')
  assert.ok(!existsSync(join(cancelOut, 'raw.glb')) && !existsSync(join(cancelOut, 'raw.glb.part')))
  ok('local-mesh.mjs validates prereqs, serializes GPU via heavy.mjs --exclusive, enforces zero-nvdiffrast & canonical GLB, and cleans up on failure/cancel')

  // End-to-end Runner tests for car-local (automated local provider, zero paid fal fallback, reload/reuse,
  // step-key invalidation on param & view edits, failure/interruption reconciliation, and factory_step_import replay).
  const localBranch = structuredClone(carLocal)
  localBranch.nodes = localBranch.nodes.slice(0, 6)
  Object.assign(localBranch.nodes[4], { tool: 'node', program: 'engine/test/fixtures/factory/step.mjs',
    args: ['copy', '{nowheels.image}', '{dir}/views', '{key.image}'], out: { views: 'views' } })
  writeFileSync(join(bases, 'car-local.json'), JSON.stringify(localBranch))

  const replayBranch = structuredClone(carLocalReplay)
  replayBranch.nodes = replayBranch.nodes.slice(0, 6)
  Object.assign(replayBranch.nodes[4], { tool: 'node', program: 'engine/test/fixtures/factory/step.mjs',
    args: ['copy', '{nowheels.image}', '{dir}/views', '{key.image}'], out: { views: 'views' } })
  writeFileSync(join(bases, 'car-local-replay.json'), JSON.stringify(replayBranch))

  const localData = join(data, 'car-local')
  const forbidFetch = async (url) => { throw new Error(`car-local must never submit a paid fal request (tried ${url})`) }
  let localMeshCalls = 0
  let failLocalMesh = null
  const localMeshProvider = async ({ model, params, outDir, outFile, onProgress }) => {
    localMeshCalls++
    onProgress({ phase: 'gpu_inference', heavyJobId: `stub-heavy-${localMeshCalls}` })
    if (failLocalMesh) {
      // Leave a partial file behind to verify runner cleans it up on failure.
      writeFileSync(join(outDir, `${outFile}.part`), Buffer.from('partial-trash'))
      throw new Error(failLocalMesh)
    }
    const bytes = makeCanonicalGlb(`seed-${params.seed}-call-${localMeshCalls}`)
    const digest = sha256(bytes)
    const outPath = join(outDir, outFile)
    writeFileSync(outPath, bytes)
    return {
      glbPath: outPath,
      sha256: digest,
      provenance: {
        provider: 'local',
        model,
        venv: fakeCfg.localMeshPython,
        seed: params.seed,
        requestedResolution: params.resolution,
        actualResolution: params.resolution,
        sha256: digest,
        zeroNvdiffrast: true,
        heavyJobId: `stub-heavy-${localMeshCalls}`,
        licenceChain: [{ component: 'Pixal3D', licence: 'MIT' }],
        timings: { prepareViewsS: 0.2, geomS: 64.0, shellS: 4.5, repairS: 2.8, canonicalImportS: 3.9, blenderCleanS: 5.1, totalS: 80.5 },
      },
    }
  }

  let localFactory = createFactory({
    data: localData,
    bases,
    keyFn: () => 'test-key',
    fetchImpl: forbidFetch,
    imageProvider,
    localMeshProvider,
  })
  localFactory.runner.recover()

  const untilLocal = async (jobId, want, ms = 20_000) => {
    const end = Date.now() + ms
    for (;;) {
      const j = localFactory.runner.job(jobId)
      if ([want].flat().includes(j.status)) return j
      if (Date.now() > end) throw new Error(`car-local job ${jobId} is ${j.status}, not ${want}:\n${j.events.map((e) => e.msg).join('\n')}`)
      await new Promise((r) => setTimeout(r, 50))
    }
  }

  const localJob = localFactory.runner.createJob({ workflow: 'car-local', inputs: { photos: [localFactory.store.saveUpload(PNG).id] }, by: 'test' })
  // Release the two parallel subscription edits from imageProvider
  for (let t = Date.now(); releases.length < 2; await new Promise((r) => setTimeout(r, 10))) if (Date.now() - t > 5000) throw new Error('edits did not start')
  releases.splice(0).forEach((r) => r())
  const reviewLocal = await untilLocal(localJob.id, 'review')
  assert.equal(localMeshCalls, 1)
  assert.equal(localFactory.runner.summary(reviewLocal).cost, 0)
  assert.equal(reviewLocal.nodes.mesh.provenance.model, 'pixal3d-geom')
  assert.equal(reviewLocal.nodes.mesh.provenance.seed, 42)
  assert.equal(reviewLocal.nodes.mesh.provenance.actualResolution, 1536)
  assert.equal(reviewLocal.nodes.mesh.provenance.zeroNvdiffrast, true)
  assert.equal(reviewLocal.nodes.mesh.sha256, reviewLocal.nodes.mesh.provenance.sha256)
  assert.ok(existsSync(join(localFactory.runner.nodeDir(reviewLocal, 'mesh'), 'raw.glb')))

  // Survives daemon reload and step reuse without rerunning local mesh; exposed via MCP factory_job.
  localFactory = createFactory({ data: localData, bases, keyFn: () => 'test-key', fetchImpl: forbidFetch, imageProvider, localMeshProvider })
  localFactory.runner.recover()
  const reloadedLocal = localFactory.store.readJob(localJob.id)
  assert.equal(reloadedLocal.nodes.mesh.provenance.actualResolution, 1536)
  assert.equal(reloadedLocal.nodes.mesh.provenance.zeroNvdiffrast, true)
  const mcpLocalRes = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'factory_job', arguments: { id: localJob.id } } }, {
    data: localData,
    daemon: { url: 'http://127.0.0.1:1/', token: 'x' },
    fetchImpl: async () => new Response(JSON.stringify({ ...reloadedLocal, summary: localFactory.runner.summary(reloadedLocal) }), { status: 200 }),
  })
  const mcpLocalStep = JSON.parse(mcpLocalRes.result.content[0].text).steps.find((s) => s.id === 'mesh')
  assert.equal(mcpLocalStep.provider, 'local')
  assert.equal(mcpLocalStep.provenance.seed, 42)
  assert.equal(mcpLocalStep.provenance.zeroNvdiffrast, true)
  assert.ok(mcpLocalStep.log.endsWith('/nodes/mesh/log.txt'))

  localFactory.runner.retry(localJob.id, { by: 'test' })
  const reusedLocal = await untilLocal(localJob.id, 'review')
  assert.equal(reusedLocal.nodes.mesh.reused, true)
  assert.equal(localMeshCalls, 1, 'unchanged car-local retry reuses local mesh')
  assert.equal(reusedLocal.nodes.mesh.provenance.seed, 42)

  // Step-key invalidation 1: editing local params (seed 42 -> 43) reruns mesh & updates provenance.
  localFactory.editWorkflow('car-local', { node: 'mesh', change: { params: { seed: 43 } }, note: 'seed 43', by: 'test' })
  assert.throws(
    () => localFactory.editWorkflow('car-local', { node: 'mesh', change: { model: 'tripo-h35' }, note: 'accidental paid', by: 'test' }),
    /would switch a local step to paid provider "fal"/,
    'model-only edit on car-local must not silently switch local -> fal',
  )
  localFactory.runner.retry(localJob.id, { latest: true, by: 'test' })
  const seed43 = await untilLocal(localJob.id, 'review')
  assert.equal(localMeshCalls, 2, 'changing local mesh seed invalidates step key and reruns')
  assert.equal(seed43.nodes.mesh.reused, false)
  assert.equal(seed43.nodes.mesh.provenance.seed, 43)

  // Step-key invalidation 2: changing cut view bytes (via importing a new nowheels sheet) invalidates mesh step key!
  localFactory.runner.importStep(localJob.id, 'nowheels', localFactory.store.saveUpload(makePng(32, 18)).id, { by: 'test' })
  const afterViewChange = await untilLocal(localJob.id, 'review')
  assert.equal(localMeshCalls, 3, 'changing wheel-less view bytes invalidates local mesh step key')
  assert.equal(afterViewChange.nodes.mesh.reused, false)

  // Failure path: local mesh provider fails -> marks failed, cleans up partial outputs, clears stale provenance, zero fal fallback.
  failLocalMesh = 'Local mesh provider (pixal3d-geom) cannot run — missing prerequisites: VW_LOCAL_MESH_PYTHON'
  localFactory.runner.retry(localJob.id, { from: 'mesh', by: 'test' })
  const failedLocal = await untilLocal(localJob.id, 'failed')
  assert.equal(failedLocal.nodes.mesh.status, 'failed')
  assert.match(failedLocal.nodes.mesh.error, /missing prerequisites/)
  assert.equal(failedLocal.nodes.mesh.provenance, undefined)
  assert.ok(!existsSync(join(localFactory.runner.nodeDir(failedLocal, 'mesh'), 'raw.glb')))
  assert.ok(!existsSync(join(localFactory.runner.nodeDir(failedLocal, 'mesh'), 'raw.glb.part')))
  failLocalMesh = null

  // Interruption reconciliation: a daemon crash while local mesh is running never marks done and cleans partial .part!
  const crashLocal = localFactory.store.readJob(localJob.id)
  const crashMeshDir = localFactory.runner.nodeDir(crashLocal, 'mesh')
  mkdirSync(crashMeshDir, { recursive: true })
  writeFileSync(join(crashMeshDir, 'raw.glb.part'), Buffer.from('interrupted-part'))
  Object.assign(crashLocal.nodes.mesh, { status: 'running', lastKey: null, local: { heavyJobId: 'heavy-crashed-1' } })
  crashLocal.status = 'running'
  localFactory.store.writeJob(crashLocal)
  localFactory = createFactory({ data: localData, bases, keyFn: () => 'test-key', fetchImpl: forbidFetch, imageProvider, localMeshProvider })
  localFactory.runner.recover()
  const recoveredCrash = await untilLocal(localJob.id, 'failed')
  assert.equal(recoveredCrash.nodes.mesh.status, 'failed')
  assert.match(recoveredCrash.nodes.mesh.error, /interrupted before completing/)
  assert.ok(!existsSync(join(crashMeshDir, 'raw.glb.part')), 'recover() removes partial .part output')

  // Replay via factory_step_import still works cleanly on car-local (even after failure) and on car-local-replay!
  const localGlbId = localFactory.store.saveUpload(validGlb).id
  localFactory.runner.importStep(localJob.id, 'mesh', localGlbId, { by: 'test' })
  const importedLocal = await untilLocal(localJob.id, 'review')
  assert.equal(importedLocal.nodes.mesh.imported, localGlbId)
  assert.equal(importedLocal.nodes.mesh.provenance, undefined)
  assert.equal(localFactory.runner.summary(importedLocal).cost, 0)

  const replayJob = localFactory.runner.createJob({ workflow: 'car-local-replay', inputs: { photos: [localFactory.store.saveUpload(PNG).id] }, by: 'test' })
  assert.equal((await untilLocal(replayJob.id, 'waiting')).nodes.sheet.status, 'waiting')
  localFactory.runner.importStep(replayJob.id, 'sheet', localFactory.store.saveUpload(PNG).id, { by: 'test' })
  await untilLocal(replayJob.id, 'waiting')
  localFactory.runner.importStep(replayJob.id, 'nowheels', localFactory.store.saveUpload(PNG).id, { by: 'test' })
  localFactory.runner.importStep(replayJob.id, 'key', localFactory.store.saveUpload(PNG).id, { by: 'test' })
  assert.equal((await untilLocal(replayJob.id, 'waiting')).nodes.mesh.status, 'waiting')
  localFactory.runner.importStep(replayJob.id, 'mesh', localGlbId, { by: 'test' })
  const doneReplay = await untilLocal(replayJob.id, 'review')
  assert.equal(doneReplay.nodes.mesh.imported, localGlbId)
  assert.equal(localFactory.runner.summary(doneReplay).cost, 0)
  ok('car-local runs hands-off with zero fal fallback, persists/reuses provenance, invalidates on param/view edits, reconciles failures/crashes, and supports offline import replay')
} finally {
  delete process.env.FACTORY_TEST_FAIL
  rmSync(data, { recursive: true, force: true })
}
console.log('factory: ok')
