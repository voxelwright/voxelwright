// The cabin of a kept shelf car (#257): what the driver sees from the seat. The bench guessed each car's inside look
// (cells of 1.25 cm) from a top view through its glass roof, and it came out a heap of noise: thin shells for seats,
// a dash of grey mush, no steering wheel, no screen, door cards of speckle. `cabinOf` keeps what the bench got right
// (where the seats are, which sf/cars.mjs keeps as `seats` and `eye`, and the colour of a seat) and remakes the rest as
// smooth solids laid in the inside look's cells, designed to the car's own skin (its outside look, cells of 2.5 cm):
//
//   seats     the front two where the record has them, their backs where the bench stood them (21 cm behind the
//             eye at its height), a cushion, bolsters, a headrest, a pedestal; a rear bench behind them;
//   dash      one dark form across the car at the foot of the windscreen, its top under the driver's line of sight
//             from the eye over the windscreen's foot, a face 62 cm before the eye, a vent slot and a trim strip
//             along it, a knee panel below, the centre stack down to a console between the seats;
//   wheel     a rim 37 cm across and 4 cm thick, a hub, spokes, on a column into the dash, tilted 22 degrees as a
//             real one is, before the driver's seat, its top under the sight line;
//   screens   the Marconi 3's one wide screen standing proud of the dash in the middle (38 x 23 cm); the Richter K3's
//             instrument binnacle behind the wheel and a display standing on the dash;
//   doors     a card down each side, from the floor to the window's foot, as far in from the skin's inner face as a
//             real one stands, with an armrest along it, an insert above, a cap at the sill.
//
// What lies within two outside cells of the skin is cut afterwards (sf/sculpt-cars.mjs `clipInteriorToShell`), so
// everything is laid only where the outside look is the cabin's own air, and runs into the skin rather than short
// of it. Kinds are plaster in a few flat colours (`material | colour << 8`): plaster, because steel of a grey is the
// SUV's paint and would be repainted with it (sf/sculpt-cars.mjs `paintOf`). Lengths are metres in the body's frame
// (x along, front at +x; y up; z across, the driver on the low side). Whole numbers out, fixed order: the same cabin
// on every machine.

import { GLASS, cabinKind as k, grey, hue } from './cabin-kinds.mjs'
import { HERO_VEHICLES } from './hero-vehicles.mjs'

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v))
/** How deep the cabin's floor is under its top (metres): what the driver sees of it, and a little more. */
export const FLOOR_DEPTH = 0.03

/** Each car's own: its colours, its screens, its wheel's spokes. The heroes' are their entries'. */
export const CABINS = {
  // The Marconi 3: white seats (its sheet shows them through the glass roof), a black dash with a strip along it,
  // one wide screen in the middle, a two-spoke wheel with a lower spoke, white armrests.
  saloon: {
    seat: k(grey(2)), bolster: k(grey(3)), seam: k(grey(5)), base: k(grey(13)),
    dashTop: k(grey(13)), dashFace: k(grey(12)), strip: k(grey(4)), slot: k(grey(14)), lower: k(grey(13)),
    card: k(grey(12)), cap: k(grey(13)), insert: k(grey(11)), armrest: k(grey(12)), floor: k(grey(13)),
    rim: k(grey(14)), spoke: k(grey(13)), hub: k(grey(12)), accent: k(grey(2)),
    screen: 'marconi', spokes: 'two', headrest: 'one-piece',
  },
  // Each hero's own (sf/hero-vehicles.mjs `cabin.look`).
  ...Object.fromEntries(Object.values(HERO_VEHICLES).map((h) => [h.id, h.cabin.look])),
}
const SCREEN_FACE = k(grey(13)), SCREEN_PANEL = k(grey(12)), SCREEN_DARK = k(grey(14)), SCREEN_LIGHT = k(grey(6))
const SCREEN_ROAD = k(grey(11)), SCREEN_ROUTE = k(hue(14, 3)), SCREEN_WATER = k(hue(16, 7)), SCREEN_PARK = k(hue(9, 8))
const BEZEL = k(grey(14)), DIAL = k(grey(2))

function foldNormal(x, y, z) {
  const s = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1
  let u = x / s, v = y / s
  if (z < 0) { const pu = u; u = (1 - Math.abs(v)) * (pu >= 0 ? 1 : -1); v = (1 - Math.abs(pu)) * (v >= 0 ? 1 : -1) }
  return Math.round((u * 0.5 + 0.5) * 1022) | (Math.round((v * 0.5 + 0.5) * 1022) << 10)
}

export function packWord(nx, ny, nz, mvCells, open5 = 26) {
  const l = Math.hypot(nx, ny, nz) || 1
  const q = Math.max(0, Math.min(63, Math.round(clamp(mvCells, -1.45, 1.45) / (3 / 64)) + 32))
  return (foldNormal(nx / l, ny / l, nz / l) | (q << 20) | ((open5 & 31) << 26) | 0x80000000) >>> 0
}

/** The outside air of a look by faces from its box's edge, the look's own size. */
function outsideAirOf(kinds, [w, h, d]) {
  const air = new Uint8Array(w * h * d), queue = new Int32Array(w * h * d)
  let tail = 0
  const push = (x, y, z) => { const i = x + w * (z + d * y); if (!air[i] && !kinds[i]) { air[i] = 1; queue[tail++] = i } }
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if (x === 0 || y === 0 || z === 0 || x === w - 1 || y === h - 1 || z === d - 1) push(x, y, z)
  for (let head = 0; head < tail; head++) {
    const i = queue[head], x = i % w, z = Math.floor(i / w) % d, y = Math.floor(i / (w * d))
    if (x > 0) push(x - 1, y, z); if (x < w - 1) push(x + 1, y, z)
    if (y > 0) push(x, y - 1, z); if (y < h - 1) push(x, y + 1, z)
    if (z > 0) push(x, y, z - 1); if (z < d - 1) push(x, y, z + 1)
  }
  return air
}

/**
 * A kept car's inside look remade as its cabin: `inside` the look to remake ({ kinds, size, per, low }), `outside` its
 * outside look, `seats` and `eye` the record's (body cells). Returns `{ kinds, laid, foot }`: the new kinds, how many
 * cells were laid, and where the windscreen's foot was found (metres), or the look's own kinds if the car has no
 * cabin of its own here (no `CABINS` entry, no eye).
 */
export function cabinOf(id, inside, outside, { seats, eye, hero = false, modularCockpit = false }) {
  const C = CABINS[id]
  if (!C || !eye || !seats?.length) return { kinds: inside.kinds, laid: 0, foot: null }
  const [w, h, d] = inside.size, per = inside.per, lo = inside.low
  const [W, H, D] = outside.size, P = outside.per, LO = outside.low, OK = outside.kinds
  const air = outsideAirOf(OK, outside.size)
  // Metres of a cell's middle, and the outside look's cell a point lies in.
  const ox = (X) => Math.floor((X * 10 - LO[0]) * P), oy = (Y) => Math.floor((Y * 10 - LO[1]) * P), oz = (Z) => Math.floor((Z * 10 - LO[2]) * P)
  const shell = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= W || y >= H || z >= D ? -1 : x + W * (z + D * y))
  /** Whether a point is the cabin's own air in the outside look: empty, and not reached from outside. */
  const within = (X, Y, Z) => { const i = shell(ox(X), oy(Y), oz(Z)); return i >= 0 && !OK[i] && !air[i] }

  const [ex, ey, ez] = eye.map((v) => v / 10)
  const middle = (LO[2] + D / P / 2) / 10
  const driver = seats.reduce((a, b) => (Math.abs(b[2] / 10 - ez) < Math.abs(a[2] / 10 - ez) ? b : a)).map((v) => v / 10)
  // Where the eye stands before the driver's seat; the passenger's seat stands as far behind its own.
  const before = driver[0] - ex
  const sy = driver[1]

  // The windscreen's foot before the driver: the foremost glass at the driver's z from the eye to 1.6 m before it,
  // between 45 cm under the eye and 40 cm over it; its lowest cell there. The driver's line of sight over it is the
  // highest any of the cabin may stand before the eye.
  let fx = -1, fy = 1e9
  const zc = oz(ez)
  for (let x = ox(ex); x < Math.min(W, ox(ex + 1.6)); x++) for (let y = Math.max(0, oy(ey - 0.45)); y < Math.min(H, oy(ey + 0.4)); y++) {
    const i = shell(x, y, zc)
    if (i >= 0 && (OK[i] & 15) === GLASS && (x > fx || (x === fx && y < fy))) { if (x > fx) fy = 1e9; fx = x; fy = Math.min(fy, y) }
  }
  const footX = fx >= 0 ? (LO[0] + (fx + 0.5) / P) / 10 : ex + 1.0, footY = fx >= 0 ? (LO[1] + fy / P) / 10 : ey - 0.15
  const slope = (footY - ey) / (footX - ex)
  const sight = (X) => ey + (X - ex) * slope

  // The skin's inner face on each side, by the outside look's rows (x, y): the first of the cabin's air in from
  // either side, and whether what stands outside it there is glass (a window) or not (a door, a pillar).
  const faceLow = new Int16Array(W * H).fill(-1), faceHigh = new Int16Array(W * H).fill(-1), glassLow = new Uint8Array(W * H), glassHigh = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let hit = false
    for (let z = 0; z < D; z++) { const i = x + W * (z + D * y); if (OK[i]) hit = true; else if (hit && !air[i]) { faceLow[x + W * y] = z; glassLow[x + W * y] = (OK[i - W] & 15) === GLASS ? 1 : 0; break } }
    hit = false
    for (let z = D - 1; z >= 0; z--) { const i = x + W * (z + D * y); if (OK[i]) hit = true; else if (hit && !air[i]) { faceHigh[x + W * y] = z; glassHigh[x + W * y] = (OK[i + W] & 15) === GLASS ? 1 : 0; break } }
  }
  // Each side's window foot along the car: the lowest row over the seat's cushion where the side is glass.
  // Clamp below eye - 0.14m so the sloped front A-pillar never sends door cards climbing to eye level beside the driver (#262).
  const beltOf = (glass, face) => {
    const maxBelt = ey - 0.14
    const belt = new Float32Array(W).fill(maxBelt)
    for (let x = 0; x < W; x++) for (let y = Math.max(0, oy(sy + 0.15)); y < H; y++) if (face[x + W * y] >= 0 && glass[x + W * y]) { belt[x] = Math.min(maxBelt, (LO[1] + y / P) / 10); break }
    return belt
  }
  const beltLow = beltOf(glassLow, faceLow), beltHigh = beltOf(glassHigh, faceHigh)
  const floorY = Math.max(sy - 0.17, (lo[1] + 2 / per) / 10)
  // Nothing is laid more than `FLOOR_DEPTH` under the floor's top: where the seats stand high over the box's foot (the
  // Polygon's 30 cm), the floor was a solid slab down to the outside's pan that no window shows (#584).
  const under = floorY - FLOOR_DEPTH

  // (Its pillars are the outside look's own: their inner faces, lined dark (sf/sculpt-cars.mjs `hollowShell`). A bar
  // of trim laid over them here stood a hand wide in the driver's eye once what lies near the glass was cut.)

  // ── The shapes, each a kind or 0 at a point ──
  const xf = ex + 0.62
  const smooth01 = (a, b, v) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t) }
  const dashTop = (X) => {
    // Smoothly ramp the upper cowl deck forward to the windscreen foot with zero step discontinuity or sightline intrusion.
    const cowlT = smooth01(xf + 0.04, xf + 0.24, X)
    const cowlGap = C.screen === 'marconi' ? 0.03 - 0.022 * cowlT : 0.03 - 0.024 * cowlT
    const ceiling = C.screen === 'marconi' ? (ey - 0.215) + 0.025 * cowlT : (ey - 0.215) + 0.088 * cowlT
    return Math.min(ceiling, sight(X) - cowlGap)
  }
  const top0 = dashTop(xf)

  function dash(X, Y, Z) {
    if (X < xf - 0.06) return 0
    const t = dashTop(X), mid = Math.abs(Z - middle)
    if (Y > t) return 0
    // The upper dash: its face, its edges rounded (5 cm over, 3 cm under).
    if (Y >= ey - 0.45) {
      if (X < xf) return 0
      const r = 0.05
      if (X < xf + r && Y > t - r && (X - xf - r) ** 2 + (Y - t + r) ** 2 > r * r) return 0
      const r2 = 0.03, under = ey - 0.45
      if (X < xf + r2 && Y < under + r2 && (X - xf - r2) ** 2 + (Y - under - r2) ** 2 > r2 * r2 && mid > 0.13) return 0
      // Recessed driver gauge bezel behind steering wheel on Marconi 3 so digital EV cluster sits framed cleanly.
      if (C.screen === 'marconi' && Math.abs(Z - ez) <= 0.135 && Y >= top0 - 0.118 && Y <= top0 - 0.018 && X < xf + 0.018) return BEZEL
      // A vent slot along the face, the metallic satin trim strip under it.
      if (Y > t - 0.068 && Y < t - 0.052) return X < xf + 0.022 ? 0 : C.slot
      if (C.screen === 'marconi' && X < xf + 0.016 && Y > t - 0.125 && Y < t - 0.084) return C.strip
      if (C.screen === 'richter' && X < xf + 0.018) {
        // G01: a brushed aluminium strip across the dash face and chrome-framed HVAC vents, two flanking the
        // display low in the centre and one at each outer end; slats are dark inside the bright frame.
        const vent = (zc, hw, y0, y1) => {
          const dz = Math.abs(Z - zc), inside = dz < hw && Y > y0 && Y < y1
          if (!inside) return 0
          if (dz > hw - 0.012 || Y < y0 + 0.012 || Y > y1 - 0.012) return C.strip
          return Math.abs(((Y - y0) / 0.018) % 1 - 0.5) < 0.18 ? C.strip : C.slot
        }
        const v = vent(middle - 0.21, 0.06, t - 0.16, t - 0.095) || vent(middle + 0.21, 0.06, t - 0.16, t - 0.095)
          || (mid > 0.52 ? vent(middle + Math.sign(Z - middle) * 0.64, 0.08, t - 0.15, t - 0.085) : 0)
        if (v) return v
        if (Y > t - 0.088 && Y < t - 0.074) return C.strip
      }
      return Y > t - 0.02 || X > xf + 0.06 && Y > t - 0.04 ? C.dashTop : C.dashFace
    }
    // Under it: the knee panel set back, the centre stack down to the console, the toe board further forward.
    if (mid < 0.13) return X >= xf + 0.02 ? C.lower : 0
    if (Y < sy + 0.02) return X >= xf + 0.4 ? C.lower : 0
    return X >= xf + 0.14 ? C.lower : 0
  }

  // The steering wheel before the driver: pulled slightly lower/back on saloon so the rim clears the steeply raked
  // windshield cleanly from outside; `a > 0` faces the driver (`nrm = [-cos, +sin]`) so brushed metallic spokes,
  // thumb controls, center brand emblem, and column stalks read crisply in first-person seat view (#262).
  const lean = (22 * Math.PI) / 180, nrm = [-Math.cos(lean), Math.sin(lean)], up = [Math.sin(lean), Math.cos(lean)]
  const isMarconi = C.screen === 'marconi'
  const wx = ex + (isMarconi ? 0.43 : 0.46), wy = ey - (isMarconi ? 0.295 : 0.272), R = isMarconi ? 0.148 : 0.156, tube = isMarconi ? 0.020 : 0.018
  const EMBLEM_RED = k(hue(0, 4)), EMBLEM_BLUE = k(hue(16, 4))
  function wheel(X, Y, Z) {
    const vx = X - wx, vy = Y - wy, vz = Z - ez
    if (Math.abs(vz) > 0.25 || vx < -0.15 || vx > 0.45 || Math.abs(vy) > 0.3) return 0
    const a = vx * nrm[0] + vy * nrm[1], c = vx * up[0] + vy * up[1], b = vz, r = Math.hypot(b, c)
    if (Math.hypot(r - R, a) <= tube) {
      // Subtle top-center sport racing marker + metallic spoke collars on the rim.
      if (a > 0.008 && c > R - 0.015 && Math.abs(b) < 0.012) return isMarconi ? C.accent : EMBLEM_RED
      return C.rim
    }
    // The hub: clean sculpted leather airbag pad (Richter Ref-1 256x256 metallic roundel mounts flush via carplay.ts!).
    if (Math.abs(a) < 0.026 && (b / 0.066) ** 2 + (c / 0.050) ** 2 <= 1) {
      if (a > 0.014 && isMarconi) {
        if (r >= 0.012 && r < 0.028) return C.accent
        if (r < 0.014) return C.accent
      }
      return a > 0.004 ? C.hub : C.spoke
    }
    // The spokes: horizontal satin-silver trim inlays, thumb-scroll control pods, and lower 6-o'clock metallic spoke.
    if (Math.abs(a) < 0.014 && r < R) {
      if (Math.abs(c + 0.008) < 0.022 && Math.abs(b) > 0.050) {
        if (a > 0.003 && Math.abs(b) >= 0.072 && Math.abs(b) <= 0.105 && Math.abs(c + 0.008) < 0.011) return C.accent
        return C.spoke
      }
      if (!isMarconi && c < -0.044) {
        // M sport wheel: a silver lower spoke split into two arms that spread toward the rim.
        const spread = 0.012 + 0.010 * clamp((-c - 0.044) / (R - 0.044))
        if (Math.abs(Math.abs(b) - spread) < 0.0075) return a > 0.002 ? C.accent : C.spoke
      } else if (c < -0.044 && Math.abs(b) < (C.spokes === 'two' ? 0.030 : 0.022)) {
        if (a > 0.003 && Math.abs(b) < 0.010 && c < -0.058) return C.accent
        return C.spoke
      }
    }
    // Aluminium shift paddles behind the rim at three and nine o'clock.
    if (!isMarconi && a < -0.018 && a > -0.030 && Math.abs(c - 0.01) < 0.024 && Math.abs(b) > R - 0.012 && Math.abs(b) < R + 0.03) return C.accent
    // Turn-signal & wiper stalks behind the steering wheel (`a` in -0.06..-0.035).
    if (a < -0.035 && a > -0.060 && Math.abs(c - 0.015) < 0.011 && Math.abs(b) > 0.055 && Math.abs(b) < 0.145) return C.spoke
    // The column: from the hub forward and down into the dash, in a shroud for its far half.
    const along = -(vx * nrm[0] + vy * nrm[1]), px = vx + along * nrm[0], py = vy + along * nrm[1], off = Math.hypot(px, py, vz)
    if (along > 0.02 && along < 0.34 && off < (along > 0.12 ? 0.05 : 0.028)) return C.spoke
    return 0
  }

  // The Marconi's screen: standing proud of the dash shifted 5 cm right of center on its foot, leaning back 12 degrees,
  // 38 by 23 cm, dark-mode EV UI framed by a thin black bezel (matching page/carplay.ts & clear of +12 deg driver rays).
  const sl = (12 * Math.PI) / 180, sn = [-Math.cos(sl), Math.sin(sl)], su = [Math.sin(sl), Math.cos(sl)]
  const sx0 = xf - 0.02, sh = 0.115, sw = 0.19, sy0 = top0 - 0.015 + sh * Math.cos(sl), sz0 = middle + 0.05
  function marconiScreen(X, Y, Z) {
    const vx = X - sx0, vy = Y - sy0, vz = Z - sz0
    const a = vx * sn[0] + vy * sn[1], c = vx * su[0] + vy * su[1]
    // Its foot: a block under its middle, back into the dash.
    if (Math.abs(vz) < 0.05 && c < -sh + 0.02 && c > -sh - 0.06 && a < 0.0 && a > -0.07) return BEZEL
    if (a > 0.012 || a < -0.022 || Math.abs(vz) > sw || Math.abs(c) > sh) return 0
    // Rounded corners.
    const cr = 0.02, qz = Math.abs(vz) - (sw - cr), qc = Math.abs(c) - (sh - cr)
    if (qz > 0 && qc > 0 && qz * qz + qc * qc > cr * cr) return 0
    return Math.abs(vz) > sw - 0.014 || Math.abs(c) > sh - 0.014 ? BEZEL : SCREEN_DARK
  }

  // The Richter's: a binnacle hooded over two dials behind the wheel, and a crisp widescreen display (30 x 16 cm) on the dash.
  const dl = (14 * Math.PI) / 180, dn = [-Math.cos(dl), Math.sin(dl)], du = [Math.sin(dl), Math.cos(dl)]
  const dx0 = xf + 0.05, dh = 0.080, dw = 0.15, dy0 = top0 + 0.012 + dh * Math.cos(dl)
  function richterScreens(X, Y, Z) {
    // The display.
    {
      const vx = X - dx0, vy = Y - dy0, vz = Z - middle, a = vx * dn[0] + vy * dn[1], c = vx * du[0] + vy * du[1]
      if (a <= 0.01 && a >= -0.025 && Math.abs(vz) <= dw && c >= -dh - 0.03 && c <= dh) {
        if (c < -dh) return Math.abs(vz) < dw - 0.02 && a < 0 ? BEZEL : 0
        if (Math.abs(vz) > dw - 0.012 || Math.abs(c) > dh - 0.012) return BEZEL
        if (vz < -dw * 0.32) return c > 0.012 ? SCREEN_LIGHT : SCREEN_PANEL
        if (Math.abs(vz - 0.025 - c * 0.4) < 0.014 && Math.abs(c) < dh - 0.02) return SCREEN_ROUTE
        if (vz > dw * 0.42 && c > 0.0) return SCREEN_WATER
        return SCREEN_FACE
      }
    }
    // The binnacle: a hood over the dials, its top rounded across.
    const bz = Z - ez, half = 0.17
    if (Math.abs(bz) > half || X < xf - 0.07 || X > xf + 0.2) return 0
    // Keep the physical hood out of the digital cluster's sightline.
    if (hero && X < xf + .025 && Math.abs(bz) < .145) return 0
    const crown = Math.min(top0 + 0.072 - 0.05 * (bz / half) ** 2, sight(X) - 0.03)
    if (Y > crown) return 0
    if (Y > crown - 0.025) return X > xf - 0.07 + 0.02 * (bz / half) ** 2 ? C.dashTop : 0
    if (Y < top0 - 0.17 || Math.abs(bz) > half - 0.02) return X >= xf - 0.05 ? C.dashFace : 0
    // Under the hood the dials, set back into it where the wheel's upper half shows them.
    if (X < xf + 0.05) return 0
    if (X > xf + 0.065) return C.dashFace
    for (const s of [-1, 1]) { const q = Math.hypot(bz - s * 0.075, Y - (top0 - 0.085)); if (q < 0.056 && q > 0.044) return DIAL; if (q < 0.005) return DIAL }
    return SCREEN_FACE
  }

  // The front seats, where the record has them; the eye is 21 cm before the back at its height, which leans back.
  function frontSeat(X, Y, Z, s) {
    const ax = s[0] - before, dz = Z - s[2], adz = Math.abs(dz)
    if (adz > 0.27 || X < ax - 0.45 || X > ax + 0.4 || Y > ey + 0.12) return 0
    const backFront = (y) => ax - 0.21 + (ey - y) * 0.22
    const side = adz > 0.165
    // The cushion, its front raised and rounded, its sides raised as bolsters.
    const cushTop = sy + 0.05 + 0.035 * clamp((X - ax) / 0.36) + (side ? 0.035 : 0)
    const cushBack = backFront(sy + 0.05) - 0.06
    if (X >= cushBack && X <= ax + 0.36 && Y >= sy - 0.09 && Y <= cushTop && adz <= 0.26) {
      const rf = 0.045, cx = ax + 0.36 - rf, cy = cushTop - rf
      if (X > cx && Y > cy && (X - cx) ** 2 + (Y - cy) ** 2 > rf * rf) return 0
      const rs = 0.03
      if (adz > 0.26 - rs && Y > cushTop - rs && (adz - 0.26 + rs) ** 2 + (Y - cushTop + rs) ** 2 > rs * rs) return 0
      return side ? C.bolster : Math.abs(X - ax - 0.12) < 0.006 ? C.seam : C.seat
    }
    // The back, its bolsters forward round the shoulders; narrower from the shoulders to a headrest.
    if (Y >= sy && Y <= ey + 0.1) {
      const f = backFront(Y), shoulder = ey - 0.17
      let half = Y < shoulder ? 0.255 - 0.02 * clamp((Y - sy - 0.3) / 0.3) : 0.14
      if (Y >= shoulder && Y < shoulder + 0.05) half = 0.235 - (0.235 - 0.14) * ((Y - shoulder) / 0.05)
      if (C.headrest === 'apart' && Y > shoulder + 0.01 && Y < shoulder + 0.055) return Math.abs(Math.abs(dz) - 0.07) < 0.01 && X > f - 0.07 && X < f - 0.04 ? C.base : 0
      if (adz > half) return 0
      const top = ey + 0.09
      if (Y > top - 0.04 && adz > half - 0.04 && (adz - half + 0.04) ** 2 + (Y - top + 0.04) ** 2 > 0.04 * 0.04) return 0
      if (Y > top) return 0
      const forward = Y < shoulder && adz > 0.17 ? 0.045 : 0
      if (X > f + forward || X < f - 0.11) return 0
      if (Y < shoulder && adz <= 0.17 && Math.abs(Y - (sy + 0.36)) < 0.006) return C.seam
      return forward || Y >= shoulder + 0.05 && C.headrest === 'apart' ? C.bolster : C.seat
    }
    // Its pedestal.
    if (Y < sy - 0.09 && Y >= floorY && X >= ax - 0.1 && X <= ax + 0.26 && adz < 0.19) return C.base
    return 0
  }

  // The rear bench: across the car behind the front seats, its back leaning back under the rear glass.
  const rearFront = ex - 0.62
  function rearBench(X, Y, Z) {
    if (X > rearFront || Math.abs(Z - middle) > 0.72) return 0
    const cushTop = sy + 0.09 + 0.03 * clamp((X - rearFront + 0.45) / 0.45)
    const backFront = (y) => rearFront - 0.5 - (y - sy - 0.09) * 0.3
    if (X >= backFront(sy + 0.09) - 0.05 && Y >= floorY && Y <= cushTop) {
      const rf = 0.04, cx = rearFront - rf, cy = cushTop - rf
      if (X > cx && Y > cy && (X - cx) ** 2 + (Y - cy) ** 2 > rf * rf) return 0
      return Y < sy - 0.06 ? C.base : C.seat
    }
    const f = backFront(Y)
    if (Y > cushTop - 0.02 && Y <= ey - 0.08 && X <= f && X >= f - 0.14) {
      // Two headrests over the outer places.
      return C.seat
    }
    if (Y > ey - 0.08 && Y <= ey + 0.04 && X <= f && X >= f - 0.1 && Math.abs(Math.abs(Z - middle) - 0.38) < 0.12) return C.bolster
    return 0
  }

  // The console between the front seats: an armrest over a bin, then lower forward to meet the centre stack.
  function console_(X, Y, Z) {
    const mz = Math.abs(Z - middle)
    if (mz > 0.11 || Y < floorY || X < ex - 0.3 || X > xf + 0.05) return 0
    const top = X < ex + 0.08 ? sy + 0.24 : sy + 0.17
    if (Y > top) return 0
    const r = 0.03
    if (mz > 0.11 - r && Y > top - r && (mz - 0.11 + r) ** 2 + (Y - top + r) ** 2 > r * r) return 0
    return Y > top - 0.02 ? (X < ex + 0.08 ? C.armrest === k(grey(3)) ? C.cap : C.armrest : C.cap) : C.lower
  }

  // The door cards and the trim over them: by the skin's inner face on the side a point is nearer.
  function door(X, Y, Z, x, y) {
    if (x < 0 || x >= W || y < 0 || y >= H || Y < floorY || X > xf + 0.14) return 0
    // On the hero, the modeled cowl owns the narrowing shell at the windshield.
    if (hero && Math.abs(Z - middle) < .50) return 0
    const low = Z < middle, face = (low ? faceLow : faceHigh)[x + W * y]
    if (face < 0) return 0
    const at = (LO[2] + (low ? face : face + 1) / P) / 10, inward = low ? Z - at : at - Z
    if (inward < 0) return 0
    const belt = (low ? beltLow : beltHigh)[x]
    const glass = (low ? glassLow : glassHigh)[x + W * y]
    if (Y >= belt || glass) {
      return 0
    }
    let deep = 0.035
    const arm = Y > sy + 0.17 && Y < sy + 0.245
    if (arm) deep = Y > sy + 0.225 ? 0.085 : 0.1
    if (Y < sy + 0.02) deep = 0.055
    if (Y > belt - 0.05) deep = 0.05
    if (inward > deep) return 0
    if (Y > belt - 0.05) return C.cap
    if (arm) return C.armrest
    if (Y > sy + 0.29 && Y < belt - 0.085) return C.insert
    return C.card
  }

  // ── Laid in order: what stands nearest the driver first ──
  const out = new Uint16Array(w * h * d)
  let laid = 0
  for (let y = 0; y < h; y++) {
    const Y = (lo[1] + (y + 0.5) / per) / 10, sy_ = oy(Y)
    if (Y < under) continue
    for (let z = 0; z < d; z++) {
      const Z = (lo[2] + (z + 0.5) / per) / 10
      for (let x = 0; x < w; x++) {
        const X = (lo[0] + (x + 0.5) / per) / 10
        if (!within(X, Y, Z)) continue
        // A modular cockpit (hero sub-meshes: dash, wheel, front seats) leaves only the doors, rear bench and floor here.
        let kind = 0
        if (!modularCockpit) {
          kind = wheel(X, Y, Z)
          if (!kind) kind = C.screen === 'marconi' ? marconiScreen(X, Y, Z) : richterScreens(X, Y, Z)
          if (!kind) kind = dash(X, Y, Z)
          for (const s of seats) if (!kind) kind = frontSeat(X, Y, Z, s.map((v) => v / 10))
          if (!kind) kind = console_(X, Y, Z)
        }
        if (!kind) kind = rearBench(X, Y, Z)
        if (!kind) kind = door(X, Y, Z, ox(X), sy_)
        if (!kind && Y < floorY) kind = C.floor
        if (kind) { out[x + w * (z + d * y)] = kind; laid++ }
      }
    }
  }
  // Analytical true-surface corner words (`encodeSurface`, #262) for thin tilted cabin hero parts (steering wheel
  // torus/hub/spokes and infotainment display bezel) so `fine.rs`'s thin-wall clamp never leaves voxel teeth on them.
  const boxSdf = (dx, dy, dz) => Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0)) + Math.min(Math.max(dx, dy, dz), 0)
  const wheelSdf = (X, Y, Z) => {
    const vx = X - wx, vy = Y - wy, vz = Z - ez
    const a = vx * nrm[0] + vy * nrm[1], c = vx * up[0] + vy * up[1], b = vz, r = Math.hypot(b, c)
    const dTorus = Math.hypot(r - R, a) - tube
    const dHubXY = (Math.hypot(b / 0.07, c / 0.055) - 1) * 0.06
    const dHubA = Math.abs(a + 0.005) - 0.028
    const dHub = Math.hypot(Math.max(dHubXY, 0), Math.max(dHubA, 0)) + Math.min(Math.max(dHubXY, dHubA), 0)
    const dSpokeH = boxSdf(Math.abs(a) - 0.014, Math.abs(c + 0.012) - 0.02, Math.abs(b) - R)
    const lowerW = C.spokes === 'two' ? 0.032 : 0.02
    const dSpokeV = isMarconi
      ? boxSdf(Math.abs(a) - 0.014, Math.abs(c + R * 0.5) - R * 0.5, Math.abs(b) - lowerW)
      : boxSdf(Math.abs(a) - 0.014, Math.abs(c + (R + 0.044) * 0.5) - (R - 0.044) * 0.5,
        Math.abs(Math.abs(b) - (0.012 + 0.010 * clamp((-c - 0.044) / (R - 0.044)))) - 0.0075)
    const dPaddle = isMarconi ? Infinity
      : boxSdf(Math.abs(a + 0.024) - 0.006, Math.abs(c - 0.01) - 0.024, Math.abs(Math.abs(b) - (R + 0.009)) - 0.021)
    const dStalk = boxSdf(Math.abs(a + 0.0475) - 0.0125, Math.abs(c - 0.015) - 0.011, Math.abs(Math.abs(b) - 0.10) - 0.045)
    const along = -a, colOff = Math.hypot(c, b), colR = along > 0.12 ? 0.05 : 0.028
    const dCol = Math.max(colOff - colR, Math.max(0.02 - along, along - 0.34))
    return Math.min(dTorus, dHub, dSpokeH, dSpokeV, dStalk, dCol, dPaddle)
  }
  const screenSdf = (X, Y, Z) => {
    const isM = C.screen === 'marconi'
    const ox0 = isM ? sx0 : dx0, oy0 = isM ? sy0 : dy0, oz0 = isM ? sz0 : middle, sW = isM ? sw : dw, sH = isM ? sh : dh
    const cr = isM ? 0.02 : 0.006, a0 = isM ? -0.022 : -0.025, a1 = isM ? 0.012 : 0.01
    const nn = isM ? sn : dn, uu = isM ? su : du
    const vx = X - ox0, vy = Y - oy0, vz = Z - oz0
    const a = vx * nn[0] + vy * nn[1], c = vx * uu[0] + vy * uu[1]
    const qz = Math.abs(vz) - (sW - cr), qc = Math.abs(c) - (sH - cr)
    const d2d = Math.hypot(Math.max(qz, 0), Math.max(qc, 0)) + Math.min(Math.max(qz, qc), 0) - cr
    const da = Math.abs(a - (a0 + a1) * 0.5) - (a1 - a0) * 0.5
    return Math.hypot(Math.max(d2d, 0), Math.max(da, 0)) + Math.min(Math.max(d2d, da), 0)
  }
  const dashSdf = (X, Y, Z) => {
    const t = dashTop(X), under = ey - 0.45
    const r = 0.05
    if (X >= xf && X < xf + r && Y > t - r && Y <= t + 0.06) {
      return Math.hypot(xf + r - X, Y - (t - r)) - r
    }
    const dx = xf - X
    const dy = Math.max(Y - t, under - Y)
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0)
  }
  const binnacleSdf = (X, Y, Z) => {
    const bz = Z - ez, half = 0.17
    const frac = Math.min(1, Math.abs(bz) / half)
    const crown = Math.min(top0 + 0.072 - 0.05 * frac * frac, sight(X) - 0.03)
    return boxSdf(Math.max(xf - 0.07 - X, X - (xf + 0.20)), Math.max(top0 - 0.17 - Y, Y - crown), Math.abs(bz) - half)
  }
  const surfaceOf = (kinds) => {
    if (modularCockpit) return new Uint32Array(0)
    const cw = w + 1, cd = d + 1, cellM = 0.1 / per, maxD = 1.55 * cellM, eps = 0.0004
    const map = new Map()
    const isSurfaceCorner = (cx, cy, cz) => {
      let filled = false, empty = false
      for (let dy = -1; dy <= 0; dy++) for (let dz = -1; dz <= 0; dz++) for (let dx = -1; dx <= 0; dx++) {
        const x = cx + dx, y = cy + dy, z = cz + dz
        const k = x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d ? 0 : kinds[x + w * (z + d * y)]
        if (k) filled = true; else empty = true
        if (filled && empty) return true
      }
      return false
    }
    const bakeBox = (x0, x1, y0, y1, z0, z1, sdf, open5) => {
      const cx0 = Math.max(0, Math.floor((x0 * 10 - lo[0]) * per) - 1), cx1 = Math.min(w, Math.ceil((x1 * 10 - lo[0]) * per) + 1)
      const cy0 = Math.max(0, Math.floor((y0 * 10 - lo[1]) * per) - 1), cy1 = Math.min(h, Math.ceil((y1 * 10 - lo[1]) * per) + 1)
      const cz0 = Math.max(0, Math.floor((z0 * 10 - lo[2]) * per) - 1), cz1 = Math.min(d, Math.ceil((z1 * 10 - lo[2]) * per) + 1)
      for (let cy = cy0; cy <= cy1; cy++) {
        const Y = (lo[1] + cy / per) / 10
        for (let cz = cz0; cz <= cz1; cz++) {
          const Z = (lo[2] + cz / per) / 10
          for (let cx = cx0; cx <= cx1; cx++) {
            if (!isSurfaceCorner(cx, cy, cz)) continue
            const X = (lo[0] + cx / per) / 10
            const sd = sdf(X, Y, Z)
            if (Math.abs(sd) > maxD) continue
            const gx = sdf(X + eps, Y, Z) - sdf(X - eps, Y, Z)
            const gy = sdf(X, Y + eps, Z) - sdf(X, Y - eps, Z)
            const gz = sdf(X, Y, Z + eps) - sdf(X, Y, Z - eps)
            if (gx * gx + gy * gy + gz * gz < 1e-14) continue
            const idx = (cy * cd + cz) * cw + cx
            map.set(idx, packWord(gx, gy, gz, -sd / cellM, open5))
          }
        }
      }
    }
    bakeBox(xf - 0.04, Math.max(xf + 0.42, footX + 0.06), ey - 0.48, top0 + 0.10, middle - 0.90, middle + 0.90, dashSdf, 24)
    if (C.screen === 'richter') {
      bakeBox(xf - 0.10, xf + 0.22, top0 - 0.18, top0 + 0.08, ez - 0.20, ez + 0.20, binnacleSdf, 24)
    }
    bakeBox(wx - 0.16, wx + 0.36, wy - R - 0.04, wy + R + 0.04, ez - R - 0.04, ez + R + 0.04, wheelSdf, 26)
    if (C.screen === 'marconi') {
      bakeBox(sx0 - 0.06, sx0 + 0.06, sy0 - sh - 0.02, sy0 + sh + 0.03, sz0 - sw - 0.02, sz0 + sw + 0.02, screenSdf, 28)
    } else {
      bakeBox(dx0 - 0.05, dx0 + 0.05, dy0 - dh - 0.01, dy0 + dh + 0.03, middle - dw - 0.02, middle + dw + 0.02, screenSdf, 28)
    }
    const keys = [...map.keys()].sort((a, b) => a - b)
    const pairs = new Uint32Array(keys.length * 2)
    for (let i = 0; i < keys.length; i++) { pairs[i * 2] = keys[i]; pairs[i * 2 + 1] = map.get(keys[i]) }
    return pairs
  }
  return { kinds: out, laid, foot: [+footX.toFixed(3), +footY.toFixed(3)], surfaceOf }
}

/**
 * A look cut to the box of its filled cells (#584): `{ kinds, size, per, low }` and its surface words (`[corner, word]`
 * pairs keyed `(cy * (d + 1) + cz) * (w + 1) + cx`, as `surfaceOf` writes them). The box, not what is filled, is what a
 * worn look costs a page (living.ts `FINE_PART_CELLS`), and a cabin laid in fixed fractions of the outside's box is
 * mostly air at its edges. The cells and their places are unchanged: `low` moves by the cells cut, so every cell is
 * where it was in the body, and each surface word keeps its corner. A surface word on a corner of no filled cell
 * cannot be kept and throws (`surfaceOf` writes none). Returns `{ kinds, size, low, surface, cut }`, `cut` the cells
 * taken off the low side, or the look as it was when it holds no filled cell.
 */
export function cropToFilled({ kinds, size, per, low }, surface = null) {
  const [w, h, d] = size, lo = [w, h, d], hi = [-1, -1, -1]
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) {
    const row = (y * d + z) * w
    for (let x = 0; x < w; x++) {
      if (!kinds[row + x]) continue
      if (x < lo[0]) lo[0] = x; if (x > hi[0]) hi[0] = x
      if (y < lo[1]) lo[1] = y; if (y > hi[1]) hi[1] = y
      if (z < lo[2]) lo[2] = z; if (z > hi[2]) hi[2] = z
    }
  }
  if (hi[0] < 0) return { kinds, size: [...size], low: [...low], surface, cut: [0, 0, 0] }
  const [cw, ch, cd] = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1]
  const out = new Uint16Array(cw * ch * cd)
  for (let y = 0; y < ch; y++) for (let z = 0; z < cd; z++) {
    const from = ((y + lo[1]) * d + z + lo[2]) * w + lo[0]
    out.set(kinds.subarray(from, from + cw), (y * cd + z) * cw)
  }
  let moved = surface
  if (surface?.length) {
    moved = new Uint32Array(surface.length)
    const W = w + 1, D = d + 1, CW = cw + 1, CD = cd + 1
    for (let i = 0; i < surface.length; i += 2) {
      const key = surface[i], cx = key % W - lo[0], cz = Math.floor(key / W) % D - lo[2], cy = Math.floor(key / (W * D)) - lo[1]
      if (cx < 0 || cy < 0 || cz < 0 || cx > cw || cy > ch || cz > cd) throw new Error(`a surface word at corner ${key} is on no filled cell of the look`)
      moved[i] = (cy * CD + cz) * CW + cx
      moved[i + 1] = surface[i + 1]
    }
  }
  return { kinds: out, size: [cw, ch, cd], low: low.map((v, a) => v + lo[a] / per), surface: moved, cut: lo }
}

/**
 * A cabin's cells buried in its outside look (#584): the bake lays the cabin, then the outside's chassis
 * (bake-mesh.mjs `buildMechanicalInterior`) into what was the cabin's air, so cabin cells came to lie inside the
 * chassis' solid, drawn under its skin (284 thousand on the Polygon). Each cabin cell whose outside cell is `deep`
 * cells or more inside the outside's solid along every axis (every outside cell within `deep` of it filled, the box's
 * edge counting as air) is emptied; a smoothed skin moves its corners at most 1.5 cells, so none of them can show.
 * `inside` and `outside` are `{ kinds, size, per, low }` in the body's cells. Empties in place; returns how many.
 */
export function dropBuried(inside, outside, deep = 2) {
  const [W, H, D] = outside.size, n = W * H * D
  // The outside's solid shrunk by `deep` along x, then z, then y: one pass a axis over a running count of the filled.
  let solid = new Uint8Array(n)
  for (let i = 0; i < n; i++) solid[i] = outside.kinds[i] ? 1 : 0
  const shrink = (src, len, stride, lines) => {
    const out = new Uint8Array(n)
    for (const base of lines) {
      let run = 0
      for (let t = -deep; t < len; t++) {
        const ahead = t + deep
        if (ahead < len) run = src[base + ahead * stride] ? run + 1 : 0
        else run = 0
        // `run` counts the filled up to `ahead`; t is buried along this line when the 2 * deep + 1 cells about it are.
        if (t >= 0 && run >= 2 * deep + 1) out[base + t * stride] = 1
      }
    }
    return out
  }
  const linesOf = (axis) => {
    const out = []
    for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
      if ((axis === 0 && x) || (axis === 1 && z) || (axis === 2 && y)) continue
      out.push((y * D + z) * W + x)
    }
    return out
  }
  solid = shrink(solid, W, 1, linesOf(0))
  solid = shrink(solid, D, W, linesOf(1))
  solid = shrink(solid, H, W * D, linesOf(2))
  const [w, h, d] = inside.size, per = inside.per, P = outside.per
  let dropped = 0
  for (let y = 0; y < h; y++) {
    const Y = Math.floor(((y + 0.5) / per + inside.low[1] - outside.low[1]) * P)
    if (Y < 0 || Y >= H) continue
    for (let z = 0; z < d; z++) {
      const Z = Math.floor(((z + 0.5) / per + inside.low[2] - outside.low[2]) * P)
      if (Z < 0 || Z >= D) continue
      for (let x = 0; x < w; x++) {
        const i = (y * d + z) * w + x
        if (!inside.kinds[i]) continue
        const X = Math.floor(((x + 0.5) / per + inside.low[0] - outside.low[0]) * P)
        if (X >= 0 && X < W && solid[(Y * D + Z) * W + X]) { inside.kinds[i] = 0; dropped++ }
      }
    }
  }
  return dropped
}
