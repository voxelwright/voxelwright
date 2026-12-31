// publish.sh's confirmation of an upload (#3124): Cloudflare may be a few seconds late to report a good one, and the
// script must ask again, yet still roll back one that never shows. The real script runs the `site` target end to end in
// a folder of its own, with `npx`, `curl`, `flock` and `sleep` stubbed on PATH: no network and no Cloudflare.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

const commit = 'c0ffee'.repeat(6) + 'c0ff', previous = '0ddba11'.repeat(5) + '0ddba'

/** One answer of `wrangler deployments status`: what it prints and how it exits. */
type Answer = { text: string, code?: number }
type Version = [percent: number, message: string]
/** The layout wrangler 4.163.0 prints: the deployment's own Message, then each version with its share and its Message. */
const status = (message: string, ...versions: Version[]): Answer => ({
  text: `Created:     2026-12-31T22:37:41.220Z
Author:      someone@example.com
Source:      Unknown (deployment)
Message:     ${message}
` + versions.map(([percent, own], i) => `${i ? '            ' : 'Version(s): '} (${percent}%) 26afa6fa-2ed5-4c4d-9402-1a2df8eb676${i}
                 Created:  2026-12-31T22:37:40.703Z
                     Tag:  -
                 Message:  ${own}
`).join(''),
})
const live = (sha: string) => status(sha, [100, sha])
const split = status(commit, [50, previous], [50, commit])
/** After a rollback: the deployment's Message names the failed commit, the traffic is on the version before it. */
const rolledAway = status(`live check failed for ${commit}`, [100, previous])
const unknown: Answer = { text: 'The requested Worker version could not be found [code: 100146]\n', code: 1 }

/** Run publish.sh with these answers in turn; the last one repeats. */
function publish(t: TestContext, answers: Answer[], env: Record<string, string> = { PUBLISH_CONFIRM_WAIT_SECONDS: '0' }) {
  const dir = mkdtempSync(join(tmpdir(), 'publish-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin'), summary = join(dir, 'summary')
  mkdirSync(bin); mkdirSync(join(dir, 'dist'))
  copyFileSync(join(import.meta.dirname, 'publish.sh'), join(dir, 'publish.sh'))
  writeFileSync(join(dir, 'blog-db.ts'), '')
  writeFileSync(join(dir, 'dist', 'index.html'), '<html></html>')
  writeFileSync(join(dir, 'calls'), ''); writeFileSync(join(dir, 'sleeps'), '')
  answers.forEach((answer, i) => {
    writeFileSync(join(dir, `answer.${i + 1}`), answer.text)
    writeFileSync(join(dir, `answer.${i + 1}.code`), String(answer.code ?? 0))
  })
  const stub = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  stub('npx', `echo "$*" >> calls
[[ "$1 $2 \${3:-}" == "wrangler deployments status" ]] || exit 0
n=$(grep -c '^wrangler deployments status' calls); (( n <= ${answers.length} )) || n=${answers.length}
cat "answer.$n"; exit "$(cat "answer.$n.code")"`)
  stub('curl', `url=\${!#}; out=/dev/null
while (( $# )); do case $1 in -o) out=$2; shift ;; -D) : > "$2"; shift ;; esac; shift; done
case $url in
  */blog/notes.json) echo '[{"url":"/blog/a/"}]' > "$out" ;;
  */blog/api/posts) printf 401 ;;
  *) printf 200 ;;
esac`)
  stub('flock', 'shift; "$@"')
  stub('sleep', 'echo "$1" >> sleeps')
  const run = spawnSync('bash', ['publish.sh', 'site'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
    env: { PATH: `${bin}:${process.env.PATH}`, CLOUDFLARE_API_TOKEN: 'fake', CLOUDFLARE_ACCOUNT_ID: 'fake', GITHUB_SHA: commit, GITHUB_STEP_SUMMARY: summary, ...env },
  })
  const calls = readFileSync(join(dir, 'calls'), 'utf8').split('\n')
  return {
    code: run.status,
    said: run.stdout + run.stderr,
    summary: readFileSync(summary, 'utf8'),
    rollbacks: calls.filter((c) => c.startsWith('wrangler rollback')).length,
    queries: calls.filter((c) => c.startsWith('wrangler deployments status')).length,
    sleeps: readFileSync(join(dir, 'sleeps'), 'utf8').split('\n').filter(Boolean),
  }
}

function kept(r: ReturnType<typeof publish>) {
  assert.equal(r.code, 0, r.said)
  assert.equal(r.rollbacks, 0)
  assert.equal(r.queries, 2)
  assert.match(r.said, /not confirmed yet \(try 1\/10/)
  assert.match(r.summary, /deployed and passed the live check/)
}

/** Ten tries, then the failure path: one rollback, and the trap's own traffic query. */
function rolledBack(r: ReturnType<typeof publish>) {
  assert.notEqual(r.code, 0, r.said)
  assert.equal(r.rollbacks, 1)
  assert.equal(r.queries, 11)
  assert.equal(r.sleeps.length, 9)
  assert.match(r.summary, /failed its live check and rolled back/)
  assert.doesNotMatch(r.summary, /passed the live check/)
}

test('a status query that fails once is asked again and the release is kept', (t) => {
  kept(publish(t, [unknown, live(commit)]))
})

test('the previous commit shown once is asked again and the release is kept', (t) => {
  kept(publish(t, [live(previous), live(commit)]))
})

test('a status query that never succeeds rolls back once', (t) => {
  rolledBack(publish(t, [unknown]))
})

test('a failed query does not confirm, whatever it printed', (t) => {
  rolledBack(publish(t, [{ ...live(commit), code: 1 }]))
})

test('split traffic never confirms', (t) => {
  rolledBack(publish(t, [split]))
})

test('100% in one answer and the commit in another do not confirm', (t) => {
  rolledBack(publish(t, [live(previous), split]))
})

test('a rollback of this very commit does not confirm the version before it', (t) => {
  rolledBack(publish(t, [rolledAway]))
})

test('the same rollback shown once, then the upload, keeps the release', (t) => {
  kept(publish(t, [rolledAway, live(commit)]))
})

test('the commit on a 0% version does not confirm, listed last', (t) => {
  rolledBack(publish(t, [status(commit, [100, previous], [0, commit])]))
})

test('the commit on a 0% version does not confirm, listed first', (t) => {
  rolledBack(publish(t, [status(commit, [0, commit], [100, previous])]))
})

test('the wait between tries is 3 seconds unless the environment says otherwise', (t) => {
  assert.deepEqual(publish(t, [unknown, live(commit)], {}).sleeps, ['3'])
})
