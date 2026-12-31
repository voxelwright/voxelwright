// What a billboard says once its ad has been taken down and counted (#2450): the city is whole again on the next
// visit, so the board is back, and nobody has booked it. Invented notices of no company. One a board, always the same.
import type { AdArt } from '../../../../../engine/page/ad-paint.ts'

const PAPER = ['#e9e6dc'], DARK = ['#23262b'], INK = '#1b1c1f', PALE = '#d9dee5'
export const VACANT: readonly AdArt[] = [
  { text: 'THIS SPACE\nAVAILABLE', small: 'Previous tenant ran out of runway.', ground: PAPER, ink: INK, font: 'black' },
  { text: 'We pivoted.', ground: DARK, ink: PALE },
  { text: 'YOUR AD HERE', small: 'Seed stage and up. Payment in advance.', ground: PAPER, ink: '#a3301f', font: 'black' },
  { text: 'Thank you for an\nincredible journey.', small: 'This billboard has been sunset.', ground: DARK, ink: PALE, font: 'serif' },
  { text: 'ACQUI-HIRED', small: 'The billboard was not part of the deal.', ground: PAPER, ink: INK, font: 'black' },
  { text: '404', small: 'Billboard not found', ground: DARK, ink: PALE, font: 'mono' },
  { text: 'OUT OF CREDITS', small: 'Top up to keep reading.', ground: PAPER, ink: INK, font: 'mono' },
  { text: 'Now entering\nstealth mode.', ground: DARK, ink: '#8b929c' },
]

export function vacantFor(id: string, side: 0 | 1): AdArt {
  let h = side * 3
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) >>> 0
  return VACANT[h % VACANT.length]
}
