// @ts-nocheck
// Copies of the published posts' Markdown on GitHub, made after the fact: a publish is done before this starts, and
// GitHub being down only leaves copies waiting (`backups` in blog-store.ts) for the next publish or the hourly run.
//
// Drafts and unpublished changes live in the store only and are never sent: the repository is public. The copies go to
// a branch of their own, which nothing reads back, and an unpublished post is taken off it (its history keeps it).
const API = 'https://api.github.com'

export function backupConfig(env) {
  const text = (v, fallback = '') => String(v || fallback).trim()
  return { token: text(env?.GITHUB_TOKEN), repo: text(env?.GITHUB_BACKUP_REPO, 'voxelwright/voxelwright'), branch: text(env?.GITHUB_BACKUP_BRANCH, 'blog-backup') }
}

function utf8ToBase64(text: string | undefined) {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

export function createBackup({ fetcher }) {
  async function github(cfg: { token: string; repo: string; branch: string }, method: string, path: string, body) {
    const res = await fetcher(`${API}/repos/${cfg.repo}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'blog-backup',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      body: body && JSON.stringify(body),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok && res.status !== 404) throw new Error(`GitHub ${method} ${path.split('?')[0]} answered ${res.status}: ${data?.message ?? ''}`)
    return res.ok ? data : null
  }

  /** The branch, begun with no history of the code's when it is not there. */
  async function ensureBranch(cfg: { token: string; repo: string; branch: string }) {
    if (await github(cfg, 'GET', `/git/ref/heads/${cfg.branch}`)) return
    const readme = 'Copies of the blog\'s published posts, written by the blog\'s Worker. Nothing reads them back: edit posts in the drafts editor.\n'
    const tree = await github(cfg, 'POST', '/git/trees', { tree: [{ path: 'README.md', mode: '100644', type: 'blob', content: readme }] })
    const commit = tree && (await github(cfg, 'POST', '/git/commits', { message: 'Begin the blog\'s backups [skip ci]', tree: tree.sha, parents: [] }))
    if (!commit || !(await github(cfg, 'POST', '/git/refs', { ref: `refs/heads/${cfg.branch}`, sha: commit.sha }))) throw new Error(`could not begin the branch ${cfg.branch} in ${cfg.repo}`)
  }

  /** Makes `path` hold `text`, or be gone when it is null. */
  async function put(cfg: { token: string; repo: string; branch: string }, path: string, text: string | null | undefined, message: string) {
    const there = await github(cfg, 'GET', `/contents/${path}?ref=${encodeURIComponent(cfg.branch)}`)
    const sha = there?.sha
    if (text === null) {
      if (sha) await github(cfg, 'DELETE', `/contents/${path}`, { message, branch: cfg.branch, sha })
      return
    }
    const content = utf8ToBase64(text)
    if (there?.content?.replace(/\s/g, '') === content) return
    if (!(await github(cfg, 'PUT', `/contents/${path}`, { message, branch: cfg.branch, content, ...(sha ? { sha } : {}) }))) throw new Error(`GitHub has no ${cfg.repo}, or the token cannot write to it`)
  }

  return {
    /** Copies what is waiting. Never throws: what fails is noted on the post and waits. */
    async run(store, env, { limit = 4 } = {}) {
      const cfg = backupConfig(env)
      if (!cfg.token) return
      try {
        const waiting = await store.backupsDue(limit)
        if (!waiting.length) return
        try {
          await ensureBranch(cfg)
        } catch (err) {
          for (const job of waiting) await store.backupFailed(job, err.message)
          return
        }
        for (const job of waiting) {
          try {
            await put(cfg, `posts/${job.slug}/index.md`, await store.publishedSource(job.slug), `${job.slug} [skip ci]`)
            await store.backedUp(job)
          } catch (err) {
            await store.backupFailed(job, err.message)
          }
        }
      } catch (err) {
        console.error('blog backup', err)
      }
    },
  }
}
