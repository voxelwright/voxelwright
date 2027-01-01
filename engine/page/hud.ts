// The one layer of DOM over the picture (#243, #244): the line of numbers in the corner, the tools, the ask
// bar, what was said, a cue beside a thing ("E to sit"), a card of controls, short notices. A lane adds a
// panel of its own (`panel`); nobody else puts elements over the canvas. How it all looks is in index.html.
//
// Everything shown here that someone typed (a name, a wish, what was said) is put as text, never as markup.
import type { Ask } from './ask.ts'
import { HUD_SCALE_EVENT, hudZoom, popLayoutRemove } from './hud-shell.ts'
import { written, type Input } from './input.ts'
import { small } from './picture.ts'

/** Where a place in the world (the finest cells) is on the screen, in CSS pixels, or null if it is behind the eye. */
export type Project = (at: readonly [number, number, number]) => [number, number] | null

export interface Hud {
  /** The line of numbers in the corner. */
  status(text: string): void
  /** The tools along the bottom: a button each, numbered from 1. `picked` shows which is on. */
  tools(names: readonly string[], pick: (i: number) => void): { picked(i: number): void }
  /**
   * The ask bar: always there, one line to type on. Enter or a touch opens it, Enter sends, Escape puts it away.
   * Shift with Enter asks for the thing anew, even if one like it was made before and is kept.
   * What is typed is a wish (`onask`), with a picture or a link if one was given: pasted, dropped anywhere on the
   * page, picked from a phone's library or taken with its camera, or an address among the words. Where there are
   * others to speak to (`onsubmit`), Tab turns the bar to saying and back.
   */
  readonly line: {
    /** What the line shows while empty and saying. */
    placeholder: string
    /** What is done with words that were said. */
    onsubmit: ((text: string) => void) | null
    /** What is done with a wish: words, a picture, a link, or any of them together. */
    onask: ((ask: Pick<Ask, 'wish' | 'picture' | 'link' | 'fresh'>) => void) | null
    /**
     * Hears the words of a wish as they are typed (the ghost of what is kept, page/kept.ts): every change, with `sent`
     * false; the words when Enter sends them, with `sent` true; and '' when the bar is put away without.
     */
    ontyped: ((text: string, sent: boolean) => void) | null
    /**
     * Whether words set to be made would be said instead, as they stand (page/making.ts `says`): the bar then reads
     * "Say" while they are typed, so that it never says it will make what Enter says. Tab makes them a thing after all.
     */
    means: ((text: string) => Promise<boolean>) | null
    /**
     * Adds someone who may take a wish before it is made (the wand: words that call a known spell). True if it took
     * it; with `dry`, whether it would, doing nothing. While it would take what is typed the bar reads `label`.
     */
    take(taker: (ask: Pick<Ask, 'wish' | 'picture' | 'link' | 'fresh'>, dry?: boolean) => boolean, label?: string): void
    /** Wishes offered to start from while the line is empty. */
    starters: readonly string[]
    readonly open: boolean
    show(): void
    hide(): void
    /** Gives the bar a picture (a file) or a link, as if it were dropped there. */
    give(what: Blob | string): Promise<void>
  }
  /** A line added to what was said lately (the last five are shown). */
  heard(text: string): void
  /**
   * A question with a few answers, shown over the ask bar until one is picked: by its number key, a click or a touch.
   * Resolves to which (from 0), or -1 if it was put away with Escape. One question at a time: a second waits.
   */
  choose(text: string, options: readonly string[]): Promise<number>
  /**
   * A short notice that goes by itself. Returns a handle to clear it early. One that `yields` is there only while no other
   * is: any other notice takes its place at once, and it comes back once that has left the picture, for what is left of
   * its own time, which nothing holds. Its words can be changed while it is up (`say`). `ended` is called once when it is
   * over, by its time or cleared.
   */
  notice(text: string, ms?: number, iconUrl?: string, how?: { yields?: boolean; ended?(): void }): Notice | void
  /** The card of controls (while mounted): a title and pairs of key and what it does. Null takes it away. */
  card(card: { title: string; note?: string; rows: readonly (readonly [string, string])[] } | null): void
  /** A cue beside a place in the world, kept there as the eye moves until it is removed. `at` is asked every frame. With `tap` it can be touched or clicked, and does that: on a phone there is no E. */
  cue(text: string, at: () => readonly [number, number, number] | null, tap?: () => void): { text: string; remove(): void }
  /** An empty element of a lane's own in the layer, by name (the same name gives the same element). Style it by `[data-panel="name"]`. */
  panel(name: string): HTMLElement
  /** Once a frame: puts the cues where their places are now. Costs nothing with no cue. Optional `avoid` boxes (such as the player's body) keep world cues from overlapping them. */
  frame(project: Project, avoid?: readonly { left: number; top: number; right: number; bottom: number }[]): void
}

/** Clears a notice early; `say` changes its words where it stands (nothing once its time is over). */
export interface Notice { (): void; say(text: string): void }

export function hud(input: Input): Hud {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, id: string) => { const e = document.createElement(tag); e.id = id; return e }
  const layer = el('div', 'over'), status = document.querySelector<HTMLElement>('#hud')!, bar = document.querySelector<HTMLElement>('#tools')!
  let quiet: ReturnType<typeof setTimeout> | undefined
  const said = el('div', 'said'), notices = el('div', 'notices'), card = el('div', 'card'), cues = el('div', 'cues')
  const ask = el('div', 'ask'), starters = el('div', 'starters'), given = el('div', 'given'), row = el('div', 'ask-row'), line = el('input', 'line')
  const button = (id: string, label: string, text: string, svg?: string) => { const b = el('button', id); b.type = 'button'; if (svg) b.innerHTML = svg; else b.textContent = text; b.setAttribute('aria-label', label); b.title = label; return b }
  const IC_SPARK = '<svg class="ask-ic" viewBox="0 0 20 20" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M10 1.8l2 5.2 5.2 2-5.2 2-2 5.2-2-5.2-5.2-2 5.2-2 2-5.2z"/><circle cx="15.8" cy="4.2" r="1.2"/></svg>'
  const IC_PHOTO = '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2.5"/><circle cx="7" cy="8" r="1.3" fill="currentColor" stroke="none"/><path d="M3.5 14l4.2-4.2a1 1 0 0 1 1.4 0L12.5 13l1.8-1.8a1 1 0 0 1 1.4 0L17.5 13"/></svg>'
  const IC_CAM = '<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h1.6l1.2-1.6h4.4L13.4 5H15a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/><circle cx="10" cy="10.8" r="2.7"/></svg>'
  const IC_CLOSE = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/></svg>'
  const IC_SEND = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 15.5V4.5"/><path d="M5.5 9L10 4.5 14.5 9"/></svg>'
  const spark = document.createElement('span')
  spark.className = 'ask-trigger-ic'
  spark.setAttribute('aria-hidden', 'true')
  spark.innerHTML = IC_SPARK
  const voxelBg = document.createElement('span')
  voxelBg.className = 'vx-button ask-voxel'
  voxelBg.setAttribute('aria-hidden', 'true')
  const which = button('ask-which', 'Make a thing, or say something: Tab changes it', 'Make')
  const library = button('ask-picture', 'Add a picture', '', IC_PHOTO)
  const camera = button('ask-camera', 'Take a picture', '', IC_CAM)
  const send = button('ask-send', 'Send', '', IC_SEND)
  // The way out of the open bar by touch, where there is no Escape (#75): the bar is put away and the game's own keys come back.
  const close = button('ask-close', 'Close (Esc)', '', IC_CLOSE)
  // Two ways to a picture on a phone: one asks for any (its sheet offers the library), one for the camera itself.
  const picked = document.createElement('input'), taken = document.createElement('input')
  for (const f of [picked, taken]) { f.type = 'file'; f.accept = 'image/*'; f.hidden = true }
  taken.setAttribute('capture', 'environment')
  camera.hidden = !matchMedia('(pointer: coarse)').matches
  // A realm is described at length: the line takes as much as a rule's ask reads.
  line.maxLength = 4000
  line.autocomplete = 'off'
  line.enterKeyHint = 'send'
  line.setAttribute('aria-label', 'What to make')
  const keycap = document.createElement('kbd')
  keycap.className = 'ask-kbd'
  keycap.setAttribute('aria-hidden', 'true')
  keycap.textContent = '\u21b5'
  row.append(voxelBg, spark, close, which, line, keycap, library, camera, send)
  // Tapping anywhere on the collapsed trigger pill opens the composer in the same gesture (so iOS opens the keyboard).
  row.addEventListener('click', (e) => { if (!leave && !(e.target as Element).closest?.('#ask-picture, #ask-camera, #ask-which, #ask-close')) self.show() })
  ask.append(starters, given, row, picked, taken)
  card.hidden = said.hidden = starters.hidden = true
  layer.append(cues, said, notices, card, ask)
  document.body.append(layer)

  // The ask bar. While it is open the page is in a text mode: keys are letters, not steps.
  let leave: (() => void) | null = null, wantsToSay = false
  /** The words typed would be said though the bar is set to make (`means`), and whether Tab has had them made all the same. */
  let heardAsSaid = false, makeAnyway = false, hearing = 0
  /** Whether what is typed is said, not made: only where there is someone to say it to, and always where nothing can be made. */
  const isSaying = () => (self.onask ? !!self.onsubmit && wantsToSay : true)
  let picture: { picture: NonNullable<Ask['picture']>; shown: string } | null = null, link = ''
  const ADDRESS = /https?:\/\/[^\s<>"']+/i
  const draw = () => {
    const saying = isSaying()
    const both = !!self.onask && !!self.onsubmit
    // What Enter will do with what is typed now: said if the bar is set to say; else taken by whoever would take
    // it first (the wand casts a spell it calls); else said if these words would be said; else made.
    const taker = saying ? undefined : takers.find((t) => t.take(asking(line.value).asked, true))
    const says = saying || (!taker && heardAsSaid && !makeAnyway)
    which.hidden = !both && !taker
    which.textContent = taker ? taker.label : says ? 'Say' : 'Make'
    which.title = !saying && says ? 'These words will be said to whoever is here: Tab makes them a thing' : 'Make a thing, or say something: Tab changes it'
    ask.dataset.which = says ? 'say' : 'make'
    library.hidden = saying
    camera.hidden = saying || !matchMedia('(pointer: coarse)').matches
    line.placeholder = saying ? self.placeholder : leave ? 'Make anything…' : 'Make'
    ask.hidden = !self.onask && !self.onsubmit
    ask.classList.toggle('open', leave !== null)
    // What was given with the wish, each with a way to take it back.
    given.replaceChildren()
    if (!saying && picture) { const chip = document.createElement('span'), img = document.createElement('img'), x = button('', 'Take the picture away', '\u00d7'); img.src = picture.shown; img.alt = 'The picture given'; x.addEventListener('click', () => { drop(); draw(); void hear(); line.focus() }); chip.append(img, x); given.append(chip) }
    if (!saying && link) { const chip = document.createElement('span'), x = button('', 'Take the link away', '\u00d7'); chip.append(link.replace(/^https?:\/\//, '').slice(0, 40), x); x.addEventListener('click', () => { link = ''; draw(); void hear(); line.focus() }); given.append(chip) }
    given.hidden = !given.childElementCount
    // Somewhere to start from, while there is nothing yet.
    starters.hidden = !(leave && !saying && !line.value && !picture && !link && self.starters.length)
    if (!starters.hidden && !starters.childElementCount) starters.replaceChildren(...self.starters.map((wish) => { const b = button('', `Start from: ${wish}`, wish); b.addEventListener('click', () => { line.value = wish; draw(); line.focus() }); return b }))
  }
  const drop = () => { if (picture) URL.revokeObjectURL(picture.shown); picture = null }
  let startersList: readonly string[] = []
  const takes = { say: null as ((text: string) => void) | null, ask: null as ((ask: Pick<Ask, 'wish' | 'picture' | 'link' | 'fresh'>) => void) | null }
  /** Who hears the words as they are typed, and what it was last told: told again only when they change. */
  let typed: ((text: string, sent: boolean) => void) | null = null, told = ''
  const tell = (text: string, sent = false) => { if (!typed || (text === told && !sent)) return; told = sent ? '' : text; typed(text, sent) }
  const self = {
    placeholder: '',
    get ontyped() { return typed },
    set ontyped(f: ((text: string, sent: boolean) => void) | null) { typed = f },
    // The bar is there as soon as anything takes what is typed: it is drawn again when either is given.
    get onsubmit() { return takes.say },
    set onsubmit(f: ((text: string) => void) | null) { takes.say = f; draw() },
    means: null as ((text: string) => Promise<boolean>) | null,
    get onask() { return takes.ask },
    set onask(f: ((ask: Pick<Ask, 'wish' | 'picture' | 'link' | 'fresh'>) => void) | null) { takes.ask = f; draw() },
    take(take: (ask: Pick<Ask, 'wish' | 'picture' | 'link' | 'fresh'>, dry?: boolean) => boolean, label = 'Make') { takers.push({ take, label }) },
    // (Drawn again as they come: they arrive after the bar may already be open, which showed none, #386.)
    get starters(): readonly string[] { return startersList },
    set starters(list: readonly string[]) { startersList = list; starters.replaceChildren(); draw() },
    get open() { return leave !== null },
    show() {
      if (!self.onask && !self.onsubmit) return
      if (!leave) { leave = input.push({ name: 'typing', solid: true, text: true }); if (line.value || picture || link) void hear() }
      draw()
      if (document.activeElement !== line) line.focus()
    },
    // Put away by Escape, the close key or a press off it, what was typed, the picture and the link stay for the next
    // time it opens (#384): only sending lets them go.
    hide() {
      if (!leave) return
      leave(); leave = null
      heardAsSaid = makeAnyway = false
      hearing++
      tell('')
      draw()
      line.blur()
    },
    async give(what: Blob | string) {
      if (!self.onask) return
      wantsToSay = false
      if (typeof what === 'string') { const found = ADDRESS.exec(what)?.[0]; if (!found) return; link = found }
      else { try { const made = await small(what); drop(); picture = made } catch (e) { notice(e instanceof Error ? e.message : 'that is not a picture') ; return } }
      self.show()
      void hear()
    },
  }
  const takers: { take: (ask: Pick<Ask, 'wish' | 'picture' | 'link' | 'fresh'>, dry?: boolean) => boolean; label: string }[] = []
  /** What is typed, as it is asked for: an address among the words is a link, and the rest is the wish. */
  const asking = (text: string, fresh = false) => {
    const found = link || ADDRESS.exec(text)?.[0] || '', wish = (found ? text.replace(found, ' ') : text).replace(/\s+/g, ' ').trim()
    // Words that would be said, which Tab asked to have made: a thing all the same (page/making.ts reads `thing:`).
    const made = wish && heardAsSaid && makeAnyway ? `thing: ${wish}` : wish
    return { wish, found, asked: { ...(made ? { wish: made } : {}), ...(picture ? { picture: picture.picture } : {}), ...(found ? { link: found } : {}), ...(fresh ? { fresh } : {}) } }
  }
  /** `fresh` (Shift with Enter): make it anew, even if one like it was made before. */
  /** What was typed and given is let go: only once it is sent (or there was nothing to send). */
  const clearDraft = () => { line.value = ''; link = ''; drop() }
  const submit = (fresh = false) => {
    const text = line.value.trim()
    if (isSaying()) { clearDraft(); self.hide(); if (text) self.onsubmit?.(text); return }
    const { wish, found, asked } = asking(text, fresh)
    if (!wish && !picture && !found) { clearDraft(); self.hide(); return }
    if (wish && !picture && !found && !fresh) tell(wish, true)
    clearDraft()
    self.hide()
    if (takers.some((taker) => taker.take(asked))) return
    self.onask?.(asked)
  }
  line.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(e.shiftKey) }
    else if (e.key === 'Escape') self.hide()
    else if (e.key === 'Tab' && self.onask && self.onsubmit) { e.preventDefault(); turn(); draw(); void hear() }
  })
  /** Tab: from making to saying and back; words that would be said though set to make are made instead. */
  const turn = () => { if (!isSaying() && heardAsSaid && !makeAnyway) makeAnyway = true; else { wantsToSay = !isSaying(); makeAnyway = false } }
  /**
   * Asks what Enter would do with what is there now (`means`), the newest answer only: from the words Enter would
   * send (without an address among them), and never said with a picture or a link, which are made. Asked again
   * whenever that can change: a key, Tab, a picture or a link given or taken away.
   */
  const hear = async () => {
    const n = ++hearing, { wish, found } = asking(line.value)
    const said = !!self.means && !isSaying() && !picture && !found && !!wish && (await self.means(wish).catch(() => false))
    if (n !== hearing) return
    if (said !== heardAsSaid) { heardAsSaid = said; draw() }
  }
  line.addEventListener('input', () => { draw(); void hear(); if (!isSaying() && !picture && !link) tell(line.value) })
  line.addEventListener('focus', () => self.show())
  send.addEventListener('click', () => submit())
  // (Its click must not reach the row, which opens a closed bar.)
  close.addEventListener('click', (e) => { e.stopPropagation(); self.hide() })
  // Escape puts the open bar away wherever the focus is (the line hears its own, below: a starter or a picture key focused does not).
  addEventListener('keydown', (e) => { if (leave && e.key === 'Escape' && e.target !== line && choice.hidden) self.hide() })
  // A press anywhere off the open bar puts it away (#75): on a phone the picture is the way back to play. That press is
  // only the putting away: its click is not also a click on the picture or on a key under it.
  // (Never, to begin with: from 0, every click in the page's first 400 ms was taken for one.)
  let dismissedAt = -Infinity
  addEventListener('pointerdown', (e) => { if (!leave || ask.contains(e.target as Node)) return; dismissedAt = performance.now(); self.hide() }, true)
  addEventListener('click', (e) => { if (performance.now() - dismissedAt < 400) { e.preventDefault(); e.stopImmediatePropagation(); dismissedAt = 0 } }, true)
  which.addEventListener('click', () => { turn(); self.show(); void hear() })
  library.addEventListener('click', () => picked.click())
  camera.addEventListener('click', () => taken.click())
  for (const f of [picked, taken]) f.addEventListener('change', () => { const file = f.files?.[0]; f.value = ''; if (file) void self.give(file) })
  // A picture or an address pasted or dropped on the page is given to the bar; another field keeps what is put into it.
  const elsewhere = (target: EventTarget | null) => target !== line && written(target)
  const taking = (data: DataTransfer | null): Blob | string | null => {
    const file = [...(data?.files ?? [])].find((f) => f.type.startsWith('image/'))
    if (file) return file
    const text = data?.getData('text/uri-list') || data?.getData('text/plain') || ''
    return ADDRESS.test(text) ? text : null
  }
  document.addEventListener('paste', (e) => {
    if (elsewhere(e.target)) return
    const what = taking(e.clipboardData)
    // Words pasted into the line are words, unless they are nothing but an address.
    if (what === null || !self.onask || (typeof what === 'string' && e.target === line && what.trim() !== ADDRESS.exec(what)?.[0])) return
    e.preventDefault()
    void self.give(what)
  })
  document.addEventListener('dragover', (e) => { if (self.onask) e.preventDefault() })
  document.addEventListener('drop', (e) => { if (!self.onask || elsewhere(e.target)) return; e.preventDefault(); const what = taking(e.dataTransfer); if (what !== null) void self.give(what) })
  // A phone's keyboard covers the bottom of the page: the bar is kept over it.
  visualViewport?.addEventListener('resize', () => { ask.style.setProperty('--lift', `${Math.max(0, innerHeight - visualViewport!.height - visualViewport!.offsetTop)}px`) })
  input.always('Enter', (e) => {
    if (e.metaKey || e.ctrlKey || (!self.onask && !self.onsubmit)) return
    e.preventDefault()
    self.show()
    return true
  })
  const noticeClearTop = () => {
    const cards = panels.get('shown'), mid = innerWidth / 2, half = Math.min(240, innerWidth * 0.42)
    const under = [...document.querySelectorAll<HTMLElement>('[data-hud-clear]')].filter((e) => !e.hidden && e.offsetParent).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0 && r.top < innerHeight * 0.45 && r.left < mid + half && r.right > mid - half).map((r) => r.bottom + 6)
    // On an upright phone the server button and notices share the column under the map.
    if (matchMedia('(pointer: coarse) and (orientation: portrait)').matches) {
      const tag = document.getElementById('lobby-tag')?.getBoundingClientRect()
      if (tag?.height) under.push(tag.bottom + 8)
    }
    const toast = document.querySelector<HTMLElement>('[data-panel="phone-toast"].show')
    if (toast && toast.offsetWidth > 0 && toast.offsetHeight > 0) {
      const cs = getComputedStyle(toast)
      const parsedTop = parseFloat(cs.top)
      // (Its own px, untransformed so an entrance does not move it, times the HUD zoom for screen px, #1184.)
      const z = hudZoom(toast)
      const tTop = (Number.isFinite(parsedTop) ? parsedTop : toast.offsetTop) * z
      const tLeft = (cs.right === 'auto' ? toast.offsetLeft - toast.offsetWidth / 2 : toast.offsetLeft) * z
      const tRight = tLeft + toast.offsetWidth * z
      if (tTop < innerHeight / 2 && tLeft < mid + half && tRight > mid - half) under.push(tTop + toast.offsetHeight * z + 10)
    }
    if (cards && !cards.hidden && cards.offsetHeight) { const z = hudZoom(cards); under.push((cards.offsetTop + cards.offsetHeight) * z + 6) }
    return under.length ? Math.max(...under) : 0
  }
  // Notices are said to a screen reader too (#384), and their time does not run while the pointer rests on them or the
  // page is hidden: one that went by unseen in a tab left open told nobody.
  notices.setAttribute('role', 'status')
  notices.setAttribute('aria-live', 'polite')
  let noticesHeld = false
  const running = new Set<{ hold(): void; go(): void }>()
  const holdNotices = (on: boolean) => { if (on === noticesHeld) return; noticesHeld = on; for (const r of running) if (on) r.hold(); else r.go() }
  // (Notices take no pointer, so the picture under them still takes a click: where the pointer is, is asked of their box.)
  let over = false
  const heldNow = () => document.hidden || over
  addEventListener('pointermove', (e) => {
    if (!running.size && !over) return
    const r = notices.getBoundingClientRect()
    const now = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    if (now !== over) { over = now; holdNotices(heldNow()) }
  }, { passive: true })
  document.addEventListener('visibilitychange', () => holdNotices(heldNow()))
  /** The notice that gives way to any other (one at a time), and its own paragraph, in the page or not. */
  let yielding: { at: HTMLElement; until: number; put(): void } | null = null
  const live = () => notices.querySelectorAll<HTMLElement>('p:not([data-exiting="1"])')
  const fading = () => notices.querySelector('p[data-exiting="1"]')
  /** Shows it again with no other left: one that fades still lies where it would stand, and is waited for. */
  const giveBack = () => { if (yielding && performance.now() < yielding.until && !live().length && !fading()) yielding.put() }
  const notice = (text: string, ms = 4000, iconUrl?: string, how?: { yields?: boolean; ended?(): void }): Notice => {
    // Bound active notice stack to 2 so a pair (e.g. a new rule's name plus its "could not do yet" note) both stay readable.
    yielding?.at.remove()
    while (!how?.yields && live().length >= 2) live()[0]?.remove()
    const n = document.createElement('p')
    if (iconUrl) {
      const icon = new Image(20, 20)
      icon.className = 'car-brand-mark'
      icon.alt = ''
      icon.src = iconUrl
      n.append(icon)
    }
    const words = document.createTextNode(text)
    n.append(words)
    // Under what a realm's rules show (page/hands.ts puts their cards where notices go): a notice over a card hid both (seen November 14).
    // And under what the page lays across the top of the picture (`data-hud-clear`, as an egg's player is on a phone
    // held wide, or the driving stunts panel while scoring): a notice over them hid both (#134, #304).
    const put = () => {
      notices.style.top = ''
      const noticeZoom = hudZoom(notices)
      const cssTop = (parseFloat(getComputedStyle(notices).top) || 0) * noticeZoom
      const need = noticeClearTop()
      if (need > cssTop) notices.style.top = `${Math.ceil(need / noticeZoom)}px`
      notices.append(n)
    }
    const mine = how?.yields ? { at: n, until: performance.now() + ms, put } : null
    if (mine) { yielding = mine; giveBack() } else put()
    let done = false, left = ms, since = 0, timer: ReturnType<typeof setTimeout> | undefined
    const run = {
      hold() { if (timer === undefined) return; clearTimeout(timer); timer = undefined; left -= performance.now() - since },
      go() { if (done || timer !== undefined) return; since = performance.now(); timer = setTimeout(() => clear(false), Math.max(500, left)) },
    }
    const clear = (instant = true) => {
      if (done) return
      done = true
      clearTimeout(timer)
      running.delete(run)
      popLayoutRemove(n, 150, instant)
      if (mine && yielding === mine) yielding = null
      if (fading()) setTimeout(giveBack, 160); else giveBack()
      if (!live().length && !lookCue.parentNode) notices.style.top = ''
      how?.ended?.()
    }
    if (mine) timer = setTimeout(clear, ms)
    else { running.add(run); if (!noticesHeld) run.go() }
    return Object.assign(() => clear(true), { say: (next: string) => { if (!done && words.data !== next) words.data = next } })
  }
  const lookCue = document.createElement('div')
  lookCue.dataset.lookCue = ''
  lookCue.textContent = 'Click to look around'
  const syncLookCue = (needed: boolean) => {
    if (needed) {
      if (lookCue.parentNode !== notices) {
        notices.style.top = ''
        const noticeZoom = hudZoom(notices)
        const cssTop = (parseFloat(getComputedStyle(notices).top) || 0) * noticeZoom
        const need = noticeClearTop()
        if (need > cssTop) notices.style.top = `${Math.ceil(need / noticeZoom)}px`
        notices.append(lookCue)
      }
    } else if (lookCue.parentNode) {
      lookCue.remove()
      if (!notices.querySelector('p:not([data-exiting="1"])')) notices.style.top = ''
    }
  }
  queueMicrotask(draw)

  const lines: string[] = []
  const choice = el('div', 'choice')
  choice.hidden = true
  ask.prepend(choice)
  let choosing: Promise<unknown> = Promise.resolve()
  const choose = (text: string, options: readonly string[]) => {
    const mine = choosing.then(() => new Promise<number>((done) => {
      const said = document.createElement('p'), row = document.createElement('div')
      said.textContent = text
      said.id = 'choice-said'
      // A question, for a screen reader and for a pad (input.ts: a panel marked `data-pad-menu` is steered by its d-pad,
      // A and B) (#384). Its first answer takes the focus only when a press of the player's just asked it, so a question
      // that comes by itself while one plays does not take a Space meant for a jump.
      const asked = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation?.isActive ?? false
      const back = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
      let focusTimer: ReturnType<typeof setTimeout> | undefined
      const pick = (i: number) => {
        clearTimeout(focusTimer)
        leave(); choice.hidden = true; choice.replaceChildren(); delete choice.dataset.padMenu; delete choice.dataset.padAsk
        if (back?.isConnected && choice.contains(document.activeElement) === false && document.activeElement === document.body) back.focus()
        done(i)
      }
      // Its keys are its own while it is up; everything else still moves the player.
      const leave = input.push({ name: 'choosing', key: (code) => { const i = code === 'Escape' ? -1 : code.startsWith('Digit') ? Number(code.slice(5)) - 1 : -2; if (i < -1 || i >= options.length) return false; pick(i); return true } })
      options.forEach((label, i) => { const b = document.createElement('button'), n = document.createElement('i'); b.type = 'button'; n.textContent = String(i + 1); b.append(n, label); b.addEventListener('click', () => pick(i)); row.append(b) })
      choice.replaceChildren(said, row)
      choice.setAttribute('role', 'alertdialog')
      choice.setAttribute('aria-labelledby', 'choice-said')
      // (Asked by a press, it is the pad's menu at once. Come by itself it waits for the pad's Menu (`data-pad-ask`), so A
      // and B go on jumping and flying down and do not answer it unseen: "let go" was one B away. input.ts `nav`.)
      if (asked) choice.dataset.padMenu = ''
      else choice.dataset.padAsk = ''
      choice.hidden = false
      // A task later: a question opened in the microtask of a keydown (e.g. Enter submitting the Make bar once connect.ts
      // is cached) must not move focus onto option 0 before that key's keypress/keyup finishes, or the key auto-clicks it.
      if (asked) focusTimer = setTimeout(() => {
        if (choice.hidden || !row.isConnected) return
        const active = document.activeElement
        if (choice.contains(active) || active?.closest('dialog[open], [aria-modal="true"]')) return
        row.querySelector('button')?.focus({ focusVisible: true } as FocusOptions)
      })
    }))
    choosing = mine
    return mine
  }
  const shown = new Set<{ text: string; at: () => readonly [number, number, number] | null; el: HTMLElement; w: number; h: number; lastX: number; lastY: number }>()
  // A cue's size is kept in screen px, so a new HUD zoom measures it again and writes its place again (#1184).
  if (typeof addEventListener === 'function') addEventListener(HUD_SCALE_EVENT, () => { for (const c of shown) { c.w = 0; c.h = 0; c.lastX = NaN; c.lastY = NaN } })
  type HudRect = { left: number; top: number; right: number; bottom: number }
  const CHROME_SEL = '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey, .drive), #realm .held, [data-panel="ammo-vitals"], #minimap, #where, #aim, #ask-row, [data-panel="summon"] button, [data-panel="phone-trigger"], [data-panel="radio-trigger"], [data-panel="emote-trigger"], [data-panel="noclip-toggle"], [data-panel="drive-hud"], [data-panel="living"] button, #realm .fold'
  let cachedClear: HudRect[] = []
  let cachedChrome: HudRect[] = []
  let cachedRightCol: HudRect[] = []
  let cachedAimBox: HudRect | null = null
  let cachedChromeAt = -1e9
  let cachedNoticeAt = -1e9
  let cachedVw = 0, cachedVh = 0
  let noticeCheckTimer: ReturnType<typeof setTimeout> | null = null
  let chromeCheckTimer: ReturnType<typeof setTimeout> | null = null
  const refreshChromeCache = (vw: number, vh: number) => {
    cachedVw = vw; cachedVh = vh
    const visibleRect = (el: Element): HudRect | null => {
      const node = el as HTMLElement & { checkVisibility?: (o?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => boolean }
      if (!node || node.hidden || node.closest?.('[hidden]')) return null
      if (typeof node.checkVisibility === 'function') {
        if (!node.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return null
      } else if (typeof getComputedStyle === 'function') {
        const st = getComputedStyle(node)
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return null
      }
      const b = node.getBoundingClientRect?.()
      return b && b.width > 1 && b.height > 1 ? { left: b.left, top: b.top, right: b.right, bottom: b.bottom } : null
    }
    cachedClear = []
    for (const el of document.querySelectorAll('[data-hud-clear]')) { const r = visibleRect(el); if (r) cachedClear.push(r) }
    cachedChrome = []
    cachedRightCol = []
    cachedAimBox = null
    for (const el of document.querySelectorAll(CHROME_SEL)) {
      const r = visibleRect(el)
      if (!r) continue
      cachedChrome.push(r)
      if (r.right > vw * 0.55 && r.bottom > vh * 0.45) cachedRightCol.push(r)
      if (el.id === 'aim') cachedAimBox = r
    }
  }
  const invalidateHudCache = () => { cachedChromeAt = -1e9; cachedNoticeAt = -1e9 }
  if (typeof addEventListener === 'function') addEventListener('resize', invalidateHudCache, { passive: true })
  const panels = new Map<string, HTMLElement>()
  if (input.onLookCue) {
    input.onLookCue(syncLookCue)
    syncLookCue(Boolean(input.lookCueNeeded))
  }
  return {
    status(text) {
      // (Written every frame: into the line's own text node, as a replaced text node is a child list change and one
      // under the page restyled about sixty elements of other panels, #974.)
      const t = status.firstChild
      if (t && t.nodeType === 3 && !t.nextSibling) { if (t.nodeValue !== text) t.nodeValue = text } else status.textContent = text
    },
    tools(names, pick) {
      bar.replaceChildren(...names.map((name, i) => {
        const b = document.createElement('button'), n = document.createElement('i')
        n.textContent = String(i + 1)
        b.append(n, name)
        b.addEventListener('click', () => pick(i))
        return b
      }))
      return { picked: (i) => bar.querySelectorAll('button').forEach((b, k) => b.classList.toggle('on', k === i)) }
    },
    line: self,
    heard(text) {
      lines.push(text)
      if (lines.length > 5) lines.shift()
      said.textContent = lines.join('\n')
      said.hidden = false
      // What was said goes from the picture a quarter of a minute after the last of it (#367): it stayed for good,
      // five lines from minutes ago over the corner of the picture. The next thing said shows the last five again.
      clearTimeout(quiet)
      quiet = setTimeout(() => { said.hidden = true }, 15_000)
    },
    notice,
    choose,
    card(c) {
      card.classList.remove('collapsed')
      card.hidden = !c
      if (!c) return
      const head = document.createElement('div')
      head.className = 'card-head'
      const title = document.createElement('h2')
      title.textContent = c.title
      head.append(title)
      let toggle: HTMLButtonElement | null = null
      if (c.rows.length > 4) {
        toggle = document.createElement('button')
        toggle.type = 'button'
        toggle.className = 'card-toggle'
        toggle.title = 'Collapse or expand controls'
        const syncToggle = (collapsed: boolean) => {
          card.classList.toggle('collapsed', collapsed)
          toggle!.setAttribute('aria-expanded', String(!collapsed))
          toggle!.textContent = collapsed ? 'Controls ▸' : '▾'
        }
        syncToggle(true)
        toggle.addEventListener('click', (e) => {
          e.stopPropagation()
          syncToggle(!card.classList.contains('collapsed'))
          toggle!.blur()
        })
        head.append(toggle)
      }
      // One line under the title (a car's top speed and 0 to 100), when there is one.
      const note = document.createElement('p')
      note.className = 'note'
      note.textContent = c.note ?? ''
      card.replaceChildren(head, ...(c.note ? [note] : []), ...c.rows.map(([key, what]) => { const p = document.createElement('p'), k = document.createElement('kbd'); k.textContent = key; p.append(k, what); return p }))
    },
    cue(text, at, tap) {
      const e = document.createElement('p'), cue = { text, at, el: e, w: 0, h: 0, lastX: NaN, lastY: NaN }
      e.textContent = text
      if (tap) { e.style.pointerEvents = 'auto'; e.classList.add('tap'); e.addEventListener('click', tap) }
      e.hidden = true
      cues.append(e)
      shown.add(cue)
      return { get text() { return cue.text }, set text(t: string) { if (t === cue.text) return; cue.text = t; cue.w = 0; cue.h = 0; e.textContent = t; if (!t) e.hidden = true }, remove() { shown.delete(cue); e.remove() } }
    },
    panel(name) {
      let p = panels.get(name)
      if (!p) { p = document.createElement('div'); p.dataset.panel = name; panels.set(name, p); layer.append(p) }
      return p
    },
    frame(project, avoid) {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : 0
      // Keep any live notice clear of top-center [data-hud-clear] panels (such as stunts) that appear or grow while it is up.
      // Deferred to a post-frame macrotask so DOM layout reads run against Chrome's already-clean layout tree instead of
      // forcing a synchronous mid-rAF style+layout reflow after HUD writes (#2855).
      if (notices.childElementCount > 0) {
        if (nowMs - cachedNoticeAt >= 120 && noticeCheckTimer === null) {
          cachedNoticeAt = nowMs
          noticeCheckTimer = setTimeout(() => {
            noticeCheckTimer = null
            if (notices.childElementCount === 0) return
            const need = noticeClearTop()
            if (need > 0) {
              const curTop = notices.getBoundingClientRect().top
              if (need > curTop + 0.5) notices.style.top = `${Math.ceil(need / hudZoom(notices))}px`
            }
          }, 0)
        }
      } else {
        cachedNoticeAt = -1e9
        if (noticeCheckTimer !== null) { clearTimeout(noticeCheckTimer); noticeCheckTimer = null }
      }
      if (!shown.size) return
      const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280
      const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 720
      // Seed HUD obstacle rects synchronously on first cue frame, then refresh in post-frame macrotasks (~6 Hz)
      // so periodic DOM queries never force synchronous layout recalculation inside rAF (#2855).
      if (cachedChromeAt < 0 || vw !== cachedVw || vh !== cachedVh) {
        cachedChromeAt = nowMs
        refreshChromeCache(vw, vh)
      } else if (nowMs - cachedChromeAt >= 150 && chromeCheckTimer === null) {
        cachedChromeAt = nowMs
        chromeCheckTimer = setTimeout(() => {
          chromeCheckTimer = null
          if (!shown.size) return
          const w = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280
          const h = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 720
          refreshChromeCache(w, h)
        }, 0)
      }
      const clear = cachedClear
      const chrome = cachedChrome
      const aimBox = cachedAimBox
      const rightColChrome = cachedRightCol
      const obstacles: HudRect[] = avoid && avoid.length ? [...avoid, ...chrome] : chrome
      const hits = (l: number, t: number, r: number, b: number, box: HudRect, pad = 0) => l < box.right + pad && r > box.left - pad && t < box.bottom + pad && b > box.top - pad
      // Phase 1: project & toggle visibility first, batching any unmeasured cue reads together to avoid write/read layout thrashing.
      const pending: { cue: { text: string; at: () => readonly [number, number, number] | null; el: HTMLElement; w: number; h: number; lastX: number; lastY: number }; on: readonly [number, number] }[] = []
      let needMeasure = false
      for (const cue of shown) {
        const place = cue.at(), on = cue.text && place ? project(place) : null
        const hide = !on
        if (cue.el.hidden !== hide) cue.el.hidden = hide
        if (!on) continue
        if (cue.w <= 0 || cue.h <= 0) needMeasure = true
        pending.push({ cue, on })
      }
      if (needMeasure) {
        for (let i = 0; i < pending.length; i++) {
          const c = pending[i].cue
          if (c.w <= 0 || c.h <= 0) { const z = hudZoom(c.el); c.w = c.el.offsetWidth * z; c.h = c.el.offsetHeight * z }
        }
      }
      // Phase 2: resolve collisions & apply transform only when moved >= 0.1 px.
      for (let i = 0; i < pending.length; i++) {
        const { cue, on } = pending[i]
        const w = cue.w, h = cue.h, half = w / 2 + 8
        let x = Math.max(half, Math.min(vw - half, on[0]))
        let y = on[1]
        for (const r of clear) if (hits(x - w / 2, y - 1.4 * h, x + w / 2, y - 0.4 * h, r)) y = r.bottom + 8 + 1.4 * h
        if (obstacles.length && w > 0 && h > 0) {
          const padFor = (b: HudRect) => (aimBox && b.left === aimBox.left && b.top === aimBox.top ? 18 : 6)
          const overlapsObstacle = (cx: number, cy: number) =>
            obstacles.some((b) => hits(cx - w / 2, cy - 1.4 * h, cx + w / 2, cy - 0.4 * h, b, padFor(b)))
            || clear.some((r) => hits(cx - w / 2, cy - 1.4 * h, cx + w / 2, cy - 0.4 * h, r, 4))
          const hitting = obstacles.filter((b) => hits(x - w / 2, y - 1.4 * h, x + w / 2, y - 0.4 * h, b, padFor(b)))
          if (hitting.length) {
            const topHit = Math.min(...hitting.map((b) => b.top))
            const botHit = Math.max(...hitting.map((b) => b.bottom))
            const leftHit = Math.min(...hitting.map((b) => b.left))
            const rightHit = Math.max(...hitting.map((b) => b.right))
            const shiftGap = aimBox && hitting.some((b) => b.left === aimBox.left && b.top === aimBox.top) ? 20 : 12
            const leftEdgeChrome = rightColChrome.length ? Math.min(leftHit, ...rightColChrome.map((b) => b.left)) : leftHit
            const candidates: [number, number][] = [
              [leftEdgeChrome - shiftGap - w / 2, y],
              [leftHit - shiftGap - w / 2, y],
              [x, topHit - shiftGap + 0.4 * h],
              [rightHit + shiftGap + w / 2, y],
              [leftEdgeChrome - shiftGap - w / 2, topHit - shiftGap + 0.4 * h],
              [x, botHit + shiftGap + 1.4 * h],
            ]
            let placed = false
            for (const [cx, cy] of candidates) {
              if (cx - w / 2 < 8 || cx + w / 2 > vw - 8 || cy - 1.4 * h < 8 || cy - 0.4 * h > vh - 8) continue
              if (!overlapsObstacle(cx, cy)) { x = cx; y = cy; placed = true; break }
            }
            if (!placed) { if (!cue.el.hidden) cue.el.hidden = true; continue }
          }
        }
        const rx = Math.round(x * 10) / 10, ry = Math.round(y * 10) / 10
        if (rx !== cue.lastX || ry !== cue.lastY) {
          cue.lastX = rx; cue.lastY = ry
          const z = hudZoom(cue.el)
          cue.el.style.transform = `translate(${(rx / z).toFixed(1)}px, ${(ry / z).toFixed(1)}px) translate(-50%, -140%)`
        }
      }
    },
  }
}
