#!/usr/bin/env node
// Imports cleaned, square-padded brand badges and UI icons from full-resolution originals.
// Usage: node engine/sf/import-brand-assets.ts [--src <folder>] [--brand <id>]
//
// Expects `<brand>-badge.png` (3D metallic emblem) and `<brand>-icon.png` (flat UI icon)
// in the source folder. Strips faint background alpha haze with a soft level floor
// (preserving anti-aliased edges), trims uneven canvas margins, re-centers into a square
// canvas with a 6% pad so aspect ratios stay intact in [0, 1]^2 UVs, and writes:
//   - engine/sf/badges/<brand>.png        256x256 8-bit RGBA PNG (car baking & factory brand list)
//   - engine/page/brands/<brand>-icon.webp  256x256 WebP (flat UI icons)
//   - engine/page/brands/<brand>-badge.webp 512x512 WebP (large UI brand cards & overlays)
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRANDS } from './badges.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..')
const badgeOutDir = join(here, 'badges')
const uiOutDir = join(repoRoot, 'engine', 'page', 'brands')

const args = process.argv.slice(2)
const only = args.indexOf('--brand')
if (only >= 0 && !(BRANDS as readonly string[]).includes(args[only + 1])) throw new Error('Expected a shipped brand id after --brand')
const srcIdx = args.indexOf('--src')
const srcDir = srcIdx >= 0 && args[srcIdx + 1]
  ? resolve(args[srcIdx + 1])
  : join(homedir(), 'Downloads', 'car logos')

if (!existsSync(srcDir)) {
  console.error(`Source folder not found: ${srcDir}\nPass --src <folder> pointing to the full-res <brand>-badge.png and <brand>-icon.png originals.`)
  process.exit(1)
}

mkdirSync(badgeOutDir, { recursive: true })
mkdirSync(uiOutDir, { recursive: true })

/**
 * Cleans alpha haze softly, trims to opaque content, and fits inside a centered square
 * canvas of `size`x`size` with a 6% outer margin (content fits inside 88% of `size`).
 */
function buildSquareAsset(inputPath: string, outputPath: string, size: number, extraArgs: string[]) {
  const inner = Math.round(size * 0.88)
  const magickArgs = [
    inputPath,
    '-alpha', 'on',
    '-channel', 'A', '-level', '12%,100%', '+channel',
    '-trim', '+repage',
    '-resize', `${inner}x${inner}`,
    '-background', 'none',
    '-gravity', 'center',
    '-extent', `${size}x${size}`,
    '-strip',
    ...extraArgs,
    outputPath,
  ]
  execFileSync('magick', magickArgs, { stdio: 'inherit' })
}

let totalPng = 0
let totalIconWebp = 0
let totalBadgeWebp = 0

for (const brand of BRANDS) {
  if (only >= 0 && brand !== args[only + 1]) continue
  const badgeSrc = join(srcDir, `${brand}-badge.png`)
  const iconSrc = join(srcDir, `${brand}-icon.png`)
  if (!existsSync(badgeSrc)) throw new Error(`Missing ${badgeSrc}`)
  if (!existsSync(iconSrc)) throw new Error(`Missing ${iconSrc}`)

  const badgePngOut = join(badgeOutDir, `${brand}.png`)
  const iconWebpOut = join(uiOutDir, `${brand}-icon.webp`)
  const badgeWebpOut = join(uiOutDir, `${brand}-badge.webp`)

  // 8-bit non-interlaced RGBA PNG (color-type 6) so engine/sf/badges.ts decodePng reads it.
  buildSquareAsset(badgeSrc, badgePngOut, 256, [
    '-depth', '8',
    '-define', 'png:color-type=6',
    '-define', 'png:compression-level=9',
  ])
  buildSquareAsset(iconSrc, iconWebpOut, 256, [
    '-quality', '90',
    '-define', 'webp:alpha-quality=100',
  ])
  buildSquareAsset(badgeSrc, badgeWebpOut, 512, [
    '-quality', '90',
    '-define', 'webp:alpha-quality=100',
  ])

  if (brand === 'jager') {
    // Leave a one-pixel rim for the die along thin strokes at the antler tips.
    buildSquareAsset(join(srcDir, 'jager-rear.png'), join(uiOutDir, 'jager-rear.webp'), 512,
      ['-channel', 'RGBA', '-morphology', 'Dilate', 'Disk:1', '+channel', '-quality', '94'])
  }

  const pSz = statSync(badgePngOut).size
  const iSz = statSync(iconWebpOut).size
  const bSz = statSync(badgeWebpOut).size
  totalPng += pSz
  totalIconWebp += iSz
  totalBadgeWebp += bSz
  if (brand === 'jager') totalBadgeWebp += statSync(join(uiOutDir, 'jager-rear.webp')).size
  console.log(`${brand.padEnd(8)} png256=${(pSz / 1024).toFixed(1).padStart(5)}KB  icon256=${(iSz / 1024).toFixed(1).padStart(4)}KB  badge512=${(bSz / 1024).toFixed(1).padStart(5)}KB`)
}

console.log(`---`)
console.log(`Totals: badges PNG=${(totalPng / 1024).toFixed(1)}KB, icons WebP=${(totalIconWebp / 1024).toFixed(1)}KB, badges WebP=${(totalBadgeWebp / 1024).toFixed(1)}KB (all=${((totalPng + totalIconWebp + totalBadgeWebp) / 1024).toFixed(1)}KB)`)
