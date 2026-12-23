#!/usr/bin/env node
// Where the blog's posts live (blog-store.mjs): a D1 database and an R2 bucket of their own, apart from the feedback
// database, which a public form writes to. cloudflare.config.ts binds them, blog-import.mjs fills them.
//
//   node blog-db.mjs    says whether a deploy may bind them; publish.sh and ship.mjs ask before they upload
import { pathToFileURL } from 'node:url'

// The id is given when the database is made, once: `npx wrangler d1 create zahynailo-blog` (guide/deploy.md).
export const BLOG_DB = { id: '085840b0-e377-4aae-bde2-989697acbf2e', name: 'zahynailo-blog' }
export const BLOG_MEDIA = { name: 'zahynailo-blog-media' }

export const blogStoreProblem = (db = BLOG_DB) =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(db.id) ? null : 'The blog\'s database has not been made yet: BLOG_DB.id in services/deploy/blog-db.mjs is empty. See "Moving the posts to the store" in guide/deploy.md. zahynailo.dev was not deployed.'

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problem = blogStoreProblem()
  if (problem) { console.error(problem); process.exit(1) }
}
