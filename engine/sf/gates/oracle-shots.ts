// The diff oracle's shots as the gates read them (#584): `defects.json` plus each shot's `<shot>.capture.bin`, decoded
// and analysed once per process (a capture is about 96 MB and its analysis a few seconds), whichever gate asks first.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { analyzeCapture, decodeCapture } from '../oracle-diff.ts'
import type { CaptureAnalysis, OracleReport } from '../oracle-diff.ts'
import type { Capture } from '../shapes.ts'

/** A shot of an oracle run, with the file its capture is in. */
export interface OracleShot { shot: string; path: string; capture: Capture; analysis: CaptureAnalysis }

// Null: looked for, and not there.
const reports = new Map<string, OracleReport | null>()
const shots = new Map<string, OracleShot | null>()

/** The oracle run's `defects.json`, or null when the directory has none. */
export function oracleReport(oracleDir: string): OracleReport | null {
  if (!oracleDir) return null
  const path = join(resolve(oracleDir), 'defects.json')
  // The workbench writes defects.json (`OracleReport`), and the line above the return puts an entry there.
  if (!reports.has(path)) reports.set(path, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)
  return reports.get(path) as OracleReport | null
}

/** The shot names the oracle run captured, in its order. */
export function oracleShotNames(oracleDir: string): string[] {
  return (oracleReport(oracleDir)?.shots ?? []).map((s) => s.shot)
}

/**
 * One shot's decoded capture and its analysis (`analyzeCapture` with the run's own `top`), or null when the run has no
 * capture for it. `analysis.maps` holds the channels' error maps; `analysis.fields` the masks they were read over.
 */
export function oracleShot(oracleDir: string, shot: string): OracleShot | null {
  const dir = resolve(oracleDir)
  const key = `${dir}\0${shot}`
  if (shots.has(key)) return shots.get(key) as OracleShot | null
  const path = join(dir, `${shot}.capture.bin`)
  let value: OracleShot | null = null
  if (existsSync(path)) {
    const capture = decodeCapture(readFileSync(path))
    const top = oracleReport(dir)?.top ?? 8
    value = { shot, path, capture, analysis: analyzeCapture(capture, { shot, top }) }
  }
  shots.set(key, value)
  return value
}

/** Drops the cached shots (a test or a long-lived caller that reads many runs). */
export function clearOracleShots(): void {
  reports.clear()
  shots.clear()
}
