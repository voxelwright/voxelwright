// The output gates (#584), one module each: `{ id, defects, reads: 'bake'|'capture'|'oracle', run }`. One import line
// per module; `run({ id, bakeDir, captureDir, oracleDir })` returns `{ status: 'pass'|'fail'|'unmeasured', measure,
// limit, where, note }`. This is the geometry lane's list; the oracle lane's scorecard runner reads the merged one.
import { gate as doorHandles } from './door-handles.mjs'
import { gate as exhaustRound } from './exhaust-round.mjs'
import { gate as lensCrumple } from './lens-crumple.mjs'
import { gate as maskEdge } from './mask-edge.mjs'
import { gate as parts } from './parts.mjs'
import { gate as symmetry } from './symmetry.mjs'
import { gate as tyres } from './tyres.mjs'

export const GATES = Object.freeze([symmetry, maskEdge, exhaustRound, lensCrumple, doorHandles, parts, tyres])
