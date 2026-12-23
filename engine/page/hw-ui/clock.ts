// The kit's figures as one picture, for a readout the WebGPU pass draws. The same path is visible, unlit, behind each
// active segment.
import { CLOCK_PLACES, COLON, DIGITS, SEGMENTS } from '../../kit/src/core/seven-segment.js'

export function clockFace(time: string, color = '#ff9a46'): string {
  const clock = time.includes(':')
  const width = clock ? 71 : time.length * 16 + 1
  const digits = [...time].map((char, i) => {
    if (char === ':') return '<path stroke-width="2.5" d="' + COLON + '"/>'
    const paths = SEGMENTS.filter((_, bit) => DIGITS[Number(char)] & (1 << bit))
    return `<g transform="translate(${clock ? CLOCK_PLACES[i] : i * 16 + 1} 0)"><path opacity="${clock ? 0.10 : 0.15}" d="${SEGMENTS.join('')}"/><path d="${paths.join('')}"/></g>`
  })
  const face = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 ${width} 26" fill="none" stroke="${color}" stroke-width="${clock ? 2.25 : 2.4}" stroke-linecap="round">${digits.join('')}</svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(face)}")`
}
