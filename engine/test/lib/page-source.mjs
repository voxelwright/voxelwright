// Source text for checks that read the page code. #1603 split march.ts, glow.ts, march-trace.ts,
// march-shade.ts, gi.ts and pieces.ts into a file plus a same-named folder of modules, and moved the skinned
// characters' WGSL out of kits/characters/characters.ts into characters-wgsl.ts beside it. Reading one of those
// returns the file followed by its modules, in the order the file imports them; other files read as is.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SPLIT = new Set(['play-hud.ts', 'march.ts', 'glow.ts', 'march-trace.ts', 'march-shade.ts', 'gi.ts', 'pieces.ts', 'sculpted-car-runtime.ts'])

/** `readFileSync(file, 'utf8')`, widened to the split page files' modules. */
export function readSource(file, _enc = 'utf8') {
  const path = file instanceof URL ? fileURLToPath(file) : String(file)
  const text = readFileSync(path, 'utf8')
  if (basename(path) === 'characters.ts' && basename(dirname(path)) === 'characters') {
    const wgsl = join(dirname(path), 'characters-wgsl.ts')
    return existsSync(wgsl) ? `${text}\n${readFileSync(wgsl, 'utf8')}` : text
  }
  const dir = path.slice(0, -3)
  if (!SPLIT.has(basename(path)) || basename(dirname(path)) !== 'page' || !existsSync(dir)) return text
  // In the order the file first names them (its imports follow the original source order), then any others.
  const stem = basename(dir)
  const at = (f) => { const i = text.indexOf(`./${stem}/${f}'`); return i < 0 ? Infinity : i }
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts')).sort().sort((a, b) => at(a) - at(b))
  return [text, ...files.map((f) => readFileSync(join(dir, f), 'utf8'))].join('\n')
}

/** The play controls share one stylesheet across the controllers in page/play-hud/. */
export function readPlayHud() {
  return readFileSync(new URL('../../page/play-hud/play-hud.css', import.meta.url), 'utf8') +
    readSource(new URL('../../page/play-hud.ts', import.meta.url))
}
