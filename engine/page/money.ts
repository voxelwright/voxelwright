// Unified player money wallet (#1087): single owner over `save.ts`'s `money` record.
// Credited by deliveries and spent on delivery upgrades, garage services, and Auto Stores.
import { save, type MoneyRecord, type Save } from './save.ts'

/** Initial courier float when starting a fresh save with no prior money record or legacy delivery cash. */
export const STARTING_MONEY = 75
const LEGACY_DELIVERY_PREF = 'vw.doorsmash.v1'

const roundCents = (n: number): number => Math.round(n * 100) / 100
const validAmount = (n: number): boolean => typeof n === 'number' && Number.isFinite(n)

function readLegacyDeliveryCash(store: Save): number | null {
  try {
    const raw = store.prefs.getItem(LEGACY_DELIVERY_PREF)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { cash?: unknown }
    if (typeof parsed?.cash === 'number' && Number.isFinite(parsed.cash) && parsed.cash >= 0) {
      return roundCents(parsed.cash)
    }
  } catch { /* unreadable legacy delivery profile falls back to STARTING_MONEY */ }
  return null
}

export interface Wallet {
  /** Current spendable balance in dollars. */
  readonly balance: number
  /** Cumulative lifetime earnings in dollars. */
  readonly earned: number
  /** Cumulative lifetime spend in dollars. */
  readonly spent: number
  /** Snapshot of the current money record. */
  snapshot(): MoneyRecord
  /** True when `amount` is finite, non-negative, and covered by the current balance. */
  canAfford(amount: number): boolean
  /** Credits a positive finite dollar amount and persists to `save.ts`. Returns the updated balance. */
  credit(amount: number): number
  /** Debits a non-negative finite dollar amount if affordable and persists to `save.ts`. Returns true on success. */
  debit(amount: number): boolean
  /** Resets the wallet balance (used by progress reset & tests) and persists to `save.ts`. */
  reset(balance?: number): MoneyRecord
  /** Subscribes to both local and cross-tab balance changes. Returns an unsubscribe function. */
  subscribe(fn: (record: MoneyRecord) => void): () => void
  /** Stops watching the backing save (for isolated test instances). */
  destroy(): void
}

export function createWallet(store: Save = save, startingBalance = STARTING_MONEY): Wallet {
  const initial = roundCents(Math.max(0, validAmount(startingBalance) ? startingBalance : STARTING_MONEY))
  const listeners = new Set<(record: MoneyRecord) => void>()

  const notify = (rec: MoneyRecord) => {
    const copy: MoneyRecord = { ...rec }
    for (const fn of listeners) fn(copy)
  }

  // Migrate legacy DoorSmash cash into the unified `money` record once when no `money` record exists yet.
  let migrated = store.get('money') !== null
  const ensureMigrated = (): MoneyRecord => {
    const existing = store.get('money')
    if (existing) {
      migrated = true
      return existing
    }
    if (!migrated) {
      migrated = true
      const legacy = readLegacyDeliveryCash(store)
      if (legacy !== null) {
        const rec: MoneyRecord = { balance: legacy, earned: Math.max(0, roundCents(legacy - initial)), spent: 0 }
        store.set('money', rec)
        return rec
      }
    }
    return { balance: initial, earned: 0, spent: 0 }
  }

  // Trigger legacy migration on open if legacy DoorSmash cash exists, without writing anything on a fresh browser.
  ensureMigrated()

  const unwatch = store.watch('money', (next) => {
    migrated = true
    notify(next ?? { balance: initial, earned: 0, spent: 0 })
  })

  const write = (rec: MoneyRecord): MoneyRecord => {
    migrated = true
    store.set('money', rec)
    // Flush money transactions promptly so concurrent tabs observe updated balances without waiting for FLUSH_MS.
    store.flush()
    notify(rec)
    return rec
  }

  return {
    get balance() { return ensureMigrated().balance },
    get earned() { return ensureMigrated().earned },
    get spent() { return ensureMigrated().spent },
    snapshot() { return { ...ensureMigrated() } },
    canAfford(amount: number) {
      return validAmount(amount) && amount >= 0 && ensureMigrated().balance + 1e-6 >= amount
    },
    credit(amount: number) {
      const cur = ensureMigrated()
      if (!validAmount(amount) || amount <= 0) return cur.balance
      const delta = roundCents(amount)
      if (delta <= 0) return cur.balance
      const next: MoneyRecord = {
        balance: roundCents(cur.balance + delta),
        earned: roundCents(cur.earned + delta),
        spent: cur.spent,
      }
      return write(next).balance
    },
    debit(amount: number) {
      if (!validAmount(amount) || amount < 0) return false
      const delta = roundCents(amount)
      if (delta === 0) return true
      const cur = ensureMigrated()
      if (cur.balance + 1e-6 < delta) return false
      const next: MoneyRecord = {
        balance: Math.max(0, roundCents(cur.balance - delta)),
        earned: cur.earned,
        spent: roundCents(cur.spent + delta),
      }
      write(next)
      return true
    },
    reset(balance = initial) {
      const clean = roundCents(Math.max(0, validAmount(balance) ? balance : initial))
      return write({ balance: clean, earned: 0, spent: 0 })
    },
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    destroy() {
      unwatch()
      listeners.clear()
    },
  }
}

/** The page's shared wallet over `save`. */
export const wallet: Wallet = createWallet(save)
