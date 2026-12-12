// Seven etched segments, clockwise from the top, then the centre bridge.
// The same path is visible, unlit, behind each active segment.
const segments = ['M2 1h9', 'M12 3v7', 'M12 14v7', 'M2 23h9', 'M1 14v7', 'M1 3v7', 'M2 12h9']
const clockMasks = [63, 6, 91, 79, 102, 109, 125, 7, 127, 111]

export function clockFace(time: string, color = '#ff9a46'): string {
  const clock = time.includes(':')
  const width = clock ? 71 : time.length * 16 + 1
  const digits = [...time].map((char, i) => {
    if (char === ':') return '<path stroke-width="2.5" d="M34 6.5v1M34 16.5v1"/>'
    const paths = segments.filter((_, bit) => clockMasks[Number(char)] & (1 << bit))
    return `<g transform="translate(${clock ? [1, 17, 0, 39, 55][i] : i * 16 + 1} 0)"><path opacity="${clock ? 0.10 : 0.15}" d="${segments.join('')}"/><path d="${paths.join('')}"/></g>`
  })
  const face = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 ${width} 26" fill="none" stroke="${color}" stroke-width="${clock ? 2.25 : 2.4}" stroke-linecap="round">${digits.join('')}</svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(face)}")`
}
