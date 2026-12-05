// Which way the realm's page loads (#710, page/loading.html): the podium, the postcards or the fog, chosen in the
// realm's settings and kept in this browser. The loader reads the same key before any of the page's code has come,
// so the choice shows the next time the page opens (`?loader=` in the address outranks it for one visit).

/** The key the loader reads (page/loading.html says it again: it has none of the page's code). */
export const LOADER_KEY = 'voxelwright.loader'

/** The three, in the settings' order, the first the one shown unless chosen otherwise. */
export const LOADERS = [
  { id: 'podium', label: 'Podium', title: 'The Richter K3 on a turntable under neon' },
  { id: 'postcards', label: 'Postcards', title: 'The city at its best angles, panned and dissolved' },
  { id: 'fog', label: 'Fog', title: 'The first view, under the city’s own fog' },
] as const

export type LoaderId = (typeof LOADERS)[number]['id']

const isLoader = (id: unknown): id is LoaderId => LOADERS.some((l) => l.id === id)

/** The one chosen in this browser, or the podium. (Storage refused, as in a private window: the podium.) */
export const loadSavedLoader = (): LoaderId => {
  try {
    const saved = localStorage.getItem(LOADER_KEY)
    if (isLoader(saved)) return saved
  } catch { /* storage refused */ }
  return LOADERS[0].id
}

/** Kept for the next time the page opens; whether it was kept. */
export const saveLoader = (id: LoaderId): boolean => {
  try {
    localStorage.setItem(LOADER_KEY, id)
    return true
  } catch {
    return false
  }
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
