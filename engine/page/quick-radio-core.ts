// The quick radio tuner's rules (#1383), with no page in it: a press is a tap (power) or a hold (the deck), a pad's two
// taps are the next station, the release locks what was scrubbed to, and anything that takes play away calls it off
// without changing the radio. quick-radio.ts wires it to keys, pad and touch; quick-radio-view.ts draws it.
// `node test/quick-radio.mjs` drives it with a hand clock.
import type { PlaylistItem } from './sound/radio-providers.ts'
import type { Radio, RadioState } from './sound/radio.ts'

/** Down this long is a hold: the deck opens. */
export const HOLD_MS = 280
/** A pad's second tap within this is the next station; a single tap acts once it has passed. */
export const DOUBLE_MS = 280

export type QuickSource = 'fm' | 'youtube'
export type QuickVia = 'key' | 'pad' | 'touch'
export type QuickContext = 'drive' | 'foot'

export interface QuickEntry {
  readonly id: string
  readonly name: string
  readonly freq: string
  readonly subtitle: string
  readonly accent: string
  readonly artwork?: string
}

export interface DeckView {
  readonly source: QuickSource
  /** Whether this build has YouTube at all. */
  readonly youtube: boolean
  readonly entries: readonly QuickEntry[]
  readonly index: number
  /** `power`: the pad's highlight is on ⏻ RADIO. */
  readonly focus: 'station' | 'power'
  readonly on: boolean
  /** The track on the air, when it is the highlighted entry's. */
  readonly track: string
  readonly via: QuickVia
  readonly context: QuickContext
}

export type QuickRadioLike = Pick<Radio, 'tune' | 'selectPlaylist' | 'togglePlay' | 'cycle'> & { readonly state: RadioState }

export interface QuickRadioDeps {
  /** The radio, once sound has started. */
  radio(): QuickRadioLike | null
  /** Starts sound (a press is the gesture a browser asks for). */
  wake(): Promise<QuickRadioLike | null>
  /** The curated catalog: YouTube's playlists (the player's own come from the radio's state) and the FM stations' second lines. */
  youtube(): readonly PlaylistItem[]
  fm?(): readonly PlaylistItem[]
  /** Where play is now, or null with a menu or anything else over it. */
  context(): QuickContext | null
  later(fn: () => void, ms: number): () => void
  /** The deck to draw, or null to put it away. */
  show(view: DeckView | null): void
}

export function quickRadioCore(deps: QuickRadioDeps) {
  let press: { via: QuickVia; context: QuickContext; second: boolean; stop: () => void } | null = null
  let tap: { context: QuickContext; stop: () => void } | null = null
  let deck: { via: QuickVia; context: QuickContext; source: QuickSource; index: number; focus: 'station' | 'power'; dirty: boolean } | null = null

  const withRadio = (act: (r: QuickRadioLike) => void) => {
    const r = deps.radio()
    if (r) { act(r); return }
    void deps.wake().then((w) => { if (w) act(w) }).catch(() => {})
  }

  const playlists = (s: RadioState): PlaylistItem[] => {
    const seen = new Set<string>()
    return [...deps.youtube(), ...(s.providers.youtube?.playlists ?? [])].filter((p) => !seen.has(p.id) && !!seen.add(p.id))
  }
  const entriesOf = (s: RadioState, source: QuickSource): QuickEntry[] => source === 'fm'
    ? s.stations.filter((x) => x.id !== 'off').map((x) => ({ id: x.id, name: x.name, freq: x.freq, subtitle: x.subtitle ?? deps.fm?.().find((p) => p.id === x.id)?.subtitle ?? '', accent: x.accent }))
    : s.enabled.youtube ? playlists(s).map((p) => ({ id: p.id, name: p.name, freq: '', subtitle: p.subtitle ?? '', accent: p.accent ?? '#ff4726', artwork: p.artwork })) : []
  /** The entry on the air in a source, or the one that was last: -1 when neither is in it. */
  const currentIn = (s: RadioState, source: QuickSource, entries: readonly QuickEntry[]) => {
    const id = source === 'fm'
      ? (s.provider === 'fm' && s.station.id !== 'off' ? s.station.id : s.lastStation?.id)
      : (s.provider === 'youtube' ? s.playlist?.id : undefined)
    return entries.findIndex((e) => e.id === id)
  }

  const tune = (r: QuickRadioLike, source: QuickSource, entry: QuickEntry) => {
    const s = r.state
    if (s.active && s.provider === source && (source === 'fm' ? s.station.id : s.playlist?.id) === entry.id) return
    if (source === 'fm') { r.tune(entry.id); return }
    const item = playlists(s).find((p) => p.id === entry.id)
    if (item) void r.selectPlaylist(item, { playSfx: true, showUi: !deck })
  }

  const redraw = () => {
    if (!deck) return
    const r = deps.radio()
    if (!r) { deps.show(null); return }
    const s = r.state
    const entries = entriesOf(s, deck.source)
    if (deck.index >= entries.length) deck.index = Math.max(0, entries.length - 1)
    const onAir = s.active && s.provider === deck.source && currentIn(s, deck.source, entries) === deck.index
    deps.show({ source: deck.source, youtube: s.enabled.youtube, entries, index: deck.index, focus: deck.focus, on: s.active, track: onAir ? s.track?.title ?? '' : '', via: deck.via, context: deck.context })
  }

  const open = (via: QuickVia, context: QuickContext) => {
    withRadio((r) => {
      // Sound may have taken a moment to start: only if the press is still down.
      if (!press || press.via !== via) return
      const s = r.state
      const source: QuickSource = s.provider === 'youtube' && s.enabled.youtube ? 'youtube' : 'fm'
      press = null
      deck = { via, context, source, index: Math.max(0, currentIn(s, source, entriesOf(s, source))), focus: 'station', dirty: false }
      redraw()
    })
  }

  const close = () => {
    if (!deck) return
    deck = null
    deps.show(null)
  }

  const power = () => {
    if (deck) deck.dirty = false
    withRadio((r) => { void r.togglePlay().then(redraw); redraw() })
  }

  /** The next or previous station. With the deck up this moves the highlight; with it down it tunes. */
  const step = (delta: 1 | -1, toPower = false) => {
    if (!deck) {
      withRadio((r) => {
        const s = r.state
        // Spotify and Apple Music have no bank on the deck: their own order is the radio's.
        if (s.provider !== 'fm' && s.provider !== 'youtube') { r.cycle(delta); return }
        const entries = entriesOf(s, s.provider)
        if (!entries.length) return
        const at = currentIn(s, s.provider, entries)
        tune(r, s.provider, entries[at < 0 ? 0 : (at + delta + entries.length) % entries.length])
      })
      return
    }
    const r = deps.radio()
    if (!r) return
    const n = entriesOf(r.state, deck.source).length
    const slots = n + (toPower ? 1 : 0)
    if (!slots) return
    const at = deck.focus === 'power' ? n : deck.index
    const next = (Math.min(at, slots - 1) + delta + slots) % slots
    deck.focus = next === n ? 'power' : 'station'
    if (next < n) { deck.index = next; deck.dirty = true }
    redraw()
  }

  const select = (index: number) => {
    const r = deps.radio()
    if (!deck || !r) return
    const entry = entriesOf(r.state, deck.source)[index]
    if (!entry) return
    deck.index = index
    deck.focus = 'station'
    deck.dirty = false
    tune(r, deck.source, entry)
    redraw()
  }

  return {
    /** A radio button or key went down. False: play is not there to take it. Repeats are swallowed. */
    press(via: QuickVia): boolean {
      if (press || deck) return true
      const context = deps.context()
      if (!context) return false
      const second = via === 'pad' && tap?.context === context
      tap?.stop()
      tap = null
      press = { via, context, second, stop: deps.later(() => {
        if (!press) return
        if (deps.context() !== press.context) { press = null; return }
        open(press.via, press.context)
      }, HOLD_MS) }
      return true
    },
    /** It came up: a tap if the deck never opened, else the highlighted station is locked in. */
    release(via: QuickVia) {
      if (deck) {
        if (deck.via !== via) return
        if (deps.context() !== deck.context) { close(); return }
        const { dirty, focus, source, index } = deck
        const r = deps.radio()
        const entry = r && entriesOf(r.state, source)[index]
        deck = null
        deps.show(null)
        if (dirty && focus === 'station' && r && entry) tune(r, source, entry)
        return
      }
      if (!press || press.via !== via) return
      const { context, second, stop } = press
      stop()
      press = null
      if (deps.context() !== context) return
      if (via !== 'pad') power()
      else if (second) step(1)
      else tap = { context, stop: deps.later(() => { tap = null; if (deps.context() === context) power() }, DOUBLE_MS) }
    },
    /** Blur, Escape, a menu, a pad unplugged: everything is dropped and the radio is left as it is. */
    cancel() {
      press?.stop()
      tap?.stop()
      press = null
      tap = null
      close()
    },
    /** Called while busy: a car left or a menu opened mid-press calls it off. */
    check() {
      const at = deck?.context ?? press?.context ?? tap?.context
      if (at && deps.context() !== at) this.cancel()
    },
    step,
    select,
    power,
    source(source: QuickSource) {
      const r = deps.radio()
      if (!deck || !r || deck.source === source) return
      const entries = entriesOf(r.state, source)
      if (!entries.length) return
      const at = currentIn(r.state, source, entries)
      deck.source = source
      deck.index = Math.max(0, at)
      deck.focus = 'station'
      deck.dirty = true
      redraw()
    },
    /** The pad's A or X on the highlight. */
    confirm() {
      if (!deck) return
      if (deck.focus === 'power') power()
      else select(deck.index)
    },
    redraw,
    get open() { return !!deck },
    get busy() { return !!(deck || press || tap) },
    get via() { return deck?.via ?? press?.via ?? null },
  }
}

export type QuickRadioCore = ReturnType<typeof quickRadioCore>
