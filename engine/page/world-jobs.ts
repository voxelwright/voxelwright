// Who owns a maker's job (#1685): the numbers asks are given, which build and which world they were asked of, and
// what each maker still owes. world.ts asks makers (worker.ts) for columns; an answer is matched to its ask by id,
// and a slot takes it only while it still waits on that id (world-slots.ts `awaits`). This file keeps the rest:
//
// - Ids only grow. Slots are marked with `nextId` before the ask is posted, and `issue` takes it as the ask leaves.
// - `firstCoreAsk` is the first id asked of the current build: a reply to an older one was made by a build since
//   replaced or rejected, and is dropped (its failure blames no column).
// - A look-ahead ask (a column outside the box, made ahead of the eye) is remembered by column; when what it was made
//   for is thrown away (a new build, other edits, a portal trade, the podium) it is cancelled, not forgotten, so its
//   reply is recognised and dropped with its buffers instead of being taken as an ordinary answer.
// - Each maker's in-flight asks are settled exactly once: a duplicated or foreign reply settles nothing, so it can
//   never free the place of another ask still being made.

/** The column an ask was for, kept with the maker that makes it. */
export interface JobColumn { readonly level: number; readonly sx: number; readonly sz: number }

/** What a maker has been asked and not yet answered. */
export interface MakerJobs {
  /** Column asks in flight (at most two are sent at once). */
  busy: number
  readonly asked: Set<number>
  readonly askedAt: Map<number, number>
  readonly askedInfo: Map<number, JobColumn>
}

/** A look-ahead job whose purpose was thrown away: its reply is dropped. */
export const CANCELLED = -1

export class JobLedger {
  private next = 1
  /** The first ask of the current build: replies to older ones were made by a build that is gone. */
  firstCoreAsk = 1
  /** Look-ahead asks in flight, by id: the column key they were for, or `CANCELLED`. */
  private readonly ahead = new Map<number, number>()

  /** The id the next ask will take: slots are marked with it before the ask is posted. */
  get nextId(): number { return this.next }
  /** Takes the next id for an ask that is leaving now. */
  issue(): number { return this.next++ }
  /** A new build makes the world from now on (a live core swap, a revert, street furniture drawn as cells). */
  newBuild(): void { this.firstCoreAsk = this.next }
  /** Whether ask `id` was made of a build that has since been replaced. */
  ofOldBuild(id: number): boolean { return id < this.firstCoreAsk }

  /** Remembers ask `id` as a look-ahead job for column `key`. */
  addAhead(id: number, key: number): void { this.ahead.set(id, key) }
  /**
   * Settles look-ahead ask `id`: the column key it was for, `CANCELLED` if its purpose was thrown away, or undefined
   * if `id` was not a look-ahead ask.
   */
  takeAhead(id: number): number | undefined {
    const key = this.ahead.get(id)
    if (key !== undefined) this.ahead.delete(id)
    return key
  }
  /** Forgets look-ahead ask `id` without a reply (its maker is gone). */
  forgetAhead(id: number): void { this.ahead.delete(id) }
  /** Cancels every look-ahead ask in flight: replies to them are recognised and dropped. */
  cancelAhead(): void { for (const id of this.ahead.keys()) this.ahead.set(id, CANCELLED) }
  /** Look-ahead asks in flight, cancelled ones included (each still holds a maker). */
  get aheadCount(): number { return this.ahead.size }
  /** Adds the column key of every live (not cancelled) look-ahead ask to `out`. */
  aheadColumns(out: Set<number>): Set<number> {
    for (const key of this.ahead.values()) if (key !== CANCELLED) out.add(key)
    return out
  }
}

/** Records ask `id` for `column` as in flight on maker `m`. */
export function beginJob(m: MakerJobs, id: number, column: JobColumn, now: number): void {
  m.busy++
  m.asked.add(id)
  m.askedAt.set(id, now)
  m.askedInfo.set(id, column)
}

/**
 * Settles ask `id` on maker `m` once: true the first time, false for an ask it does not owe (a duplicated reply, or
 * one rolled back before it left), which must then change nothing.
 */
export function settleJob(m: MakerJobs, id: number): boolean {
  if (!m.asked.delete(id)) return false
  m.askedAt.delete(id)
  m.askedInfo.delete(id)
  m.busy = Math.max(0, m.busy - 1)
  return true
}
