// A change to a component's source reaches main with its documentation reviewed.
// The stamps catch a change to a bound surface. This catches the rest: when a pull
// request changes source in a component and touches none of the pages that document
// it, the check fails and names those pages. A page counts as touched when its file
// or its stamp in guide/stamps.json changed. When no page needs to change, say why
// in a `Docs-unchanged: <reason>` line in a commit message or the pull request body.
//
//   node scripts/doc-coverage.ts [BASE]     BASE defaults to origin/main
//
// In a GitHub pull_request run it compares the checkout with its merge-base on the
// base branch and reads excuses from both the PR body and base..HEAD commits.
// In a GitHub push run it compares against the push event's `before` commit, and
// checks merged PR bodies/commits via the GitHub API when no commit message carries an excuse.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// engine/ holds many parts, each with its own pages: engine/kit, engine/page, engine/core...
export const component = (path: string): string | null => {
  const parts = path.split('/')
  if (parts.length < 2) return null
  return (parts[0] === 'engine' || parts[0] === 'kits' || parts[0] === 'games' || parts[0] === 'services') && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0]
}

// Paths whose change never asks for a documentation review.
const quiet = [
  /\.(?:md|png|jpe?g|webp|gif|svg|wav|ogg|mp3|glb|bin|br|woff2?|ttf|otf)$/i,
  /(?:^|\/)(?:test|tests|__tests__|fixtures)\//,
  /(?:^|[./_-])test\.[cm]?[jt]s$|(?:^|\/)test_[\w-]+\.py$|_test\.(?:py|rs)$/,
  /(?:^|\/)(?:package-lock\.json|Cargo\.lock)$/,
  /^(?:guide|\.github|\.agents|\.claude)\//,
]

/** A changed component none of whose pages was touched: its changed files, and the pages that document it. */
export interface Uncovered { name: string; files: string[]; pages: string[] }

/** `bindings` is guide/bindings.json: for each page, a record keyed by the sources it documents. */
export function uncovered(changed: readonly string[], bindings: Readonly<Record<string, object>>, touched: ReadonlySet<string>): Uncovered[] {
  const pages = Object.keys(bindings)
  const docs = (name: string) => pages.filter(page => !page.startsWith('.agents/skills/')
    && (page.startsWith(name + '/')
    || Object.keys(bindings[page]).some(source => component(source) === name)))
  const byComponent = new Map<string, string[]>()
  for (const path of changed) {
    const name = component(path)
    if (!name || pages.includes(path) || quiet.some(pattern => pattern.test(path))) continue
    byComponent.set(name, [...byComponent.get(name) ?? [], path])
  }
  return [...byComponent].map(([name, files]) => ({name, files, pages: docs(name)}))
    .filter(({pages}) => !pages.some(page => touched.has(page)))
}

export function excuses(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/^Docs-unchanged:[ \t]*(\S[^\r\n]*)$/gm)) {
    const reason = match[1].trim()
    if (reason && !found.includes(reason)) found.push(reason)
  }
  return found
}

const git = (...args: string[]) => execFileSync('git', args, {encoding: 'utf8', maxBuffer: 32e6, stdio: ['ignore', 'pipe', 'pipe']}).trimEnd()
const lines = (text: string) => text.split('\n').filter(Boolean)

function hasCommit(ref: string | undefined): ref is string {
  if (!ref) return false
  try {
    git('rev-parse', '--verify', '--quiet', ref + '^{commit}')
    return true
  } catch {
    return false
  }
}

function isShallow() {
  try {
    return git('rev-parse', '--is-shallow-repository') === 'true'
  } catch {
    return false
  }
}

function deepenRef(ref: string | null, ready: () => boolean) {
  if (!isShallow()) return ready()
  for (const depthFlag of ['--deepen=50', '--unshallow']) {
    if (ready()) return true
    try {
      git('fetch', '--no-tags', depthFlag, 'origin', ...(ref ? [ref] : []))
    } catch {
      if (ref) {
        try { git('fetch', '--no-tags', depthFlag, 'origin') } catch { break }
      } else {
        break
      }
    }
  }
  return ready()
}

// Whether a shallow checkout ends inside base..HEAD. The commits past the end are missing,
// and a Docs-unchanged line in one of them would not be seen.
function historyCut(base: string | null) {
  if (!isShallow()) return false
  const ends = new Set(lines(readFileSync(git('rev-parse', '--git-path', 'shallow'), 'utf8')))
  return lines(git('rev-list', `${base}..HEAD`)).some(sha => ends.has(sha))
}

/** What this reads of the event that started the workflow (GITHUB_EVENT_PATH). GitHub writes the file; nothing checks its fields. */
interface GithubEvent {
  /** Of a push. */
  before?: string
  pull_request?: { number?: number; body?: string | null; base?: { sha?: string } }
}
/** What this reads of the pull requests and commits that GitHub's API answers with. */
interface PullRequest { number: number; body?: string | null; merged_at?: string | null }
interface PullRequestCommit { commit?: { message?: string } }

type EventRead = { event: GithubEvent; error?: undefined } | { error: `${string}GITHUB_EVENT_PATH${string}`; event?: undefined }

function readEvent(eventPath: string | undefined): EventRead {
  if (!eventPath) return {error: 'GITHUB_EVENT_PATH is not set'}
  if (!existsSync(eventPath)) return {error: `GITHUB_EVENT_PATH does not exist: ${eventPath}`}
  try {
    return {event: JSON.parse(readFileSync(eventPath, 'utf8'))}
  } catch (err) {
    return {error: `could not parse GITHUB_EVENT_PATH (${eventPath}): ${(err as Error).message}`}
  }
}

function fail(message: string) {
  console.error(`Docs coverage failed: ${message}`)
  process.exitCode = 1
}

async function githubJson(path: string): Promise<unknown> {
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) return null
  const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'voxelwright-doc-coverage',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${api}/repos/${repo}${path}`, {
    headers,
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw Error(`GitHub API ${path} returned HTTP ${res.status}`)
  return res.json()
}

const MAX_PUSH_PR_COMMITS = 50

async function resolvePrExcuses(eventName: string, event: GithubEvent | null, base: string): Promise<string[]> {
  if (eventName === 'pull_request') {
    const number = event?.pull_request?.number
    if (process.env.GITHUB_REPOSITORY && number) {
      try {
        const pr = await githubJson(`/pulls/${number}`) as PullRequest | null
        return excuses(pr?.body ?? '')
      } catch (err) {
        console.error(`Note: could not refresh PR #${number} body via GitHub API (${(err as Error).message}); falling back to event payload.`)
      }
    }
    return excuses(event?.pull_request?.body ?? '')
  }
  if (eventName === 'push' && process.env.GITHUB_REPOSITORY) {
    const commits = lines(git('rev-list', '--first-parent', `--max-count=${MAX_PUSH_PR_COMMITS + 1}`, `${base}..HEAD`))
    if (commits.length > MAX_PUSH_PR_COMMITS) {
      console.error(`Note: push has more than ${MAX_PUSH_PR_COMMITS} commits; checking associated PRs for the newest ${MAX_PUSH_PR_COMMITS} only.`)
      commits.length = MAX_PUSH_PR_COMMITS
    }
    const seenPrs = new Set<number>()
    for (const sha of commits) {
      let prs: PullRequest[] | null
      try {
        prs = await githubJson(`/commits/${sha}/pulls`) as PullRequest[] | null
      } catch (err) {
        console.error(`Note: could not check PRs for commit ${sha.slice(0, 12)} via GitHub API (${(err as Error).message}).`)
        continue
      }
      if (!Array.isArray(prs)) continue
      const found: string[] = []
      for (const pr of prs) {
        if (!pr?.merged_at || seenPrs.has(pr.number)) continue
        seenPrs.add(pr.number)
        for (const reason of excuses(pr.body ?? '')) {
          if (!found.includes(reason)) found.push(reason)
        }
        if (!found.length) {
          try {
            const prCommits = await githubJson(`/pulls/${pr.number}/commits?per_page=100`) as PullRequestCommit[] | null
            if (Array.isArray(prCommits)) {
              for (const item of prCommits) {
                for (const reason of excuses(item?.commit?.message ?? '')) {
                  if (!found.includes(reason)) found.push(reason)
                }
              }
            }
          } catch (err) {
            console.error(`Note: could not check commits for PR #${pr.number} via GitHub API (${(err as Error).message}).`)
          }
        }
      }
      if (found.length) return found
    }
  }
  return []
}

function resolveBaseAndCommits() {
  const explicit = process.argv[2]
  const inCI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS)
  const eventName = explicit ? null : process.env.GITHUB_EVENT_NAME

  if (eventName === 'pull_request') {
    const {event, error} = readEvent(process.env.GITHUB_EVENT_PATH)
    if (error) return fail(error)
    const baseRef = process.env.GITHUB_BASE_REF
    const prRef = process.env.GITHUB_REF || (event.pull_request?.number ? `refs/pull/${event.pull_request.number}/merge` : null)
    let targetRef: string | null = null
    if (baseRef) {
      const remoteRef = `origin/${baseRef}`
      if (hasCommit(remoteRef)) {
        targetRef = git('rev-parse', remoteRef)
      } else {
        try {
          const fetchArgs = ['fetch', '--no-tags', ...(isShallow() ? ['--depth=50'] : []), 'origin', baseRef]
          git(...fetchArgs)
          targetRef = git('rev-parse', 'FETCH_HEAD')
        } catch (err) {
          return fail(`could not fetch base branch "${baseRef}": ${(err as Error).message}`)
        }
      }
    } else if (hasCommit(event.pull_request?.base?.sha)) {
      targetRef = event.pull_request.base.sha
    } else {
      return fail('neither GITHUB_BASE_REF nor a local pull_request.base.sha is available')
    }
    const findMergeBase = () => {
      try { return git('merge-base', targetRef!, 'HEAD') } catch { return null }
    }
    let base = findMergeBase()
    if (!base && isShallow()) {
      deepenRef(prRef, () => Boolean(findMergeBase()))
      base = findMergeBase()
      if (!base && baseRef) {
        try {
          git('fetch', '--no-tags', '--unshallow', 'origin', baseRef)
          targetRef = git('rev-parse', 'FETCH_HEAD')
          base = findMergeBase()
        } catch {}
      }
    }
    if (!base) {
      return fail(`cannot find merge-base between ${targetRef} and HEAD (checkout may be shallow; set fetch-depth: 0 in the workflow)`)
    }
    if (historyCut(base)) {
      deepenRef(prRef, () => !historyCut(findMergeBase()))
      base = findMergeBase()! // found above, and a longer history still has it
    }
    return {base, commitMessages: git('log', '--format=%B', `${base}..HEAD`), eventName, event}
  }

  if (eventName === 'push') {
    const {event, error} = readEvent(process.env.GITHUB_EVENT_PATH)
    if (error) return fail(error)
    const before = event.before
    if (!before || /^0+$/.test(before)) {
      return fail(`push event has no usable "before" commit (${before ?? 'missing'}) in GITHUB_EVENT_PATH`)
    }
    if (!hasCommit(before) && isShallow()) {
      deepenRef(process.env.GITHUB_REF || 'main', () => hasCommit(before))
    }
    if (!hasCommit(before)) {
      return fail(isShallow()
        ? `push "before" commit ${before} is not in this shallow checkout; check out with fetch-depth: 0`
        : `push "before" commit ${before} is not reachable in this checkout (for example after a force-push)`)
    }
    return {base: before, commitMessages: git('log', '--format=%B', `${before}..HEAD`), eventName, event}
  }

  const ref = explicit ?? 'origin/main'
  if (!hasCommit(ref)) {
    if (inCI || explicit) {
      return fail(`base ref "${ref}" is not in this checkout; fetch it (or use fetch-depth: 0 in CI) or pass an explicit base ref`)
    }
    console.log(`Docs coverage skipped: no ${ref} in this checkout.`)
    return null
  }
  let base: string
  try {
    base = git('merge-base', ref, 'HEAD')
  } catch {
    return fail(`cannot find merge-base between ${ref} and HEAD (checkout may be shallow; use fetch-depth: 0)`)
  }
  return {base, commitMessages: git('log', '--format=%B', `${base}..HEAD`), eventName: null, event: null}
}

async function main() {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)))
  const resolved = resolveBaseAndCommits()
  if (!resolved) return
  const {base, commitMessages, eventName, event} = resolved
  const changed = [...lines(git('diff', '--name-only', base)), ...lines(git('ls-files', '--others', '--exclude-standard'))]
  const bindings: Record<string, object> = JSON.parse(readFileSync('guide/bindings.json', 'utf8'))
  // The stamps are compared as text only.
  let before: Record<string, unknown> = {}
  try { before = JSON.parse(git('show', `${base}:guide/stamps.json`)) } catch {}
  const now: Record<string, unknown> = existsSync('guide/stamps.json') ? JSON.parse(readFileSync('guide/stamps.json', 'utf8')) : {}
  const touched = new Set([...changed, ...Object.keys(now).filter(page => JSON.stringify(now[page]) !== JSON.stringify(before[page]))])
  const missing = uncovered(changed, bindings, touched)
  if (!missing.length) return console.log(`Docs coverage: every changed component has a reviewed page (${changed.length} files since ${base.slice(0, 12)}).`)
  let foundExcuses = excuses(commitMessages)
  if (!foundExcuses.length && eventName) {
    foundExcuses = await resolvePrExcuses(eventName, event, base)
  }
  for (const {name, files, pages} of missing) {
    console.error(`${name}: ${files.length} source file(s) changed (${files.slice(0, 3).join(', ')}${files.length > 3 ? ', ...' : ''})`)
    console.error(pages.length ? `  and none of its pages changed or was re-verified: ${pages.join(', ')}`
      : '  and no page documents it: bind a page to its source in guide/bindings.json')
  }
  if (foundExcuses.length) {
    const covered = missing.map(m => m.name).join(', ')
    for (const reason of foundExcuses) {
      console.log(`Docs-unchanged (covers ${covered}): ${reason}`)
    }
    return
  }
  console.error('Update those pages, or add a line "Docs-unchanged: <why no page changes>" to a commit message or the pull request body.')
  process.exitCode = 1
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMain()) await main()
