// Which way the realm's page loads (#710, page/loading.html): the podium, the postcards or the fog, chosen in the
// realm's settings and kept in the game's save (save.ts, its `loader` record). The loader reads the save's record
// before any of the page's code has come, so the choice shows the next time the page opens (`?loader=` in the
// address outranks it for one visit).
import { save, type Save } from '../save.ts'

/** The three, in the settings' order, the first the one shown unless chosen otherwise. */
export const LOADERS = [
  { id: 'podium', label: 'Podium', title: 'The Richter K3 in black on the Car Podium, under its neon' },
  { id: 'postcards', label: 'Postcards', title: 'The city at its best angles, panned and dissolved' },
  { id: 'fog', label: 'Fog', title: 'The first view, under the city’s own fog' },
] as const

export type LoaderId = (typeof LOADERS)[number]['id']

const isLoader = (id: unknown): id is LoaderId => LOADERS.some((l) => l.id === id)

/** The one chosen in this browser, or the podium. */
export const loadSavedLoader = (from: Save = save): LoaderId => {
  const saved = from.get('loader')?.id
  return isLoader(saved) ? saved : LOADERS[0].id
}

/** Kept for the next time the page opens (written at once, so a reload straight after shows it); whether it was kept. */
export const saveLoader = (id: LoaderId, to: Save = save): boolean => {
  to.set('loader', { id })
  return to.flush() && to.state === 'kept'
}

/** The settings' choice: a small radiogroup, beside the look theme's. */
export const loaderChoice = (): HTMLDetailsElement => {
  const box = document.createElement('details')
  box.className = 'realm-looks realm-loader'
  const summary = document.createElement('summary')
  summary.textContent = 'Loading screen'
  const group = document.createElement('div')
  group.className = 'themes'
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', 'Loading screen')
  const note = document.createElement('p')
  note.className = 'loader-note'
  note.textContent = 'Shown the next time the city opens.'
  const chosen = loadSavedLoader()
  for (const option of LOADERS) {
    const label = document.createElement('label')
    label.textContent = option.label
    label.title = option.title
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'realm-loader'
    radio.value = option.id
    radio.checked = option.id === chosen
    radio.addEventListener('change', () => {
      if (!radio.checked) return
      note.textContent = saveLoader(option.id) ? 'Shown the next time the city opens.' : 'This browser would not keep it: add ?loader=' + option.id + ' to the address.'
    })
    label.prepend(radio)
    group.append(label)
  }
  box.append(summary, group, note)
  return box
}
