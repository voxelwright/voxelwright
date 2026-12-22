// Keeps the shared server on the version voxels.world is on (#2386). voxelwright-update.timer runs it every minute on
// the VPS: it asks the site which build is live, gets that build's server from the GitHub Release the deploy made, puts
// it beside the running one, and tells the running one a newer is in place. Nobody holds a key to this machine for it:
// it only ever reads two public addresses.
//
//   update.mjs            one look (what the timer runs)
//   update.mjs --status   what is live, what is installed and what is running; changes nothing
//
// How hard the running server is asked to go depends on who can still join it (`plan`):
//   soon         pages of the live site cannot join it (another city release, another wire). It tells its players and
//                starts again within five minutes (SIGUSR2, engine/server.mjs), at once when nobody plays.
//   when empty   anything else: it starts again once nobody plays (SIGHUP).
// A version that does not come up within ROLLBACK is taken back, and not tried again.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const PLATFORM = 'linux-x64'
const MINUTE = 60_000
/** How long a deploy may take to put its server on the release page before the old server is started again on the new city anyway. */
export const ARCHIVE_WAIT = 20 * MINUTE
/** How long a version put in place has to come up. */
export const ROLLBACK = 4 * MINUTE
/** The most an archive may be: about four of today's. */
const ARCHIVE_MOST = 256 << 20

const COMMIT = /^[0-9a-f]{12}$/, DIGEST = /^[0-9a-f]{64}$/
/** The site's build.json: which commit is live, and on which city release. */
export function readSite(json) {
  if (!COMMIT.test(json?.commit ?? '') || !DIGEST.test(json?.release ?? '')) throw new Error('the site\'s build.json names no build this reads')
  return { commit: json.commit, release: json.release }
}
/** What a deploy says of its server (scripts/packages.mjs). The archive's name follows from the commit, so nothing it says becomes a path. */
export function readOffer(json) {
  if (json?.version !== 1 || !COMMIT.test(json.commit ?? '') || !DIGEST.test(json.sha256 ?? '') || !Number.isInteger(json.proto) || !Number.isInteger(json.size) || json.size <= 0 || json.size > ARCHIVE_MOST) throw new Error('the release names no server this reads')
  if (json.file !== `voxelwright-server-${json.commit}-${PLATFORM}.tar.gz`) throw new Error(`the release names another file: ${String(json.file).slice(0, 80)}`)
  return { commit: json.commit, proto: json.proto, size: json.size, sha256: json.sha256, file: json.file }
}

/** Why pages of the live site cannot join the running server, or null where they can. */
const shutTo = ({ site, installed, running }) => (running.release !== site.release ? 'the site is on another city release' : installed.commit === site.commit && running.proto !== installed.proto ? 'the site speaks another protocol' : null)

/**
 * What to do, from what is live (`site`), in place (`installed`: {commit, proto}), and up (`running`: {commit, proto,
 * release}, or null). `behind` is since when the running server has been one the site's pages cannot join.
 */
export function plan({ site, installed, running, behind, now }) {
  if (!running) return { do: 'nothing', why: 'the server is not up: its unit starts it' }
  const shut = shutTo({ site, installed, running })
  if (shut) {
    if (installed.commit !== site.commit && now - behind < ARCHIVE_WAIT) return { do: 'wait', why: `${shut}, and the server of ${site.commit} is not published yet` }
    return { do: 'soon', why: shut }
  }
  if (running.commit !== installed.commit) return { do: 'when empty', why: `${installed.commit} is in place` }
  return { do: 'nothing', why: 'up to date' }
}

/** Whether what was put in place has failed: it has had its time, is not up, and there is one to go back to. */
export const failed = ({ running, installed, previous, since, now }) => !running && !!previous && previous !== installed.commit && since > 0 && now - since > ROLLBACK

// ── The machine ──────────────────────────────────────────────────────────
/** The machine's folders and addresses, all in one place, so a check can stand its own in for them. */
export const HERE = {
  site: 'https://voxels.world', offers: 'https://github.com/voxelwright/voxelwright/releases/latest/download',
  root: '/opt/voxelwright-play', state: '/var/lib/voxelwright-update/state.json', running: '/run/voxelwright-play/version', world: 'http://127.0.0.1:5747',
  signal: (s) => run('systemctl', ['kill', '--kill-whom=main', `--signal=${s}`, 'voxelwright-play.service']),
  restart: () => run('systemctl', ['restart', 'voxelwright-play.service']),
}
const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }

export async function look(at = HERE, now = Date.now(), log = console.log) {
  const servers = join(at.root, 'servers'), link = join(at.root, 'server'), state = readJson(at.state) ?? {}
  const keep = () => { writeFileSync(`${at.state}.new`, `${JSON.stringify(state)}\n`); renameSync(`${at.state}.new`, at.state) }
  const about = (commit) => (COMMIT.test(commit) ? { commit, proto: readJson(join(servers, commit, 'server.json'))?.proto ?? null } : null)
  const place = (commit) => { rmSync(`${link}.new`, { force: true }); symlinkSync(join('servers', commit), `${link}.new`); renameSync(`${link}.new`, link) }

  const got = await fetch(`${at.site}/build.json`, { headers: state.etag && state.site ? { 'If-None-Match': state.etag } : {}, signal: AbortSignal.timeout(20_000) })
  if (got.status !== 304) {
    if (!got.ok) throw new Error(`${at.site}/build.json answered ${got.status}`)
    state.site = readSite(await got.json())
    state.etag = got.headers.get('etag')
  }
  const { site } = state
  let installed = about(readlinkSync(link).split('/').at(-1))
  if (!installed) throw new Error(`${link} is not one of ${servers}`)
  const started = existsSync(at.running) ? readFileSync(at.running, 'utf8').trim() : ''
  const ground = await fetch(`${at.world}/world/ground`, { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : null), () => null)
  const running = ground && about(started) ? { ...about(started), release: ground.release } : null

  if (failed({ running, installed, previous: state.previous, since: state.since ?? 0, now }) && existsSync(join(servers, state.previous))) {
    log(`${installed.commit} did not come up: going back to ${state.previous}`)
    state.bad = installed.commit
    place(state.previous)
    delete state.previous
    delete state.since
    keep()
    await at.restart()
    return 'back'
  }
  // The next version, if it is there. A deploy publishes it a few minutes after the site itself.
  if (installed.commit !== site.commit && state.bad !== site.commit) {
    const said = await fetch(`${at.offers}/voxelwright-server-${PLATFORM}.json`, { signal: AbortSignal.timeout(20_000) })
    const offer = said.ok ? readOffer(await said.json()) : null
    if (offer?.commit === site.commit) {
      await fetched(offer, at, servers)
      // To go back to: the one that runs, not one that was put in place and never started.
      state.previous = running?.commit ?? state.previous ?? installed.commit
      // (Counted from when it is asked to start, below: a server full of players may go on for hours before that.)
      delete state.since
      place(offer.commit)
      installed = offer
      log(`${offer.commit} is in place`)
    }
  }
  state.behind = running && shutTo({ site, installed, running }) ? state.behind ?? now : undefined
  const next = plan({ site, installed, running, behind: state.behind ?? now, now })
  if (next.do === 'soon') await at.signal('SIGUSR2')
  if (next.do === 'when empty') await at.signal('SIGHUP')
  // Down: from now it has ROLLBACK to come up. Up on what is in place: it did.
  if (!running) state.since ??= now
  else if (running.commit === installed.commit) { delete state.since; delete state.previous }
  else delete state.since
  if (state.said !== `${next.do}: ${next.why}`) log(`${next.do}: ${next.why}`)
  state.said = `${next.do}: ${next.why}`
  keep()
  // (`started` too: one that is slow to answer still reads its files.)
  const kept = new Set([installed.commit, started, state.previous])
  for (const old of readdirSync(servers)) if (!kept.has(old)) rmSync(join(servers, old), { recursive: true, force: true })
  return next.do
}

/** Gets an offer's archive, checks it byte for byte against what the release says, and unpacks it to servers/<commit>. */
async function fetched(offer, at, servers) {
  const into = join(servers, `${offer.commit}.new`), file = join(into, 'server.tar.gz')
  rmSync(into, { recursive: true, force: true })
  mkdirSync(into, { recursive: true })
  try {
    const got = await fetch(`${at.offers}/${offer.file}`, { signal: AbortSignal.timeout(10 * MINUTE) })
    if (!got.ok) throw new Error(`${offer.file} answered ${got.status}`)
    const hash = createHash('sha256')
    let size = 0
    await pipeline(Readable.fromWeb(got.body), new Transform({ transform(b, _, done) { size += b.length; hash.update(b); done(size > offer.size ? new Error(`${offer.file} is longer than the ${offer.size} bytes the release says`) : null, b) } }), createWriteStream(file))
    if (size !== offer.size || hash.digest('hex') !== offer.sha256) throw new Error(`${offer.file} is not the file the release names`)
    await run('tar', ['-xzf', file, '-C', into, '--no-same-owner', '--no-same-permissions'])
    const made = join(into, `voxelwright-server-${offer.commit}-${PLATFORM}`)
    for (const f of ['bin/voxelwright-server', 'node/bin/node', 'engine/server.mjs']) if (!existsSync(join(made, f))) throw new Error(`${offer.file} has no ${f}`)
    writeFileSync(join(made, 'server.json'), `${JSON.stringify(offer)}\n`)
    rmSync(join(servers, offer.commit), { recursive: true, force: true })
    renameSync(made, join(servers, offer.commit))
  } finally { rmSync(into, { recursive: true, force: true }) }
}

if (import.meta.main) {
  if (process.argv.includes('--status')) {
    const state = readJson(HERE.state) ?? {}, commit = existsSync(HERE.running) ? readFileSync(HERE.running, 'utf8').trim() : null
    console.log(JSON.stringify({ live: state.site ?? null, installed: readlinkSync(join(HERE.root, 'server')).split('/').at(-1), running: commit, said: state.said ?? null, notAgain: state.bad ?? null }, null, 2))
  } else {
    // A failure is told and tried again next minute: the server that runs is never touched by one.
    await look().catch((e) => { console.error(`no update: ${e.message}`); process.exitCode = 1 })
  }
}
