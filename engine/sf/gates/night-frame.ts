// Where things are in the on-axis night frames (#584), as fractions of the frame `[x0, y0, x1, y1]`. The camera
// (`night-front-axis` and `night-rear-axis` in page/workbench-vehicle.ts) sits on the car's axis 38 cells beyond its end
// and looks at 0.35 of its length along it, so the car is centred on the frame's middle column and its lamps fall in
// the same rows on every car of a similar height. Read off the first captures (~/.cache/vw-gates/captures).
import type { FrameBox } from './lamp-frames.ts'

export const NIGHT_FRAME: Readonly<Record<'head' | 'tail', { readonly lamps: FrameBox }>> = Object.freeze({
  head: Object.freeze({ lamps: Object.freeze([0.3, 0.3, 0.7, 0.55] as const) }),
  tail: Object.freeze({ lamps: Object.freeze([0.3, 0.3, 0.7, 0.55] as const) }),
})
