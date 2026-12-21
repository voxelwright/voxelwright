/** What the page has done for its tiles, for the checks: requests, failures, retries, timeouts, cooks, and how many asks were answered from what it held. */
export const createTally = () => ({ cookedHits: 0, cooks: 0, wireHits: 0, localRevalidated: 0, fetched: 0, failed: 0, retried: 0, timedOut: 0, shared: 0, water: 0, held: 0, bytes: 0, digests: 0, verifiedHits: 0, lastError: '' })

export type Tally = ReturnType<typeof createTally>
