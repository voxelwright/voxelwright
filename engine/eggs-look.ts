// Makes page/eggs-look-css.ts: the kit's hardware rules that the eggs' markup uses (page/eggs-look.ts `MARKUP`), kept to
// the eggs' own surfaces, and page/eggs-look.css, minified, as a module the page can import.
//   node eggs-look.ts           writes it
//   node eggs-look.ts --check   exit 1 if it is not what they would make
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { transformSync } from 'esbuild'
import { trimHardwareCss } from './kit/tools/trim-css.mjs'

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const out = at('page/eggs-look-css.ts')
// (eggs-look.ts imports what this writes: an empty one stands in the first time.)
if (!existsSync(out)) writeFileSync(out, "export const CSS = ''\n")

export async function make() {
  const { MARKUP } = await import('./page/eggs-look.ts')
  // the finish a page with no kit sheet wears; the others come with the kit's own
  const { resolveHardwareBuild } = await import('./kit/src/core/hardware-theme.js')
  const attributes = Object.entries(resolveHardwareBuild()).map(([k, v]) => ` data-vx-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${v}"`).join('')
  const markup = MARKUP.replaceAll(' data-vx-surface="hardware"', ` data-vx-surface="hardware"${attributes}`)
  const css = transformSync(trimHardwareCss(markup, readFileSync(at('page/eggs-look.css'), 'utf8'), { root: '.egg-hw', self: ['vx-craft-cheeks', 'vx-craft-display'], whole: true }), { loader: 'css', minify: true }).code.trim()
  return { css, gzipped: gzipSync(css, { level: 9 }).length, module: `// Made by engine/eggs-look.ts from eggs-look.ts, eggs-look.css and the kit's hardware sheets. Do not edit: edit those, and run it again.\nexport const CSS = ${JSON.stringify(css)}\n` }
}

if (import.meta.main) {
  const { module, gzipped } = await make()
  if (!process.argv.includes('--check')) writeFileSync(out, module)
  else if (readFileSync(out, 'utf8') !== module) { console.log('FAIL page/eggs-look-css.ts is out of date: run node engine/eggs-look.ts'); process.exit(1) }
  console.log(`page/eggs-look-css.ts: ${(gzipped / 1024).toFixed(2)} KB gzipped`)
}
