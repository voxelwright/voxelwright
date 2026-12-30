// What of the checkout a page may ask the server for (serve.mjs): the folders of pages and the kit they import
// (../kit/src/index.ts), the blocks renderer's TypeScript the kit imports (blocks/*.ts, not its serve.mjs), and the
// modules in rules/, never the server or its tests. What crosses the wire has one module for the page and the world's
// process, and it stands in rules/: named one by one here, the second of them (rules/shots.ts) was forgotten and no
// checkout's city started (#2447). test/sf-overlay-modules.mjs holds every module the city imports against this.
import { extname, join, sep } from 'node:path'
import { MIME_TYPES } from '../http-util.mjs'

const OPEN = ['probe', 'page', 'kit', 'runtime', 'render', 'shader']
const OPEN_REPO = ['kits', 'games']
const OPEN_REPO_EXTS = new Set(['.ts', '.html', '.json', '.css'])

/** Whether `rel`, a normalized path under engine/ (or under kits/ and games/ beside it), may be asked for, and which of the two it is. */
export function openTo(rel: string) {
  const parts = rel.split(sep), top = parts[0]
  const enginePrefixed = top === 'engine' && parts.length > 1 && OPEN.includes(parts[1])
  const repo = OPEN_REPO.includes(top)
  const repoFile = repo && OPEN_REPO_EXTS.has(extname(rel)) && !/(?:^|[/\\])(?:build\.(?:mjs|ts)|[^/\\]+\.test\.[cm]?[jt]s)$/.test(rel)
  const ok = !rel.startsWith('..') && extname(rel) in MIME_TYPES &&
    (OPEN.includes(top) || enginePrefixed || repoFile || (/^blocks[/\\][a-z-]+\.ts$/.test(rel) && rel !== join('blocks', 'serve.ts')) || /^rules[/\\][a-z-]+\.(?:mjs|ts)$/.test(rel) || /^sf-walks\.(?:mjs|ts)$/.test(rel) || /^plugins[/\\][a-z0-9-]+[/\\]page\.ts$/.test(rel))
  return { ok, enginePrefixed, repo }
}
