import type { Hands } from "../hands.ts"
import type { Emote } from "../emotes.ts"
import type { Me } from "../person.ts"
import type { Input } from "../input.ts"
import type { Kit, QuickMenuActions } from "./weapons.ts"

export interface HudOptions {
  ui: { root: HTMLElement; readonly kit: Kit | null }
  me: Me
  input: Input
  /** Where a place in the world (the eye's cells) is on the screen, or null behind the eye. */
  project(at: readonly [number, number, number]): [number, number] | null
  /** The eye's cells to a body's: 1, or more with ?fine. */
  fine: number
  tools: readonly string[]
  tool(): number
  pickTool(i: number): void
  /** Called every frame with the gap since the last, ms. */
  watch(each: (gap: number) => void): void
  /** Whether the visitor is in (the first view is over). */
  engaged(): boolean
  /** The wand (wand.ts), held or not: with the wheel it is chosen as the tools are, the last of them. */
  wand?: { held: boolean }
  /** While riding (living.ts): the corners of the thing ridden (cells), which are kept clear as the body is; none with the eye in the seat. Null on foot. */
  vehicle?: () => readonly (readonly [number, number, number])[] | null
  /** Initial opt-in Experimental tools state (defaults to saved user pref). */
  experimental?: boolean
  /** Optional Hands instance for Quick Menu sandbox offers (falls back to global engine.hands). */
  hands?: Hands | null
  /** Optional Quick Menu world/vehicle action callbacks (fall back to global engine APIs). */
  quickActions?: QuickMenuActions
  /** The emotes the loaded donor pack holds (#1968): with none there is no emote wheel. */
  emotes?: () => readonly Emote[]
}

// Host fallbacks for the quick menu and the time-stop pill.
type HudHost = {
  hands?: Hands
  summonCar?: () => unknown
  realmControls?: {
    sky?: { readonly shared?: boolean; weather: string; set(w: string): void; hour: number | null; glide(h: number): void }
    fold?(on: boolean): void
  }
  phone?: { toggle?(): void }
  rewind?: { state?: string; end?: () => void }
}
export const getGlobalEngine = (): HudHost | undefined => (globalThis as { engine?: HudHost }).engine
