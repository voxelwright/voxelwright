// The world's one palette (kinds.rs): every cell's colour byte as the march draws it, linear RGB. Its own file so that
// what only needs the colours (a garage's paint, the map) does not load the marcher (#711).

/** The colours every thing in the world shares: 0 is the material's own, 1 to 15 white to black, then 24 hues in ten tones (kinds.rs). */
export function palette(): Float32Array<ArrayBuffer> {
  const out = new Float32Array(256 * 4)
  const set = (i: number, r: number, g: number, b: number) => { out[i * 4] = r ** 2.2; out[i * 4 + 1] = g ** 2.2; out[i * 4 + 2] = b ** 2.2; out[i * 4 + 3] = 1 }
  // Nothing painted is brighter than white paint is: a wall as bright as paper comes out of the sun as white, whatever is on it.
  for (let i = 1; i < 16; i++) { const v = 0.86 - ((i - 1) / 14) * 0.8; set(i, v, v, v * 0.99) }
  // Saturation and value of the ten tones.
  const TONES: [number, number][] = [[0.14, 0.97], [0.26, 0.94], [0.4, 0.88], [0.55, 0.8], [0.78, 0.86], [0.7, 0.55], [0.6, 0.32], [0.16, 0.8], [0.26, 0.62], [0.3, 0.42]]
  // The pale tones are what walls are painted: paint holds less colour in green, blue and pink than in cream, ochre
  // and brick red, and a wall at full strength in those reads as plastic.
  const HOLDS = [0.95, 0.95, 0.55, 0.55, 0.7, 0.5]
  const PAINTED: Record<number, [number, number]> = { 0: [0.14, 0.93], 1: [0.26, 0.88], 2: [0.4, 0.8], 7: [0.16, 0.76] }
  for (let hue = 0; hue < 24; hue++) for (let tone = 0; tone < 10; tone++) {
    const h = hue / 4, at = Math.floor(h), holds = HOLDS[at] + (HOLDS[(at + 1) % 6] - HOLDS[at]) * (h - at)
    const [s, bright] = PAINTED[tone] ? [PAINTED[tone][0] * holds, PAINTED[tone][1]] : TONES[tone], v = bright * 0.84
    const f = (n: number) => { const k = (n + h) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)) }
    set(16 + hue * 10 + tone, f(5), f(3), f(1))
  }
  return out
}
