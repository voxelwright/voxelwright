// Shared by the factory GLB stage and hero bake. Metres, +x forward, +z passenger side.
// The adapters measure the shell and clip to it. All furniture, trim and attachment decisions live here.
export const leather = {
  seat: [107, 99, 91], bolster: [73, 68, 65], base: [39, 40, 43], dash: [57, 59, 64],
  dashTop: [38, 40, 45], lower: [46, 47, 52], card: [51, 52, 58], cap: [34, 36, 41],
  floor: [28, 30, 35], rim: [31, 32, 35], hub: [52, 53, 58], metal: [116, 120, 126],
  recess: [16, 18, 23], display: [35, 83, 97], insert: [81, 77, 74], light: [107, 187, 194],
}
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x))
/**
 * A box (centre, size, metres) turned about z by `tilt` radians (positive leans its top back, toward -x), its faces
 * split `steps` ([along x, y, z], or one count for all three) so the clamp can bend it to the skin; `top(x)` lifts its
 * top face to a height by x; `clear` how far inside the shell the clamp leaves it.
 */
function box(c, s, slot, { tilt = 0, steps = 3, top = null, clear = 0.035 } = {}) {
  const n = Array.isArray(steps) ? steps : [steps, steps, steps]
  const V = [], T = []
  for (let ax = 0; ax < 3; ax++) for (const sgn of [-1, 1]) {
    const [a, b] = [0, 1, 2].filter((i) => i !== ax), base = V.length
    for (let i = 0; i <= n[a]; i++) for (let j = 0; j <= n[b]; j++) { const p = [0, 0, 0]; p[ax] = 0.5 * sgn; p[a] = i / n[a] - 0.5; p[b] = j / n[b] - 0.5; V.push(p) }
    for (let i = 0; i < n[a]; i++) for (let j = 0; j < n[b]; j++) {
      const q = base + i * (n[b] + 1) + j, r = q + n[b] + 1
      // Outward winding: (a, b) is right-handed for ax 0 and 2 (y,z / x,y), left-handed for ax 1 (x,z).
      const flip = (sgn > 0) !== (ax === 1)
      T.push(...(flip ? [[q, r, q + 1], [q + 1, r, r + 1]] : [[q, q + 1, r], [q + 1, r + 1, r]]))
    }
  }
  const ct = Math.cos(tilt), st = Math.sin(tilt)
  const P = V.map(([x, y, z]) => {
    const lx = x * s[0], ly = y * s[1], lz = z * s[2]
    let px = c[0] + lx * ct - ly * st, py = c[1] + lx * st + ly * ct
    // With `top`, the box runs from its foot up to the line: every row keeps its share of the height (snapping only
    // the upper rows flattens their strips into zero-area triangles), and a line under the foot leaves it 5 mm tall.
    if (top) { const foot = c[1] - s[1] / 2; py = foot + (y + 0.5) * Math.max(0.005, top(px) - foot) }
    return [px, py, c[2] + lz]
  })
  return { P, T, slot, clear }
}

// Loft chamfered sections along an axis. Duplicate the end loops for crisp caps.
function loft(c, size, slot, radius, { axis = 1, lean = 0, taper = 0, bevel = true } = {}) {
  const a = (axis + 1) % 3, b = (axis + 2) % 3
  const r = Math.min(radius, size[a] * 0.42, size[b] * 0.42)
  const lip = Math.min(r * 0.55, size[axis] * 0.28)
  const P = [], T = []
  const h = size[axis] / 2
  function section(t, inset) {
    const x = size[a] / 2 - inset, y = size[b] / 2 - inset, d = r - inset
    for (const [u, v] of [[x-d,y],[-x+d,y],[-x,y-d],[-x,-y+d],[-x+d,-y],[x-d,-y],[x,-y+d],[x,y-d]]) {
      const p = [0, 0, 0]
      p[axis] = t; p[a] = u; p[b] = v
      p[0] -= lean * p[1]
      p[2] *= 1 - taper * (0.5 + p[1] / size[1])
      P.push(p.map((n, i) => c[i] + n))
    }
  }
  section(-h, bevel ? lip : 0)
  if (bevel) { section(-h + lip, 0); section(h - lip, 0) }
  section(h, bevel ? lip : 0)
  const last = P.length - 8
  for (let i = 0; i < last; i++) {
    const j = i % 8 === 7 ? i - 7 : i + 1
    T.push([i, j, i + 8], [j, j + 8, i + 8])
  }
  const cap = P.length
  P.push(...P.slice(0, 8), ...P.slice(last))
  for (let i = 1; i < 7; i++) T.push([cap, cap+i+1, cap+i], [cap+8, cap+i+8, cap+i+9])
  return { P, T, slot, clear: 0.025 }
}

function steering(parts, x, y, z, face, radius) {
  const P = [], T = [], tilt = 0.39
  const ct = Math.cos(tilt), st = Math.sin(tilt)
  for (let i = 0; i < 28; i++) for (let j = 0; j < 8; j++) {
    const a = i * Math.PI / 14, b = j * Math.PI / 4
    const dx = 0.018 * Math.sin(b), r = radius + 0.018 * Math.cos(b), dy = r * Math.cos(a)
    P.push([x + dx * ct + dy * st, y - dx * st + dy * ct, z + r * Math.sin(a)])
    const p = i * 8 + j, q = i * 8 + (j + 1) % 8, u = (p + 8) % 224, v = (q + 8) % 224
    T.push([p, u, q], [q, u, v])
  }
  parts.push({ P, T, slot: 'rim', clear: 0.025 })
  const len = face - x + 0.07
  parts.push(box([x + len / 2, y - len * 0.2, z], [len * 1.1, 0.078, 0.078], 'cap', { tilt: -tilt, steps: 1 }))
  for (const s of [-1, 1]) {
    parts.push(loft([x, y, z + s * radius * 0.62], [0.033, 0.045, radius * 0.82], 'hub', 0.012, { axis: 2, bevel: false }))
    parts.push(box([x - 0.017, y - 0.01, z + s * radius * 0.62], [0.006, 0.009, radius * 0.58], 'metal', { steps: 1 }))
  }
  parts.push(box([x - radius * 0.22, y - radius * 0.55, z], [0.024, radius, 0.042], 'metal', { tilt: -tilt, steps: 1 }))
  // The first duplicated cap faces the driver. Project in the tilted face's plane
  // with +z to the driver's right. A plain hub needs no separate cover or decal.
  const hub = loft([x, y, z], [0.076, 0.115, 0.152], 'hub', 0.034, { axis: 0, lean: -0.4 })
  hub.badgeUV = hub.P.map(([, py, pz], i) => i >= hub.P.length - 16 && i < hub.P.length - 8
    ? [0.5 + (pz - z) / 0.132, 0.5 - (py - y) * Math.hypot(1, 0.4) / 0.132] : null)
  parts.push(hub)
}

function chair(parts, x, y, z, w, height, floor) {
  const lean = 0.22, h = height - 0.17
  const back = (dy) => x - 0.245 + lean * (height - dy)
  const pad = (c, size, slot, r, opts) => parts.push(loft(c, size, slot, r, opts))
  // Recessed riser between two runners, with the adjustment lever below the outer bolster.
  const foot = Math.max(0.05, y - floor - 0.09)
  pad([x + 0.068, floor + foot / 2, z], [0.355, foot, w * 0.64], 'recess', 0.035)
  const hardware = (c, size, slot) => parts.push(box(c, size, slot, { steps: 1 }))
  for (const side of [-1, 1]) {
    const rail = z + side * w * 0.335
    hardware([x + 0.08, floor + 0.018, rail], [0.48, 0.04, 0.046], 'hub')
    hardware([x + 0.08, floor + foot / 2, rail], [0.36, foot, 0.045], 'base')
    hardware([x + 0.082, y - 0.092, z + side * w * 0.485], [0.17, 0.033, 0.035], 'hub')
    hardware([x + 0.115, y - 0.088, z + side * w * 0.514], [0.093, 0.019, 0.012], 'metal')
  }
  hardware([x + 0.54, floor + 0.004, z], [0.472, 0.014, w * 0.92], 'base')
  pad([x + 0.10, y - 0.052, z], [0.505, 0.135, w], 'base', 0.062)
  pad([x + 0.11, y + 0.012, z], [0.46, 0.065, w * 0.67], 'seat', 0.032)
  const spine = { lean, taper: 0.13 }
  pad([back(h / 2), y + h / 2, z], [0.135, h + 0.045, w], 'bolster', 0.052, spine)
  pad([back(h / 2) + 0.06, y + h / 2, z], [0.06, h, w * 0.68], 'seat', 0.027, spine)
  for (const s of [-1, 1]) {
    pad([x + 0.097, y + 0.021, z + s * w * 0.398], [0.461, 0.135, w * 0.22], 'bolster', 0.055, { axis: 2, taper: 0.23 })
    pad([back(h * 0.48) + 0.049, y + h * 0.48, z + s * w * 0.378], [0.194, h * 0.91, w * 0.24], 'bolster', 0.055, { ...spine, axis: 2 })
    parts.push(box([back(h) - 0.014, y + h + 0.046, z + s * 0.065], [0.016, 0.10, 0.016], 'metal', { steps: 1, tilt: 0.216 }))
  }
  pad([back(h + 0.142), y + h + 0.142, z], [0.134, 0.162, w * 0.55], 'seat', 0.048, { lean, taper: 0.08 })
}

// Card coordinates run from latch to hinge and from sill to window. The pull, armrest,
// release and lower pocket all belong to the moving panel, including their brightwork.
function door(parts, side, rear, front, bottom, belt, wall, window) {
  const length = front - rear, height = belt - bottom
  const card = (u, v, depth, w, h, thick, slot, tilt = 0, bevel = false) => {
    const c = [rear + length * u, bottom + v * height, wall - side * depth * 0.68]
    const size = [length * w, height * h, thick * 0.68]
    const p = loft(c, size, slot, Math.min(0.037, height * h / 3), { axis: 2, bevel })
    if (tilt) for (const q of p.P) q[0] += (q[1] - c[1]) * tilt
    // Follow the inward rake of the glass at the belt. Otherwise the shell
    // clamp can push the top of the backing through the insert and latch.
    const rake = Math.min(0.06, (window?.inset ?? 0) * 0.25)
    for (const q of p.P) {
      if (slot === 'card' && (q[2] - wall) * side > -0.03) q[2] += side * 0.035
      else q[2] -= side * rake * (q[1] - bottom) / height
    }
    p.door = side
    parts.push(p)
  }
  // A rubber channel follows the side window rake. Its foot overlaps the cap, and
  // all rails travel with the door. Leave the body pillars and roof in place.
  if (window && window.top > belt + 0.12) {
    const top = window.top - 0.018
    const knee = clamp(window.front, rear + 0.38 * length, front - 0.045)
    const path = [[rear + 0.022, belt - 0.02], [rear + 0.043, top - 0.035],
      [rear + 0.078, top], [knee - 0.043, top], [knee, top - 0.015], [front - 0.027, belt - 0.02]]
    for (let i = 1; i < path.length; i++) {
      const [x, y] = path[i - 1], [a, b] = path[i]
      const p = box([(a + x) / 2, (b + y) / 2, wall], [Math.hypot(a - x, b - y) + 0.016, 0.034, 0.039],
        'cap', { tilt: Math.atan2(b - y, a - x), steps: [1, 1, 1] })
      for (const q of p.P) q[2] -= side * (0.024 + window.inset * (q[1] - belt) / (top - belt))
      p.door = side
      parts.push(p)
    }
  }
  card(0.5, 0.5, 0.042, 1, 1, 0.111, 'card', 0, true)
  card(0.5, 0.935, 0.074, 0.994, 0.14, 0.092, 'cap', 0, true)
  card(0.5, 0.68, 0.104, 0.89, 0.36, 0.024, 'insert', 0.16)
  card(0.5, 0.86, 0.119, 0.87, 0.016, 0.009, 'hub')
  card(0.72, 0.748, 0.12, 0.18, 0.123, 0.017, 'recess', -0.35)
  card(0.727, 0.75, 0.133, 0.116, 0.035, 0.014, 'metal')
  card(0.413, 0.45, 0.121, 0.67, 0.114, 0.105, 'cap', 0, true)
  card(0.631, 0.59, 0.143, 0.059, 0.302, 0.058, 'cap', 0.62, true)
  card(0.631, 0.59, 0.173, 0.024, 0.287, 0.009, 'insert', 0.62)
  card(0.41, 0.217, 0.103, 0.61, 0.204, 0.021, 'recess', -0.4)
  card(0.41, 0.156, 0.124, 0.63, 0.119, 0.058, 'lower', -0.4, true)
  card(0.848, 0.26, 0.106, 0.177, 0.287, 0.021, 'cap', -0.13)
}

function instruments(parts, { xf, top0, middle, floorY, half, eye, sy }) {
  const [ex, ey, ez] = eye
  const block = (c, size, slot) => parts.push(box(c, size, slot, { steps: 1 }))
  const panel = (x, y, z, w, h, d, slot) => parts.push(loft([x, y, z], [d, h, w], slot, 0.022, { axis: 0, bevel: false }))
  const consoleW = Math.min(0.215, Math.abs(ez - middle) * 0.64)
  const end = ex - 0.245, level = sy + 0.087
  parts.push(loft([(xf + end) / 2, (floorY + level) / 2, middle], [xf - end + 0.07, level - floorY, consoleW], 'lower', 0.035))
  parts.push(loft([ex - 0.047, level + 0.045, middle], [0.37, 0.117, consoleW + 0.007], 'insert', 0.035))
  const shift = ex + 0.42 * (xf - ex)
  block([shift, level + 0.002, middle], [0.151, 0.012, consoleW * 0.77], 'metal')
  block([shift, level + 0.009, middle], [0.132, 0.01, consoleW * 0.67], 'recess')
  parts.push(loft([shift, level + 0.059, middle], [0.033, 0.109, 0.033], 'metal', 0.012, { lean: 0.2, bevel: false }))
  parts.push(loft([shift - 0.014, level + 0.124, middle], [0.074, 0.075, 0.065], 'hub', 0.028))
  // Continuous fascia, hooded binnacle, inlaid display and slatted vents.
  block([xf - 0.006, top0 - 0.118, middle], [0.022, 0.025, 1.78 * half], 'metal')
  const stack = Math.max(0.23, top0 - level + 0.02)
  panel(xf - 0.034, top0 - stack / 2, middle, 0.287, stack, 0.096, 'cap')
  panel(xf - 0.087, top0 - 0.119, middle, 0.227, 0.119, 0.018, 'recess')
  panel(xf - 0.098, top0 - 0.119, middle, 0.187, 0.091, 0.007, 'display')
  block([xf - 0.103, top0 - 0.144, middle], [0.004, 0.006, 0.144], 'light')
  for (const s of [-1, 1]) {
    for (const dz of [0.064, half * 0.76]) {
      const z = middle + s * dz, x = xf - (dz < 0.1 ? 0.086 : 0.016)
      panel(x, top0 - 0.041, z, 0.111, 0.062, 0.021, 'metal')
      panel(x - 0.008, top0 - 0.041, z, 0.101, 0.054, 0.015, 'recess')
      for (const dy of [-0.013, 0, 0.013]) block([x - 0.018, top0 - 0.041 + dy, z], [0.007, 0.005, 0.095], 'dash')
    }
    panel(xf - 0.089, top0 - 0.208, middle + s * 0.076, 0.041, 0.041, 0.025, 'metal')
  }
  panel(xf - 0.038, top0 - 0.019, ez, 0.349, 0.128, 0.127, 'dashTop')
  panel(xf - 0.106, top0 - 0.026, ez, 0.304, 0.094, 0.017, 'recess')
  for (const s of [-1, 1]) panel(xf - 0.116, top0 - 0.026, ez + s * 0.073, 0.071, 0.069, 0.008, 'display')
  const wheelX = xf - 0.219, wheelY = Math.max(sy + 0.245, Math.min(ey - 0.272, top0 - 0.025))
  steering(parts, wheelX, wheelY, ez, xf, clamp((half - Math.abs(ez - middle)) * 0.46, 0.133, 0.172))
  return [wheelX, wheelY, ez]
}

export function furnish(spec) {
  const { eye: [ex, ey], sy, before, fronts, rears, floorY, belt, middle, sides, xBack, foot,
    xf, top0, liner = false, opening } = spec
  const half = Math.max(...sides), width = 2 * half + 0.24, front = foot[0] + 0.14
  const parts = []
  const dashTop = (x) => x > foot[0] + 0.02 ? foot[1] + 0.12
    : top0 + (foot[1] - 0.01 - top0) * clamp((x - xf) / Math.max(0.05, foot[0] - xf), 0, 1)
  const length = Math.max(0.3, front - xf)
  parts.push(box([(xBack + front) / 2, floorY - 0.034, middle], [front - xBack + 0.2, 0.068, width], 'floor', { steps: [8, 1, 4] }))
  parts.push(box([xf + length / 2, top0 - 0.017, middle], [length + 0.01, 0.034, width], 'dashTop', { steps: [4, 1, 7], top: x => dashTop(x) + 0.006, clear: 0.006 }))
  let wheel = null
  if (!liner) {
    const toe = floorY + Math.min(0.22, (top0 - floorY) * 0.34)
    parts.push(box([xf + length / 2, (top0 + toe) / 2, middle], [length, top0 - toe, width], 'dash', { steps: [4, 3, 7], top: dashTop, clear: 0.012 }))
    parts.push(box([front - 0.15, toe, middle], [0.34, (toe - floorY) * 2.2, width], 'lower', { steps: [2, 2, 6] }))
    for (const [x, y, z] of fronts) {
      const offset = Math.abs(z - middle)
      const w = Math.min(0.53, offset * 1.44, 2 * (sides[Number(z > middle)] - offset - 0.18))
      chair(parts, x - before, y, z, Math.max(0.24, w), Math.max(0.4, ey - sy), floorY)
    }
    wheel = instruments(parts, { ...spec, half })
  }

  let deck = ex - 0.30
  if (rears.length) {
    const rx = Math.max(...rears.map(s => s[0])) - before, y = rears[0][1]
    const h = Math.min(ey - sy - 0.13, belt + 0.23 - y)
    parts.push(box([rx + 0.085, y - 0.03, middle], [0.45, 0.145, 2 * half], 'seat', { steps: [3, 2, 6] }))
    parts.push(box([rx + 0.07, (floorY + y - 0.08) / 2, middle], [0.41, Math.max(0.04, y - 0.08 - floorY), width], 'base', { steps: [2, 2, 5] }))
    parts.push(box([rx - 0.17, y + h / 2, middle], [0.145, h, 2 * half], 'seat', { tilt: 0.23, steps: [2, 3, 7] }))
    const rests = rears.map(s => s[2])
    if (rests.length === 1) rests.push(...fronts.map(s => s[2]))
    for (const z of rests.filter((z, i) => rests.findIndex(o => Math.abs(o - z) < 0.2) === i)) {
      parts.push(loft([rx - 0.17 - h * 0.115, y + h + 0.065, z], [0.125, 0.16, 0.253], 'bolster', 0.045, { lean: 0.18 }))
    }
    deck = rx - 0.22
  }
  if (deck > xBack) parts.push(box([(deck + xBack) / 2 - 0.05, (floorY + belt - 0.03) / 2, middle],
    [deck - xBack + 0.16, belt - 0.03 - floorY, width], 'card', { steps: [4, 3, 6] }))

  const rear = opening?.rear ?? Math.max(xBack, ex - (rears.length ? 0.346 : 0.426))
  const hinge = opening?.front ?? Math.min(front, ex + 0.75)
  const bottom = opening?.bottom ?? floorY + 0.073
  for (const side of [-1, 1]) {
    const wall = middle + side * sides[Number(side > 0)]
    for (const [a, b] of [[xBack - 0.06, rear], [hinge, front + 0.1]]) {
      if (b <= a) continue
      parts.push(box([(a + b) / 2, (belt + floorY) / 2, wall + side * 0.025], [b - a, belt - floorY, 0.21], 'card', { steps: [4, 2, 1] }))
    }
    parts.push(box([(rear + hinge) / 2, (floorY + bottom) / 2, wall - side * 0.036],
      [hinge - rear, bottom - floorY, 0.18], 'cap', { steps: [4, 1, 2] }))
    parts.push(box([(rear + hinge) / 2, bottom, wall - side * 0.082], [(hinge - rear) * 0.67, 0.006, 0.033], 'hub', { steps: 1 }))
    const jamb = belt - bottom
    parts.push(loft([rear - 0.026, bottom + jamb / 2, wall], [0.076, jamb, 0.146], 'cap', 0.028))
    door(parts, side, rear, hinge, bottom, belt, wall, spec.window)
  }
  return { parts, wheel, layout: rears.length ? 'bench' : 'two-seat', entry: { rear, front: hinge, bottom, belt, halfWidth: half } }
}
