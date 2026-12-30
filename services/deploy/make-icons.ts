// Derives the public favicon, PWA icons, wordmark and share card from the approved globe.
// Requires ImageMagick with FreeType. Run `node deploy/make-icons.ts` when the launch art changes.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const deploy = import.meta.dirname
const icons = join(deploy, 'icons')
const globe = join(icons, 'icon-512.png')
const logo = join(deploy, 'logo-world.png')
const font = join(deploy, '../../engine/kit/fonts/vox-zakon')
const bold = join(font, 'vox-zakon-text-700-normal.woff2')
const backdrop = join(deploy, '../../engine/sf/loaders/card-columbus-wide.webp')
const dark = '#0d1928'
const ink = '#f7f9fc'
const run = (...args: string[]) => execFileSync('magick', args, { stdio: 'inherit' })

for (const [name, size, globeSize] of [
  ['icon-192.png', 192, 192],
  ['apple-touch-icon.png', 180, 156],
  ['icon-maskable-512.png', 512, 380],
] as [name: string, size: number, globeSize: number][]) {
  const solid = size !== globeSize
  run(globe, '-resize', String(globeSize), '-gravity', 'center',
    ...(solid ? ['-background', dark, '-extent', `${size}x${size}`, '-alpha', 'remove'] : []),
    '-strip', join(icons, name))
}

// A narrow blue edge keeps the globe readable on light and dark tabs at 16–32 px.
run(globe, '-resize', '28x28', '-gravity', 'center', '-background', 'none', '-extent', '32x32',
  '(', '+clone', '-channel', 'A', '-morphology', 'Dilate', 'Diamond:1',
  '+channel', '-fill', '#82a3bc', '-colorize', '100', ')', '+swap', '-composite', '-strip', join(icons, 'favicon.png'))

const scratch = mkdtempSync(join(tmpdir(), 'voxels-brand-'))
try {
  const words = ['voxels', 'world'].map((word) => {
    const path = join(scratch, `${word}.png`)
    run('-background', 'none', '-fill', ink, '-font', bold, '-pointsize', '96', `label:${word}`, '-trim', '+repage',
      '-gravity', 'south', '-splice', '0x6', path)
    return path
  })
  // The globe is the dot in the wordmark. Give the two words the same optical gap.
  run('-background', 'none', '-gravity', 'center', words[0], '-size', '16x1', 'xc:none',
    '(', globe, '-resize', '136x136', ')', '-size', '16x1', 'xc:none', words[1],
    '+append', '-depth', '8', '-strip', logo)

  run('-size', '1200x630', `xc:${dark}`,
    '(', backdrop, '-resize', '1200x600!', ')', '-gravity', 'north', '-geometry', '+0-50', '-composite',
    '(', '-size', '1200x150', `gradient:rgba(13,25,40,0)-${dark}`, '-size', '1200x92', `xc:${dark}`, '-append', ')',
    '-gravity', 'south', '-composite',
    '(', logo, '-resize', 'x78', '(', '+clone', '-background', 'black', '-shadow', '65x6+0+3', ')', '+swap', '-background', 'none', '-layers', 'merge', '+repage', ')',
    '-gravity', 'south', '-geometry', '+0+47', '-composite',
    '-font', bold, '-fill', ink, '-pointsize', '24', '-gravity', 'south', '-annotate', '+0+18', 'SAN FRANCISCO',
    '-strip', `PNG24:${join(deploy, 'og-world.png')}`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
