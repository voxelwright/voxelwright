// The output gates (#584): one module per check, one import line each. Every module exports
// `gate = { id, defects, reads: 'bake' | 'capture' | 'oracle', blocking, run }`, and `run({ id, bakeDir, captureDir, oracleDir })`
// returns `{ status: 'pass' | 'fail' | 'unmeasured' | 'n/a', measure, limit, where, note }` (see `run.mjs`).
// `blocking` is the calibration rule: true only when the gate fails on real old output AND every fail on the current cars is a confirmed real fault.
import { gate as cabinFill } from './cabin-fill.mjs'
import { gate as coarseCore } from './coarse-core.mjs'
import { gate as doorHandles } from './door-handles.mjs'
import { gate as exhaustRound } from './exhaust-round.mjs'
import { gate as lampAmber } from './lamp-amber.mjs'
import { gate as lensCrumple } from './lens-crumple.mjs'
import { gate as maskEdge } from './mask-edge.mjs'
import { gate as nightLamps } from './night-lamps.mjs'
import { gate as nightSpill } from './night-spill.mjs'
import { gate as oracleCrumple } from './oracle-crumple.mjs'
import { gate as oracleGrillePaint } from './oracle-grille-paint.mjs'
import { gate as parts } from './parts.mjs'
import { gate as symmetry } from './symmetry.mjs'
import { gate as trimSpecks } from './trim-specks.mjs'
import { gate as tyres } from './tyres.mjs'

export const GATES = Object.freeze([
  coarseCore,
  lampAmber, oracleCrumple, oracleGrillePaint,
  symmetry, maskEdge, exhaustRound, lensCrumple, doorHandles, parts, tyres,
  nightLamps, nightSpill, trimSpecks, cabinFill,
])
