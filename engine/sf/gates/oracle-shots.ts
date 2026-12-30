// @ts-nocheck
// The diff oracle's shots as the gates read them (#584): `defects.json` plus each shot's `<shot>.capture.bin`, decoded
// and analysed once per process (a capture is about 96 MB and its analysis a few seconds), whichever gate asks first.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { analyzeCapture, decodeCapture } from '../oracle-diff.ts'

const reports = new Map()
const shots = new Map()

/** The oracle run's `defects.json`, or null when the directory has none. */
export function oracleReport(oracleDir: string) {
  if (!oracleDir) return null
  const path = join(resolve(oracleDir), 'defects.json')
  if (!reports.has(path)) reports.set(path, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)
  return reports.get(path)
}

/** The shot names the oracle run captured, in its order. */
export function oracleShotNames(oracleDir: string) {
  return (oracleReport(oracleDir)?.shots ?? []).map((s) => s.shot)
}

/**
 * One shot's decoded capture and its analysis (`analyzeCapture` with the run's own `top`), or null when the run has no
 * capture for it. `analysis.maps` holds the channels' error maps; `analysis.fields` the masks they were read over.
 */
export function oracleShot(oracleDir: string, shot) {
  const dir = resolve(oracleDir)
  const key = `${dir}\0${shot}`
  if (shots.has(key)) return shots.get(key)
  const path = join(dir, `${shot}.capture.bin`)
  let value = null
  if (existsSync(path)) {
    const capture = decodeCapture(readFileSync(path))
    const top = oracleReport(dir)?.top ?? 8
    value = { shot, path, capture, analysis: analyzeCapture(capture, { shot, top }) }
  }
  shots.set(key, value)
  return value
}

/** Drops the cached shots (a test or a long-lived caller that reads many runs). */
export function clearOracleShots() {
  reports.clear()
  shots.clear()
}
