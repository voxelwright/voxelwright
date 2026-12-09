// What the game needs before it is playable, loaded behind the loader (owner, 2026-12-09: "Loading screen ends long
// before the game actually finishes loading ... it takes another 10-20 seconds until it's interactive"). Each piece
// that starts at `afterDissolve` (street life, play features, the tools, the boards, the shaders) says so here, and
// the arrival (entry.ts `runArrival`) keeps the loader up until all of them have settled. A failed piece settles too:
// the game opens without it, as it did before, rather than waiting forever.

const loads = new Map<Promise<void>, string>()

/** Says that `p` (named `what`, for whoever asks what the loader waits for) is part of what makes the game playable. Returns `p` unchanged. */
export const behind = <T>(what: string, p: Promise<T>): Promise<T> => {
  const settled = p.then(() => {}, () => {})
  loads.set(settled, what)
  void settled.then(() => { loads.delete(settled) })
  return p
}

/** How many said loads have not settled yet. */
export const behindPending = (): number => loads.size

/** The names of the said loads that have not settled yet (`engine.behind`, for the checks). */
export const behindNames = (): string[] => [...loads.values()]

/** Settles once every said load has settled, including any said while waiting (a load may start another as it ends). */
export const behindSettled = async (): Promise<void> => {
  while (loads.size) {
    await Promise.all([...loads.keys()])
    await new Promise<void>((r) => setTimeout(r, 0))
  }
}
