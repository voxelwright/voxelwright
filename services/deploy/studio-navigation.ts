// One document for the three Studio hardware pages. Each mount owns its listeners and GPU resources.
/** The window a Studio page runs in. An older Safari has only the prefixed audio context. */
export type StudioWindow = Window & typeof globalThis & { webkitAudioContext?: typeof AudioContext }
/** Goes to another page of the Studio, in place where it can. `push` is false when the history already holds it. */
export type Navigate = (href: string | URL, push?: boolean) => void | Promise<void>
/** What a page is given beside its document and window. `signal` aborts when the page is left. */
export interface MountOptions { signal: AbortSignal; navigate: Navigate }
/** A page's entry module. It leaves by the signal, so nothing uses what `mount` gives. */
export interface StudioPage { mount(doc: Document, win: StudioWindow, options: MountOptions): unknown }

const studioPages = new Set(['/studio', '/studio/finish', '/studio/ui-kit'])
export function studioPath(path: string): string | null {
  const name = path.replace(/\/$/, '')
  if (!studioPages.has(name)) return null
  return name === '/studio/ui-kit' ? name : name + '/'
}

export function mountStudioNavigation(doc: Document, win: StudioWindow, load: (url: string) => Promise<StudioPage> = (url) => import(url)): void {
  const marker = 'meta[data-studio-entry]'
  let active = new AbortController()
  let pending: AbortController | null = null
  let revision = 0
  let page = studioPath(win.location.pathname)
  // A link's href property resolves against the document's current URL, so a relative `./kit/...css` would read as a
  // different file once pushState() moves the URL. Resolve each stylesheet once, against the page that loaded it.
  const styleUrls = new WeakMap<HTMLLinkElement, string>()
  for (const link of doc.querySelectorAll<HTMLLinkElement>('link[data-studio-style]')) styleUrls.set(link, link.href)
  const styleUrl = (link: HTMLLinkElement) => styleUrls.get(link) ?? link.href
  const navigate = async (href: string | URL, push = true) => {
    const url = new URL(href, win.location.href)
    const path = studioPath(url.pathname)
    if (url.origin !== win.location.origin || !path || url.hash) {
      win.location.assign(url.href)
      return
    }
    url.pathname = path
    pending?.abort()
    pending = null
    const ticket = ++revision
    if (page === path && url.search === win.location.search) return
    const request = new AbortController()
    pending = request
    const added: HTMLLinkElement[] = []
    try {
      const response = await win.fetch(url, { signal: request.signal })
      if (!response.ok) throw new Error('Studio page unavailable')
      const next = new win.DOMParser().parseFromString(await response.text(), 'text/html')
      const entry = next.querySelector(marker)?.getAttribute('content')
      if (!next.body.dataset.studioPage || !entry?.startsWith('/studio/')) throw new Error('Studio entry missing')
      const styles = [...doc.querySelectorAll<HTMLLinkElement>('link[data-studio-style]')]
      const incoming = new Set([...next.querySelectorAll('link[data-studio-style]')]
        // The Studio's own pages write an href on every sheet they mark.
        .map(link => new URL(link.getAttribute('href')!, url).href))
      if (request.signal.aborted) return
      const ready = [...incoming].filter(href => !styles.some(link => styleUrl(link) === href)).map(href => new Promise((resolve, reject) => {
        const link = doc.createElement('link')
        link.rel = 'stylesheet'
        link.href = href
        link.media = 'not all'
        link.dataset.studioStyle = ''
        styleUrls.set(link, href)
        link.onload = resolve
        link.onerror = reject
        request.signal.addEventListener('abort', reject, { once: true })
        added.push(link)
        doc.head.append(link)
      }))
      const [module] = await Promise.all([load(entry), ...ready])
      if (request.signal.aborted) return
      const body = doc.importNode(next.body, true)
      active.abort()
      active = new AbortController()
      if (push) win.history.pushState(null, '', url)
      page = path
      doc.documentElement.toggleAttribute('data-vx-plain', next.documentElement.hasAttribute('data-vx-plain'))
      doc.documentElement.toggleAttribute('data-theme', next.documentElement.hasAttribute('data-theme'))
      if (next.documentElement.hasAttribute('data-theme')) doc.documentElement.dataset.theme = next.documentElement.dataset.theme
      doc.title = next.title
      for (const link of styles) if (!incoming.has(styleUrl(link))) link.remove()
      for (const link of added) link.media = 'all'
      doc.body.replaceWith(body)
      module.mount(doc, win, { signal: active.signal, navigate })
      win.scrollTo(0, 0)
      const heading = body.querySelector('h1')
      heading?.setAttribute('tabindex', '-1')
      heading?.focus({ preventScroll: true })
    } catch {
      for (const link of added) link.remove()
      if (ticket === revision) {
        if (push) win.location.assign(url.href)
        else win.location.reload()
      }
    } finally {
      if (ticket === revision) pending = null
    }
  }
  doc.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    // A click's target is an element or the document, which has no `closest`.
    const link = (event.target as Element).closest?.<HTMLAnchorElement>('a[href]')
    if (!link || link.target || link.hasAttribute('download')) return
    const url = new URL(link.href)
    if (url.origin !== win.location.origin || url.hash || !studioPath(url.pathname)) return
    event.preventDefault()
    void navigate(url)
  })
  win.addEventListener('popstate', () => { void navigate(win.location.href, false) })

  const signal = active.signal
  const entry = doc.querySelector(marker)?.getAttribute('content')
  if (entry) load(entry).then(module => {
    if (!signal.aborted) module.mount(doc, win, { signal, navigate })
  }).catch(error => { if (!signal.aborted) showMountFailure(doc, win, error) })
}

// The page's controls could not start: say so and offer a reload, rather than leave dead controls on screen.
function showMountFailure(doc: Document, win: Window, error: unknown) {
  console.error('Studio controls failed to start', error)
  const note = doc.createElement('p')
  note.setAttribute('role', 'alert')
  note.className = 'studio-mount-failed'
  note.textContent = 'The controls on this page did not start. '
  const retry = doc.createElement('button')
  retry.type = 'button'
  retry.textContent = 'Reload'
  retry.addEventListener('click', () => win.location.reload())
  note.append(retry)
  doc.body.prepend(note)
}
