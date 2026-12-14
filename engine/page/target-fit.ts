// How big the screen targets are allocated, and when they grow (#1733).
//
// Every screen-sized pass (the HDR target and its depth, march panes/vis/velocity, far depth, TAA history and reactive,
// GTAO, bloom) follows the HDR target's `allocSize`, so each growth of it reallocates all of them in one frame. On a
// phone that is a few hundred MB made at once, and iOS frees the old textures only once the GPU is done with them.
//
// Two rules keep that to one growth a turn of the phone:
//  - It grows to the size drawn at the tier's largest render scale (`capW`, `capH`), not at the scale of this frame, so a
//    governor step up after a resize never reallocates again (before: one growth for the turn, another for each step).
//  - While the canvas has changed size in the last `RESIZE_SETTLE_MS` (iOS sends several sizes while it animates a turn),
//    nothing grows: the frame is drawn smaller, inside what is allocated, keeping its aspect; the growth comes once the
//    size holds still.

/** How long the canvas must keep one size before the screen targets grow to it, ms. */
export const RESIZE_SETTLE_MS = 300

/**
 * The highest render scale this page can reach without a setting changing: what a growth allocates for. A pinned
 * (manual) scale is all there is; a steered one climbs to the governor's ceiling for the tier and upscaler preset,
 * never past what the targets are allocated for at most (`allocScale`, the budget's `maxRenderScale` or `?targetcap`).
 * A setting that raises it later (a new preset, unpinning) grows the targets then, as ever.
 */
export function growScaleFor(o: { readonly pinned: boolean; readonly scale: number; readonly governorMax: number; readonly allocScale: number }): number {
  return o.pinned ? o.scale : Math.max(o.scale, Math.min(o.allocScale, o.governorMax))
}

export interface TargetFitInput {
  /** Size to draw this frame, device px (`canvas * scale`). */
  readonly draw: readonly [number, number]
  /** What the screen targets hold now. */
  readonly alloc: readonly [number, number]
  /** Size the targets are made for: the canvas at the tier's largest render scale (never less than `draw`). */
  readonly cap: readonly [number, number]
  /** Milliseconds since the canvas last changed size. */
  readonly sinceResizeMs: number
}

export interface TargetFitPlan {
  /** Size to grow the targets to this frame, or null to keep them. */
  readonly grow: readonly [number, number] | null
  /** Size to draw this frame (inside the allocation once grown). */
  readonly draw: readonly [number, number]
  /** True while a growth waits for the canvas to settle. */
  readonly settling: boolean
}

export function planTargetFit(o: TargetFitInput): TargetFitPlan {
  const [dw, dh] = o.draw, [aw, ah] = o.alloc
  if (dw <= aw && dh <= ah) return { grow: null, draw: o.draw, settling: false }
  if (o.sinceResizeMs < RESIZE_SETTLE_MS) {
    const k = Math.min(aw / dw, ah / dh)
    return { grow: null, draw: [Math.max(1, Math.floor(dw * k)), Math.max(1, Math.floor(dh * k))], settling: true }
  }
  return { grow: [Math.max(aw, o.cap[0], dw), Math.max(ah, o.cap[1], dh)], draw: o.draw, settling: false }
}
