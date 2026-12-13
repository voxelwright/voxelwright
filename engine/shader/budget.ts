// GPU budget for one fixed-size pass (or one complete two-pass filter).
// Never turn an unsupported clock or a partial series into a successful bid.
export async function pairedCost(signal: AbortSignal, measure: (index: number) => Promise<number>) {
  const samples: number[][] = [[], []]
  for (let round = -4; round < 16; round++) {
    for (const index of round % 2 ? [1, 0] : [0, 1]) {
      signal.throwIfAborted()
      const ms = await measure(index)
      if (!Number.isFinite(ms) || ms <= 0) return null
      if (round >= 0) samples[index].push(ms)
    }
  }
  const wins = samples[1].filter((ms, i) => ms < samples[0][i]).length
  const median = samples.map(values => {
    values.sort((a, b) => a - b)
    return (values[7] + values[8]) / 2
  })
  return { median, wins, cheaper: wins >= 12 && median[1] <= median[0] * .95 }
}

export function budgetVerdict(cost: Awaited<ReturnType<typeof pairedCost>>, limit: number, requireSaving: boolean) {
  if (!cost) return 'GPU timestamps unavailable. Cannot verify this budget.'
  if (!Number.isFinite(limit) || limit <= 0) return 'Enter a positive GPU budget.'
  if (cost.median[1] > limit) return 'Over budget. Try a simpler variation or raise the limit.'
  if (requireSaving && !cost.cheaper) return 'No consistent saving. Try fewer samples or measure again.'
  return null
}
