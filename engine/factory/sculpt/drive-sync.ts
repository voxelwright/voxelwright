// Sync latest workable vehicle sculpt masters and private references with the
// project's Google Drive backup via rclone (#2234).
//
// Remote layout: <remote>assets/vehicles/<car_id>/latest/
//   refs/     — private reference images, artwork, official dimensions.md, optional book.json
//   masters/  — latest workable .blend / .glb deliverables + manifest.json (SHA-256)
// Scratch render folders (tmp/, cache/, style*/, etc.) are intentionally excluded.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WORKABLE_MASTER_FILES = Object.freeze([
  'exterior.blend',
  'exterior.glb',
  'wheel_unit.blend',
  'wheel_unit.glb',
  'wheel_unit_front.glb',
  'wheel_unit_rear.glb',
  'wheels.blend',
  'wheels.glb',
  'interior.blend',
  'car.blend',
  'car.glb',
  'result.blend',
  'result.glb',
])

const CAR_ID_RE = /^[a-z0-9][a-z0-9_-]*$/

function fail(message: string): never {
  throw new Error(message)
}

export function validateCarId(carId: string) {
  if (typeof carId !== 'string' || !CAR_ID_RE.test(carId)) {
    fail(`Invalid in-game car id "${carId}" (expected lowercase slug like valor_duelist or jager_t_pose)`)
  }
  return carId
}

export function resolveRemote({ env = process.env, home = homedir() }: { env?: NodeJS.ProcessEnv; home?: string } = {}): string {
  const fromEnv = (env.VW_BACKUP_REMOTE || '').trim()
  if (fromEnv) return fromEnv.endsWith(':') || fromEnv.endsWith('/') ? fromEnv : `${fromEnv}/`

  const file = join(home, '.village', 'backup-remote')
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8').trim()
    if (raw) return raw.endsWith(':') || raw.endsWith('/') ? raw : `${raw}/`
  }
  fail('No backup remote configured. Set $VW_BACKUP_REMOTE or create ~/.village/backup-remote (e.g. "remote:").')
}

export function remoteCarPath(remote: string, carId: string, sub = '') {
  validateCarId(carId)
  const base = `${remote}assets/vehicles/${carId}/latest`
  return sub ? `${base}/${sub}` : base
}

export function sha256File(filePath: string) {
  const h = createHash('sha256')
  h.update(readFileSync(filePath))
  return h.digest('hex')
}

export function collectWorkableFiles(runDirInput: string) {
  const runDir = resolve(runDirInput)
  if (!existsSync(runDir) || !statSync(runDir).isDirectory()) {
    fail(`Run directory not found: ${runDir}`)
  }

  const masters: string[] = []
  for (const name of WORKABLE_MASTER_FILES) {
    const full = join(runDir, name)
    if (existsSync(full) && statSync(full).isFile()) {
      masters.push(full)
    }
  }
  // Include additive variant outputs (car-<variant>.blend / .glb)
  for (const entry of readdirSync(runDir).sort()) {
    if (/^car-[A-Za-z0-9_-]+\.(blend|glb)$/.test(entry)) {
      const full = join(runDir, entry)
      if (statSync(full).isFile() && !masters.includes(full)) masters.push(full)
    }
  }

  const refsDir = join(runDir, 'refs')
  const hasRefs = existsSync(refsDir) && statSync(refsDir).isDirectory()
  const bookFile = join(runDir, 'book.json')
  const hasBook = existsSync(bookFile) && statSync(bookFile).isFile()

  return { runDir, masters, refsDir: hasRefs ? refsDir : null, bookFile: hasBook ? bookFile : null }
}

export function buildManifest(carId: string, masters: string[]) {
  validateCarId(carId)
  const files = masters.map(full => {
    const st = statSync(full)
    return {
      name: basename(full),
      bytes: st.size,
      mtime: st.mtime.toISOString(),
      sha256: sha256File(full),
    }
  })
  return {
    carId,
    updatedAt: new Date().toISOString(),
    files,
  }
}

/** What `execFileSync` throws: `stderr` is there when the command ran and failed. */
interface CommandError extends Error { stderr?: string }

function runRclone(args: string[], { dryRun = false }: { dryRun?: boolean } = {}) {
  const fullArgs = dryRun ? [...args, '--dry-run'] : args
  try {
    return execFileSync('rclone', fullArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    const stderr = (err && (err as CommandError).stderr ? String((err as CommandError).stderr) : (err as CommandError).message || '').trim()
    if (/invalid_grant|token expired/i.test(stderr)) {
      fail(`Google Drive rclone token expired. Reconnect with "rclone config reconnect <remote>".\n${stderr}`)
    }
    fail(`rclone ${args[0]} failed:\n${stderr}`)
  }
}

export function pushLatest(carId: string, runDirInput: string, { dryRun = false }: { dryRun?: boolean } = {}) {
  const remote = resolveRemote()
  const { runDir, masters, refsDir, bookFile } = collectWorkableFiles(runDirInput)
  if (masters.length === 0 && !refsDir) {
    fail(`Nothing workable found to push in ${runDir} (no refs/ and no master .blend/.glb files)`)
  }

  const uploaded: string[] = []
  if (refsDir) {
    runRclone(['copy', refsDir, remoteCarPath(remote, carId, 'refs'), '--transfers', '8'], { dryRun })
    uploaded.push('refs/')
  }
  if (bookFile) {
    runRclone(['copyto', bookFile, remoteCarPath(remote, carId, 'refs/book.json')], { dryRun })
    uploaded.push('refs/book.json')
  }
  if (masters.length > 0) {
    const manifest = buildManifest(carId, masters)
    const manifestPath = join(runDir, 'drive-manifest.json')
    if (!dryRun) writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    for (const full of masters) {
      runRclone(['copyto', full, remoteCarPath(remote, carId, `masters/${basename(full)}`)], { dryRun })
      uploaded.push(`masters/${basename(full)}`)
    }
    if (!dryRun) {
      runRclone(['copyto', manifestPath, remoteCarPath(remote, carId, 'masters/manifest.json')], { dryRun })
      uploaded.push('masters/manifest.json')
    }
  }
  return { remote: remoteCarPath(remote, carId), uploaded, dryRun }
}

export function pullLatest(carId: string, destDirInput: string, { dryRun = false }: { dryRun?: boolean } = {}) {
  const remote = resolveRemote()
  const destDir = resolve(destDirInput)
  if (!dryRun) mkdirSync(destDir, { recursive: true })
  runRclone(['copy', remoteCarPath(remote, carId, 'refs'), join(destDir, 'refs'), '--transfers', '8'], { dryRun })
  runRclone(['copy', remoteCarPath(remote, carId, 'masters'), destDir, '--transfers', '8'], { dryRun })
  return { remote: remoteCarPath(remote, carId), destDir, dryRun }
}

export function statusRemote(carId: string) {
  const remote = resolveRemote()
  const target = carId ? remoteCarPath(remote, carId) : `${remote}assets/vehicles`
  const out = runRclone(['lsf', '-R', target])
  return { target, entries: out.split('\n').filter(Boolean) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const pos = args.filter(a => a !== '--dry-run')
  const [cmd, carId, dir] = pos
  if (cmd === 'push' && carId && dir) {
    const r = pushLatest(carId, dir, { dryRun })
    console.log(`${dryRun ? '[dry-run] ' : ''}Pushed ${r.uploaded.length} item(s) to ${r.remote}`)
  } else if (cmd === 'pull' && carId && dir) {
    const r = pullLatest(carId, dir, { dryRun })
    console.log(`${dryRun ? '[dry-run] ' : ''}Pulled ${r.remote} -> ${r.destDir}`)
  } else if (cmd === 'status') {
    const r = statusRemote(carId)
    console.log(r.target)
    for (const e of r.entries) console.log(`  ${e}`)
  } else {
    console.log(
      'Usage:\n' +
      '  node engine/factory/sculpt/drive-sync.ts push <car_id> <run_dir> [--dry-run]\n' +
      '  node engine/factory/sculpt/drive-sync.ts pull <car_id> <dest_dir> [--dry-run]\n' +
      '  node engine/factory/sculpt/drive-sync.ts status [car_id]'
    )
    process.exit(cmd === '--help' || cmd === '-h' ? 0 : 2)
  }
}
