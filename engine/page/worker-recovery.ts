// How long to wait before hiring a worker again after it was lost (#398, #392): one owner for the back-off that
// main.ts (`loseMover`, `loseShadow`) and world.ts (a maker lost to `onerror`) share. No imports, so Node's checks
// drive it as the page does.

/** The longest a lost worker waits before another is hired, ms. */
export const MOST_REHIRE = 30_000

/**
 * The wait before the next worker is hired, ms, given how many were lost one after another with no sign between that
 * the next one works (this loss counted): a clean step for a mover, a column made for a maker. The first is hired at
 * once, then 1, 2, 4, 8, 16 s, then 30 s for as long as it goes on. A broken script, or a core that traps on its first
 * step, then costs a worker every 30 s, not one a frame.
 */
export const rehireDelay = (losses: number): number => (losses > 1 ? Math.min(MOST_REHIRE, 1000 * 2 ** Math.min(losses - 2, 15)) : 0)
