// How big the screen targets are allocated, and when they grow or re-fit (#1733).
//
// Every screen-sized pass (the HDR target and its depth, march panes/vis/velocity, far depth, TAA history and reactive,
// GTAO, bloom) follows the HDR target's `allocSize`, so each growth of it reallocates all of them in one frame. On a
// phone that is a few hundred MB made at once, and iOS frees the old textures only once the GPU is done with them.
//
// Three rules keep rotation within a phone's 2 GB WebContent jetsam ceiling:
//  - It allocates for the highest render scale reachable now (`growScaleFor`: pinned scale when manual, else the
//    governor's ceiling bounded by `allocScale`), both at boot and on resize, so governor steps never reallocate.
//  - While the canvas has changed size in the last `RESIZE_SETTLE_MS` (iOS sends several sizes while it animates a turn),
//    nothing grows: the frame is drawn smaller, inside what is allocated, keeping its aspect; reallocation comes once
//    the size holds still.
//  - When an axis must grow while the other axis shrank enough that a per-axis max union square would waste more than
//    `REFIT_UNION_RATIO` of the pixels (portrait <-> landscape rotation), re-fit to the new orientation's exact cap
//    instead of growing into a `maxW x maxH` square (`refit: true`).

/** How long the canvas must keep one size before the screen targets grow to it, ms. */
export const RESIZE_SETTLE_MS = 300

/**
 * Union-to-exact pixel ratio above which a needed reallocation re-fits both axes instead of taking per-axis `max`.
 * Minor window/address-bar wiggles stay grow-only; portrait <-> landscape flips (~1.8x-3.3x union bloat) re-fit exact.
 */
export const REFIT_UNION_RATIO = 1.25

/**
 * Computes the next allocation size when at least one axis of `next` exceeds `alloc`.
 * Same-orientation growth stays grow-only (`max(alloc, next)`) to avoid thrashing on small oscillations;
 * orientation/aspect flips whose union square would exceed `next` by more than `REFIT_UNION_RATIO` re-fit to `next`.
 */
export function fittedAllocationSize(
  alloc: readonly [number, number],
  next: readonly [number, number],
): { readonly size: readonly [number, number]; readonly refit: boolean } {
  const aw = Math.max(0, Math.round(alloc[0]))
  const ah = Math.max(0, Math.round(alloc[1]))
  const nw = Math.max(1, Math.round(next[0]))
  const nh = Math.max(1, Math.round(next[1]))
  if (aw <= 0 || ah <= 0) return { size: [nw, nh], refit: false }
  const unionW = Math.max(aw, nw)
  const unionH = Math.max(ah, nh)
  const unionArea = unionW * unionH
  const exactArea = nw * nh
  if ((unionW > nw || unionH > nh) && unionArea > exactArea * REFIT_UNION_RATIO) {
    return { size: [nw, nh], refit: true }
  }
  return { size: [unionW, unionH], refit: false }
}

/**
 * The highest render scale this page can reach without a setting changing: what a boot or growth allocates for. A pinned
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
  /** Phone backing-store ceiling. Independent of the changing render scale. */
  readonly maxPixels?: number
  /** Milliseconds since the canvas last changed size. */
  readonly sinceResizeMs: number
}

export interface TargetFitPlan {
  /** Size to allocate the targets to this frame, or null to keep them. */
  readonly grow: readonly [number, number] | null
  /** Size to draw this frame (inside the allocation once grown). */
  readonly draw: readonly [number, number]
  /** True while a growth waits for the canvas to settle. */
  readonly settling: boolean
  /** True when `grow` shrinks the perpendicular axis (orientation/aspect flip) and downstream targets should re-fit. */
  readonly refit: boolean
}

export function planTargetFit(o: TargetFitInput): TargetFitPlan {
  const [dw, dh] = o.draw, [aw, ah] = o.alloc
  if (dw <= aw && dh <= ah) {
    // The min canvas can fit *inside* a med allocation forever. Refit once
    // after the tier settles, never in response to a governor scale step.
    if (o.maxPixels && aw * ah > o.maxPixels * REFIT_UNION_RATIO && o.sinceResizeMs >= RESIZE_SETTLE_MS
        && o.cap[0] * o.cap[1] < aw * ah) {
      return { grow: o.cap, draw: o.draw, settling: false, refit: true }
    }
    return { grow: null, draw: o.draw, settling: false, refit: false }
  }
  if (o.sinceResizeMs < RESIZE_SETTLE_MS) {
    const k = Math.min(aw / dw, ah / dh)
    return { grow: null, draw: [Math.max(1, Math.floor(dw * k)), Math.max(1, Math.floor(dh * k))], settling: true, refit: false }
  }
  const want: readonly [number, number] = [Math.max(o.cap[0], dw), Math.max(o.cap[1], dh)]
  const { size, refit } = fittedAllocationSize(o.alloc, want)
  return { grow: size, draw: o.draw, settling: false, refit }
}
