#!/usr/bin/env node
// Git merge driver for the JSON files whose keys are independent records: guide/stamps.json (one verification
// stamp per guide page) and guide/mention-ignores.json (one ignore list per page). Two branches that touch different
// pages write neighbouring lines, which git's line merge reports as a conflict. This merges key by key instead.
//
//   node scripts/json-merge.ts BASE OURS THEIRS   writes the merge into OURS; exits 1 on a real conflict
//   node scripts/json-merge.ts --install          sets merge.vwjson.driver in this repository's git config
//
// A key changed on one side takes that side's value, a key added on both sides with different names keeps both, and
// a key both sides changed to different values (or one changed and the other deleted) is a conflict. Values are
// atomic: a stamp is one reviewer's reading of one page, so the driver never mixes fields of two stamps. A conflict
// leaves standard markers around that key alone. Input it cannot read as the same format falls back to git's own
// line merge, so a non-zero exit always comes with markers.
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'

/** The command `.gitattributes` names through `merge=vwjson`. Git runs it from the top of the working tree. */
export const DRIVER = 'node scripts/json-merge.mjs %O %A %B'

const ABSENT = Symbol('absent')
// `lines` is what `docs.ts` writes to stamps.json: one compact line per key. `pretty` is plain 2-space JSON.
type Style = 'lines' | 'pretty'
const STYLES: readonly Style[] = ['lines', 'pretty']

/** One key of a file with its value, which is never looked into. */
export type Entry = [key: string, value: unknown]
/** A key both sides agree on (`value`, which may be ABSENT), or one they do not. */
type Merged = { key: string; value: unknown } | { key: string; ours: unknown; theirs: unknown }

/** The lines of one entry, without the separating comma. */
function entryLines(key: string, value: unknown, style: Style): string[] {
  if (style === 'lines') return [`  ${JSON.stringify(key)}: ${JSON.stringify(value)}`]
  return JSON.stringify({ [key]: value }, null, 2).split('\n').slice(1, -1)
}

/** Entries `[key, value][]` as file text, in the given order. */
export function format(entries: readonly Entry[], style: Style = 'lines'): string {
  if (!entries.length) return '{}\n'
  const lines = entries.flatMap(([key, value], i) => {
    const own = entryLines(key, value, style)
    if (i < entries.length - 1) own[own.length - 1] += ','
    return own
  })
  return `{\n${lines.join('\n')}\n}\n`
}

/** Entries of a JSON object's text, or null when it is not a plain object. */
function entriesOf(text: string): Entry[] | null {
  if (!text.trim()) return []
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : null
  } catch { return null }
}

const sorted = (keys: readonly string[]) => keys.every((key, i) => i === 0 || keys[i - 1] <= key)

/**
 * Three-way merge of the texts. Returns `{ text, conflicts }` (conflicts are the keys left in markers), or null
 * when the inputs are not JSON objects in one of the known formats.
 */
export function mergeJson(base: string, ours: string, theirs: string): { text: string; conflicts: string[] } | null {
  const [b, o, t] = [base, ours, theirs].map(entriesOf)
  if (!b || !o || !t) return null
  // The format is the one that writes a side back byte for byte, so the merge never reformats a file.
  const style = STYLES.find(s => ([[ours, o], [theirs, t], [base, b]] as const)
    .some(([text, entries]) => text.trim() && format(entries, s) === text))
  if (!style) return null
  const [bm, om, tm] = [b, o, t].map(entries => new Map(entries))
  const get = (map: ReadonlyMap<string, unknown>, key: string): unknown => (map.has(key) ? map.get(key) : ABSENT)
  let keys = [...new Set([...om.keys(), ...tm.keys()])]
  if (sorted(o.map(([key]) => key))) keys = keys.sort()
  const merged: Merged[] = []
  const conflicts: string[] = []
  for (const key of keys) {
    const [vb, vo, vt] = [get(bm, key), get(om, key), get(tm, key)]
    if (isDeepStrictEqual(vo, vt) || isDeepStrictEqual(vt, vb)) merged.push({ key, value: vo })
    else if (isDeepStrictEqual(vo, vb)) merged.push({ key, value: vt })
    else { merged.push({ key, ours: vo, theirs: vt }); conflicts.push(key) }
  }
  const kept = merged.filter((item): item is Extract<Merged, { value: unknown }> => !('ours' in item) && item.value !== ABSENT)
  if (!conflicts.length) return { text: format(kept.map(({ key, value }) => [key, value]), style), conflicts }
  // Entries in order, a marker block where the sides disagree. Every entry but the last ends in a comma.
  const side = (key: string, value: unknown, last: boolean) => {
    if (value === ABSENT) return []
    const lines = entryLines(key, value, style)
    if (!last) lines[lines.length - 1] += ','
    return lines
  }
  const shown = merged.filter(item => 'ours' in item || item.value !== ABSENT)
  const lines = shown.flatMap((item, i) => {
    const last = i === shown.length - 1
    if (!('ours' in item)) return side(item.key, item.value, last)
    return ['<<<<<<< ours', ...side(item.key, item.ours, last), '=======', ...side(item.key, item.theirs, last), '>>>>>>> theirs']
  })
  return { text: `{\n${lines.join('\n')}\n}\n`, conflicts }
}

/** Merge three files the way git hands them to a driver. Returns git's exit code convention: 0 clean, else conflict. */
export function mergeFiles(basePath: string, oursPath: string, theirsPath: string): 0 | 1 {
  const read = (path: string) => readFileSync(path, 'utf8')
  const result = mergeJson(read(basePath), read(oursPath), read(theirsPath))
  if (!result) {
    const line = spawnSync('git', ['merge-file', '-L', 'ours', '-L', 'base', '-L', 'theirs', oursPath, basePath, theirsPath], { stdio: 'inherit' })
    // A line merge that comes out clean is still clean: the files were not in a format we know.
    return line.status === 0 ? 0 : 1
  }
  writeFileSync(oursPath, result.text)
  if (result.conflicts.length) console.error(`json-merge: both sides changed ${result.conflicts.map(key => JSON.stringify(key)).join(', ')}`)
  return result.conflicts.length ? 1 : 0
}

/**
 * Make `.gitattributes` take effect: it only names a driver, and git ignores the name until the repository's config
 * defines the command. Config lives in the main repository's .git/config, which every worktree of it shares, so the
 * first run anywhere covers them all. Writes only when the value differs, so parallel runs do not fight over the lock.
 */
export function installMergeDriver(root = fileURLToPath(new URL('..', import.meta.url))): boolean {
  const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  if (git('config', '--get', 'merge.vwjson.driver').stdout.trim() === DRIVER) return true
  const set = git('config', 'merge.vwjson.driver', DRIVER)
  if (set.status !== 0) {
    console.error(`json-merge: could not set merge.vwjson.driver (${(set.stderr || set.error?.message || '').trim()}). Run: git config merge.vwjson.driver "${DRIVER}"`)
    return false
  }
  git('config', 'merge.vwjson.name', 'Merge guide/stamps.json and guide/mention-ignores.json key by key')
  return true
}

// Resolve both sides: a symlinked or differently cased path to the same file must still run the driver, because a
// driver that exits 0 without merging would silently drop a side.
const real = (path: string) => realpathSync.native(path)
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--install') process.exit(installMergeDriver() ? 0 : 1)
  if (args.length !== 3) { console.error('usage: node scripts/json-merge.ts BASE OURS THEIRS | --install'); process.exit(2) }
  process.exit(mergeFiles(...args as [string, string, string]))
}
