// Minimal cable kind table shared by world.ts, worker.ts, and contraptions.ts without pulling
// contraptions.ts's builder/controller logic into the initial boot bundle.

/** Breakable XPBD cable presets aligned with `engine/core/src/joints.rs::CableKind`. */
export const CABLE_KIND = {
  TrolleyWire: 'trolley_wire',
  PowerLine: 'power_line',
  AwningRope: 'awning_rope',
  GuyCable: 'guy_cable',
} as const

export type CableKind = (typeof CABLE_KIND)[keyof typeof CABLE_KIND]

export function cableKindToCode(kind: CableKind): number {
  switch (kind) {
    case CABLE_KIND.TrolleyWire: return 0
    case CABLE_KIND.PowerLine: return 1
    case CABLE_KIND.AwningRope: return 2
    case CABLE_KIND.GuyCable: return 3
    default: {
      const _: never = kind
      throw new Error(`unexpected cable kind: ${String(_)}`)
    }
  }
}
