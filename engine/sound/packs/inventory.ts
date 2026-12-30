#!/usr/bin/env node
// Inventory builder for local recorded sound packs (#648, #860).
//
// Reads zip file central directories from `~/Downloads/` (no raw WAV extraction into git)
// and emits a committed metadata catalog at `engine/sound/packs/catalog.json`.
//
// Usage:
//   node engine/sound/packs/inventory.ts [--downloads /path/to/Downloads] [--out engine/sound/packs/catalog.json]

import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

export const DEFAULT_DOWNLOADS_DIR = join(homedir(), 'Downloads')
export const DEFAULT_CATALOG_PATH = join(here, 'catalog.json')

export type PackName = 'nox' | 'sonniss'
export interface PackArchive { archive: string; pack: PackName; license: string; attribution: string }
/** A WAV file in an archive, as the archive's own directory lists it. */
interface ZipEntry { archive: string; entry: string; bytes: number; crc: string }
/** A take as `catalog.json` lists it. */
export interface PackEntry extends ZipEntry { pack: PackName; license: string; library: string }

export const PACK_ARCHIVES: PackArchive[] = [
  {
    archive: 'Essentials_Series_NOX_SOUND.zip',
    pack: 'nox',
    license: 'CC0',
    attribution: 'Nox Sound - Essentials Series (CC0)',
  },
  ...Array.from({ length: 5 }, (_, i) => ({
    archive: `Sonniss.com-GDC2026-GameAudioBundle${i + 1}of5.zip`,
    pack: 'sonniss' as const,
    license: 'Sonniss GDC 2026 EULA',
    attribution: 'Sonniss #GameAudioGDC Bundle 2026 (Part 9)',
  })),
]

const LIST_PY = `
import json, sys, zipfile
out = []
for archive_path in sys.argv[1:]:
    with zipfile.ZipFile(archive_path) as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            out.append({
                "archive": archive_path.rsplit("/", 1)[-1],
                "entry": info.filename,
                "bytes": info.file_size,
                "crc": f"{info.CRC:08x}",
            })
print(json.dumps(out))
`

/** Inspects zip central directories without unpacking raw audio files. */
export function buildPackInventory(downloadsDir = DEFAULT_DOWNLOADS_DIR) {
  const existing = PACK_ARCHIVES
    .map((spec) => ({ ...spec, absPath: join(downloadsDir, spec.archive) }))
    .filter((spec) => existsSync(spec.absPath))

  if (existing.length !== PACK_ARCHIVES.length) {
    const missing = PACK_ARCHIVES.filter((spec) => !existing.some((file) => file.archive === spec.archive)).map((spec) => spec.archive)
    throw new Error(`Missing pack archives in ${downloadsDir}: ${missing.join(', ')}`)
  }

  const rawJson = execFileSync('python3', ['-c', LIST_PY, ...existing.map((s) => s.absPath)], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  const byArchive = new Map(existing.map((s) => [s.archive, s]))
  // LIST_PY above prints it, so each row is taken to be what that script builds.
  const rawEntries: ZipEntry[] = JSON.parse(rawJson)

  const entries: PackEntry[] = []
  const counts = { nox: 0, sonniss: 0 }
  const bytesTotal = { nox: 0, sonniss: 0 }
  const libraries = { nox: new Set<string>(), sonniss: new Set<string>() }

  for (const row of rawEntries) {
    if (!row.entry.toLowerCase().endsWith('.wav')) continue
    const spec = byArchive.get(row.archive)
    if (!spec) continue
    const parts = row.entry.split('/')
    let library = spec.pack === 'nox' ? (parts[1] || parts[0]) : parts[0]
    let entry = row.entry
    // Preserve the archive/CRC identity while cataloguing these branded takes by archetype.
    const vehicle = spec.pack === 'sonniss' && /^SoundBits - (Cars|Motorcycles) - /.exec(library)
    if (vehicle) {
      library = vehicle[1] === 'Cars' ? 'SoundBits - Sports Coupe' : 'SoundBits - Road Motorbikes'
      const category = parts.at(-1)!.split('_')[0]
      entry = `${library}/${category}-${row.crc}.wav`
    }
    counts[spec.pack]++
    bytesTotal[spec.pack] += row.bytes
    libraries[spec.pack].add(library)
    entries.push({
      pack: spec.pack,
      license: spec.license,
      archive: row.archive,
      library,
      entry,
      bytes: row.bytes,
      crc: row.crc,
    })
  }

  entries.sort((a, b) => a.pack.localeCompare(b.pack) || a.entry.localeCompare(b.entry))

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    packs: {
      nox: {
        license: 'CC0',
        archives: existing.filter((s) => s.pack === 'nox').map((s) => s.archive),
        wavCount: counts.nox,
        rawBytes: bytesTotal.nox,
        libraries: [...libraries.nox].sort(),
      },
      sonniss: {
        license: 'Sonniss GDC 2026 EULA (no raw redistribution or AI training; processed game clips permitted)',
        archives: existing.filter((s) => s.pack === 'sonniss').map((s) => s.archive),
        wavCount: counts.sonniss,
        rawBytes: bytesTotal.sonniss,
        libraries: [...libraries.sonniss].sort(),
      },
    },
    entries,
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  let downloadsDir = DEFAULT_DOWNLOADS_DIR
  let outPath = DEFAULT_CATALOG_PATH
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--downloads' && args[i + 1]) downloadsDir = args[++i]
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i]
  }
  const catalog = buildPackInventory(downloadsDir)
  const head = JSON.stringify({ version: catalog.version, generatedAt: catalog.generatedAt, packs: catalog.packs }, null, 2)
  const entryLines = catalog.entries.map((e) => '    ' + JSON.stringify(e)).join(',\n')
  writeFileSync(outPath, `${head.slice(0, -2)},\n  "entries": [\n${entryLines}\n  ]\n}\n`)
  console.log(
    `pack inventory written to ${outPath}: nox=${catalog.packs.nox.wavCount} WAVs, sonniss=${catalog.packs.sonniss.wavCount} WAVs`,
  )
}
