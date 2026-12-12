import { fitCabin } from '../page/living.ts'
import { computeCarPlayScreenLocal } from '../page/carplay.ts'
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { blend, cross, difference, dot, pointAt, unit } from './hero-mesh.mjs'

const GLASS = 1
const CABIN_SHELL = 5

/** Directed pane sockets. Both sides of every source edge share welded IDs. */
function paneLoops({ positions, indices, labels }) {
  const byTail = new Map()
  const sides = new Map()
  const faceNormals = new Map()
  for (let f = 0; f < labels.length; f++) {
    if (labels[f] !== GLASS) continue
    const face = indices.subarray(f * 3, f * 3 + 3)
    const [a, b, c] = Array.from(face, (id) => pointAt(positions, id))
    const n = cross(difference(b, a), difference(c, a))
    for (const id of face) {
      const sum = faceNormals.get(id)
      faceNormals.set(id, sum ? sum.map((x, i) => x + n[i]) : n)
    }
    for (let i = 0; i < 3; i++) {
      const a = face[i], b = face[(i + 1) % 3]
      const key = Math.min(a, b) * (positions.length / 3) + Math.max(a, b)
      if (!sides.delete(key)) sides.set(key, { a, b })
    }
  }
  for (const e of sides.values()) {
    if (!byTail.has(e.a)) byTail.set(e.a, [])
    byTail.get(e.a).push(e)
  }
  const visited = new Set()
  const loops = []
  for (const seed of sides.values()) {
    if (visited.has(seed)) continue
    const ids = []
    let edge = seed
    do {
      visited.add(edge)
      ids.push(edge.a)
      if (edge.b === seed.a) break
      edge = byTail.get(edge.b)?.find((next) => !visited.has(next))
      if (!edge) throw new Error('glass socket has an open perimeter')
    } while (!visited.has(edge))
    const points = ids.map((id) => pointAt(positions, id))
    const centroid = [0, 1, 2].map((axis) => points.reduce((sum, p) => sum + p[axis], 0) / points.length)
    const area = points.reduce((sum, p, i) => {
      const a = difference(p, centroid), b = difference(points[(i + 1) % points.length], centroid)
      return sum.map((v, j) => v + cross(a, b)[j])
    }, [0, 0, 0])
    // Tiny islands in the evidence cannot be used as cabin openings.
    if (Math.hypot(...area) >= 80) loops.push({ points, centroid, area: Math.hypot(...area) / 2, normals: ids.map((id) => unit(faceNormals.get(id))) })
  }
  return loops
}

function resample({ points, normals }, count) {
  const lengths = points.map((p, i) => Math.hypot(...difference(p, points[(i + 1) % points.length])))
  const period = lengths.reduce((a,b) => a+b, 0)
  let cursor = 0, start = 0
  return Array.from({ length: count }, (_, i) => {
    const at = i * period / count
    while (at > start + lengths[cursor]) start += lengths[cursor++]
    const next = (cursor + 1) % points.length
    const t = (at - start) / lengths[cursor]
    return {
      p: blend([points[cursor], points[next]], [1-t, t]),
      n: unit(blend([normals[cursor], normals[next]], [1-t, t])),
    }
  })
}

function fairSocket(samples) {
  return samples.map(({ p, n }, i) => {
    const prev = samples[(i + samples.length - 1) % samples.length]
    const next = samples[(i + 1) % samples.length]
    const shift = difference(blend([prev.p, next.p], [.5,.5]), p)
    const depth = dot(n, shift)
    const tangent = shift.map((v, axis) => v - depth * n[axis])
    const weight = Math.min(.35, .20 / Math.max(Math.hypot(...tangent), 1e-6))
    return {
      p: p.map((v, axis) => v + weight * tangent[axis]),
      n: unit(blend([prev.n,n,next.n], [.20,.60,.20])),
    }
  })
}

function intersection(origin, target, a, b, c) {
  const motion = difference(target, origin)
  const ab = difference(b, a), ac = difference(c, a)
  const h = cross(motion, ac), det = dot(ab, h)
  if (Math.abs(det) < 1e-7) return false
  const s = difference(origin, a), u = dot(s, h) / det
  if (u < 0 || u > 1) return false
  const q = cross(s, ab), v = dot(motion, q) / det
  if (v < 0 || u + v > 1) return false
  const t = dot(ac, q) / det
  return t > 1e-5 && t < 1 - 1e-5
}

/**
 * Seal columns measured off the exterior (#584): each of `columns` (`[x, yTop, yFoot]`, fine cells) stands `inset`
 * cells inside the narrowest outer skin between its foot and top, so it can never poke through the door. The skin at
 * a height is the farthest exterior vertex from the centreline within `reach` cells of x and half a cell of that
 * height; heights with no vertex are skipped. Returns `{ top, foot }` in the hand-numbered form, both at that dz.
 */
export function deriveHeroSeals({ positions }, size, { columns, inset = 2.8, reach = 1.5 }) {
  const midZ = size[2] * 0.5
  const top = [], foot = []
  for (const [x, yTop, yFoot] of columns) {
    const lo = Math.floor(yFoot), hi = Math.ceil(yTop)
    const skin = new Float64Array(hi - lo + 1).fill(-1)
    for (let v = 0; v < positions.length; v += 3) {
      const px = positions[v], py = positions[v + 1]
      if (Math.abs(px - x) > reach || py < lo - 0.5 || py > hi + 0.5) continue
      const k = Math.round(py) - lo, dz = Math.abs(positions[v + 2] - midZ)
      if (dz > skin[k]) skin[k] = dz
    }
    const narrowest = Math.min(...[...skin].filter((d) => d >= 0))
    if (!Number.isFinite(narrowest)) throw new Error(`no exterior skin near seal column x ${x}, y ${yFoot}-${yTop}`)
    const dz = Math.round((narrowest - inset) * 100) / 100
    top.push([x, yTop, dz])
    foot.push([x, yFoot, dz])
  }
  return { top, foot }
}

/** How far each seal column stands inside the exterior skin (negative: it pokes through), top and foot, in cells. */
export function heroSealClearance(exterior, size, seals) {
  return seals.top.map(([x, yTop, dzTop], i) => {
    const [, yFoot, dzFoot] = seals.foot[i]
    const { top: [[, , skin]] } = deriveHeroSeals(exterior, size, { columns: [[x, Math.max(yTop, yFoot), Math.min(yTop, yFoot)]], inset: 0 })
    return Math.round((skin - Math.max(dzTop, dzFoot)) * 100) / 100
  })
}

/**
 * Form rounded inward returns along the reviewed glass sockets in fine cells. `spec` is the car's cabin spec (a hero's
 * `cabin` in sf/hero-vehicles.mjs): how many pane sockets it has (`panes`), whether it takes the D-pillar baffles
 * behind a rear quarter glass (`dPillarBaffles`), whether its windscreen's side returns drop an apron toward the
 * door tops (`windscreenApron`, default true), and its A-pillar / door-card seals (`seals`: five `[x, y, dz]`
 * columns, `top` and `foot`, `dz` out from the centreline). A spec without seals throws: they are the car's own.
 */
export function buildHeroCabin(exterior, { eye, outside, coarse = null, seats, screenAnchor = undefined, spec, entry }) {
  const { panes, dPillarBaffles, windscreenApron = true } = spec ?? {}
  // `seals.columns` (a car without hand numbers): measured off this exterior, `inset` inside its skin.
  const seals = spec?.seals?.columns ? deriveHeroSeals(exterior, outside.size, spec.seals) : spec?.seals
  if (!Number.isInteger(panes) || typeof dPillarBaffles !== 'boolean' || !seals?.top || !seals?.foot) {
    throw new Error(`hero cabin spec needs panes, dPillarBaffles and seals (got ${JSON.stringify(spec ?? null)})`)
  }
  const doorFront = entry ? entry.front * 40 : -Infinity
  const midZ = outside.size[2] * 0.5
  const atDoor = ([x, y, z]) => entry && x >= entry.rear * 40 && x <= doorFront &&
    midZ - z > entry.halfWidth * 24 && y <= entry.belt * 40 + 3
  const loops = paneLoops(exterior)
  if (loops.length < panes) throw new Error(`expected ${panes} pane sockets, found ${loops.length}`)
  const vertices = [], triangles = [], innerRings = []
  // Where each run of triangles came from, so a blocked display ray can say what blocked it.
  const sections = []
  const section = (name) => sections.push({ from: triangles.length, name })
  const profiles = [[0.02, 0.15], [0.05, 0.50], [0.20, 1.05], [0.65, 1.65]]
  const samplesPerLoop = 48
  const cowlReach = [0,1.4,3.1,5.2], cowlDrop = [0,-.85,-.4,2.2]
  const windshield = loops.filter(({centroid}) => Math.abs(centroid[2] - outside.size[2] / 2) < 5)
    .reduce((front, loop) => !front || loop.centroid[0] > front.centroid[0] ? loop : front, null)
  for (const loop of loops) {
    section(`socket ${loop === windshield ? 'windscreen' : `at ${loop.centroid.map((x) => Math.round(x)).join(',')}`}`)
    const samples = fairSocket(resample(loop, samplesPerLoop))
    const base = vertices.length
    innerRings.push(samples.map((_,i) => base + i * profiles.length + profiles.length - 1))
    for (let i = 0; i < samples.length; i++) {
      const { p, n } = samples[i]
      const tangent = unit(difference(samples[(i + 1) % samples.length].p, samples[(i + samples.length - 1) % samples.length].p))
      const rawOutward = unit(cross(tangent, n))
      // On concave rear-quarter glass kinks, ensure the socket return flares outward into the pillar
      // rather than poking a visible C/D-pillar fin inward inside the rear quarter window.
      const isRearQuarter = loop.centroid[0] < 55 && Math.abs(loop.centroid[2] - outside.size[2] * 0.5) > 20
      const radial = difference(p, loop.centroid)
      const outward = isRearQuarter && dot(rawOutward, radial) < 0 ? unit(radial.map((v, axis) => v - dot(radial, n) * n[axis])) : rawOutward
      // A lower front return overlaps the dash and upper door trim. Extend the
      // overlap around the lower A-pillar/beltline junction so zero sidewalk or
      // sky slit peeks between the A-pillar bolster, dash endcap, and door card.
      const cornerApron = loop !== windshield && p[0] > 102 && p[1] < 49.5
        ? Math.max(0, Math.min(1, (49.5 - p[1]) / 4.5, (p[0] - 102) / 8))
        : 0
      // `windscreenApron: false` (a long raked windscreen whose side edges run beside the driver's head, the
      // pious's): its side returns keep their profile instead of dropping into the view out of the door glass.
      const besideDoor = entry && loop !== windshield && p[2] < midZ && p[0] >= entry.rear * 40 && p[0] <= doorFront
      const overlap = besideDoor || (loop === windshield && !windscreenApron) ? 0 : Math.max(cornerApron, Math.max(0, Math.min(1, -outward[1] * 2, (p[0] - 78) / 20)))
      const lowerCowl = loop === windshield
        ? Math.max(0, Math.min(1, (loop.centroid[1] - p[1]) / 6, (p[0] - loop.centroid[0]) / 9)) : 0
      for (const [ring, [across, depth]] of profiles.entries()) {
        const apron = (1 - lowerCowl) * Math.max(0, (depth - 0.5) / 1.15) * overlap
        // Door-side returns also overlap rearward, where the sloped pillar
        // meets the top of the interior door panel.
        const doorOverlap = 4.8 * apron * Math.abs(n[2])
        // Follow the windshield foot laterally, then turn in and down to the dash.
        // The rounded middle lip covers the paint visible through the cowl seam.
        const offset = [doorOverlap + cowlReach[ring] * lowerCowl,
          5.8 * apron + cowlDrop[ring] * lowerCowl, 0]
        const position = p.map((x, axis) => Math.f16round(x + across * outward[axis]
          - (depth + 1.9 * apron) * n[axis] - offset[axis]))
        const facing = n.map((x, axis) => -x - outward[axis] * 0.4)
        if (apron > 0) facing[1] -= 0.75 * apron
        vertices.push({ p: position, n: unit(facing) })
      }
    }
    for (let i = 0; i < samples.length; i++) {
      // The moving card already caps the window. A second fixed lip hangs across the open door.
      if (loop !== windshield && atDoor(blend([samples[i].p, samples[(i + 1) % samples.length].p], [0.5, 0.5]))) continue
      for (let ring = 0; ring < profiles.length - 1; ring++) {
        const a = base + i * profiles.length + ring
        const b = base + ((i + 1) % samples.length) * profiles.length + ring
        triangles.push([a, b, a + 1], [a + 1, b, b + 1])
      }
    }
  }
  // Attach the inner edges of nearby fascia loops across the pillars.
  const joins = []
  const root = innerRings.map((_,i) => i)
  const find = (i) => {
    while (root[i] !== i) i = root[i]
    return i
  }
  for (let i=0; i<innerRings.length; i++) for (let j=i+1; j<innerRings.length; j++) {
    const first = innerRings[i], second = innerRings[j]
    let best = null
    for (let a=0; a<first.length; a++) for (let c=0; c<second.length; c++) {
      const pair = [first[a], first[(a+1)%first.length], second[c], second[(c+1)%second.length]]
      const [p,q,r,s] = pair.map((id) => vertices[id].p)
      const width = Math.max(Math.hypot(...difference(p,s)), Math.hypot(...difference(q,r)))
      if (width > 15) continue
      const normal = blend(pair.map((id) => vertices[id].n), [0.25,0.25,0.25,0.25])
      if (dot(normal,cross(difference(q,p),difference(r,p))) <= 0 ||
          dot(normal,cross(difference(r,p),difference(s,p))) <= 0) continue
      // Penalize long pillar joins whose midpoint intrudes into the mid-height rear quarter window opening
      // so the D-pillar bridge tucks cleanly behind the lower/upper pillar trim instead of peeking inside glass.
      const mid = blend([p, q, r, s], [0.25, 0.25, 0.25, 0.25])
      const inRearQuarterOpening = width > 7.5 && mid[0] > 24 && mid[0] < 50 && mid[1] > 48.5 && mid[1] < 56.5
      const score = width + (inRearQuarterOpening ? 12 : 0)
      if (score >= (best?.score ?? Infinity)) continue
      best = { pair, i, j, width, score }
    }
    if (best) joins.push(best)
  }
  joins.sort((a,b) => a.score-b.score)
  section('pillar joins')
  const used = new Set()
  let joined = 0
  for (const { i, j, pair: [a,b,c,d] } of joins) {
    const x = find(i), y = find(j)
    if (x === y || used.has(a) || used.has(c)) continue
    used.add(a); used.add(c)
    root[x] = y
    joined++
    triangles.push([a,b,c], [a,c,d])
  }
  // Seal the lower-left and lower-right A-pillar / door-card / sill corners down behind the dash endcaps so the
  // driver camera never sees a bright street slit: the car's own seal columns (`seals`), mirrored about the middle.
  for (const side of [-1, 1]) {
    const nIn = unit([-0.32, 0.12, -side * 0.94])
    const base = vertices.length
    const at = ([x, y, dz]) => [x, y, midZ + side * dz].map(Math.f16round)
    section(`seals ${side < 0 ? 'low z' : 'high z'}`)
    // Old closed-cabin seals extend behind the driver's shoulder on some bodies.
    // End the fixed web at the hinge so it cannot span the open door.
    for (const [i, top] of seals.top.entries()) {
      if (side < 0 && Math.min(top[0], seals.foot[i][0]) < doorFront) continue
      vertices.push({ p: at(top), n: nIn }, { p: at(seals.foot[i]), n: nIn })
    }
    for (let i = 0; i < (vertices.length - base) / 2 - 1; i++) {
      const a = base + i * 2, b = base + i * 2 + 1, c = base + (i + 1) * 2, d = base + (i + 1) * 2 + 1
      if (side < 0) triangles.push([a, c, b], [b, c, d])
      else triangles.push([a, b, c], [b, d, c])
    }
    // Opaque interior D-pillar trim baffle tucked behind the rear quarter window Hofmeister kink
    // so studio lights behind the rear hatch never leak as a bright white sliver along the quarter glass edge.
    if (!dPillarBaffles) continue
    section(`D-pillar baffle ${side < 0 ? 'low z' : 'high z'}`)
    const dBase = vertices.length
    const dNorm = unit([0.65, -0.15, -side * 0.74])
    const dTop = [
      [36.5, 56.8, midZ + side * 23.0],
      [28.5, 56.4, midZ + side * 22.0],
      [19.5, 55.6, midZ + side * 20.2],
    ]
    const dBot = [
      [36.0, 47.0, midZ + side * 24.8],
      [28.0, 46.8, midZ + side * 24.0],
      [19.2, 46.6, midZ + side * 22.8],
    ]
    for (let i = 0; i < dTop.length; i++) {
      vertices.push({ p: dTop[i].map(Math.f16round), n: dNorm })
      vertices.push({ p: dBot[i].map(Math.f16round), n: dNorm })
    }
    for (let i = 0; i < dTop.length - 1; i++) {
      const a = dBase + i * 2, b = dBase + i * 2 + 1, c = dBase + (i + 1) * 2, d = dBase + (i + 1) * 2 + 1
      if (side < 0) triangles.push([a, c, b], [b, c, d])
      else triangles.push([a, b, c], [b, d, c])
    }
  }
  const size = outside.size.map((v) => v / outside.per)
  const gridForFit = coarse ?? outside
  const fit = fitCabin(size, 0, seats, eye, [gridForFit])
  const per = outside.per
  const toFine = (p) => p.map((x, i) => (x - outside.low[i]) * per)
  // A modular cockpit's display anchor (`record.heroCockpit.screen`) is where the live screen stands.
  const screen = computeCarPlayScreenLocal('suv', { eye, outside: { ...gridForFit, cells: gridForFit.kinds ?? gridForFit.cells }, ...(screenAnchor ? { anchor: screenAnchor } : {}) })
  const eyeFine = toFine(eye)
  // Shift the origin toward the display until the center ray is 40 cm long.
  const center = toFine(screen.center)
  const aim = unit(difference(eyeFine, center))
  const nearEye = center.map((x, i) => x + aim[i] * 4 * per)
  const hits = (a, b) => triangles.some((ids) => intersection(a, b, ...ids.map((id) => vertices[id].p)))
  // Check the finished fixed trim, including joins and seals, across the centre of the entrance.
  if (entry) for (const u of [0.32, 0.5, 0.68]) {
    const x = 40 * (entry.rear + u * (entry.front - entry.rear))
    for (let y = entry.bottom * 40 + 2; y < entry.belt * 40 + 1; y += 0.25) {
      const wall = midZ - entry.halfWidth * 40
      // Stop at the inner face of the trim, short of the instrument panel and sloping windscreen.
      if (hits([x, y, 0], [x, y, wall + 5])) throw new Error(`fixed cabin trim blocks the open door at ${x},${y}`)
    }
  }
  const blockedBy = {}
  const blame = (a, b) => {
    const t = triangles.findIndex((ids) => intersection(a, b, ...ids.map((id) => vertices[id].p)))
    const name = sections.findLast(({ from }) => from <= t)?.name ?? 'unknown'
    blockedBy[name] = (blockedBy[name] ?? 0) + 1
  }
  let clear = 0, rays = 0, clear40Cm = 0, rays40Cm = 0
  for (const origin of [eyeFine, nearEye]) {
    for (let row = 0; row <= 8; row++) for (let column = 0; column <= 12; column++) {
      const u = column / 6 - 1, v = row / 4 - 1
      const target = center.map((x, i) => x + per * (screen.hu[i] * u + screen.hv[i] * v))
      const unobstructed = !hits(origin, target)
      rays++
      if (unobstructed) clear++
      else blame(origin, target)
      if (origin === nearEye) {
        rays40Cm++
        if (unobstructed) clear40Cm++
      }
    }
  }
  const blocked = loops.filter(({ centroid }) => hits(eyeFine, centroid))
  const panesClear = loops.length - blocked.length
  return {
    layer: CABIN_SHELL, part: HERO_PART_ID.COCKPIT, vertices, triangles,
    panesClear, panes: loops.length, clear, rays, clear40Cm, rays40Cm,
    clearEye: clear - clear40Cm, raysEye: rays - rays40Cm, joined, enclosed: fit.enclosed,
    blockedPanes: blocked.map(({ centroid }) => centroid.map((x) => +x.toFixed(1))), blockedBy,
  }
}
