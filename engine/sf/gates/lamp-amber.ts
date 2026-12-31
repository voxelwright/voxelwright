// The lamp signature gate (#584, `sf/lamp-look.ts`) in the scorecard: on a car whose lamps draw no amber, the share of
// lit amber pixels in its headlamp crops. The workbench only warns while it writes the crops; this gate is the result.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPng } from '../detail.ts'
import { heroLamps } from '../hero-vehicles.ts'
import { amberShare, LAMP_GATE_CROPS, MAX_AMBER_SHARE } from '../lamp-look.ts'
import type { Gate } from './run.ts'

export const gate: Gate<'capture', number> = {
  id: 'lamp-amber',
  defects: ['m1'],
  reads: 'capture',
  // Blocking: fails the old patrol (0.98%); proven before the scorecard existed.
  blocking: true,
  async run({ id, captureDir }) {
    const lamps = heroLamps(id)
    if (!lamps) return { status: 'unmeasured', note: `no hero "${id}" in sf/hero-vehicles.ts` }
    if (lamps.brow || lamps.aux !== 'white') return { status: 'n/a', note: 'its lamps draw amber (a brow or amber side lenses)' }
    const crops = LAMP_GATE_CROPS.map((roi) => join(captureDir, 'crops', `${roi}.png`)).filter((p) => existsSync(p))
    if (!crops.length) return { status: 'unmeasured', limit: MAX_AMBER_SHARE, note: `no ${LAMP_GATE_CROPS.join(' or ')} crop (run with --crops)` }
    let measure = -1, where: string | null = null
    for (const path of crops) {
      const share = amberShare(readPng(readFileSync(path)))
      if (share > measure) { measure = share; where = path }
    }
    measure = +measure.toFixed(5)
    return { status: measure > MAX_AMBER_SHARE ? 'fail' : 'pass', measure, limit: MAX_AMBER_SHARE, where,
      note: `largest lit-amber share over ${crops.length} headlamp crop(s)` }
  },
}
