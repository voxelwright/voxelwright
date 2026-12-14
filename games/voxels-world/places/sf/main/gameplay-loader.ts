// The host supplies its gameplay modules through this; they stay off the first-frame path, cold Studio boot included.
export type LoadGameplay = () => Promise<import('./tier2.ts').Gameplay>
