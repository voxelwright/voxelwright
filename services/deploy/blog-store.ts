// @ts-nocheck
// The blog's posts: the one place they live. Cloudflare D1 (`BLOG_DB`) holds every revision of every post, and R2
// (`BLOG_MEDIA`) the files beside them. Nothing here needs GitHub or a deploy.
//
// A post points at two revisions: `head`, what the editor opens, and `live`, what readers see (none for a draft).
// Saving adds a revision and moves `head`; publishing also moves `live`. No revision is ever changed or removed, so
// going back is only pointing at an older one. A file is kept under the SHA-256 of its bytes and a revision lists its
// files by name, so a picture replaced today is still the old one in yesterday's revision, and a draft's picture has
// no public address until the draft is published.
//
// Each write names the `head` it was made from and changes nothing when another tab or agent saved since.
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS posts (
    slug TEXT PRIMARY KEY,
    head TEXT NOT NULL,
    live TEXT,
    files TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS revisions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL,
    source TEXT NOT NULL,
    files TEXT NOT NULL,
    author TEXT NOT NULL,
    action TEXT NOT NULL,
    at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS revisions_by_post ON revisions (slug, seq)',
  // what readers get of a published revision, made in the owner's browser (site/lib/editor/publish-render.ts)
  `CREATE TABLE IF NOT EXISTS renders (
    revision TEXT PRIMARY KEY,
    renderer TEXT NOT NULL,
    post TEXT NOT NULL,
    html TEXT NOT NULL,
    feed_html TEXT NOT NULL,
    markdown TEXT NOT NULL
  )`,
  // one row: a number that grows with every change readers can see (blog-pages.ts keeps pages under it)
  'CREATE TABLE IF NOT EXISTS site (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)',
  // published or unpublished posts whose copy on GitHub is behind (blog-backup.ts)
  'CREATE TABLE IF NOT EXISTS backups (slug TEXT PRIMARY KEY, due TEXT NOT NULL, error TEXT)',
]

/** D1 holds a row up to 2 MB. */
export const RENDER_MAX_BYTES = 1_800_000
export const mediaKey = (sha) => `media/${sha}`
const isText = (v) => typeof v === 'string'
const te = new TextEncoder()

/** What the editor sent as the rendered post, checked and without anything else it held; null when it is not one. */
export function renderedPost(body) {
  const { rendered: r, hero: h, renderer } = body ?? {}
  if (!r || ![r.html, r.feedHtml, r.markdown, renderer].every(isText)) return null
  const hero = h && isText(h.name) && isText(h.alt) && isText(h.type) && Number.isInteger(h.width) && Number.isInteger(h.height)
    ? { width: h.width, height: h.height, type: h.type, name: h.name, alt: h.alt }
    : null
  return { rendered: { html: r.html, feedHtml: r.feedHtml, markdown: r.markdown }, hero, renderer }
}

export const fitsRender = ({ rendered }, post) => te.encode(JSON.stringify([rendered, post])).length <= RENDER_MAX_BYTES

export function createBlogStore({ db, media, now = Date.now }) {
  const sql = (text: string, ...args: (string | null | undefined)[]) => db.prepare(text).bind(...args)
  /** Runs, and makes the tables the first time: the deploy's token may bind a database, not migrate one (#1771). */
  async function run(work) {
    try {
      return await work()
    } catch (err) {
      if (!/no such table/i.test(String(err?.message))) throw err
      await db.batch(SCHEMA.map((text) => db.prepare(text)))
      return work()
    }
  }
  const stamp = () => new Date(now()).toISOString()
  const made = 'EXISTS (SELECT 1 FROM revisions WHERE id = ?)'
  const bump = (id: string | null | undefined) => sql(`INSERT INTO site (id, version) SELECT 1, 1 WHERE ${made} ON CONFLICT(id) DO UPDATE SET version = version + 1`, id)
  const due = (id: string, slug: string) => sql(`INSERT INTO backups (slug, due) SELECT ?, ? WHERE ${made} ON CONFLICT(slug) DO UPDATE SET due = excluded.due, error = NULL`, slug, crypto.randomUUID(), id)
  const render = (id: string | null | undefined, { rendered, renderer }, post) => sql(`INSERT INTO renders (revision, renderer, post, html, feed_html, markdown) SELECT ?, ?, ?, ?, ?, ? WHERE ${made}
    ON CONFLICT(revision) DO UPDATE SET renderer = excluded.renderer, post = excluded.post, html = excluded.html, feed_html = excluded.feed_html, markdown = excluded.markdown`,
  id, renderer, JSON.stringify(post), rendered.html, rendered.feedHtml, rendered.markdown, id)

  /** Adds a revision made from `from` and moves the post's pointers, all or nothing. Returns its id, or null when `head` moved. */
  async function add(slug: string, { from, source, author, action, files = null, live, after = () => [] }) {
    const id = `rev-${crypto.randomUUID()}`
    const [added] = await run(() => db.batch([
      sql(`INSERT INTO revisions (id, slug, source, files, author, action, at) SELECT ?, slug, ?, COALESCE(?, files), ?, ?, ? FROM posts WHERE slug = ? AND head = ?`,
        id, source, files, author, action, stamp(), slug, from),
      live === undefined
        ? sql(`UPDATE posts SET head = ?, files = COALESCE(?, files) WHERE slug = ? AND head = ?`, id, files, slug, from)
        : sql(`UPDATE posts SET head = ?, files = COALESCE(?, files), live = ? WHERE slug = ? AND head = ?`, id, files, live ? id : null, slug, from),
      ...after(id),
      ...(live === undefined ? [] : [due(id, slug)]),
    ]))
    return added.meta.changes ? id : null
  }

  const store = {
    /** Every post, newest work first: its head's source, and whether readers see it. */
    async list() {
      const { results } = await run(() => sql(`SELECT p.slug, p.head, p.live, h.source, h.at, r.renderer FROM posts p JOIN revisions h ON h.id = p.head LEFT JOIN renders r ON r.revision = p.live`).all())
      return results
    },

    async get(slug: string) {
      const row = await run(() => sql(`SELECT p.slug, p.head, p.live, p.files, h.source FROM posts p JOIN revisions h ON h.id = p.head WHERE p.slug = ?`, slug).first())
      return row && { ...row, files: JSON.parse(row.files) }
    },

    async revision(slug: string, id: string) {
      const row = await run(() => sql('SELECT v.id, v.source, v.files, v.author, v.action, v.at, r.renderer FROM revisions v LEFT JOIN renders r ON r.revision = v.id WHERE v.slug = ? AND v.id = ?', slug, id).first())
      return row && { ...row, files: JSON.parse(row.files) }
    },

    /** A post's revisions, newest first. `published` ones can go live again as they were. */
    async history(slug: string) {
      const { results } = await run(() => sql(`SELECT v.id, v.author, v.action, v.at, length(v.source) AS size, r.revision IS NOT NULL AS published, p.live = v.id AS live, p.head = v.id AS head
        FROM revisions v JOIN posts p ON p.slug = v.slug LEFT JOIN renders r ON r.revision = v.id WHERE v.slug = ? ORDER BY v.seq DESC LIMIT 200`, slug).all())
      return results.map((r) => ({ ...r, published: Boolean(r.published), live: Boolean(r.live), head: Boolean(r.head) }))
    },

    /** Starts a post as a draft. Returns its first revision, or null when the name is taken. */
    async create(slug: string, { source, author }: { source: string; author: string }) {
      const id = `rev-${crypto.randomUUID()}`, at = stamp()
      const [added] = await run(() => db.batch([
        sql('INSERT INTO posts (slug, head, created_at) VALUES (?, ?, ?) ON CONFLICT(slug) DO NOTHING', slug, id, at),
        sql(`INSERT INTO revisions (id, slug, source, files, author, action, at) SELECT ?, slug, ?, '{}', ?, 'save', ? FROM posts WHERE slug = ? AND head = ?`, id, source, author, at, slug, id),
      ]))
      return added.meta.changes ? id : null
    },

    save: (slug: string, { from, source, author }: { from: string; source: string | null; author: string }) => add(slug, { from, source, author, action: 'save' }),

    /** `post` is the front matter readers see, with its hero and body; `page` is `renderedPost`. */
    publish: (slug: string, { from, source, author, post, page }) => add(slug, { from, source, author, action: 'publish', live: true, after: (id: string | null | undefined) => [render(id, page, post), bump(id)] }),

    unpublish: (slug: string, { from, source, author }: { from: string; source: string; author: string }) => add(slug, { from, source, author, action: 'unpublish', live: false, after: (id: string | null | undefined) => [bump(id)] }),

    /** Forgets unpublished changes: the working copy is what readers see again. The changes stay in the history. */
    async discard(slug: string, { from, live }) {
      const done = await run(() => sql('UPDATE posts SET head = live, files = (SELECT files FROM revisions WHERE id = live) WHERE slug = ? AND head = ? AND live = ?', slug, from, live).run())
      return done.meta.changes ? live : null
    },

    /** Brings an older revision back as the working copy, its files with it. Readers see no change. */
    restore: (slug: string, { from, revision, source, author }) => add(slug, { from, source, author, action: 'restore', files: JSON.stringify(revision.files) }),

    /** Shows readers a revision that was published before, exactly as it was then, and makes it the working copy. */
    async rollback(slug: string, { from, revision, author }) {
      const copy = (id: string | null | undefined) => sql(`INSERT INTO renders SELECT ?, renderer, post, html, feed_html, markdown FROM renders WHERE revision = ? AND ${made}`, id, revision.id, id)
      return add(slug, { from, source: revision.source, author, action: 'rollback', files: JSON.stringify(revision.files), live: true, after: (id: string | null | undefined) => [copy(id), bump(id)] })
    },

    /** Replaces how a live revision was rendered, after the site's renderer changed. False when it is not live any more. */
    async rerender(slug: string, { revision, post, page }) {
      const results = await run(() => db.batch([
        sql(`UPDATE renders SET renderer = ?, post = ?, html = ?, feed_html = ?, markdown = ? WHERE revision = ? AND EXISTS (SELECT 1 FROM posts WHERE slug = ? AND live = ?)`,
          page.renderer, JSON.stringify(post), page.rendered.html, page.rendered.feedHtml, page.rendered.markdown, revision, slug, revision),
        bump(revision),
      ]))
      return results[0].meta.changes > 0
    },

    // -- what readers see

    /** The number pages are kept under, or null for a store no post was ever put in. */
    async version() {
      const row = await run(() => sql('SELECT (SELECT COUNT(*) FROM posts) AS posts, (SELECT version FROM site) AS version').first())
      return row.posts ? row.version ?? 0 : null
    },

    async published() {
      const { results } = await run(() => sql(`SELECT p.slug, v.files, r.post, r.html, r.feed_html, r.markdown FROM posts p JOIN revisions v ON v.id = p.live JOIN renders r ON r.revision = p.live`).all())
      return results.map((r) => ({ slug: r.slug, files: JSON.parse(r.files), ...JSON.parse(r.post), rendered: { html: r.html, feedHtml: r.feed_html, markdown: r.markdown } }))
    },

    // -- files

    /**
     * Puts a file in a post's working copy; readers see it once the post is published. R2 refuses bytes that are not
     * `sha`'s, so nothing here has to read them. False when there is no such post.
     */
    async putFile(slug: string, name: string, { sha, body, type }) {
      if (!(await media.head(mediaKey(sha)))) await media.put(mediaKey(sha), body, { sha256: sha, httpMetadata: { contentType: type } })
      const done = await run(() => sql(`UPDATE posts SET files = json_set(files, '$."' || ? || '"', ?) WHERE slug = ?`, name, sha, slug).run())
      return done.meta.changes > 0
    },

    async removeFile(slug: string, name: string) {
      const done = await run(() => sql(`UPDATE posts SET files = json_remove(files, '$."' || ? || '"') WHERE slug = ?`, name, slug).run())
      return done.meta.changes > 0
    },

    file: (sha, options) => media.get(mediaKey(sha), options),

    // -- copies on GitHub (blog-backup.ts)

    async backupsDue(limit: string | null | undefined) {
      const { results } = await run(() => sql('SELECT slug, due, error FROM backups ORDER BY error IS NOT NULL, slug LIMIT ?', limit).all())
      return results
    },
    /** Done, unless the post changed again meanwhile. */
    backedUp: ({ slug, due: seen }) => sql('DELETE FROM backups WHERE slug = ? AND due = ?', slug, seen).run(),
    backupFailed: ({ slug, due: seen }, error) => sql('UPDATE backups SET error = ? WHERE slug = ? AND due = ?', String(error).slice(0, 300), slug, seen).run(),
    async backupState() {
      return run(() => sql('SELECT COUNT(*) AS waiting, MAX(error) AS error FROM backups').first())
    },
    /** The Markdown of what readers see, or null for a post they do not. */
    async publishedSource(slug: string | null | undefined) {
      return (await run(() => sql('SELECT v.source FROM posts p JOIN revisions v ON v.id = p.live WHERE p.slug = ?', slug).first()))?.source ?? null
    },
  }
  return store
}
