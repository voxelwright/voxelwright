// Auto-builds the native Vulkan shader ISA inspector (`vk-shader-isa`) into
// `~/.cache/vw-perf/vk-shader-isa/` so compiled binaries never pollute the repo.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const SOURCE_PATH = join(HERE, 'vk-shader-isa.cpp')
export const HEADER_PATH = join(HERE, 'vk_minimal.h')

function defaultCacheDir() {
  const base = process.env.VW_PERF_CACHE_DIR || join(homedir(), '.cache', 'vw-perf', 'vk-shader-isa')
  return resolve(base)
}

/** Deterministic binary path keyed by source hash so worktrees/edits never collide. */
export function binaryPathFor(sourcePath = SOURCE_PATH, cacheDir = defaultCacheDir()) {
  const h = createHash('sha256').update(readFileSync(sourcePath))
  if (existsSync(HEADER_PATH)) h.update(readFileSync(HEADER_PATH))
  const hash = h.digest('hex').slice(0, 12)
  const ext = process.platform === 'win32' ? '.exe' : ''
  return join(cacheDir, `vk-shader-isa-${hash}${ext}`)
}

/**
 * Ensures the native `vk-shader-isa` binary is compiled and up-to-date.
 * Reuses the cached binary when already built for the current source hash.
 */
export function ensureBinary({ force = false, cacheDir = defaultCacheDir(), cxx = process.env.CXX || 'g++' } = {}) {
  const outPath = binaryPathFor(SOURCE_PATH, cacheDir)
  if (!force && existsSync(outPath) && statSync(outPath).size > 0) {
    return outPath
  }
  mkdirSync(cacheDir, { recursive: true })
  const tmpOut = `${outPath}.${process.pid}.tmp`
  const args = ['-O2', '-std=c++17', '-Wall', '-Wextra', '-Wno-unused-parameter', SOURCE_PATH, '-lvulkan', '-o', tmpOut]
  try {
    const res = spawnSync(cxx, args, { encoding: 'utf8', timeout: 60_000 })
    if (res.error) {
      throw new Error(
        `Failed to invoke C++ compiler '${cxx}' while building ${SOURCE_PATH}: ${res.error.message}. ` +
        `Install g++ and libvulkan-dev (or set CXX) and retry.`,
      )
    }
    if (res.status !== 0) {
      throw new Error(
        `Failed to compile vk-shader-isa (${cxx} ${args.join(' ')} exited ${res.status}):\n${(res.stderr || res.stdout || '').trim()}\n` +
        `Ensure libvulkan is installed.`,
      )
    }
    // Atomic rename into place so concurrent builds never observe a half-written binary.
    renameSync(tmpOut, outPath)
    return outPath
  } finally {
    if (existsSync(tmpOut)) rmSync(tmpOut, { force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const force = process.argv.includes('--force')
  const bin = ensureBinary({ force })
  console.log(bin)
}
