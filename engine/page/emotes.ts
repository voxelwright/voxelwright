// The player's emotes (#1968): which clips of the donor pack are for showing others how one feels, and what each is
// called on the wheel. The list is worked out from the clips the pack holds, so one packed tomorrow is on the wheel
// tomorrow; the table below only gives a better name, makes one go round, or keeps one off.
//
// This file is read by the page (the wheel) and by the world's process (which lets a page ask for these and no more).
import { resolveClipAliases, type CanonicalClipKey } from './character-format.ts'
import { learnClips, moveOf } from './moves.ts'

export interface Emote {
  /** The move's name, as it is asked for and told to others. */
  readonly name: string
  /** What the wheel calls it. */
  readonly label: string
}

/** By the clip's name in lower case. `loop`: it goes round until the player does something else (a name that is also in `NAMED` goes round if that move does). `off`: not an emote, though nothing else claims it. */
const TABLE: Readonly<Record<string, { readonly label?: string; readonly loop?: boolean; readonly off?: boolean }>> = {
  wave: { label: 'Wave', loop: true },
}

/** Slots that are something said with the body. A clip that reads as any other slot (a walk, a shot, a fall) is the game's to play. */
const SAID: ReadonlySet<CanonicalClipKey> = new Set(['wave', 'cheer', 'clap', 'dance'])

const key = (name: string) => name.trim().toLowerCase()
/** A clip's name as words: `hip_hop dance` is "Hip hop dance". */
const words = (name: string) => { const w = name.trim().replace(/[_\s]+/g, ' '); return w.charAt(0).toUpperCase() + w.slice(1) }

/** The emotes among a pack's clips, in the pack's order. */
export function emotesOf(clips: readonly { readonly name: string }[]): Emote[] {
  const out: Emote[] = [], had = new Set<string>()
  for (const { name } of clips) {
    const id = key(name), row = Object.hasOwn(TABLE, id) ? TABLE[id] : undefined
    // (The steps of a motion set, kits/characters/motion-match.ts, are nobody's to ask for.)
    if (had.has(id) || row?.off || id.startsWith('motion:') || !moveOf(id)) continue
    if (!row && Object.keys(resolveClipAliases([{ name }])).some((k) => !SAID.has(k as CanonicalClipKey))) continue
    had.add(id)
    out.push({ name: id, label: row?.label ?? words(name) })
  }
  return out
}

/** Makes a donor pack's clips moves with names (`moves.ts`) and gives the emotes among them. */
export function learnEmotes(clips: readonly { readonly name: string; readonly duration: number }[]): Emote[] {
  learnClips(clips.map((c) => ({ name: c.name, duration: c.duration, loop: Object.hasOwn(TABLE, key(c.name)) && TABLE[key(c.name)].loop === true })))
  return emotesOf(clips)
}
