// The output gates (#584): one module per check, one import line each. Every module exports
// `gate = { id, defects, reads: 'bake' | 'capture' | 'oracle', blocking, run }`, and `run({ id, bakeDir, captureDir, oracleDir })`
// returns `{ status: 'pass' | 'fail' | 'unmeasured' | 'n/a', measure, limit, where, note }` (see `run.ts`).
// `blocking` is the calibration rule: true only when the gate fails on real old output AND every fail on the current cars is a confirmed real fault.
import { gate as cabinFill } from './cabin-fill.ts'
import { gate as coarseCore } from './coarse-core.ts'
import { gate as doorHandles } from './door-handles.ts'
import { gate as exhaustRound } from './exhaust-round.ts'
import { gate as lampAmber } from './lamp-amber.ts'
import { gate as lensCrumple } from './lens-crumple.ts'
import { gate as maskEdge } from './mask-edge.ts'
import { gate as nightLamps } from './night-lamps.ts'
import { gate as nightSpill } from './night-spill.ts'
import { gate as oracleCrumple } from './oracle-crumple.ts'
import { gate as oracleGrillePaint } from './oracle-grille-paint.ts'
import { gate as parts } from './parts.ts'
import { gate as symmetry } from './symmetry.ts'
import { gate as trimSpecks } from './trim-specks.ts'
import { gate as tyres } from './tyres.ts'
import type { Gate } from './run.ts'

export const GATES: readonly Gate[] = Object.freeze([
  coarseCore,
  lampAmber, oracleCrumple, oracleGrillePaint,
  symmetry, maskEdge, exhaustRound, lensCrumple, doorHandles, parts, tyres,
  nightLamps, nightSpill, trimSpecks, cabinFill,
])
