// The Quick Race Selector: one modal, opened and closed with F6, where the player picks a course, the hour, the weather,
// a special ability and how much traffic and police there are, and starts. It is the kit's own parts: a `.vx-dialog`
// with a `.vx-toggle-group` of real radio inputs for each choice (so the browser gives the keys: Tab to a group, the
// arrows to move in it) and `.vx-button` keys. It builds a `RaceConfig` and hands it to `onStart`; what a config does to
// the world (the sky's hour, the rain, the traffic and police) is the race's, not this file's.
//
// The courses are sf-courses.json's own (courses.ts reads it), named and described as that file has them, so a course
// id the menu hands on is the id `courseById` finds. The abilities and their names are abilities.ts's.
import { ABILITY_KINDS, ABILITY_NAMES, type AbilityKind } from './abilities.ts'
import type { CoursesDoc } from './courses.ts'
import { ensureRaceStyle, keyHint } from './race-hud.ts'

/** A course as the menu offers it. */
export interface MenuCourse { readonly id: string; readonly name: string; readonly note: string; readonly laps: number }
/** The menu's courses: the courses file's, in its order. */
export function menuCourses(doc: Pick<CoursesDoc, 'courses'>): MenuCourse[] {
  return doc.courses.map((c) => ({ id: c.id, name: c.name, note: c.blurb, laps: c.laps }))
}
export const TIMES_OF_DAY = [
  { id: 'sunset', name: 'Sunset', hour: 18.25, fog: 0.1 },
  { id: 'neon-10pm', name: '10 PM Neon', hour: 22, fog: 0.1 },
  { id: 'foggy-dawn', name: 'Foggy Dawn', hour: 6, fog: 0.75 },
] as const
export const WEATHERS = [
  { id: 'dry', name: 'Dry', rain: 0, wet: false },
  { id: 'wet', name: 'Wet Rain', rain: 0.8, wet: true },
] as const
export const ABILITIES = ABILITY_KINDS
export const ABILITY_NOTES: Record<AbilityKind, string> = {
  zone: 'Slows the world around you for a few seconds.',
  roar: 'A shockwave that shoves rivals and traffic aside.',
  agro: 'Rivals and police go for you, and you hit harder.',
}
export const INTENSITIES = [
  { id: 'off', name: 'Off', density: 0 },
  { id: 'low', name: 'Low', density: 0.33 },
  { id: 'medium', name: 'Medium', density: 0.66 },
  { id: 'high', name: 'High', density: 1 },
] as const

export type CourseId = string
export type TimeId = (typeof TIMES_OF_DAY)[number]['id']
export type WeatherId = (typeof WEATHERS)[number]['id']
export type IntensityId = (typeof INTENSITIES)[number]['id']

/** What the player has picked: ids only. */
export interface RaceSelection {
  course: CourseId
  time: TimeId
  weather: WeatherId
  ability: AbilityKind
  traffic: IntensityId
  police: IntensityId
}

/** What a race is started with: the picks, resolved to the numbers a race reads. */
export interface RaceConfig {
  course: { id: CourseId; name: string; laps: number }
  timeOfDay: { id: TimeId; name: string; hour: number; fog: number }
  weather: { id: WeatherId; name: string; rain: number; wet: boolean }
  ability: AbilityKind
  traffic: { level: IntensityId; density: number }
  police: { level: IntensityId; density: number }
}

/** The defaults; the course is the list's first (`normalizeSelection`). */
export const DEFAULT_SELECTION: Omit<RaceSelection, 'course'> = { time: 'neon-10pm', weather: 'dry', ability: 'zone', traffic: 'medium', police: 'medium' }

const fields = (courses: readonly MenuCourse[]): { [K in keyof RaceSelection]: readonly string[] } => ({
  course: courses.map((c) => c.id), time: TIMES_OF_DAY.map((t) => t.id), weather: WEATHERS.map((w) => w.id), ability: ABILITIES,
  traffic: INTENSITIES.map((i) => i.id), police: INTENSITIES.map((i) => i.id),
})

/**
 * A selection from anything: a field that is not one of its choices falls back to its default (the course to the
 * list's first), so a stale or hand-made value cannot start a race that cannot run. With no courses there is no race to
 * start, and `course` is ''.
 */
export function normalizeSelection(input: unknown, courses: readonly MenuCourse[]): RaceSelection {
  const from = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out: Record<string, string> = { course: courses[0]?.id ?? '', ...DEFAULT_SELECTION }
  const f = fields(courses)
  for (const key of Object.keys(f) as (keyof RaceSelection)[]) {
    const v = from[key]
    if (typeof v === 'string' && f[key].includes(v)) out[key] = v
  }
  return out as unknown as RaceSelection
}

/** The config the picks resolve to, or null when there is no course to race (an empty list). */
export function buildRaceConfig(input: unknown, courses: readonly MenuCourse[]): RaceConfig | null {
  const s = normalizeSelection(input, courses)
  const course = courses.find((c) => c.id === s.course)
  if (!course) return null
  const time = TIMES_OF_DAY.find((t) => t.id === s.time)!, weather = WEATHERS.find((w) => w.id === s.weather)!
  const traffic = INTENSITIES.find((i) => i.id === s.traffic)!, police = INTENSITIES.find((i) => i.id === s.police)!
  return {
    course: { id: course.id, name: course.name, laps: course.laps },
    timeOfDay: { id: time.id, name: time.name, hour: time.hour, fog: time.fog },
    weather: { id: weather.id, name: weather.name, rain: weather.rain, wet: weather.wet },
    ability: s.ability,
    traffic: { level: traffic.id, density: traffic.density },
    police: { level: police.id, density: police.density },
  }
}

type Kit = { adopt(root?: Element): void }
/** The part of a keyboard event the menu reads, so a caller or a test can pass a plain object. */
export interface MenuKey { code: string; repeat?: boolean; target?: EventTarget | null; preventDefault?(): void }

export interface RaceMenuOptions {
  /** Where the dialog goes (the page's body, or `hud.panel('race-menu')`). */
  mount: HTMLElement
  /** The courses to offer (`menuCourses` of the courses file). */
  courses: readonly MenuCourse[]
  onStart(config: RaceConfig): void
  /** The menu opened or closed: the page lets go of the pointer and holds the car's keys while it is up. */
  onOpenChange?(open: boolean): void
  initial?: Partial<RaceSelection>
  kit?: Kit
  document?: Document
}

export interface RaceMenu {
  readonly root: HTMLElement
  readonly isOpen: boolean
  /** The current picks, as ids. */
  readonly selection: RaceSelection
  /** The current picks, resolved (null with no course to race). */
  config(): RaceConfig | null
  /** Changes picks from code (the page's own shortcuts, a saved choice) and shows them. */
  select(picks: Partial<RaceSelection>): void
  open(): void
  close(): void
  toggle(): void
  /** Starts the race with the picks and closes. */
  start(): void
  /** A key pressed on the page: F6 toggles; while open, Escape closes and Enter starts. True if it was taken. */
  handleKey(e: MenuKey): boolean
  /** Listens for keys on `target` (the window) for `handleKey`. Returns the way to stop. */
  attach(target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>): () => void
  destroy(): void
}

export const MENU_KEY = 'F6'

export function raceMenu(options: RaceMenuOptions): RaceMenu {
  const doc = options.document ?? document
  ensureRaceStyle(doc)
  const el = (tag: string, cls = '', text?: string, parent?: Element) => {
    const e = doc.createElement(tag)
    if (cls) e.className = cls
    if (text !== undefined) e.textContent = text
    parent?.append(e)
    return e as HTMLElement
  }
  const courses = options.courses
  let selection = normalizeSelection(options.initial, courses)
  let opened = false

  const dialog = el('dialog', 'vx-dialog race-menu') as HTMLDialogElement
  dialog.setAttribute('aria-label', 'Quick Race')
  el('header', '', 'Quick Race', dialog)
  const body = el('div', 'vx-dialog-body', '', dialog)

  const inputs = new Map<string, HTMLInputElement[]>()
  const notes = new Map<string, HTMLElement>()
  function group<K extends keyof RaceSelection>(key: K, label: string, choices: readonly { id: string; name: string }[], note?: (id: string) => string) {
    const row = el('fieldset', 'row', '', body)
    el('legend', '', label, row)
    const radios = el('div', 'vx-toggle-group', '', row)
    radios.setAttribute('role', 'radiogroup')
    radios.setAttribute('aria-label', label)
    const list: HTMLInputElement[] = []
    for (const c of choices) {
      const l = el('label', '', '', radios)
      const input = doc.createElement('input')
      input.type = 'radio'; input.name = `race-${key}`; input.value = c.id
      input.addEventListener('change', () => { if (input.checked) pick({ [key]: c.id } as Partial<RaceSelection>) })
      l.append(input, doc.createTextNode(c.name))
      list.push(input)
    }
    inputs.set(key, list)
    if (note) notes.set(key, el('p', 'note', '', row))
  }
  const noteOf: Partial<Record<keyof RaceSelection, (id: string) => string>> = {
    course: (id) => courses.find((c) => c.id === id)?.note ?? '',
    ability: (id) => ABILITY_NOTES[id as AbilityKind] ?? '',
  }
  group('course', 'Course', courses, noteOf.course)
  group('time', 'Time of day', TIMES_OF_DAY)
  group('weather', 'Weather', WEATHERS)
  group('ability', 'Special ability', ABILITIES.map((id) => ({ id, name: ABILITY_NAMES[id] })), noteOf.ability)
  group('traffic', 'Traffic', INTENSITIES)
  group('police', 'Police', INTENSITIES)

  keyHint(doc, body, [['F6', 'Open or close'], ['Enter', 'Start'], ['Esc', 'Cancel']])
  const footer = el('footer', '', '', dialog)
  const cancel = el('button', 'vx-button', 'Cancel', footer)
  const go = el('button', 'vx-button', 'Start Race', footer)
  for (const b of [cancel, go]) b.setAttribute('type', 'button')
  go.setAttribute('data-vx-kind', 'main')
  go.setAttribute('aria-keyshortcuts', 'Enter')
  cancel.setAttribute('aria-keyshortcuts', 'Escape')

  function show() {
    for (const [key, list] of inputs) for (const input of list) input.checked = input.value === selection[key as keyof RaceSelection]
    for (const [key, node] of notes) node.textContent = noteOf[key as keyof RaceSelection]?.(selection[key as keyof RaceSelection]) ?? ''
  }
  /** Takes the picks that are choices and leaves the rest as they were. */
  function pick(picks: Partial<RaceSelection>) {
    const next: Record<string, unknown> = { ...selection }
    const f = fields(courses)
    for (const key of Object.keys(f) as (keyof RaceSelection)[]) {
      const v = picks[key]
      if (typeof v === 'string' && f[key].includes(v)) next[key] = v
    }
    selection = normalizeSelection(next, courses)
    show()
  }
  function setOpen(on: boolean) {
    if (on === opened) return
    opened = on
    if (on) {
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '')
    } else if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open')
    options.onOpenChange?.(on)
  }
  const start = () => {
    if (!opened) return
    const config = buildRaceConfig(selection, courses)
    if (!config) return
    setOpen(false)
    options.onStart(config)
  }
  // Escape closes a native dialog by itself and fires `close` afterwards: keep our state in step with it.
  dialog.addEventListener('close', () => { if (opened) { opened = false; options.onOpenChange?.(false) } })
  cancel.addEventListener('click', () => setOpen(false))
  go.addEventListener('click', start)
  // Keys pressed in the open menu are its own: the page gives no key of its own to a focused dialog (input.ts
  // `inDialog`, #383), so Enter, Escape and F6 are taken here, and a key taken goes no further (an F6 that closed the
  // menu would otherwise reach the page's F6 and open it again).
  dialog.addEventListener('keydown', (ev) => { if (menu.handleKey(ev as KeyboardEvent)) ev.stopPropagation() })

  options.mount.append(dialog)
  show()
  options.kit?.adopt(dialog)

  const menu: RaceMenu = {
    root: dialog,
    get isOpen() { return opened },
    get selection() { return { ...selection } },
    config: () => buildRaceConfig(selection, courses),
    select: pick,
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!opened),
    start,
    handleKey(e) {
      if (e.code === MENU_KEY) { if (!e.repeat) menu.toggle(); e.preventDefault?.(); return true }
      if (!opened) return false
      if (e.code === 'Escape') { setOpen(false); e.preventDefault?.(); return true }
      // Enter on a key presses that key; anywhere else in the menu it starts the race.
      if ((e.code === 'Enter' || e.code === 'NumpadEnter') && (e.target as { tagName?: string } | null)?.tagName !== 'BUTTON') { start(); e.preventDefault?.(); return true }
      return false
    },
    attach(target) {
      const on = (ev: Event) => { menu.handleKey(ev as KeyboardEvent) }
      target.addEventListener('keydown', on)
      return () => target.removeEventListener('keydown', on)
    },
    destroy() { setOpen(false); dialog.remove() },
  }
  return menu
}
