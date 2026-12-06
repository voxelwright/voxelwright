// The output gates (#584): one module per check, each `{ id, defects, reads, run }` (see the vehicle-pipeline skill's
// gate list). The scorecard runner imports this list; the lamp lane's modules are the three lines below.
import { gate as nightLamps } from './night-lamps.mjs'
import { gate as nightSpill } from './night-spill.mjs'
import { gate as trimSpecks } from './trim-specks.mjs'

export const GATES = Object.freeze([nightLamps, nightSpill, trimSpecks])
