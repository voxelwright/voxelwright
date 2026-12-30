#!/usr/bin/env node
// Brings posts/ (services/site/posts) into the post store: every post's Markdown, its files, and for a published one
// the page readers get. Run once when the blog moves to the store, by someone signed in to Cloudflare.
//
//   node blog-import.ts [--remote]             show what would be written; --remote asks the real store, else a local one
//   node blog-import.ts [--remote] --write     write it, then read everything back and compare
//   options: --posts <folder>, --persist-to <folder> (the local store's state)
//
// Safe to run again: a post is only added when the store has none of that name, or brought up to date while the
// import is still the only thing that wrote it. A post saved in the editor since is never touched.
// Needs `npm --prefix services/site run build` first: the build names the renderer the pages are made with.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BLOG_DB, BLOG_MEDIA, blogStoreProblem } from './blog-db.ts'
import { mediaKey, SCHEMA } from './blog-store.ts'
import { ASSET_TYPES, extensionOf, isPostFile } from '../site/lib/editor/files.ts'
import { isValidSlug, parseFrontMatter, setDraftFlag } from '../site/lib/editor/markdown.ts'

export interface PostFile { path: string; name: string; sha: string }
export interface Post { slug: string; folder: string; live: boolean; source: string; files: PostFile[] }
/** What the renderer makes of a published post, with the record the store keeps beside it. */
export type Rendered = Awaited<ReturnType<typeof render>>
/** A post as the store holds it now: the columns the queries below name. */
interface Held { slug: string; source: string; files: string; live: number; touched?: number }
interface Stored extends Held { html: string; feed_html: string; markdown: string; post: string }
export interface ImportOptions {
  dir: string; shellFile: string; remote?: boolean; write?: boolean; persistTo?: string | null
  log?: (line: string) => void; db?: { id: string; name: string }; media?: { name: string }
}

const sha256 = (bytes: NonSharedBuffer | Buffer<ArrayBuffer>) => createHash('sha256').update(bytes).digest('hex')
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))

/** Every post in a folder: its Markdown, whether it is published, and its files with their hashes. */
export function readPosts(dir: string) {
  const problems: string[] = []
  const posts = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'index.md'))).map(({ name: slug }) => {
    const folder = join(dir, slug), text = readFileSync(join(folder, 'index.md'), 'utf8')
    const live = parseFrontMatter(text).data?.draft === false
    const next = setDraftFlag(text, !live)
    if (!isValidSlug(slug)) problems.push(`${slug}: not a name a post can have`)
    if (!next.ok) problems.push(`${slug}: ${next.errors.join('; ')}`)
    const files = walk(folder).map((path: string) => ({ path, name: relative(folder, path).split(sep).join('/') })).filter((f) => f.name !== 'index.md' && !f.name.startsWith('.')) as PostFile[] // each gets its sha in the loop below
    for (const f of files) {
      if (!isPostFile(f.name)) problems.push(`${slug}/${f.name}: a name or a kind of file a post cannot have`)
      f.sha = sha256(readFileSync(f.path))
    }
    // The text is missing only where a problem was recorded above, and then nothing is written.
    return { slug, folder, live, source: next.source!, files }
  })
  return { posts, problems }
}

const q = (text: string) => `'${String(text).replaceAll("'", "''")}'`
/** SQL text of any length: D1 takes a statement up to 100 KB, so a long value is appended in parts. A character takes up to 3 bytes. */
export function longValue(table: string, column: string, where: string, text: string, size = 30_000) {
  const parts: string[] = []
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + size, text.length)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end++ // never between the halves of one character
    parts.push(`UPDATE ${table} SET ${column} = ${column} || ${q(text.slice(i, end))} WHERE ${where};`)
    i = end
  }
  return parts
}

/** The statements that write one post as the import's revision. `rendered` is what readers get, for a published one. */
export function postSql({ slug, source, live, files }: Omit<Post, 'folder'>, { id, at, renderer, rendered }: { id: string; at: string; renderer: string; rendered: Rendered | null }) {
  const list = q(JSON.stringify(Object.fromEntries(files.map((f) => [f.name, f.sha]))))
  const mine = `NOT EXISTS (SELECT 1 FROM revisions WHERE slug = ${q(slug)} AND action <> 'import')`
  const out = [`INSERT INTO revisions (id, slug, source, files, author, action, at) SELECT ${q(id)}, ${q(slug)}, '', ${list}, 'owner', 'import', ${q(at)} WHERE ${mine};`]
  out.push(...longValue('revisions', 'source', `id = ${q(id)}`, source))
  const made = `EXISTS (SELECT 1 FROM revisions WHERE id = ${q(id)})`
  if (live) {
    out.push(`INSERT INTO renders (revision, renderer, post, html, feed_html, markdown) SELECT ${q(id)}, ${q(renderer)}, '', '', '', '' WHERE ${made};`)
    const where = `revision = ${q(id)}`
    out.push(...longValue('renders', 'post', where, JSON.stringify(rendered!.post)), ...longValue('renders', 'html', where, rendered!.html), ...longValue('renders', 'feed_html', where, rendered!.feedHtml), ...longValue('renders', 'markdown', where, rendered!.markdown))
  }
  out.push(`INSERT INTO posts (slug, head, live, files, created_at) SELECT ${q(slug)}, ${q(id)}, ${live ? q(id) : 'NULL'}, ${list}, ${q(at)} WHERE ${made}
    ON CONFLICT(slug) DO UPDATE SET head = excluded.head, live = excluded.live, files = excluded.files;`)
  if (live) out.push(`INSERT INTO backups (slug, due) VALUES (${q(slug)}, ${q(randomUUID())}) ON CONFLICT(slug) DO UPDATE SET due = excluded.due, error = NULL;`)
  return out
}

export async function importPosts({ dir, remote = false, write = false, persistTo = null, shellFile, log = console.log, db = BLOG_DB, media = BLOG_MEDIA }: ImportOptions) {
  const { posts, problems } = readPosts(dir)
  if (problems.length) throw new Error(`Nothing was written:\n  ${problems.join('\n  ')}`)
  if (remote && blogStoreProblem(db)) throw new Error(blogStoreProblem(db)!)
  if (!existsSync(shellFile)) throw new Error('Build the site first: npm --prefix services/site run build')
  // The site's build writes this file.
  const { renderer }: { renderer: string } = JSON.parse(readFileSync(shellFile, 'utf8'))

  const tmp = mkdtempSync(join(tmpdir(), 'blog-import-'))
  const config = join(tmp, 'wrangler.json')
  writeFileSync(config, JSON.stringify({ name: 'blog-import', compatibility_date: '2026-11-13', d1_databases: [{ binding: 'DB', database_name: db.name, database_id: db.id || '00000000-0000-0000-0000-000000000000' }], r2_buckets: [{ binding: 'MEDIA', bucket_name: media.name }] }))
  const where = remote ? ['--remote'] : ['--local', ...(persistTo ? ['--persist-to', persistTo] : [])]
  const wrangler = (args: string[]) => new Promise<Buffer<ArrayBuffer>>((done, fail) => {
    const run = spawn(join(import.meta.dirname, 'node_modules/.bin/wrangler'), [...args, ...where, '--config', config], { cwd: tmp, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' } })
    const out: Buffer[] = [], err: Buffer[] = []
    run.stdout.on('data', (d) => out.push(d)); run.stderr.on('data', (d) => err.push(d))
    run.on('error', fail)
    run.on('close', (code) => (code ? fail(new Error(`wrangler ${args.slice(0, 3).join(' ')} failed: ${Buffer.concat([...err, ...out]).toString().trim().slice(-600)}`)) : done(Buffer.concat(out))))
  })
  // a local store is one file that takes one writer; the real one takes several, and now and then drops one
  const width = remote ? 6 : 1
  const steady = async (work: () => Promise<Buffer<ArrayBuffer>>) => { for (let left = 2; ; left--) try { return await work() } catch (err) { if (!left) throw err } }
  // What `wrangler d1 execute --json` prints. The rows have the columns that the caller's query names.
  // `as unknown as`: JSON.parse reads a Buffer as its text, which its type does not say.
  const query = async <Row>(sql: string): Promise<Row[]> => JSON.parse(await wrangler(['d1', 'execute', db.name, '--json', '--command', sql]) as unknown as string).at(-1).results
  let sheet = 0
  const execute = (lines: string[]) => { const file = join(tmp, `${sheet++}.sql`); writeFileSync(file, lines.join('\n')); return wrangler(['d1', 'execute', db.name, '--yes', '--file', file]) }

  try {
    const tables = await query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'posts'")
    const there = tables.length ? await query<Held>("SELECT p.slug, v.source, v.files, p.live IS NOT NULL AS live, (SELECT COUNT(*) FROM revisions o WHERE o.slug = p.slug AND o.action <> 'import') AS touched FROM posts p JOIN revisions v ON v.id = p.head") : []
    const held = new Map(there.map((r) => [r.slug, r]))
    const same = (p: Post, r: Held) => r.source === p.source && Boolean(r.live) === p.live && JSON.stringify(Object.entries(JSON.parse(r.files)).sort()) === JSON.stringify(p.files.map((f) => [f.name, f.sha]).sort())
    const todo: Post[] = []
    for (const p of posts) {
      const r = held.get(p.slug)
      const say = !r ? 'add' : r.touched ? 'leave: it was changed in the store' : same(p, r) ? 'leave: already there' : 'update'
      if (say === 'add' || say === 'update') todo.push(p)
      log(`${p.slug}: ${say} (${p.live ? 'published' : 'draft'}, ${p.files.length} files)`)
    }
    if (!write) { log(`${todo.length} to write. Add --write to do it.`); return { posts, todo, written: 0 } }

    if (!tables.length) await execute(SCHEMA.map((s) => `${s};`))
    const objects = [...new Map(todo.flatMap((p) => p.files).map((f) => [f.sha, f])).values()]
    // files first: a post never points at one that is not there
    await inTurns(width, objects, (f) => steady(() => wrangler(['r2', 'object', 'put', `${media.name}/${mediaKey(f.sha)}`, '--file', f.path, '--content-type', ASSET_TYPES[extensionOf(f.name)]])))
    if (todo.length) log(`${objects.length} files written`)
    for (const p of todo) {
      const id = `rev-${randomUUID()}`
      const rendered = p.live ? await render(p) : null
      await execute(postSql(p, { id, at: new Date().toISOString(), renderer, rendered }))
    }
    if (todo.length) await execute(['INSERT INTO site (id, version) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET version = version + 1;'])

    // read it all back
    const now = new Map((await query<Stored>('SELECT p.slug, v.source, v.files, p.live IS NOT NULL AS live, r.html, r.feed_html, r.markdown, r.post FROM posts p JOIN revisions v ON v.id = p.head LEFT JOIN renders r ON r.revision = p.live')).map((r) => [r.slug, r]))
    const wrong: string[] = []
    for (const p of todo) {
      const r = now.get(p.slug), want = p.live ? await render(p) : null
      if (!r || !same(p, r)) wrong.push(`${p.slug}: the Markdown or the list of files differs`)
      else if (want && (r.html !== want.html || r.feed_html !== want.feedHtml || r.markdown !== want.markdown || r.post !== JSON.stringify(want.post))) wrong.push(`${p.slug}: the page differs`)
    }
    await inTurns(width, objects, async (f) => { if (sha256(await steady(() => wrangler(['r2', 'object', 'get', `${media.name}/${mediaKey(f.sha)}`, '--pipe']))) !== f.sha) wrong.push(`${f.name}: the file differs`) })
    if (wrong.length) throw new Error(`Written, but what was read back is not the same:\n  ${wrong.join('\n  ')}`)
    log(`${todo.length} posts and ${objects.length} files written and read back the same.`)
    return { posts, todo, written: todo.length }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** The page readers get, from the renderer the editor uses. */
async function render({ slug, source, folder, files }: Post) {
  const { renderForPublish } = await import('../site/lib/editor/publish-render.ts')
  const at = new Map(files.map((f) => [f.name, f.path]))
  const { errors, rendered, hero } = await renderForPublish(source, { slug, files: [...at.keys()], read: async (name) => new Uint8Array(readFileSync(at.get(name)!)) })
  if (errors.length) throw new Error(`${folder}: ${errors.join('; ')}`)
  // Only a published post is rendered, and it is published because its front matter says so.
  const { title, date, summary, tags } = parseFrontMatter(source).data!
  // Without errors there is a page.
  return { ...rendered!, post: { title, date, summary, tags, hero, body: parseFrontMatter(source).body } }
}

async function inTurns<Item>(width: number, items: Item[], work: (item: Item) => Promise<unknown>) {
  const left = [...items]
  await Promise.all(Array.from({ length: width }, async () => { while (left.length) await work(left.shift()!) }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const has = (flag: string) => process.argv.includes(flag), value = (flag: string) => (has(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null)
  try {
    await importPosts({
      dir: resolve(value('--posts') ?? join(import.meta.dirname, '../site/posts')),
      remote: has('--remote'), write: has('--write'), persistTo: value('--persist-to') && resolve(value('--persist-to')!),
      shellFile: join(import.meta.dirname, '../site/dist/blog/vendor/shell.json'),
    })
  } catch (err) {
    console.error((err as Error).message)
    process.exit(1)
  }
}
