/**
 * How much time a step of the mover may move on (#1924). In San Francisco a desktop's step takes up to 12 solver steps, a
 * tenth of a second, however many bodies are awake. Once one costs more than it moves on, the next is asked for the most
 * there is, and so is every one after: the page heard of its falling buildings 5 to 8 times a second and no oftener. So the
 * mover asks its core for what it can do in `STEP_AIM_MS`, by what its last steps cost: under a load past real time the
 * world goes slower and is still told 30 times a second.
 */

/** The longest a step is meant to take (ms): the page is then told where things are 30 times a second. */
export const STEP_AIM_MS = 1000 / 30
/** The core's solver step (s), and the fewest of them a step is given: 60 slices a second of the core's queues need two. */
const SOLVER_STEP = 1 / 120, FEWEST = 2

export interface StepBudget {
  /** The most time the next step may be asked to move on (s). */
  most(): number
  /** A step was done: `steps` solver steps in `ms`. */
  took(steps: number, ms: number): void
}

export const stepBudget = (): StepBudget => {
  let each = 0
  return {
    most: () => (each > 0 ? Math.max(FEWEST, Math.floor(STEP_AIM_MS / each)) * SOLVER_STEP : Infinity),
    // (Eased, so that one step that had a wall to solve does not slow the next ones; what is paid once a step is in it, and
    // it settles where the whole of a step is what is aimed at.)
    took(steps, ms) { if (steps > 0) each += (ms / steps - each) * (each ? 0.3 : 1) },
  }
}
