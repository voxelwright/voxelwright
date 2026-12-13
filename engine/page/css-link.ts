// Shared idempotent `<link rel="stylesheet">` helper for extracted page CSS (#1500).
// Works identically in unbundled dev (`serve.mjs`) and bundled builds (`sf/bundle.mjs` rewrites `new URL('*.css', import.meta.url)`).

/**
 * Ensures a `<link rel="stylesheet">` for `href` is attached to `doc.head` once per `id`.
 */
export function ensureStylesheet(href: string, id: string, doc: Document = document): HTMLLinkElement {
  const existing = doc.querySelector<HTMLLinkElement>(`link[data-vw-css="${id}"]`)
  if (existing) return existing
  const link = doc.createElement('link')
  link.rel = 'stylesheet'
  link.href = href
  link.dataset.vwCss = id
  doc.head.appendChild(link)
  return link
}
