// The contrast of every printed word against what is drawn under it: a gradient, a lamp or a shader counts as the
// eye gets it. contrast.mjs reads colour pairs from the stylesheet; this one reads the page.
//   const { words, faint } = await drawnContrast(page)     page: a Playwright page, already showing what to measure
const HIDE = '* { -webkit-text-fill-color: transparent !important; text-decoration-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }'
  // a page that moves between the picture and the measurement would be measured against the wrong pixels
  + ' *, *::before, *::after { transition: none !important; animation-play-state: paused !important; }'

/** Runs in the page. `shot` is a data URL of the whole viewport with its words hidden. */
async function measure({ shot, within }) {
  const img = new Image(); img.src = shot; await img.decode()
  const surface = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h }).getContext('2d', { willReadFrequently: true })
  const under = surface(img.width, img.height), dot = surface(1, 1), scale = img.width / innerWidth
  under.drawImage(img, 0, 0)
  const lin = (v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  // said to a screen reader only: clipped to a point
  const aloud = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const { clipPath, overflow } = getComputedStyle(e)
      if (clipPath.startsWith('inset(50%') || (overflow === 'hidden' && e.offsetWidth <= 1)) return true
    }
    return false
  }
  const words = []
  for (const root of document.querySelectorAll(within)) {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node; (node = walk.nextNode());) {
      const el = node.parentElement, text = node.data.trim()
      // WCAG leaves out what cannot be used; what cannot be seen is not read
      if (!text || el.closest('script, style, noscript, svg, :disabled, [aria-disabled="true"], label:has(:disabled)')) continue
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      if (aloud(el)) continue
      const style = getComputedStyle(el), size = parseFloat(style.fontSize)
      let alpha = 1
      for (let e = el; e; e = e.parentElement) alpha *= +getComputedStyle(e).opacity
      dot.clearRect(0, 0, 1, 1); dot.fillStyle = style.color; dot.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = dot.getImageData(0, 0, 1, 1).data, ink = alpha * a / 255
      const range = document.createRange(); range.selectNodeContents(node)
      const ratios = []
      // the part of a line its wells let through
      const wells = []
      for (let e = el; e && e !== document.body; e = e.parentElement) if (getComputedStyle(e).overflowX !== 'visible') wells.push(e.getBoundingClientRect())
      for (const line of range.getClientRects()) {
        const left = Math.max(line.left, ...wells.map((c) => c.left)), right = Math.min(line.right, ...wells.map((c) => c.right))
        const top = Math.max(line.top, ...wells.map((c) => c.top)), bottom = Math.min(line.bottom, ...wells.map((c) => c.bottom))
        const box = { x: left, y: top, width: right - left, height: bottom - top }
        const x = Math.round(box.x * scale), y = Math.round(box.y * scale), w = Math.round(box.width * scale), h = Math.round(box.height * scale)
        if (w < 2 || h < 2 || x < 0 || y < 0 || x + w > img.width || y + h > img.height) continue
        // a word scrolled out of its well, or under something else, is not on show
        const over = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        if (!over || !(over.contains(el) || el.contains(over))) continue
        const { data } = under.getImageData(x, y, w, h)
        for (let i = 0; i < data.length; i += 4) {
          const back = lum(data[i], data[i + 1], data[i + 2]), front = lum(...[r, g, b].map((v, k) => v * ink + data[i + k] * (1 - ink)))
          ratios.push((Math.max(back, front) + 0.05) / (Math.min(back, front) + 0.05))
        }
      }
      if (!ratios.length) continue
      ratios.sort((p, q) => p - q)
      words.push({
        text: text.replace(/\s+/g, ' ').slice(0, 60), where: el.closest('[class]')?.className || el.localName, el: el.localName,
        // the tenth percentile: a highlight a few pixels wide does not decide it
        ratio: ratios[Math.floor(ratios.length / 10)],
        need: size >= 24 || (size >= 18.66 && +style.fontWeight >= 700) ? 3 : 4.5,
        // which half of a board, which part: the caller's own marks
        mark: el.closest('[data-contrast]')?.dataset.contrast ?? '',
      })
    }
  }
  return words
}

/** Measures what the page shows, from top to bottom. Leaves the page as it was, but for its window's height. */
export async function drawnContrast(page, { within = 'body' } = {}) {
  const { width } = page.viewportSize(), height = await page.evaluate(() => document.documentElement.scrollHeight)
  await page.setViewportSize({ width, height })
  await page.evaluate(() => scrollTo(0, 0))
  const hide = await page.addStyleTag({ content: HIDE })
  const shot = 'data:image/png;base64,' + (await page.screenshot()).toString('base64')
  const words = await page.evaluate(measure, { shot, within })
  await hide.evaluate((e) => e.remove())
  return { words, faint: words.filter((w) => w.ratio < w.need) }
}
