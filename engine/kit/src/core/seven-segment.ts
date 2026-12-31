// The kit's seven-segment figures. Every segment of a digit is drawn and stays dark until it is driven, so a readout
// is there before it says anything. A page that rewrites the figures needs no script of the kit: each path of
// `digitsMarkup` names the digits it is lit for (data-n), and data-on lights it (css/hardware-display.css).

/** Seven etched segments, clockwise from the top, then the centre bridge: 11 wide, 24 high. */
export const SEGMENTS = Object.freeze(['M2 1h9', 'M12 3v7', 'M12 14v7', 'M2 23h9', 'M1 14v7', 'M1 3v7', 'M2 12h9']);
/** Which segments a digit lights, a bit each. */
export const DIGITS = Object.freeze([63, 6, 91, 79, 102, 109, 125, 7, 127, 111]);
/** Where the five places of a clock stand, its colon third. */
export const CLOCK_PLACES = Object.freeze([1, 17, 0, 39, 55]);
export const COLON = 'M34 6.5v1M34 16.5v1';

const litFor = (segment: number) => DIGITS.flatMap((mask, digit) => mask & (1 << segment) ? [digit] : []).join('');

/** A clock ("13:30") as the inside of a `.vx-craft-display`. The number itself goes beside it, for a reader. */
export function digitsMarkup(time: string): string {
  const places = [...time].map((char, i) => char === ':'
    ? `<path d="${COLON}" data-on=""/>`
    : `<g transform="translate(${CLOCK_PLACES[i]})">${SEGMENTS.map((d, segment) => `<path d="${d}" data-n="${litFor(segment)}"${litFor(segment).includes(char) ? ' data-on=""' : ''}/>`).join('')}</g>`);
  return `<svg class="vx-craft-digits" viewBox="-1 -1 71 26" aria-hidden="true">${places.join('')}</svg>`;
}
