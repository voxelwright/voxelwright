// Helper to load the bundled example shaders from disk cleanly in Node tests and tools.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))

export const EXAMPLE_FILES = {
  bodyCoat: join(HERE, 'body-coat.vxshader'),
  wetSurface: join(HERE, 'wet-surface.vxshader'),
  printedTile: join(HERE, 'printed-tile.vxshader'),
} as const

export function loadExampleShader(name: keyof typeof EXAMPLE_FILES): string {
  return readFileSync(EXAMPLE_FILES[name], 'utf8')
}
