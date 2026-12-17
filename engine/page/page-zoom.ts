// The browser must not magnify the page under the game: a zoomed page pushes the HUD off screen, and the canvas, which
// takes every touch, leaves no way to pinch back out. index.html stops what a finger can start (its viewport meta and
// touch-action); this stops what those two do not reach: WebKit's own pinch events and a trackpad pinch, which desktop
// browsers send as a wheel with Ctrl held. The browser's keyboard and menu zoom stay, for a player who needs larger text.

/** Stops pinch zoom of the page. The events still reach the game, so a pinch over the map zooms the map. */
export function blockPageZoom(): () => void {
  // Already magnified (the browser's own doing): leave the pinch alone, as it is the way back out.
  const gesture = (e: Event) => { if ((visualViewport?.scale ?? 1) <= 1.01) e.preventDefault() }
  const wheel = (e: WheelEvent) => { if (e.ctrlKey) e.preventDefault() }
  const opts = { capture: true, passive: false } as const
  addEventListener('gesturestart', gesture, opts)
  addEventListener('gesturechange', gesture, opts)
  addEventListener('wheel', wheel, opts)
  return () => {
    removeEventListener('gesturestart', gesture, opts)
    removeEventListener('gesturechange', gesture, opts)
    removeEventListener('wheel', wheel, opts)
  }
}
