// The kinds a remade cabin is laid in (sf/cabin.ts, #257): plaster in a flat colour, `material | colour << 8`.
// Plaster, because steel of a grey is a car's paint and would be repainted with it (sf/sculpt-cars.ts `paintOf`).
// A leaf module, so the hero table (sf/hero-vehicles.ts) can write each hero's cabin colours without importing
// cabin.ts, which reads that table.
export const PLASTER = 9, GLASS = 11
/** A cabin kind of `colour`. */
export const cabinKind = (colour: number) => PLASTER | (colour << 8)
/** A grey: 0 white to 14 black. */
export const grey = (step: number) => 1 + step
/** A hue (16 blue) in a tone (0 palest .. 6 dark, 7 to 9 dusty). */
export const hue = (h: number, tone: number) => 16 + h * 10 + tone
