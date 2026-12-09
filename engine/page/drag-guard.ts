// A click guard for the realm's canvas (#431), in its own module so the game's egg code (eggs-first.ts) can use it
// without fetching boards.ts, which the game no longer loads (#1043).

/**
 * Tracks primary-pointer drags on `canvas` so a drag that ends over a board, banner, or locker does not fire as a
 * click (browsers still emit `click` on `<canvas>` when down and up share it, #431). Ignores secondary touches and
 * non-primary mouse buttons, clears on `pointerup`/`pointercancel`/`blur`, and expires `dragged` on the next
 * macrotask when no `click` follows (e.g. off-canvas release or `stopImmediatePropagation()`).
 */
export function canvasDragGuard(canvas: HTMLCanvasElement, isLocked: () => boolean = () => false): { consumeClick(): boolean; dispose(): void } {
  let downId: number | null = null
  let downAt: [number, number] | null = null
  let dragged = false
  let clearTimer: ReturnType<typeof setTimeout> | null = null
  const clearLater = () => {
    if (clearTimer !== null) { clearTimeout(clearTimer); clearTimer = null }
  }
  const reset = () => {
    clearLater()
    downId = null
    downAt = null
    dragged = false
  }
  const onDown = (e: PointerEvent) => {
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return
    clearLater()
    if (e.target !== canvas || isLocked()) { downId = null; downAt = null; dragged = false; return }
    downId = e.pointerId
    downAt = [e.clientX, e.clientY]
    dragged = false
  }
  const onMove = (e: PointerEvent) => {
    if (downAt && e.pointerId === downId && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 8) dragged = true
  }
  const onUp = (e: PointerEvent) => {
    if (e.pointerId !== downId) return
    downId = null
    downAt = null
    if (dragged) {
      clearLater()
      clearTimer = setTimeout(() => { clearTimer = null; dragged = false }, 0)
    }
  }
  const onCancel = (e: PointerEvent) => {
    if (e.pointerId === downId) reset()
  }
  addEventListener('pointerdown', onDown, true)
  addEventListener('pointermove', onMove, true)
  addEventListener('pointerup', onUp, true)
  addEventListener('pointercancel', onCancel, true)
  addEventListener('blur', reset)
  return {
    consumeClick() {
      const was = dragged
      reset()
      return was
    },
    dispose() {
      reset()
      removeEventListener('pointerdown', onDown, true)
      removeEventListener('pointermove', onMove, true)
      removeEventListener('pointerup', onUp, true)
      removeEventListener('pointercancel', onCancel, true)
      removeEventListener('blur', reset)
    },
  }
}
