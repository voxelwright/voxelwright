#!/usr/bin/env node
// Draws the course auditor's frames on a Colab GPU instead of this machine's GPU (#704).
//
//   node scripts/colab-capture.mjs <course id> [--stations 1,25,50 | --limit N] [--out DIR] [--dist DIR] [--release DIR]
//                                  [--gpu T4] [--session NAME] [--keep] [--radius-m 1500]
//
// One command: plan the stations here (the auditor's geometric pass, about 3 s), stage the SF build plus the slice of
// the release near the course, rent a Colab GPU, set up headless Chrome with WebGPU on it (scripts/colab-capture/setup.sh),
// run `node scripts/audit-course.mjs` there, bring the frames and the audit report back to --out, and release the
// runtime. Needs the Colab CLI (`COLAB_CLI`, default ~/.village/engine/colab/venv/bin/colab), signed in, and a `--fast`
// SF build (`node engine/sf/build.mjs --fast --out DIR`) whose release folders link to the staged release.
//
// Frames only. Colab's GPU is not this game's target hardware, so no timing from it means anything for pacing.
// Nothing is served outside the runtime: Chrome and the file server both run on its localhost, and the CLI talks to Colab.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const COLAB = process.env.COLAB_CLI ?? join(homedir(), '.village/engine/colab/venv/bin/colab')
const WORK = join(homedir(), '.cache/vw-704/colab-capture')
/** Per tile level: how far (m) from any station its tiles are staged. Level 0 is the streamed city; the coarser levels are the distance. */
const LEVEL_REACH_M = (r) => [r, r * 2, r * 4]

const t0 = Date.now()
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s`
const say = (msg) => console.log(`[${stamp()}] ${msg}`)

/** Station positions (x, z in metres) from the auditor's geometric pass: the same stations the images are taken at. */
export function planStations(course, scratch) {
  mkdirSync(scratch, { recursive: true })
  execFileSync(process.execPath, [join(ROOT, 'scripts/audit-course.mjs'), course, '--no-images', '--out', scratch], { stdio: 'ignore' })
  return JSON.parse(readFileSync(join(scratch, `audit-${course}.json`), 'utf8')).stations
}

/** Metres around the whole course whose level-0 tiles the geometric pass reads (its buildings and ground), whichever stations are drawn. */
const GEOMETRY_MARGIN_M = 150

/**
 * The tile paths of `manifest` to stage: each level's tiles within its reach of a station to be drawn, and every level-0 tile
 * in the box round the whole course (the auditor reads those whether or not a frame is taken there, and a listed tile it cannot open stops it).
 * A tile's key is `x_z` in tiles of `level.size` cells.
 */
export function tilesNear(manifest, wanted, radiusM, course = wanted) {
  const picked = []
  const reach = LEVEL_REACH_M(radiusM)
  const box = [Math.min(...course.map((s) => s.x)) - GEOMETRY_MARGIN_M, Math.min(...course.map((s) => s.z)) - GEOMETRY_MARGIN_M, Math.max(...course.map((s) => s.x)) + GEOMETRY_MARGIN_M, Math.max(...course.map((s) => s.z)) + GEOMETRY_MARGIN_M]
  for (const level of manifest.levels) {
    const sizeM = level.size / 10
    const r = reach[level.level] ?? reach[reach.length - 1]
    for (const [key, t] of Object.entries(level.tiles)) {
      const [x, z] = key.split('_').map(Number)
      const cx = (x + 0.5) * sizeM, cz = (z + 0.5) * sizeM
      const inBox = level.level === 0 && x * sizeM < box[2] && (x + 1) * sizeM > box[0] && z * sizeM < box[3] && (z + 1) * sizeM > box[1]
      if (inBox || wanted.some((s) => Math.hypot(cx - s.x, cz - s.z) <= r + sizeM * 0.71)) picked.push(t.path)
    }
  }
  return picked
}

const clone = (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to, constants.COPYFILE_FICLONE) }
function cloneTree(from, to) {
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const f = join(from, e.name), t = join(to, e.name)
    if (e.isDirectory()) cloneTree(f, t)
    else clone(f, t)
  }
}

/**
 * The folder the runtime serves: the `--fast` build's own files, and under sf/releases/<hash>/ the release's manifest,
 * street graphs, names, life and cars, plus only the tiles near the course. Everything is copied (cloned on APFS), not linked.
 */
export function stage({ distDir, releaseDir, wanted, course, radiusM, into }) {
  rmSync(into, { recursive: true, force: true })
  const hash = JSON.parse(readFileSync(join(distDir, 'sf/current.json'), 'utf8')).release
  const stagedRelease = join(into, 'sf/releases', hash)
  for (const e of readdirSync(distDir, { withFileTypes: true })) {
    if (e.name === 'sf') continue
    const f = join(distDir, e.name)
    if (e.isDirectory()) cloneTree(f, join(into, e.name)); else clone(f, join(into, e.name))
  }
  for (const e of readdirSync(join(distDir, 'sf'), { withFileTypes: true })) {
    if (e.name === 'releases') continue
    const f = join(distDir, 'sf', e.name)
    if (e.isDirectory()) cloneTree(f, join(into, 'sf', e.name)); else clone(f, join(into, 'sf', e.name))
  }
  // What the build keeps in the release folder itself (the packs) is real files; the rest links to the staged release.
  const built = join(distDir, 'sf/releases', hash)
  for (const e of readdirSync(built, { withFileTypes: true })) if (e.name === 'packs') cloneTree(join(built, 'packs'), join(stagedRelease, 'packs'))
  const manifest = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'))
  clone(join(releaseDir, 'manifest.json'), join(stagedRelease, 'manifest.json'))
  for (const dir of ['graph', 'names', 'life', 'cars']) if (existsSync(join(releaseDir, dir))) cloneTree(join(releaseDir, dir), join(stagedRelease, dir))
  const tiles = tilesNear(manifest, wanted, radiusM, course)
  for (const rel of tiles) clone(join(releaseDir, rel), join(stagedRelease, rel))
  return { hash, tiles: tiles.length }
}

// ── The Colab CLI ──

/** The CLI's error text carries the runtime proxy's bearer token in a URL; nothing of it is kept or printed. */
const redact = (text) => text.replace(/(token=)[^\s&'")]+/gi, '$1<redacted>')
const clean = (text) => redact((text ?? '').split('\n').filter((l) => !l.startsWith('[colab]')).join('\n'))

const colab = (config, args, opts = {}) => {
  const r = spawnSync(COLAB, ['--config', config, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, ...opts })
  return { status: r.status, out: clean(r.stdout), err: clean(r.stderr) }
}

const colabAsync = (config, args) => new Promise((done) => {
  const child = spawn(COLAB, ['--config', config, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { err += d })
  child.on('close', (status) => done({ status, out: clean(out), err: clean(err) }))
})

/** Parts this size go through the runtime's proxy; a 73 MB file took 46 s and a 187 MB one was cut off. */
const PART_BYTES = 24 * 1024 * 1024
const PARALLEL = 4

/** Uploads `local` to `remotePath` as parts sent PARALLEL at a time (each retried), joined on the runtime. */
async function uploadChunked(config, session, local, remotePath) {
  const dir = join(WORK, 'parts'); mkdirSync(dir, { recursive: true })
  const prefix = join(dir, `${basename(local)}.part-`)
  for (const f of readdirSync(dir)) if (f.startsWith(`${basename(local)}.part-`)) rmSync(join(dir, f))
  execFileSync('split', ['-b', String(PART_BYTES), local, prefix])
  const parts = readdirSync(dir).filter((f) => f.startsWith(`${basename(local)}.part-`)).sort()
  let next = 0
  const worker = async () => {
    while (next < parts.length) {
      const part = parts[next++]
      let r
      for (let attempt = 1; attempt <= 3; attempt++) {
        r = await colabAsync(config, ['upload', '-s', session, join(dir, part), `/content/parts/${part}`])
        if (r.status === 0) break
      }
      if (r.status !== 0) throw new Error(`upload of ${part} failed: ${(r.out + r.err).slice(0, 400)}`)
    }
  }
  const made = colab(config, ['exec', '-s', session], { input: '%%bash\nmkdir -p /content/parts\n' })
  if (made.status !== 0) throw new Error(`could not make /content/parts: ${made.err.slice(0, 300)}`)
  await Promise.all(Array.from({ length: Math.min(PARALLEL, parts.length) }, worker))
  const joined = remote(config, session, `cat /content/parts/${basename(local)}.part-* > ${remotePath} && rm /content/parts/${basename(local)}.part-* && echo joined`)
  if (!joined.text.includes('joined')) throw new Error(`could not join ${local}: ${joined.text.slice(-300)}`)
}

/** Downloads a remote file as parts the same way. */
async function downloadChunked(config, session, remotePath, local) {
  const split = remote(config, session, `cd /content && rm -f out.part-* && split -b ${PART_BYTES} ${remotePath} out.part- && ls out.part-*`)
  const parts = split.text.split('\n').filter((l) => /^out\.part-/.test(l))
  if (!parts.length) throw new Error(`nothing to download: ${split.text.slice(-300)}`)
  const dir = join(WORK, 'parts-down'); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  let next = 0
  const worker = async () => {
    while (next < parts.length) {
      const part = parts[next++]
      let r
      for (let attempt = 1; attempt <= 3; attempt++) {
        r = await colabAsync(config, ['download', '-s', session, `/content/${part}`, join(dir, part)])
        if (r.status === 0) break
      }
      if (r.status !== 0) throw new Error(`download of ${part} failed: ${(r.out + r.err).slice(0, 400)}`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, parts.length) }, worker))
  execFileSync('sh', ['-c', `cat ${parts.map((p) => JSON.stringify(join(dir, p))).join(' ')} > ${JSON.stringify(local)}`])
}

/** Runs a bash script on the runtime as one notebook cell; the script's own output comes back, a failing script shows its tail. */
function remote(config, session, script) {
  const r = colab(config, ['exec', '-s', session, '--timeout', '900'], { input: `%%bash\n${script}\n` })
  return { ...r, text: `${r.out}\n${r.err}`.trim() }
}

/** Runs `cmd` detached on the runtime (a cell that stays silent for long is cut off), polls until it exits, returns its output. */
async function background(config, session, name, cmd, limitMs) {
  const started = remote(config, session, `rm -f /content/${name}.done; (nohup bash -c '${cmd}; echo $? > /content/${name}.done' > /content/${name}.out 2>&1 &); echo started`)
  if (!started.text.includes('started')) throw new Error(`could not start ${name}: ${started.text.slice(-300)}`)
  const t = Date.now()
  for (;;) {
    await new Promise((r) => setTimeout(r, 10_000))
    const poll = remote(config, session, `cat /content/${name}.done 2>/dev/null && tail -40 /content/${name}.out`)
    if (/^\d+\n/.test(poll.out.trim() + '\n')) return poll.out.trim().split('\n').slice(1).join('\n')
    if (Date.now() - t > limitMs) throw new Error(`${name} ran over ${Math.round(limitMs / 60_000)} minutes`)
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, dist: { type: 'string' }, release: { type: 'string' }, stations: { type: 'string' }, limit: { type: 'string' }, gpu: { type: 'string' }, session: { type: 'string' }, keep: { type: 'boolean' }, 'radius-m': { type: 'string' } },
  })
  const course = positionals[0]
  if (!course) throw new Error('usage: node scripts/colab-capture.mjs <course id> [--stations 1,25,50 | --limit N] [--out DIR] [--dist DIR]')
  if (!existsSync(COLAB)) throw new Error(`No Colab CLI at ${COLAB} (set COLAB_CLI)`)
  const distDir = resolve(values.dist ?? join(homedir(), '.cache/vw-704/gate2qa/dist-sf'))
  if (!existsSync(join(distDir, 'sf/index.html'))) throw new Error(`No SF build at ${distDir}: node engine/sf/build.mjs --fast --out DIR`)
  const hash = JSON.parse(readFileSync(join(distDir, 'sf/current.json'), 'utf8')).release
  const releaseDir = resolve(values.release ?? join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', hash))
  const out = resolve(values.out ?? join(WORK, 'frames'))
  const radiusM = Number(values['radius-m'] ?? 1500)
  const session = values.session ?? `vw704-${Date.now().toString(36)}`
  const config = join(WORK, 'sessions.json')
  mkdirSync(WORK, { recursive: true })
  const timing = {}

  say(`plan ${course}`)
  const stations = planStations(course, join(WORK, 'plan'))
  const only = values.stations ? values.stations.split(',').map(Number) : null
  const wanted = only ? stations.filter((s) => only.includes(s.n)) : values.limit ? stations.slice(0, Number(values.limit)) : stations
  // Tiles near the stations to be drawn only: a 5-station run stages a fraction of a whole-course one.
  say(`${stations.length} stations on the course, ${wanted.length} to draw`)

  const stageDir = join(WORK, 'stage')
  const t1 = Date.now()
  const staged = stage({ distDir, releaseDir, wanted, course: stations, radiusM, into: stageDir })
  // COPYFILE_DISABLE: macOS tar otherwise adds a `._name` file per cloned file, and the street graph reader opens every .json in a folder.
  const tgz = (name, dir, paths) => execFileSync('tar', ['-czf', join(WORK, name), '-C', dir, ...paths], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  tgz('stage.tgz', stageDir, ['.'])
  const src = join(WORK, 'src')
  rmSync(src, { recursive: true, force: true }); mkdirSync(src, { recursive: true })
  execFileSync('sh', ['-c', `git -C ${JSON.stringify(ROOT)} ls-files engine scripts package.json | tar -czf ${JSON.stringify(join(WORK, 'src.tgz'))} -C ${JSON.stringify(ROOT)} -T -`], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  timing.stageSeconds = Math.round((Date.now() - t1) / 1000)
  say(`staged ${staged.tiles} tiles, stage.tgz ${(statSync(join(WORK, 'stage.tgz')).size / 1e6).toFixed(0)} MB, src.tgz ${(statSync(join(WORK, 'src.tgz')).size / 1e6).toFixed(0)} MB (${timing.stageSeconds} s)`)

  const created = colab(config, ['new', '-s', session, '--gpu', values.gpu ?? 'T4'])
  if (created.status !== 0) throw new Error(`colab new failed: ${created.out}${created.err}`.slice(0, 800))
  say(`runtime ${session} (${values.gpu ?? 'T4'}) ready`)
  let failed = null
  try {
    const t2 = Date.now()
    for (const [file, to] of [['src.tgz', '/content/src.tgz'], ['stage.tgz', '/content/stage.tgz']]) await uploadChunked(config, session, join(WORK, file), to)
    timing.uploadSeconds = Math.round((Date.now() - t2) / 1000)
    say(`uploaded (${timing.uploadSeconds} s)`)
    const t3 = Date.now()
    const unpack = remote(config, session, 'mkdir -p /content/vw /content/stage && tar -xzf /content/src.tgz -C /content/vw && tar -xzf /content/stage.tgz -C /content/stage && echo unpacked')
    if (!unpack.text.includes('unpacked')) throw new Error(`unpack failed: ${unpack.text.slice(-600)}`)
    const sh = (name) => { const up = colab(config, ['upload', '-s', session, join(ROOT, 'scripts/colab-capture', name), `/content/${name}`]); if (up.status !== 0) throw new Error(`upload ${name} failed: ${up.err.slice(0, 300)}`) }
    sh('setup.sh'); sh('run.sh')
    const setup = await background(config, session, 'setup', 'bash /content/setup.sh', 15 * 60_000)
    if (!setup.includes('setup-ok')) throw new Error(`setup failed: ${setup.slice(-800)}`)
    timing.setupSeconds = Math.round((Date.now() - t3) / 1000)
    say(`set up (${timing.setupSeconds} s incl. unpack)`)

    const t4 = Date.now()
    const args = [course, ...(only ? ['--stations', only.join(',')] : values.limit ? ['--limit', values.limit] : [])]
    const ran = await background(config, session, 'run', `bash /content/run.sh ${args.join(' ')}`, 40 * 60_000)
    const took = remote(config, session, 'cat /content/audit.time')
    say(`audit finished: ${took.text.trim().split('\n').pop()}`)
    timing.auditSeconds = Math.round((Date.now() - t4) / 1000)
    const log = remote(config, session, 'tail -40 /content/run.log; echo ---; grep -E "^(station|WebGPU)" /content/run.log | wc -l')
    writeFileSync(join(WORK, 'run.log'), log.text + '\n')
    const pack = remote(config, session, 'cd /content/out && ls frames 2>/dev/null | grep -c png; tar -czf /content/out.tgz . && echo packed')
    if (!pack.text.includes('packed')) throw new Error(`could not pack the frames: ${pack.text.slice(-400)}`)
    mkdirSync(out, { recursive: true })
    await downloadChunked(config, session, '/content/out.tgz', join(WORK, 'out.tgz'))
    execFileSync('tar', ['-xzf', join(WORK, 'out.tgz'), '-C', out])
    const frames = existsSync(join(out, 'frames')) ? readdirSync(join(out, 'frames')).filter((f) => f.endsWith('.png')).length : 0
    say(`${frames} frames in ${out}`)
    writeFileSync(join(WORK, 'timing.json'), JSON.stringify({ course, stations: wanted.length, frames, ...timing, gpu: values.gpu ?? 'T4' }, null, 2) + '\n')
    console.log(JSON.stringify({ ...timing, frames, secondsPerStation: frames ? Math.round((timing.auditSeconds / frames) * 10) / 10 : null }))
  } catch (e) { failed = e } finally {
    if (values.keep) say(`runtime ${session} kept (colab --config ${config} stop -s ${session} to release it)`)
    else { const stop = colab(config, ['stop', '-s', session]); say(stop.status === 0 ? 'runtime released' : `COULD NOT RELEASE ${session}: run colab --config ${config} stop -s ${session}`) }
  }
  if (failed) throw failed
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
}
