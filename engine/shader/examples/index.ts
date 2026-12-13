// Helper to load the bundled example shaders from disk cleanly in Node tests and tools.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join } from 'node:path'
import { shaderBundle, formatDiagnostic } from '../index.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

export const EXAMPLE_FILES = {
  bodyCoat: join(HERE, 'body-coat.vxshader'),
  wetSurface: join(HERE, 'wet-surface.vxshader'),
  printedTile: join(HERE, 'printed-tile.vxshader'),
} as const

export function loadExampleShader(name: keyof typeof EXAMPLE_FILES): string {
  const path = EXAMPLE_FILES[name]
  const files = new Map([[basename(path), readFileSync(path, 'utf8')]])
  if (name !== 'printedTile') files.set('curves.vxshader', readFileSync(join(HERE, 'curves.vxshader'), 'utf8'))
  const result = shaderBundle(files).compile(basename(path))
  if (!result.ok) throw new Error(result.diagnostics.map(d => formatDiagnostic(files, d)).join('\n'))
  return result.standalone
}
