// HMS1 attribute seams and texture transfer for the reviewed Richter exterior.
import { HERO_PART_ID, MAX_HERO_PART_ID } from '../page/hero-limits.mjs'
import { HERO_SUBROLES, blend, cross, difference, dot, heroSurface, pointAt, unit } from './hero-mesh.mjs'

const SIZE = 128
const GUTTER = 2
const CREASE = Math.cos(35 * Math.PI / 180)
// Source samples per incident face when averaging the 322K source normal over a vertex's patch.
const PATCH_STEPS = 2
// Side of the per-pixel exterior surface mask (`surfaceMask`, #584): 16 mask pixels per atlas texel.
const MASK_SIDE = 2048
// Largest coarse-to-source distance (source units, 2.5 cm) at which a mask pixel trusts the source texture.
const MASK_MAX_GAP = 0.1
// Minimum chart-projection depth excess (cells, 25 mm) for an overhanging trim face to yield its mask chart spot.
const OVERHANG_GAP = 2.5
// Exterior layer indices checked by hiddenSurfaceFaces (matching HERO_LAYER_ID order).
const LAYER_PAINT = 0, LAYER_TRIM = 2
// How far (mask pixels) a trusted texel's trim spreads over untrusted pixels before they keep their coarse layer.
const MASK_FILL = 48
// Width (mask pixels) of the band beside a paint/trim label border where the 4K texture alone decides trim.
export const MASK_TRIM_BAND = 10
// Inside the band, paint a band clear of any trim label within three bands is the local paint reference, and a
// neighbourhood whose paint and trim references differ by MASK_TRIM_CONTRAST or more draws the border halfway between
// them; with less contrast only a texel clearly darker than the local paint is trim, and with no paint reference the
// fixed 185..115 ramp stands. On bright paint, contrast is also a ratio: a trim reference above MASK_TRIM_RATIO of
// the paint is shaded paint the labels call trim (the steiner's front arch lip: 203 beside 247), not trim, and a
// texel is only "clearly darker" below 0.7 of the paint (#584).
const MASK_TRIM_CONTRAST = 40
// Within MASK_EDGE_COARSE pixels of its chart's edge (about 0.7 cells on a car's side chart) a pixel keeps its coarse
// face's layer, not the texture's: where a sill, a lip or a splitter turns under, the side chart ends and the generated
// texture draws the turn as a thin, ragged dark line on the fold. Read pixel for pixel it put a 0-4 px trim sliver with
// cell-wide black chips and white gaps along the steiner's whole rocker in daylight (#584), while the coarse faces,
// whose border is that edge, draw it smooth (`--no-surface-mask`).
export const MASK_EDGE_COARSE = 4
// ... but only along the sill: the rule is confined to the chart's lower edge between the wheel arches. Applied to every
// chart edge it also redrew the arches, the side intake's outline and the nose, and gave the steiner a white rim round
// its intake (#584). Below SILL_BAND_HEIGHT of the body's height and clear of each arch by SILL_ARCH_CLEARANCE wheel
// radii along its length, an edge pixel is the sill (steiner: y under 10 of 56 cells, x 60-130 of 185).
export const SILL_BAND_HEIGHT = 0.18
export const SILL_ARCH_CLEARANCE = 1.2

/**
 * Where the sill is, as `(x, y) => boolean` over a point in the car's fine cells (x along it, y up): under
 * SILL_BAND_HEIGHT of `size[1]` and between the two axles' arches. `wells` is the posed axles `[{ x, r }, ...]`.
 */
export function sillBand({ wells, size }) {
  if (!Array.isArray(wells) || wells.length < 2) return () => false
  const [front, rear] = [...wells].sort((a, b) => a.x - b.x)
  const from = front.x + front.r * SILL_ARCH_CLEARANCE, to = rear.x - rear.r * SILL_ARCH_CLEARANCE, top = size[1] * SILL_BAND_HEIGHT
  return (x, y) => x > from && x < to && y <= top
}
const MASK_TRIM_RATIO = 0.75
// Narrowest trim island (mask pixels across, about 4 cm on the Richter's side) the mask keeps.
const MASK_TRIM_MIN_SPAN = 16
// `pruneMaskSpecks` defaults: a component spanning fewer than MASK_SPECK_MIN_SPAN pixels is a speck, and one with over
// MASK_SPECK_EDGE_SHARE of its pixels within six of a chart edge is an outline.
const MASK_SPECK_MIN_SPAN = 60
const MASK_SPECK_EDGE_SHARE = 0.5
// Darkness the mask stores (G) at full shut-line coverage.
const MASK_SHUT_GAIN = 1
// Faintest G a gap keeps (the 8% that counts as drawn), and the narrowest drawn gap component (pixels across).
const MASK_SHUT_MIN = 0.08
export const MASK_SHUT_MIN_SPAN = 25
export const HERO_SURFACE_MASK_SIDE = MASK_SIDE

function paintChart({ min, max, rect, projected, sign }, p) {
  return projected(p).map((value, i) => {
    const q = (value - min[i]) / Math.max(0.0001, max[i] - min[i])
    const t = i === 0 && sign < 0 ? 1 - q : q
    return (rect[i] + GUTTER + 0.5 + t * (rect[i + 2] - GUTTER * 2 - 1)) / SIZE
  })
}

function placeCharts(charts) {
  for (let scale = 1; scale >= 0.35; scale -= 0.05) {
    const heights = new Uint8Array(SIZE)
    let placed = 0
    for (const chart of charts) {
      const w = Math.max(8, Math.floor(chart.w * scale)), h = Math.max(8, Math.floor(chart.h * scale))
      let x = -1, y = SIZE
      for (let lo = 0; lo <= SIZE - w; lo++) {
        let top = 0
        for (let i = lo; i < lo + w; i++) top = Math.max(top, heights[i])
        if (top < y && top + h <= SIZE) { x = lo; y = top }
      }
      if (x < 0) break
      heights.fill(y + h, x, x + w)
      chart.rect = [x,y,w,h]
      placed++
    }
    if (placed === charts.length) return
  }
  throw new Error('hero atlas charts do not fit with two-texel gutters')
}

function texture(tex, uv, fallback) {
  if (!tex) return fallback
  const [u, v] = uv
  const x = (u - Math.floor(u)) * tex.width - 0.5
  const y = (v - Math.floor(v)) * tex.height - 0.5
  const ix = Math.floor(x), iy = Math.floor(y)
  const fx = x - ix, fy = y - iy
  const at = (x, y) => {
    const i = ((y + tex.height) % tex.height * tex.width + (x + tex.width) % tex.width) * 4
    return tex.data.subarray(i, i + 3)
  }
  return blend([at(ix,iy), at(ix+1,iy), at(ix,iy+1), at(ix+1,iy+1)], [(1-fx)*(1-fy), fx*(1-fy), (1-fx)*fy, fx*fy])
}

function tangentFrame(points, uv, n) {
  const e = difference(points[1], points[0]), f = difference(points[2], points[0])
  const [u, v] = difference(uv[1], uv[0]), [s, t] = difference(uv[2], uv[0])
  const det = u*t - s*v
  if (Math.abs(det) < 1e-12) return null
  const tangent = e.map((x, i) => (x*t-f[i]*v)/det)
  const bitangent = e.map((x, i) => (f[i]*u-x*s)/det)
  const along = dot(n, tangent)
  const a = unit(tangent.map((x,i) => x - along * n[i]))
  const b = cross(n,a)
  return [a, dot(b,bitangent) < 0 ? b.map((x) => -x) : b, n]
}

/**
 * A face's sub-role from its layer and place. Plates (layer 6): on a car with badges, the rear plate sits below the
 * hatch roundel and every other plate face is a roundel; a car with `badges: false` has no roundels, so its plate
 * faces are the front or rear plate by half (the pious's front plate pocket drew the Richter's roundel).
 */
export function roleOf(layer, point, size, intake = null, badges = null) {
  if (layer === 4) return (point[0] >= size[0] / 2 ? HERO_SUBROLES.LAMP.FL : HERO_SUBROLES.LAMP.RL) + Number(point[2] >= size[2] / 2)
  // Front grille and intakes use procedural louver/honeycomb shading without detailAtlas smear (the cut spec's
  // `intake` box; the Richter's lower intakes by default).
  if (layer === 2 && point[0] > (intake?.minX ?? size[0] - 20) && point[1] < (intake?.maxY ?? 26.5)) return HERO_SUBROLES.TRIM_MATTE.GRILLE_INTAKE
  if (layer === 6 && badges === false) return point[0] < size[0] / 2 ? HERO_SUBROLES.BADGE_PLATE.PLATE_REAR : HERO_SUBROLES.BADGE_PLATE.PLATE_FRONT
  // The rear plate sits below the hatch roundel in the reviewed rest pose.
  if (layer === 6) return point[0] < size[0] / 2 && point[1] < size[1] * .57 ? HERO_SUBROLES.BADGE_PLATE.PLATE_REAR : HERO_SUBROLES.BADGE_PLATE.ROUNDEL
  return 0
}

// Classifier spill can leave an isolated lamp-colored facet far below the
// housing. Fit each optical chart to the largest continuous lens surface, plus
// any peer rear lens sitting side-by-side in the same tail housing (e.g. Furia
// twin round tail lamps) so neither lens stays an unlit reflector (#584).
export function lensComponents(exterior, roles, size, geometricNormals) {
  const byEdge = new Map()
  const parent = new Int32Array(exterior.labels.length).fill(-1)
  const lampRoles = new Uint8Array(exterior.labels.length)
  const centers = new Float64Array(exterior.labels.length * 3)
  const root = (face) => {
    while (parent[face] !== face) {
      parent[face] = parent[parent[face]]
      face = parent[face]
    }
    return face
  }
  const vertexCount = exterior.positions.length / 3
  for (let face = 0; face < exterior.labels.length; face++) {
    if (exterior.labels[face] !== 4) continue
    const ids = exterior.indices.subarray(face * 3, face * 3 + 3)
    const center = blend(Array.from(ids,id => pointAt(exterior.positions,id)),[1/3,1/3,1/3])
    centers[face * 3] = center[0]; centers[face * 3 + 1] = center[1]; centers[face * 3 + 2] = center[2]
    const role = roles[face] || roleOf(4,center,size)
    lampRoles[face] = role
    parent[face] = face
    for (let corner = 0; corner < 3; corner++) {
      const a = ids[corner], b = ids[(corner+1)%3]
      const key = Math.min(a,b)*vertexCount+Math.max(a,b)
      const other = byEdge.get(key)
      if (other === undefined) byEdge.set(key,face)
      else if (lampRoles[other] === role) parent[root(face)] = root(other)
    }
  }

  const area = new Float64Array(parent.length)
  const sumPos = new Float64Array(parent.length * 3)
  const dominant = new Int32Array(5).fill(-1)
  for (let face = 0; face < parent.length; face++) {
    if (parent[face] < 0) continue
    const r = root(face), w = Math.abs(geometricNormals[face][0])
    area[r] += w
    sumPos[r * 3] += centers[face * 3] * w
    sumPos[r * 3 + 1] += centers[face * 3 + 1] * w
    sumPos[r * 3 + 2] += centers[face * 3 + 2] * w
  }
  for (let face = 0; face < parent.length; face++) {
    if (parent[face] !== face) continue
    const role = lampRoles[face]
    if (dominant[role] < 0 || area[face] > area[dominant[role]]) dominant[role] = face
  }
  const kept = new Uint8Array(parent.length)
  for (let face = 0; face < parent.length; face++) {
    if (parent[face] !== face) continue
    const role = lampRoles[face], dom = dominant[role]
    if (!role || dom < 0) continue
    if (face === dom) { kept[face] = 1; continue }
    if (role < HERO_SUBROLES.LAMP.RL || !(area[dom] > 0) || area[face] < 0.45 * area[dom]) continue
    const dx = Math.abs(sumPos[face * 3] / area[face] - sumPos[dom * 3] / area[dom])
    const dy = Math.abs(sumPos[face * 3 + 1] / area[face] - sumPos[dom * 3 + 1] / area[dom])
    const dz = Math.abs(sumPos[face * 3 + 2] / area[face] - sumPos[dom * 3 + 2] / area[dom])
    if (dx <= 4 && dy <= 2.5 && dz <= 12) kept[face] = 1
  }
  return lampRoles.map((role,face) => role && kept[root(face)] ? role : 0)
}

export function chartHeroMesh({ source, exterior, roles, cabin = null, engineBay = null, wheelLiners = null, grille = null, panelRims = null, glb, normalAxes, size, marks, normalSmoothZones = [], badges = null, surfaceMask = false, intake = null, paintFairing = null, trimBands = [] }) {
  const charts = new Map(), vertices = [], tags = []
  const faces = [], groups = new Map()
  const geometricNormals = [], unitNormals = []
  const patchNormals = new Map()
  const exteriorParts = exterior.parts ?? new Uint8Array(exterior.labels.length)
  for (let face = 0; face < exterior.labels.length; face++) {
    const ids = Array.from(exterior.indices.subarray(face * 3, face * 3 + 3))
    const [a,b,c] = ids.map((id) => pointAt(exterior.positions, id))
    const n = cross(difference(b,a), difference(c,a))
    geometricNormals.push(n)
    unitNormals.push(unit(n))
    for (const id of ids) {
      const key = id * 8 + exterior.labels[face]
      const sum = patchNormals.get(key)
      patchNormals.set(key, sum ? sum.map((x,i) => x+n[i]) : n)
    }
  }
  const lensRoles = lensComponents(exterior,roles,size,geometricNormals)
  const shutlineBySide = new Map(marks.filter(({ role }) => role === 'SHUTLINE')
    .map(({ view, line }) => [view === 'left' ? -1 : 1, line]))
  const chartFor = (layer, role, normal, centroid, hidden = false) => {
    let axis = 0
    for (let i = 1; i < 3; i++) if (Math.abs(normal[i]) > Math.abs(normal[axis])) axis = i
    let sign = normal[axis] < 0 ? -1 : 1
    let projected, cylinder = false
    const centerY = size[1] * 0.45, centerZ = size[2] / 2
    if (layer === 2 && role === HERO_SUBROLES.TRIM_MATTE.GRILLE_INTAKE) {
      axis = 0
      sign = centroid[0] < size[0] * 0.5 ? -1 : 1
    } else if (layer === 0 || layer === 2 || layer === 3) {
      const x = centroid[0]
      const end = x < 21 || x > size[0]-20
      if (end) {
        axis = 0
        sign = x < 21 ? -1 : 1
      } else {
        axis = 2
        sign = centroid[2] < centerZ ? -1 : 1
        projected = (p) => [p[0], Math.atan2(p[1]-centerY, (p[2]-centerZ)*sign)]
        cylinder = true
      }
    }
    if (role === HERO_SUBROLES.BADGE_PLATE.ROUNDEL && sign > 0) {
      // The front emblem sits on a sloped boss. Project onto its face.
      projected = ([x,y,z]) => [z, .84*y - .54*x]
      cylinder = false
    }
    const line = layer === 0 && role === HERO_SUBROLES.BODY_PAINT.SHUTLINE ? shutlineBySide.get(sign) : undefined
    if (line) {
      // Unroll the two door charts around the traced shutline. Their UV
      // center stays on the trace even when a face extends beyond its width.
      projected = ([x,y]) => {
        const index = line.findIndex((point, i) => i > 0 && y * 4 >= point[1])
        const [[ax,ay],[bx,by]] = line.slice(index < 0 ? -2 : index-1, index < 0 ? undefined : index+1)
        const t = Math.max(0,Math.min(1,(y*4-ay)/(by-ay)))
        return [x - (ax + t*(bx-ax))/4, y]
      }
      cylinder = false
    }
    // With a surface mask, exterior paint and plain trim share one chart per orientation, so a triangle
    // pair across a paint/trim border meets with no UV seam and the mask draws the border per pixel.
    // A face the shared chart's projection would hide behind another sheet (a wheel-well return under its
    // arch, a door panel behind the mirror) would read that sheet's mask: it takes a chart of its own layer.
    const surface = surfaceMask && role === 0 && (layer === 0 || layer === 2) && !hidden
    const chartLayer = surface ? 0 : layer
    const key = chartLayer * 100 + role * 10 + axis * 2 + (sign > 0 ? 1 : 0) + (hidden ? 1000 : 0)
    let chart = charts.get(key)
    if (!chart) {
      const axes = [[2,1],[0,2],[0,1]][axis]
      // Depth along the projection: with a surface mask, the radius out from an unrolled side's axis; otherwise the
      // distance along the chart's axis. The nearest sheet wins a texel.
      const depth = cylinder && surfaceMask ? (p) => Math.hypot(p[1]-centerY, p[2]-centerZ) : (p) => p[axis]*sign
      chart = { key, layer: chartLayer, role, axis, sign, surface, cylinder, center: [centerY, centerZ], depth,
        projected: projected ?? ((p) => axes.map((i) => p[i])), min: [Infinity,Infinity], max: [-Infinity,-Infinity], area: 0 }
      charts.set(key, chart)
    }
    return chart
  }

  for (let face = 0; face < exterior.labels.length; face++) {
    const ids = Array.from(exterior.indices.subarray(face * 3, face * 3 + 3))
    const points = ids.map((id) => pointAt(exterior.positions, id))
    const n = geometricNormals[face]
    const normal = unitNormals[face]
    const layer = exterior.labels[face]
    const part = exteriorParts[face]
    const centroid = blend(points, [1/3,1/3,1/3])
    const marked = layer === 4 ? lensRoles[face] : roles[face] || roleOf(layer, centroid, size, intake, badges)
    // The mask draws the source's own shut lines per pixel, so the traced seam strip becomes plain paint.
    const role = surfaceMask && layer === 0 && marked === HERO_SUBROLES.BODY_PAINT.SHUTLINE ? 0 : marked
    const region = role || layer === 4
      ? [centroid[0] < size[0] * 0.5 ? -1 : 1,0,0]
      : unit(blend(ids.map((id) => patchNormals.get(id * 8 + layer)), [1/3,1/3,1/3]))
    const chart = chartFor(layer, role, region, centroid)
    faces.push({ ids, points, normal, chart, layer, part, role, region, centroid, area: Math.hypot(...n) * 0.5, fans: [] })
  }
  if (surfaceMask) {
    const hide = (f) => {
      const face = faces[f]
      face.chart = chartFor(face.layer, face.role, face.region, face.centroid, true)
    }
    // Faces the shared projection sees inward, edge-on or from below, and faces it squeezes, take charts of their
    // own first, so they neither take mask pixels nor hide a sheet in the occlusion pass that follows.
    for (const f of offSurfaceFaces(faces, size)) hide(f)
    // A bolt-on (a mirror) and the panel round its foot keep the coarse paint cap and black foot they read cleanly
    // with: the side chart drew the foot's border from the 4K texture as a notch in the cap and a speck on the door.
    for (const island of boltOnIslands({ ...exterior, parts: exteriorParts })) {
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
      for (const f of island) for (const p of faces[f].points) for (let i = 0; i < 3; i++) {
        lo[i] = Math.min(lo[i], p[i] - BOLT_ON_REACH)
        hi[i] = Math.max(hi[i], p[i] + BOLT_ON_REACH)
      }
      // Within BOLT_ON_REACH of the island's own faces, not of its box: a long thin island's box would blank a band.
      faces.forEach((face, f) => {
        if (!face.chart.surface || !face.centroid.every((x, i) => x >= lo[i] && x <= hi[i])) return
        if (island.some((g) => triangleDistance(face.centroid, ...faces[g].points) <= BOLT_ON_REACH)) hide(f)
      })
    }
    for (const f of hiddenSurfaceFaces(faces)) hide(f)
  }
  for (const { chart, points, area, centroid } of faces) {
    chart.area += area
    chart.radius = (chart.radius ?? 0) + area * chart.depth(centroid)
    for (const p of points) for (const [i, value] of chart.projected(p).entries()) {
      chart.min[i] = Math.min(chart.min[i], value)
      chart.max[i] = Math.max(chart.max[i], value)
    }
  }
  for (const [key, chart] of charts) if (!chart.area) charts.delete(key)

  // Two corner unions over the same edges. `parent` joins same-(layer, part) corners below the crease
  // threshold into emitted fans, so every vertex carries the exact partId of its triangles (tags[3] in
  // 0..=31) for per-part culling and HMS1 validation. `shade` ignores part and joins the same corners
  // across front door / rear door / fender borders, so both sides of a part seam get one normal and the
  // seam shows no brightness step.
  const parent = Int32Array.from({ length: faces.length * 3 }, (_, i) => i)
  const shade = Int32Array.from(parent)
  const find = (set, i) => {
    while (set[i] !== i) {
      set[i] = set[set[i]]
      i = set[i]
    }
    return i
  }
  const root = (i) => find(parent, i)
  const vertexCount = exterior.positions.length / 3
  const edges = new Map()
  for (let f = 0; f < faces.length; f++) {
    const { ids, layer, part, normal } = faces[f]
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3
      const key = Math.min(ids[i],ids[j]) * vertexCount + Math.max(ids[i],ids[j])
      const edge = edges.get(key)
      if (!edge) {
        edges.set(key, { f, i, j })
        continue
      }
      const other = faces[edge.f]
      if (other.layer !== layer || dot(other.normal,normal) < CREASE) continue
      shade[find(shade, 3*f+i)] = find(shade, 3*edge.f+edge.j)
      shade[find(shade, 3*f+j)] = find(shade, 3*edge.f+edge.i)
      if (other.part !== part) continue
      parent[root(3*f+i)] = root(3*edge.f+edge.j)
      parent[root(3*f+j)] = root(3*edge.f+edge.i)
    }
  }
  const fans = new Map(), byVertex = new Map(), samples = []
  const shades = new Map()
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f]
    const { layer, part } = face
    for (let i = 0; i < 3; i++) {
      const key = root(3*f+i)
      let fan = fans.get(key)
      if (!fan) {
        const vertex = (face.ids[i] * 8 + layer) * 32 + part
        const shadeKey = find(shade, 3*f+i)
        let group = shades.get(shadeKey)
        if (!group) {
          group = { p: face.points[i], vertex: face.ids[i], layer, sum: [0,0,0], faces: [] }
          shades.set(shadeKey, group)
        }
        fan = { p: face.points[i], layer, part, vertex, group, charts: new Map() }
        fans.set(key, fan)
        byVertex.set(vertex, (byVertex.get(vertex) ?? 0) + 1)
      }
      const n = geometricNormals[f]
      for (let axis = 0; axis < 3; axis++) fan.group.sum[axis] += n[axis]
      fan.group.faces.push(f)
      face.fans.push(fan)
    }
  }
  for (const fan of fans.values()) fan.crease = byVertex.get(fan.vertex) > 1
  // Each group samples the source at its vertex and at PATCH_STEPS points on the way to every incident
  // face centroid. Averaging them over the vertex's own patch filters the source's micro-noise to the
  // reduced mesh's density, which a single point sample aliases into torn, faceted bands.
  for (const group of shades.values()) {
    group.normal = dot(group.sum, group.sum) > 1e-12 ? unit(group.sum) : [1, 0, 0]
    group.samples = [[group.p, group.normal, 1]]
    for (const f of group.faces) {
      const { points } = faces[f]
      const centroid = blend(points, [1/3,1/3,1/3])
      const area = Math.hypot(...geometricNormals[f]) * 0.5
      for (let k = 1; k <= PATCH_STEPS; k++) {
        const t = k / PATCH_STEPS
        group.samples.push([blend([group.p, centroid], [1 - t, t]), unitNormals[f], area / PATCH_STEPS])
      }
    }
    for (const [p, n] of group.samples) samples.push(...p, ...n, group.layer)
  }

  const lookup = heroSurface(source.positions, source.indices, source.labels)
  const matches = lookup(Float32Array.from(samples), CREASE)
  const axes = Array.from({length:3}, (_,i) => normalAxes.subarray(i*3,i*3+3))
  const sourceCorners = (index) => Array.from(source.indices.subarray(index*3, index*3+3))
  const sourceUV = (ids) => ids.map((i) => Array.from(glb.uvs.subarray(i*2, i*2+2)))
  const normalAt = (ids, bary, fallback) => {
    const raw = blend(ids.map((i) => pointAt(glb.hero.normals,i)), bary)
    return dot(raw,raw) > 0 ? unit(axes.map((axis) => dot(axis, raw))) : fallback
  }

  // Keep the 322K source normal wherever it agrees with the reduced surface: it carries the shoulder
  // line, hood creases and arch lips that ~42K QEM triangles cannot hold in their facets. Samples past
  // the crease threshold are dropped, and the facet fan normal stands in only where none agree.
  let sampleIndex = 0
  for (const group of shades.values()) {
    const sum = [0,0,0]
    for (const [, , weight] of group.samples) {
      const hit = matches.subarray(sampleIndex, sampleIndex + 5)
      sampleIndex += 5
      if (hit[0] < 0) continue
      const n = normalAt(sourceCorners(hit[0]), hit.subarray(1,4), null)
      if (!n || dot(n, group.normal) < CREASE) continue
      for (let axis = 0; axis < 3; axis++) sum[axis] += n[axis] * weight
    }
    group.samples = null
    group.transferred = dot(sum, sum) > 1e-12 ? unit(sum) : group.normal
  }
  // Exterior paint keeps the transferred 322K source normals unless its car opts into `paintFairing` below (bilateral
  // Taubin staircased curved tailgate panels into flat blotches and smeared the black door reflection). Smooth each
  // glass pane with GLASS_FAIRING, whose shattered streaks came from the source's own facets.
  {
    const glass = [...shades.values()].filter((group) => group.layer === 1)
    const index = new Map(glass.map((group, k) => [group, k]))
    const links = glass.map(() => new Set())
    for (const face of faces) {
      if (face.layer !== 1) continue
      const ks = face.fans.map((fan) => index.get(fan.group))
      for (const a of ks) for (const b of ks) if (a !== b) links[a].add(b)
    }
    const normals = new Float32Array(glass.length * 3), points = new Float32Array(glass.length * 3), guide = new Float32Array(glass.length * 3)
    glass.forEach((group, k) => { normals.set(group.transferred, k * 3); points.set(group.p, k * 3); guide.set(group.normal, k * 3) })
    const faired = fairNormals({ normals, points, links: links.map((set) => Int32Array.from(set)), ...GLASS_FAIRING, guide })
    glass.forEach((group, k) => { group.transferred = Array.from(faired.subarray(k * 3, k * 3 + 3)) })
  }
  // Paint fairing (#584, opt-in per car): the generated sources' panels carry 5-50 cm waves that the transferred
  // normals keep and black gloss shows as wobbling highlights; a robust local fit straightens them (`fairPaintNormals`).
  if (paintFairing) {
    const list = [...shades.values()], index = new Map(list.map((group, k) => [group, k]))
    const points = new Float32Array(list.length * 3), normals = new Float32Array(list.length * 3)
    const vertex = new Int32Array(list.length), paint = new Uint8Array(list.length)
    list.forEach((group, k) => {
      points.set(group.p, k * 3); normals.set(group.transferred, k * 3)
      vertex[k] = group.vertex; paint[k] = group.layer === 0 ? 1 : 0
    })
    const triangles = new Int32Array(faces.length * 3), faceOk = new Uint8Array(faces.length)
    faces.forEach((face, f) => { face.fans.forEach((fan, k) => { triangles[f * 3 + k] = index.get(fan.group) }); faceOk[f] = face.layer === 0 ? 1 : 0 })
    const { normals: faired } = fairPaintNormals({ points, normals, vertex, paint, faces: triangles, faceOk }, paintFairing === true ? {} : paintFairing)
    list.forEach((group, k) => { if (paint[k]) group.transferred = Array.from(faired.subarray(k * 3, k * 3 + 3)) })
  }
  // Lamp lenses (#584): a lens is one smooth moulding, but the generated sources' lens facets fold and their normals
  // scatter (16 degrees between neighbours on the patrol's tail lamps), which the coated lamp shading drew as crumpled
  // foil. Every rear lamp shade group (tail lamps, bars, reflectors) takes the faired lens normal (`fairLensNormals`).
  // The mesh it fairs is the shade groups', split at CREASE as the drawn normals are, not the exterior's shared
  // vertices: on shared vertices both walls of a moulded ring took one mean normal, and the patrol's twin rings and
  // inner slats faired away into one flat sheet whose wavy reflection drew as a cloudy grey wash. The headlamps keep
  // theirs: their drawn normals carry the projector bowls behind the lens (the Richter's), which the fairing washed
  // into a milky sheen, and no car's headlamp lens has drawn crumpled.
  fairRearLenses(faces, size)
  for (const fan of fans.values()) fan.transferred = fan.group.transferred

  // Optional localized normal fairing zones (e.g. central white front bumper bar between kidneys and lower grille)
  // that gently smooth diagonal QEM facets across painted fascia bars without softening chrome or intake creases.
  for (const zone of normalSmoothZones) {
    const [x0, x1, y0, y1, z0, z1] = zone.bounds
    const inZone = (fan) => fan.layer === zone.layer
      && fan.p[0] >= x0 && fan.p[0] <= x1 && fan.p[1] >= y0 && fan.p[1] <= y1 && fan.p[2] >= z0 && fan.p[2] <= z1
    const zoneFans = new Set()
    for (const fan of fans.values()) if (inZone(fan)) zoneFans.add(fan)
    if (!zoneFans.size) continue
    const adj = new Map()
    for (const { fans: corners } of faces) {
      for (const a of corners) {
        if (!zoneFans.has(a)) continue
        let set = adj.get(a)
        if (!set) { set = new Set(); adj.set(a, set) }
        for (const b of corners) if (b !== a && zoneFans.has(b)) set.add(b)
      }
    }
    for (let pass = 0; pass < (zone.passes ?? 6); pass++) {
      const next = new Map()
      for (const fan of zoneFans) {
        const nbrs = adj.get(fan)
        if (!nbrs?.size) continue
        const sum = fan.transferred.map((x) => x * 0.45)
        for (const other of nbrs) {
          const w = 1 / Math.max(0.6, Math.hypot(...difference(fan.p, other.p)))
          for (let axis = 0; axis < 3; axis++) sum[axis] += other.transferred[axis] * w
        }
        next.set(fan, unit(sum))
      }
      for (const [fan, n] of next) fan.transferred = n
    }
    if (zone.targetNormal && zone.targetBlend > 0) {
      const [tnx, tny, tnz] = zone.targetNormal
      const zSlope = zone.targetZSlope ?? 0
      const midZ = zone.midZ ?? (z0 + z1) * 0.5
      const yMid = (y0 + y1) * 0.5, yHalf = Math.max(0.5, (y1 - y0) * 0.5)
      const zHalf = Math.max(0.5, (z1 - z0) * 0.5)
      for (const fan of zoneFans) {
        const wy = Math.max(0, 1 - Math.abs(fan.p[1] - yMid) / yHalf)
        const wz = Math.max(0, 1 - Math.abs(fan.p[2] - midZ) / zHalf)
        const w = zone.targetBlend * (wy * wy * (3 - 2 * wy)) * (wz * wz * (3 - 2 * wz))
        if (w <= 0) continue
        const target = unit([tnx, tny, tnz + (fan.p[2] - midZ) * zSlope])
        fan.transferred = unit(blend([fan.transferred, target], [1 - w, w]))
      }
    }
  }

  // Match both sides of the roundel seam to the receiving panel. Its
  // raised source boss has bevel normals that would outline the polygon.
  // A spec with `badges: false` (no roundels) bends nothing; with none it keeps the Richter's two.
  const roundelPanels = badges === false ? [null, null] : [
    { center: badges?.front?.centre ?? [182.65,37.8,46], normal: unit(badges?.front?.normal ?? [.38,.925,0]) },
    { center: badges?.rear?.centre ?? [3.64,43.06,46], normal: unit(badges?.rear?.normal ?? [-.98,-.20,0]) },
  ]
  const badgeFans = new Set(faces.filter(({chart}) => chart.role === HERO_SUBROLES.BADGE_PLATE.ROUNDEL).flatMap(({fans}) => fans))
  for (const fan of fans.values()) {
    if (fan.layer !== 0 && !badgeFans.has(fan)) continue
    const panel = roundelPanels[Number(fan.p[0] < size[0] * .5)]
    if (!panel) continue
    const radius = Math.hypot(...difference(fan.p,panel.center))
    const t = Math.min(1, Math.max(0, (5.5 - radius) / 2.7))
    const weight = badgeFans.has(fan) ? 1 : t*t*(3-2*t)
    if (weight > 0) fan.transferred = unit(blend([fan.transferred,panel.normal],[1-weight,weight]))
  }

  // Texels go by area, weighted toward the shared paint/trim charts, whose 16x mask draws every border the eye
  // meets, and away from the charts of faces the mask leaves out (underbody, inner walls), which keep a coarse layer.
  // Weighted 2.5 and 0.3 over 11K texels, the Richter's side charts get 1.08x the mask pixels along the car and
  // 1.25-1.29x per radian up it of the area-only 10K split (#584). A bake without a mask keeps that split.
  const weight = (c) => c.area * (c.surface ? 2.5 : c.key >= 1000 ? 0.3 : 1)
  const totalArea = [...charts.values()].reduce((sum,c) => sum + weight(c), 0)
  const ordered = [...charts.values()]
  for (const chart of ordered) {
    if (chart.layer === 0 && chart.role === HERO_SUBROLES.BODY_PAINT.SHUTLINE) {
      const span = Math.max(Math.abs(chart.min[0]),Math.abs(chart.max[0]))
      chart.min[0] = -span
      chart.max[0] = span
    }
    const dx = chart.max[0] - chart.min[0], dy = chart.max[1] - chart.min[1]
    // A shared paint/trim side chart is unrolled by angle, so its v extent is radians: size it by its arc length
    // (the angle times its area-weighted radius) or the mask gets a third of the pixels up the side that it gets
    // along it. Area over length undercounts it by every window the chart leaves to the glass.
    const metric = chart.surface && chart.cylinder ? dx / Math.max(dy * chart.radius / chart.area, 1e-5) : dx / Math.max(dy, 1e-5)
    const ratio = Math.max(1/3, Math.min(3, metric))
    const budget = weight(chart) / totalArea * (surfaceMask ? 11000 : 10000)
    chart.w = Math.min(92, Math.max(9, Math.round(Math.sqrt(budget * ratio) + 4)))
    chart.h = Math.min(92, Math.max(9, Math.round(Math.sqrt(budget / ratio) + 4)))
  }
  ordered.sort((a,b) => b.h-a.h || b.w-a.w || a.key-b.key)
  placeCharts(ordered)
  const texels = new Array(SIZE * SIZE)
  const texelSamples = []
  const unmarked = new Map()

  const maskFaces = []
  for (const { points, normal, chart, layer, part, fans: corners } of faces) {
    const { role } = chart
    const uv = points.map((p) => paintChart(chart,p))
    if (chart.surface) maskFaces.push({ points, normal, uv, layer, part, chart })
    const indices = corners.map((fan, i) => {
      let index = fan.charts.get(chart.key)
      if (index === undefined) {
        index = vertices.length / 8
        vertices.push(...points[i], ...fan.transferred, ...uv[i])
        tags.push(layer, Number(fan.crease), role, part)
        if (fan.charts.size) {
          tags[index * 4 + 1] |= 2
          for (const other of fan.charts.values()) tags[other * 4 + 1] |= 2
        }
        fan.charts.set(chart.key,index)
      }
      return index
    })
    const localUv = uv.map((p) => p.map((x) => Math.round(x * 65535)))
    const [[u0,v0],[u1,v1],[u2,v2]] = localUv
    const resolvedRole = role && (u1-u0)*(v2-v0) === (u2-u0)*(v1-v0) ? 0 : role
    if (resolvedRole !== role) {
      for (let i = 0; i < indices.length; i++) {
        const original = indices[i]
        let index = unmarked.get(original)
        if (index === undefined) {
          index = vertices.length / 8
          vertices.push(...vertices.slice(original * 8, original * 8 + 8))
          tags.push(layer, 2, resolvedRole, part)
          unmarked.set(original,index)
        }
        indices[i] = index
      }
    }
    const key = layer * 10 + resolvedRole
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(...indices)

    const projected = uv.map((p) => p.map((x) => x * SIZE - 0.5))
    const [a,b,c] = projected
    const edge = (a,b,c) => (b[0]-a[0]) * (c[1]-a[1]) - (b[1]-a[1]) * (c[0]-a[0])
    const area = edge(a,b,c)
    if (Math.abs(area) < 1e-9) continue
    const x0 = Math.ceil(Math.min(a[0],b[0],c[0])), x1 = Math.floor(Math.max(a[0],b[0],c[0]))
    const y0 = Math.ceil(Math.min(a[1],b[1],c[1])), y1 = Math.floor(Math.max(a[1],b[1],c[1]))
    for (let y=y0; y<=y1; y++) for (let x=x0; x<=x1; x++) {
      const p = [x,y], texel = y * SIZE + x
      const bary = [edge(b,c,p)/area, edge(c,a,p)/area, edge(a,b,p)/area]
      if (bary.some((v) => v < -1e-5)) continue
      const point = blend(points, bary)
      const depth = chart.depth(point)
      if (texels[texel]?.depth >= depth) continue
      texels[texel] = { point, normal, depth, layer, points, uv }
    }
  }
  for (const sample of texels) if (sample) texelSamples.push(...sample.point, ...sample.normal, sample.layer)
  const texelHits = lookup(Float32Array.from(texelSamples), CREASE)
  const atlas = new Uint8Array(SIZE * SIZE * 4)
  for (let i = 0; i < atlas.length; i+=4) atlas.set([128,128,128,255],i)
  const albedos = new Float32Array(SIZE * SIZE)
  const distributions = Array.from({ length: 7 }, () => [])
  let hitIndex = 0
  const linear = (v) => v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4
  for (let i=0; i<texels.length; i++) {
    const sample = texels[i]
    if (!sample) continue
    const face = texelHits[hitIndex], bary = texelHits.subarray(hitIndex+1, hitIndex+4)
    hitIndex += 5
    if (face < 0) continue
    const ids = sourceCorners(face)
    const uv = sourceUV(ids)
    const uvPoint = blend(uv, bary)
    let nx = 0, ny = 0
    if (sample.layer > 1) {
      const n = normalAt(ids,bary,sample.normal)
      const sourceFrame = tangentFrame(ids.map((id) => pointAt(source.positions,id)),uv,n)
      const chartFrame = tangentFrame(sample.points,sample.uv,n)
      const material = glb.hero.materials[source.materials[face]]
      const scale = material?.material.normalTexture?.scale ?? 1
      const normalPixel = texture(material?.normalTex,uvPoint,[127.5,127.5,255])
      const tangentNormal = unit(normalPixel.map((v,i) => (v / 127.5 - 1) * (i < 2 ? scale : 1)))
      nx = tangentNormal[0]
      ny = tangentNormal[1]
      if (sourceFrame && chartFrame) {
        const world = blend(sourceFrame,tangentNormal)
        nx = dot(world, chartFrame[0])
        ny = dot(world,chartFrame[1])
      }
    }
    const rough = texture(glb.mrTex,uvPoint,[0,128,0])[1]
    const [r,g,b] = texture(glb.baseTex,uvPoint,[255,255,255])
    const albedo = linear((0.213*r + 0.715*g + 0.072*b)/255)
    const byte = (v) => Math.round(Math.max(0,Math.min(255,v)))
    const paintRough = sample.layer === 0 ? 128 + (rough - 128) * 0.35 : rough
    atlas.set([byte((nx+1)*127.5), byte((ny+1)*127.5), byte(paintRough), 255],i*4)
    albedos[i] = albedo
    distributions[sample.layer].push(albedo)
  }

  const baseline = distributions.map((values) => {
    values.sort((a,b) => a-b)
    return Math.max(0.003, values[values.length >> 1] ?? 1)
  })
  for (let i=0; i<texels.length; i++) if (texels[i]) {
    const { layer } = texels[i]
    const value = Math.min(1, 0.85 * albedos[i] / baseline[layer])
    // Keep subtle paint variation while preventing the projected source
    // texture from coloring the region around a separately charted seam.
    atlas[i*4+3] = Math.round((layer === 0 ? 0.85 + (value - 0.85) * 0.2 : value) * 255)
  }

  // Extend the nearest rasterized texel to the chart's padding and subpixel gaps.
  // Each chart owns its complete two-texel border, including at atlas edges.
  for (const { rect: [left, bottom, w, h] } of ordered) {
    const seeds = []
    for (let y=bottom; y<bottom+h; y++) for (let x=left; x<left+w; x++) {
      if (texels[y*SIZE+x]) seeds.push([x,y])
    }
    if (!seeds.length) continue
    for (let y=bottom; y<bottom+h; y++) for (let x=left; x<left+w; x++) {
      const i = y*SIZE+x
      if (texels[i]) continue
      let nearest = -1, distance = Infinity
      for (const [sx,sy] of seeds) {
        const d = (sx-x)**2 + (sy-y)**2
        if (d < distance) { nearest = sy*SIZE+sx; distance = d }
      }
      atlas.copyWithin(i*4, nearest*4, nearest*4+4)
    }
  }

  const mask = surfaceMask && maskFaces.length
    ? rasterSurfaceMask({ maskFaces, source, glb, size, trimBands, shutLines: heroShutLines({ ...exterior, parts: exteriorParts, visible: faces.map(({ chart }) => chart.surface) }) })
    : null

  const appendExtra = (extra, defaultFlags = 0) => {
    if (!extra || !extra.triangles?.length) return
    const base = vertices.length / 8
    for (const v of extra.vertices) {
      const uv = v.uv ?? [0, 0]
      vertices.push(...v.p, ...v.n, uv[0], uv[1])
      tags.push(v.layer, v.flags ?? defaultFlags, v.sub ?? 0, v.part)
    }
    for (const tri of extra.triangles) {
      const sub = tri.sub ?? 0
      const key = tri.layer * 10 + sub
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(tri.ids[0] + base, tri.ids[1] + base, tri.ids[2] + base)
    }
  }

  // A coarse far exterior (`heroLod1`) charts the shell and the grille alone: no cabin, bay, liners or rims.
  if (cabin) {
    const cabinPart = cabin.part ?? HERO_PART_ID.COCKPIT
    const firstCabinVertex = vertices.length / 8
    const tuckedCabin = tuckHeroCabin(cabin.vertices, exterior, cabin.triangles)
    for (const { p,n } of tuckedCabin) {
      vertices.push(...p,...n,0,0)
      tags.push(cabin.layer,0,0,cabinPart)
    }
    groups.set(cabin.layer*10, cabin.triangles.flatMap((face) => face.map((id) => id+firstCabinVertex)))
  }

  // Continuous wheel-house arch liners (double-sided flag=4 so solid from every low angle), 3D engine bay, and parametric 3D grille.
  appendExtra(wheelLiners, 4)
  appendExtra(engineBay, 0)
  appendExtra(grille, 0)
  // Panel rim return flanges: double-sided (flags = 4) TRIM_MATTE walls tucked under each panel border.
  appendExtra(panelRims, 4)

  const ranges = [], indices = [], layers = Array.from({ length: 7 }, () => ({ triangles: 0, vertices: 0 }))
  const parts = new Array(MAX_HERO_PART_ID + 1).fill(0)
  for (const [key, group] of [...groups].sort(([a],[b]) => a-b)) {
    const layer = Math.floor(key / 10)
    layers[layer].triangles += group.length / 3
    ranges.push(indices.length,group.length,layer,key%10)
    for (let i = 0; i < group.length; i += 3) {
      const a = group[i], b = group[i + 1], c = group[i + 2]
      indices.push(a, b, c)
      parts[tags[a * 4 + 3]]++
    }
  }
  for (let i=0; i<tags.length; i+=4) layers[tags[i]].vertices++
  if (vertices.length / 8 > 65535) throw new Error('hero mesh exceeds 16-bit indices')
  const detailCharts = ordered.filter((chart) => chart.role).map(({ layer, role, rect: [x,y,w,h] }) => [
    layer, role, (x + GUTTER + 0.5) / SIZE, (y + GUTTER + 0.5) / SIZE,
    (w - GUTTER * 2 - 1) / SIZE, (h - GUTTER * 2 - 1) / SIZE,
  ])
  return {
    detailCharts,
    vertices: Float32Array.from(vertices),
    tags: Uint8Array.from(tags),
    ranges: Uint32Array.from(ranges),
    indices: Uint16Array.from(indices),
    atlas, layers, parts,
    ...(mask ? { surfaceMask: mask } : {}),
  }
}

/** Distance from `p` to the triangle `a b c` (Ericson, Real-Time Collision Detection 5.1.5). */
export function triangleDistance(p, a, b, c) {
  const ab = difference(b, a), ac = difference(c, a), ap = difference(p, a)
  const d1 = dot(ab, ap), d2 = dot(ac, ap)
  const at = (q) => Math.hypot(...difference(p, q))
  if (d1 <= 0 && d2 <= 0) return at(a)
  const bp = difference(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp)
  if (d3 >= 0 && d4 <= d3) return at(b)
  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return at(a.map((x, i) => x + ab[i] * d1 / (d1 - d3)))
  const cp = difference(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp)
  if (d6 >= 0 && d5 <= d6) return at(c)
  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return at(a.map((x, i) => x + ac[i] * d2 / (d2 - d6)))
  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const t = (d4 - d3) / ((d4 - d3) + (d5 - d6))
    return at(b.map((x, i) => x + (c[i] - x) * t))
  }
  const denom = 1 / (va + vb + vc), v = vb * denom, w = vc * denom
  return at(a.map((x, i) => x + ab[i] * v + ac[i] * w))
}

// A part island touching a single other part and under this share of that part's area is bolted onto it.
const BOLT_ON_SHARE = 0.1
// A smaller island (square cells) is a reduction crumb on a seam, not a part.
const BOLT_ON_MIN_AREA = 4
// How far from a bolt-on's faces (cells) the panel round its foot keeps its coarse layers.
const BOLT_ON_REACH = 1.5

/**
 * Bolt-on islands, each a list of faces: an edge-connected component of one panel part that borders exactly one other panel part
 * and has BOLT_ON_MIN_AREA to under BOLT_ON_SHARE of that part's area (the Richter's mirrors: 100 cells of body shell on 1,586 of door).
 */
export function boltOnIslands({ positions, indices, labels, parts }) {
  const faces = labels.length, vertexCount = positions.length / 3
  const parent = Int32Array.from({ length: faces }, (_, i) => i)
  const find = (i) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i] }
    return i
  }
  const area = new Float64Array(faces)
  for (let f = 0; f < faces; f++) {
    const [a, b, c] = [0, 1, 2].map((k) => pointAt(positions, indices[f*3+k]))
    area[f] = Math.hypot(...cross(difference(b, a), difference(c, a))) / 2
  }
  const first = new Map(), pairs = []
  for (let f = 0; f < faces; f++) for (let k = 0; k < 3; k++) {
    const a = indices[f*3+k], b = indices[f*3+(k+1)%3], key = Math.min(a, b) * vertexCount + Math.max(a, b)
    const other = first.get(key)
    if (other === undefined) { first.set(key, f); continue }
    if (parts[other] === parts[f]) parent[find(other)] = find(f)
    else pairs.push(other, f)
  }
  const partArea = new Map(), islandArea = new Map(), touches = new Map()
  for (let f = 0; f < faces; f++) {
    partArea.set(parts[f], (partArea.get(parts[f]) ?? 0) + area[f])
    islandArea.set(find(f), (islandArea.get(find(f)) ?? 0) + area[f])
  }
  for (let k = 0; k < pairs.length; k += 2) for (const [f, g] of [[pairs[k], pairs[k+1]], [pairs[k+1], pairs[k]]]) {
    if (!touches.has(find(f))) touches.set(find(f), new Set())
    touches.get(find(f)).add(parts[g])
  }
  const islands = new Map()
  for (let f = 0; f < faces; f++) {
    const others = touches.get(find(f))
    if (others?.size !== 1 || !SHUT_PANEL_PARTS.has(parts[f])) continue
    const [host] = others
    const area = islandArea.get(find(f))
    if (!SHUT_PANEL_PARTS.has(host) || area < BOLT_ON_MIN_AREA || area >= BOLT_ON_SHARE * partArea.get(host)) continue
    if (!islands.has(find(f))) islands.set(find(f), [])
    islands.get(find(f)).push(f)
  }
  return [...islands.values()]
}

// How far inside the exterior skin (cells, 12.5 mm) the cabin is set back wherever it reaches it. Four float16 steps at
// x < 128 and four at x >= 128 (0.125 there), so the rounding never puts a vertex back on the skin.
export const CABIN_TUCK = 0.5
// Farthest (cells) the tuck moves one cabin vertex.
export const CABIN_TUCK_MAX = 2
// Rounds of interior checks, and samples per triangle edge (a triangle is checked on a grid of that many steps).
const CABIN_TUCK_ROUNDS = 6
const CABIN_TUCK_GRID = 4

/**
 * Cabin vertices (`{ p, n }`) set back inside the exterior skin wherever the cabin reaches within CABIN_TUCK of it or
 * through it: the windscreen's socket return came out of the A-pillar's side as a dark slash, the cowl return through
 * the cowl valley under the hood's rear edge and the rear window's return out of the tailgate beside the roundel, where
 * the tailgate's skin flickered against it. Every vertex and a grid over every triangle in `triangles` (index triples)
 * is tested, since a flat triangle spanning a concave skin pokes through between corners that sit inside it; a corner
 * moves along the nearest face's inward normal by its share of the deepest request, over a few rounds. A move is halved
 * until the point stays inside its nearest skin (it never crosses a thin pillar into the opposite skin) and never
 * exceeds CABIN_TUCK_MAX. Returns the vertices, with `stats` ({ moved, maxMove, poking }: points still within half the
 * tuck of the skin) on the array.
 */
export function tuckHeroCabin(cabinVertices, exterior, triangles = []) {
  const lookup = heroSurface(exterior.positions, exterior.indices, new Uint8Array(exterior.labels.length))
  // Signed distance (out of the skin) and inward normal of the nearest exterior face for each point.
  const skin = (points) => {
    const queries = new Float32Array(points.length * 7)
    points.forEach((p, k) => queries.set(p, k * 7))
    const hits = lookup(queries, -1)
    return points.map((p, k) => {
      const face = hits[k * 5]
      if (face < 0) return null
      const corners = Array.from(exterior.indices.subarray(face * 3, face * 3 + 3), (id) => pointAt(exterior.positions, id))
      const q = blend(corners, Array.from(hits.subarray(k * 5 + 1, k * 5 + 4)))
      const normal = unit(cross(difference(corners[1], corners[0]), difference(corners[2], corners[0])))
      return { out: dot(difference(p, q), normal), normal }
    })
  }
  const start = cabinVertices.map(({ p }) => [...p])
  const at = start.map((p) => [...p])
  const grid = []
  for (let i = 0; i <= CABIN_TUCK_GRID; i++) for (let j = 0; i + j <= CABIN_TUCK_GRID; j++) {
    grid.push([CABIN_TUCK_GRID - i - j, i, j].map((x) => x / CABIN_TUCK_GRID))
  }
  const samples = () => {
    const list = at.map((_, v) => ({ corners: [v], weights: [1] }))
    for (const ids of triangles) for (const w of grid) {
      if (w.some((x) => x === 1)) continue
      list.push({ corners: ids, weights: w })
    }
    return list
  }
  const points = (list) => list.map(({ corners, weights }) => blend(corners.map((v) => at[v]), weights))
  let poking = 0
  for (let round = 0; round < CABIN_TUCK_ROUNDS; round++) {
    const list = samples()
    const depth = skin(points(list))
    // Per vertex, the deepest move any sample asks of it: the sample's shortfall times the vertex's share of it.
    const request = at.map(() => null)
    list.forEach(({ corners, weights }, k) => {
      const hit = depth[k]
      if (!hit || hit.out <= -CABIN_TUCK * (round ? 0.9 : 1)) return
      const short = hit.out + CABIN_TUCK, peak = Math.max(...weights)
      corners.forEach((v, c) => {
        const amount = short * weights[c] / peak
        if (!request[v] || amount > request[v].amount) request[v] = { amount, normal: hit.normal }
      })
    })
    const asked = request.flatMap((r, v) => r ? [v] : [])
    if (!asked.length) break
    // Halve any move that would leave its point outside the skin it is nearest (through a thin pillar), and cap it.
    let scale = asked.map(() => 1)
    for (let tries = 0; tries < 4; tries++) {
      const proposed = asked.map((v, k) => {
        const { amount, normal } = request[v]
        let move = at[v].map((x, i) => x - amount * scale[k] * normal[i])
        const total = difference(move, start[v]), length = Math.hypot(...total)
        if (length > CABIN_TUCK_MAX) move = start[v].map((x, i) => x + total[i] * CABIN_TUCK_MAX / length)
        return move
      })
      const check = skin(proposed)
      let again = false
      asked.forEach((v, k) => {
        if (scale[k] === 0) return
        if (check[k] && check[k].out > 0) {
          scale[k] = tries === 3 ? 0 : scale[k] / 2
          again = true
        } else {
          at[v] = proposed[k]
          scale[k] = 0
        }
      })
      if (!again) break
    }
  }
  const final = skin(points(samples()))
  poking = final.filter((hit) => hit && hit.out > -CABIN_TUCK / 2).length
  let moved = 0, maxMove = 0
  const out = cabinVertices.map(({ n }, v) => {
    const p = at[v].map((x) => Math.f16round(x))
    const move = Math.hypot(...difference(p, start[v]))
    if (move > 1e-6) { moved++; maxMove = Math.max(maxMove, move) }
    return { p: move > 1e-6 ? p : cabinVertices[v].p, n }
  })
  out.stats = { moved, maxMove, poking }
  return out
}

/**
 * Faces of the shared paint/trim charts that the chart's projection cannot read cleanly, so they keep their coarse
 * layer in a chart of their own: faces turned inward or edge-on to it (cos < 0.25: a wheel-well liner wall, a mirror
 * stalk's underside, a roof rail's inner wall, an undercut lip), the flat trim underbody (down-facing trim in the
 * bottom fifth of the car, which spent a fifth of a side chart's angle on solid trim), and faces the projection
 * squeezes to under 0.3 of their chart's median density.
 */
function offSurfaceFaces(faces, size) {
  const off = []
  const density = new Map()
  const edge = (a,b,c) => (b[0]-a[0]) * (c[1]-a[1]) - (b[1]-a[1]) * (c[0]-a[0])
  faces.forEach((face, f) => {
    const { chart, normal, centroid, layer, points, area } = face
    if (!chart.surface) return
    let facing
    if (chart.cylinder) {
      const dy = centroid[1] - chart.center[0], dz = centroid[2] - chart.center[1]
      facing = (dy * normal[1] + dz * normal[2]) / Math.max(Math.hypot(dy, dz), 1e-6)
    } else {
      facing = normal[chart.axis] * chart.sign
    }
    if (facing < 0.25 || layer === 2 && centroid[1] < size[1] * 0.2 && normal[1] < -0.5) {
      off.push(f)
      return
    }
    // Projected area per world area. The chart's UV map is affine in its projection, so the ratio to the chart's
    // median is the same one the placed UVs would give.
    if (!density.has(chart)) density.set(chart, [])
    density.get(chart).push([f, Math.abs(edge(...points.map((p) => chart.projected(p)))) / Math.max(area * 2, 1e-9)])
  })
  for (const list of density.values()) {
    const typical = list.map(([, d]) => d).sort((a,b) => a-b)[list.length >> 1]
    for (const [f, d] of list) if (d < 0.3 * typical) off.push(f)
  }
  return off
}

/**
 * Faces of the shared paint/trim charts that lose more than 8% of their own pixels to a sheet nearer than 2.5 mm in
 * the chart's projection (rasterized at 1024 x 1024 over each chart's projected extent), or overhanging trim faces
 * sitting more than OVERHANG_GAP (2.5 cells, ~62.5 mm) proud in front of paint: a wheel-well face under its arch
 * would read the fender's mask, and an overhanging mirror bottom would stamp black trim onto the door behind it, so
 * either takes a chart of its own instead. Faces sharing an edge meet at equal depth there, so they never count against
 * each other.
 */
export function hiddenSurfaceFaces(faces) {
  const R = 1024
  const byChart = new Map()
  faces.forEach((face, f) => {
    if (!face.chart.surface) return
    if (!byChart.has(face.chart)) byChart.set(face.chart, [])
    byChart.get(face.chart).push(f)
  })
  const hidden = []
  const edge = (a,b,c) => (b[0]-a[0]) * (c[1]-a[1]) - (b[1]-a[1]) * (c[0]-a[0])
  for (const [chart, list] of byChart) {
    const projected = list.map((f) => faces[f].points.map((p) => chart.projected(p)))
    const min = [Infinity, Infinity], max = [-Infinity, -Infinity]
    for (const tri of projected) for (const p of tri) for (let i = 0; i < 2; i++) {
      min[i] = Math.min(min[i], p[i])
      max[i] = Math.max(max[i], p[i])
    }
    const scale = [0, 1].map((i) => (R - 1) / Math.max(max[i] - min[i], 1e-6))
    const nearest = new Float32Array(R * R).fill(-Infinity)
    const winner = new Int32Array(R * R).fill(-1)
    const overhang = new Uint8Array(list.length)
    const covered = new Int32Array(list.length), beaten = new Int32Array(list.length)
    // Visits every pixel of face k with its depth; keeps the nearest depth and winning face, or counts losses.
    const raster = (k, visit) => {
      const tri = projected[k].map((p) => [(p[0] - min[0]) * scale[0], (p[1] - min[1]) * scale[1]])
      const [a, b, c] = tri
      const area = edge(a, b, c)
      if (Math.abs(area) < 1e-9) return
      const depths = faces[list[k]].points.map((p) => chart.depth(p))
      const x0 = Math.max(0, Math.ceil(Math.min(a[0],b[0],c[0]))), x1 = Math.min(R - 1, Math.floor(Math.max(a[0],b[0],c[0])))
      const y0 = Math.max(0, Math.ceil(Math.min(a[1],b[1],c[1]))), y1 = Math.min(R - 1, Math.floor(Math.max(a[1],b[1],c[1])))
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const p = [x, y]
        const w0 = edge(b,c,p)/area, w1 = edge(c,a,p)/area, w2 = 1 - w0 - w1
        if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue
        visit(y * R + x, depths[0]*w0 + depths[1]*w1 + depths[2]*w2)
      }
    }
    list.forEach((_, k) => raster(k, (i, d) => {
      if (d > nearest[i]) { nearest[i] = d; winner[i] = k }
    }))
    // Pass 1: proud overhanging trim faces (LAYER_TRIM) sitting > OVERHANG_GAP in front of paint (LAYER_PAINT) yield first.
    list.forEach((_, k) => {
      if (faces[list[k]].layer !== LAYER_PAINT) return
      raster(k, (i, d) => {
        const win = winner[i]
        if (win >= 0 && win !== k && faces[list[win]].layer === LAYER_TRIM && nearest[i] > d + OVERHANG_GAP) overhang[win] = 1
      })
    })
    let hadOverhang = false
    for (let k = 0; k < list.length; k++) {
      if (!overhang[k]) continue
      hidden.push(list[k])
      hadOverhang = true
    }
    if (hadOverhang) {
      nearest.fill(-Infinity)
      winner.fill(-1)
      list.forEach((_, k) => {
        if (overhang[k]) return
        raster(k, (i, d) => {
          if (d > nearest[i]) { nearest[i] = d; winner[i] = k }
        })
      })
    }
    // Pass 2: drop remaining faces losing > 8% of their pixels to a nearer face.
    list.forEach((_, k) => {
      if (overhang[k]) return
      raster(k, (i, d) => {
        covered[k]++
        if (nearest[i] > d + MASK_MAX_GAP) beaten[k]++
      })
    })
    list.forEach((f, k) => {
      if (!overhang[k] && covered[k] && covered[k] - beaten[k] < covered[k] * 0.92) hidden.push(f)
    })
  }
  return hidden
}

// Shut lines come from the exterior's own panel-part borders (#584 Wave 6A), not the 4K texture: an edge between two
// opening or breakaway panels (or a panel and the body shell) that meet flush. Bolt-ons, glass, lamps, the bay and the
// cockpit never draw one.
const SHUT_PANEL_PARTS = new Set([HERO_PART_ID.BODY, HERO_PART_ID.FRONT_BUMPER, HERO_PART_ID.REAR_BUMPER, HERO_PART_ID.HOOD,
  HERO_PART_ID.TAILGATE, HERO_PART_ID.DOOR_FL, HERO_PART_ID.DOOR_FR, HERO_PART_ID.DOOR_RL, HERO_PART_ID.DOOR_RR,
  HERO_PART_ID.FENDER_FL, HERO_PART_ID.FENDER_FR])
// Two panels meet flush across a gap; a border folding more than this (a mirror foot on its door) is no gap.
const SHUT_FLUSH = Math.cos(50 * Math.PI / 180)
// A dead-end branch shorter than this (cells) is a reduction spur off a seam, not a gap.
const SHUT_SPUR = 3
// A whole line shorter than this (cells), open or closed, is a stray island border.
const SHUT_MIN_LENGTH = 6
// A closed line shorter than this (cells) rings a bolt-on's foot.
const SHUT_MIN_LOOP = 30
// A line whose median distance to a longer line is under this (cells) is the far side of a sliver.
const SHUT_TWIN = 2
// Resampling step and Gaussian smoothing (cells) that lift the reduction's one-cell zigzag off a part border.
const SHUT_STEP = 0.4
const SHUT_SIGMA = 2
// Half the drawn gap (cells: 0.28 cells is 7 mm on the Richter, about two mask pixels on a side chart).
export const SHUT_HALF_WIDTH = 0.14
// How far off a pixel's tangent plane (cells) a smoothed line may sit and still draw on it.
const SHUT_NORMAL_REACH = 0.6

// A path end leaving a junction within 45 degrees of straight on from another continues it through the junction.
const SHUT_THROUGH = Math.cos(135 * Math.PI / 180)
// Farthest apart (cells) two dead ends heading at each other (cosine above SHUT_ALIGNED) are joined as one gap.
const SHUT_BRIDGE = 8
const SHUT_ALIGNED = 0.9
// Two stretches nearer than SHUT_TWIN that run within 30 degrees of parallel are a sliver's two sides.
const SHUT_PARALLEL = Math.cos(30 * Math.PI / 180)
// Farthest (cells) a line's end moves to meet the line it ends on, and how far back along it (cells) the move eases out.
const SHUT_SNAP_REACH = 1.5
const SHUT_SNAP_FADE = 2

/**
 * Smoothed 3D polylines along the flush borders between exterior panel parts (`SHUT_PANEL_PARTS`) on paint or trim
 * (labels 0 and 2) where at least one side is a face `visible` keeps (all by default; the bake passes the surface
 * mask's own faces, so a border inside a wheel well or under an arch return never draws a ghost onto the panel beside
 * it, while a door's bottom edge rolling under its sill still draws). The border graph
 * drops dead-end spurs under SHUT_SPUR cells, dead-end lines under SHUT_MIN_LENGTH (a connector between two junctions
 * stays whatever its length) and closed junction-free loops under SHUT_MIN_LOOP (a bolt-on's foot). A line runs on
 * through a junction where another leaves it nearly straight, two dead ends heading at each other across under
 * SHUT_BRIDGE cells join, and each line is resampled every SHUT_STEP cells and
 * smoothed by a Gaussian of SHUT_SIGMA cells with its ends held, so a gap runs straight whatever zigzag the reduced
 * triangles take. Where a shorter line runs within SHUT_TWIN of a longer one and nearly parallel to it (the body sliver
 * between a hood's side and its fender) only that stretch goes, and the cut end meets the longer line. A line that ends
 * at a junction is snapped onto the longest line there, so junctions meet with no hook or gap.
 * Returns `[{ points: number[][], closed, parts: [a, b], panels }]`: `parts` is the pair along most of the line and
 * `panels` every part it borders (a line runs on through a junction from one pair of panels to the next).
 */
export function heroShutLines({ positions, indices, labels, parts, visible = null }) {
  const faces = labels.length
  const vertexCount = positions.length / 3
  const P = (i) => [positions[i*3], positions[i*3+1], positions[i*3+2]]
  const normals = new Array(faces)
  for (let f = 0; f < faces; f++) {
    const [a, b, c] = [0, 1, 2].map((k) => P(indices[f*3+k]))
    normals[f] = unit(cross(difference(b, a), difference(c, a)))
  }
  const byEdge = new Map()
  for (let f = 0; f < faces; f++) for (let k = 0; k < 3; k++) {
    const a = indices[f*3+k], b = indices[f*3+(k+1)%3]
    const key = Math.min(a, b) * vertexCount + Math.max(a, b)
    const list = byEdge.get(key)
    if (list) list.push(f)
    else byEdge.set(key, [f])
  }
  const surface = (f) => (labels[f] === 0 || labels[f] === 2) && SHUT_PANEL_PARTS.has(parts[f])
  // Border edges as adjacency lists: vertex -> Map(neighbour -> parts pair).
  const adjacent = new Map()
  const link = (a, b, pair) => {
    if (!adjacent.has(a)) adjacent.set(a, new Map())
    adjacent.get(a).set(b, pair)
  }
  for (const [key, list] of byEdge) {
    if (list.length !== 2) continue
    const [f, g] = list
    if (parts[f] === parts[g] || !surface(f) || !surface(g) || dot(normals[f], normals[g]) < SHUT_FLUSH) continue
    if (visible && !visible[f] && !visible[g]) continue
    const a = Math.floor(key / vertexCount), b = key - a * vertexCount
    const pair = [Math.min(parts[f], parts[g]), Math.max(parts[f], parts[g])]
    link(a, b, pair)
    link(b, a, pair)
  }
  const length = (a, b) => Math.hypot(...difference(P(a), P(b)))
  const unlink = (a, b) => {
    adjacent.get(a)?.delete(b)
    adjacent.get(b)?.delete(a)
    if (adjacent.get(a)?.size === 0) adjacent.delete(a)
    if (adjacent.get(b)?.size === 0) adjacent.delete(b)
  }
  // Walks from `start` through `next` along degree-2 vertices to the first vertex that is not.
  const walk = (start, next) => {
    const path = [start, next]
    while (adjacent.get(path.at(-1))?.size === 2 && path.at(-1) !== start) {
      const [a, b] = adjacent.get(path.at(-1)).keys()
      path.push(a === path.at(-2) ? b : a)
    }
    return path
  }
  const pathLength = (path) => path.slice(1).reduce((sum, v, i) => sum + length(path[i], v), 0)
  for (let changed = true; changed;) {
    changed = false
    for (const v of [...adjacent.keys()]) {
      if (adjacent.get(v)?.size !== 1) continue
      const path = walk(v, adjacent.get(v).keys().next().value)
      const end = adjacent.get(path.at(-1))?.size ?? 0
      if (end >= 3 ? pathLength(path) < SHUT_SPUR : end === 1 && pathLength(path) < SHUT_MIN_LENGTH) {
        for (let k = 1; k < path.length; k++) unlink(path[k-1], path[k])
        changed = true
      }
    }
  }
  const junction = (v) => (adjacent.get(v)?.size ?? 0) >= 3
  const used = new Set()
  const edgeKey = (a, b) => Math.min(a, b) * vertexCount + Math.max(a, b)
  let paths = []
  const collect = (path) => {
    for (let k = 1; k < path.length; k++) used.add(edgeKey(path[k-1], path[k]))
    const pair = adjacent.get(path[0]).get(path[1])
    return { ids: path, closed: false, parts: pair, panels: new Set(pair), length: pathLength(path), through: new Set() }
  }
  for (const [v, next] of adjacent) if (next.size !== 2) {
    for (const n of next.keys()) if (!used.has(edgeKey(v, n))) {
      const path = collect(walk(v, n))
      // A short line with a dead end is a stray island border; a short connector between two junctions is a gap.
      if (path.length >= SHUT_MIN_LENGTH || junction(path.ids[0]) && junction(path.ids.at(-1))) paths.push(path)
    }
  }
  for (const [v, next] of adjacent) for (const n of next.keys()) {
    if (used.has(edgeKey(v, n))) continue
    const path = collect(walk(v, n))
    // A short closed border with no junction is a bolt-on's foot (a mirror on its door), not a panel gap.
    if (path.length >= SHUT_MIN_LOOP) paths.push({ ...path, ids: path.ids.slice(0, -1), closed: true })
  }
  // Continue each line through a junction along the branch nearest straight on, so a gap meeting another at a T keeps
  // its own course instead of bending into the junction's raw vertex.
  const heading = (ids, J) => {
    const seq = ids[0] === J ? ids : [...ids].reverse()
    let k = 1, s = length(seq[0], seq[1])
    while (k < seq.length - 1 && s < 2) s += length(seq[k], seq[++k])
    return unit(difference(P(seq[k]), P(J)))
  }
  const junctions = new Set(paths.flatMap(({ ids, closed }) => closed ? [] : [ids[0], ids.at(-1)]).filter(junction))
  for (const J of junctions) for (;;) {
    const ends = []
    paths.forEach((path, i) => {
      if (path.closed) return
      if (path.ids[0] === J) ends.push({ i, first: true, heading: heading(path.ids, J) })
      if (path.ids.at(-1) === J) ends.push({ i, first: false, heading: heading([...path.ids].reverse(), J) })
    })
    let best = null
    for (let a = 0; a < ends.length; a++) for (let b = a + 1; b < ends.length; b++) {
      const turn = dot(ends[a].heading, ends[b].heading)
      if (turn < SHUT_THROUGH && (!best || turn < best.turn)) best = { a: ends[a], b: ends[b], turn }
    }
    if (!best) break
    const { a, b } = best
    const into = paths[a.i], from = paths[b.i]
    if (a.i === b.i) {
      paths[a.i] = { ...into, ids: into.ids.slice(0, -1), closed: true, through: new Set([...into.through, J]) }
      continue
    }
    const head = a.first ? [...into.ids].reverse() : into.ids
    const tail = b.first ? from.ids : [...from.ids].reverse()
    const merged = {
      ids: [...head, ...tail.slice(1)], closed: false, length: into.length + from.length,
      parts: into.length >= from.length ? into.parts : from.parts, panels: new Set([...into.panels, ...from.panels]),
      through: new Set([...into.through, ...from.through, J]),
    }
    paths = paths.filter((_, i) => i !== a.i && i !== b.i)
    paths.push(merged)
  }
  // Two dead ends of lines sharing a panel, within SHUT_BRIDGE of each other and each heading straight at the other, are
  // one gap the reduction broke (the right front door's bottom edge on the Richter): join them across.
  for (;;) {
    const ends = []
    paths.forEach((path, i) => {
      if (path.closed) return
      for (const first of [true, false]) {
        const v = first ? path.ids[0] : path.ids.at(-1)
        if (!junction(v)) ends.push({ i, first, v, heading: heading(first ? path.ids : [...path.ids].reverse(), v) })
      }
    })
    let best = null
    for (const a of ends) for (const b of ends) {
      if (a.i === b.i) continue
      const gap = difference(P(b.v), P(a.v)), d = Math.hypot(...gap)
      if (!(d > 1e-6 && d < SHUT_BRIDGE) || best && d >= best.d) continue
      const toward = gap.map((x) => x / d)
      if (dot(a.heading, toward) > -SHUT_ALIGNED || dot(b.heading, toward) < SHUT_ALIGNED) continue
      if (![...paths[a.i].panels].some((part) => paths[b.i].panels.has(part))) continue
      best = { a, b, d }
    }
    if (!best) break
    const { a, b, d } = best
    const into = paths[a.i], from = paths[b.i]
    const head = a.first ? [...into.ids].reverse() : into.ids
    const tail = b.first ? from.ids : [...from.ids].reverse()
    paths = paths.filter((_, i) => i !== a.i && i !== b.i)
    paths.push({
      ids: [...head, ...tail], closed: false, length: into.length + d + from.length,
      parts: into.length >= from.length ? into.parts : from.parts, panels: new Set([...into.panels, ...from.panels]),
      through: new Set([...into.through, ...from.through]),
    })
  }
  const smoothed = paths.map(({ ids, closed, parts, panels, through }) => {
    const points = smoothPolyline(ids.map(P), closed)
    return { points, closed, parts, panels, through, ends: closed ? [] : [ids[0], ids.at(-1)].map((v) => junction(v) ? v : -1), length: polylineLength(points) }
  })

  // Clip each line's stretches that twin a longer one (processed first), keeping runs of SHUT_MIN_LENGTH or more.
  smoothed.sort((a, b) => b.length - a.length)
  const kept = []
  for (const line of smoothed) {
    const points = line.closed ? line.points.slice(0, -1) : line.points
    const twin = points.map((p, k) => {
      const along = unit(difference(points[Math.min(k + 1, points.length - 1)], points[Math.max(k - 1, 0)]))
      for (const other of kept) {
        const near = nearestOnPolyline(other.points, p)
        if (near.distance < SHUT_TWIN && Math.abs(dot(along, near.direction)) > SHUT_PARALLEL) return other
      }
      return null
    })
    if (!twin.some(Boolean)) {
      kept.push({ ...line, points, snap: line.ends.map(() => null) })
      continue
    }
    // A closed line starts at a twinned point so that its runs are open.
    const start = line.closed ? twin.findIndex(Boolean) : 0
    const order = points.map((_, k) => (k + start) % points.length)
    if (line.closed) order.push(start)
    let run = []
    const flush = (before, after) => {
      if (run.length > 1 && polylineLength(run.map((k) => points[k])) >= SHUT_MIN_LENGTH) {
        const ends = [before ? -1 : line.ends[0] ?? -1, after ? -1 : line.ends[1] ?? -1]
        kept.push({ ...line, points: run.map((k) => points[k]), closed: false, ends, snap: [before, after] })
      }
      run = []
    }
    let previous = null
    for (const k of order) {
      if (twin[k]) {
        if (run.length) flush(previous, twin[k])
        previous = twin[k]
      } else {
        run.push(k)
      }
    }
    flush(previous, null)
  }
  for (const line of kept) line.length = polylineLength(line.points)

  // Meet each held end with the line it ends on: the twin a clip cut it from, or the longest other line at its junction.
  for (const line of kept) {
    if (line.closed) continue
    for (const [side, target] of line.snap.entries()) {
      let onto = target
      const J = line.ends[side]
      if (!onto && J >= 0) {
        for (const other of kept) {
          if (other === line || !(other.through.has(J) || other.ends.includes(J))) continue
          if (!onto || other.length > onto.length) onto = other
        }
      }
      if (!onto || onto.length < line.length && !target) continue
      const end = side ? line.points.length - 1 : 0
      const near = nearestOnPolyline(onto.points, line.points[end])
      if (!(near.distance > 1e-6 && near.distance < SHUT_SNAP_REACH)) continue
      const shift = difference(near.point, line.points[end])
      let s = 0
      for (let k = end, step = side ? -1 : 1; k >= 0 && k < line.points.length; k += step) {
        if (k !== end) s += Math.hypot(...difference(line.points[k], line.points[k - step]))
        if (s >= SHUT_SNAP_FADE) break
        const t = 1 - s / SHUT_SNAP_FADE, w = t * t * (3 - 2 * t)
        line.points[k] = line.points[k].map((x, i) => x + shift[i] * w)
      }
    }
  }
  // A connector shorter than the gap is wide draws nothing its junction does not.
  return kept.filter(({ points }) => polylineLength(points) >= SHUT_HALF_WIDTH * 2)
    .map(({ points, closed, parts, panels }) => ({ points: closed ? [...points, points[0]] : points, closed, parts, panels: [...panels].sort((a, b) => a - b) }))
}

const polylineLength = (points) => points.slice(1).reduce((sum, p, k) => sum + Math.hypot(...difference(p, points[k])), 0)

/** The nearest point of a polyline to `p`, its distance and the unit direction of the segment it lies on. */
function nearestOnPolyline(points, p) {
  let best = { distance: Infinity, point: points[0], direction: [1, 0, 0] }
  for (let s = 1; s < points.length; s++) {
    const a = points[s-1], ab = difference(points[s], a)
    const t = Math.max(0, Math.min(1, dot(difference(p, a), ab) / Math.max(dot(ab, ab), 1e-12)))
    const q = a.map((x, i) => x + ab[i] * t)
    const distance = Math.hypot(...difference(p, q))
    if (distance < best.distance) best = { distance, point: q, direction: unit(ab) }
  }
  return best
}


/** Resamples a polyline every SHUT_STEP and smooths it by a Gaussian of SHUT_SIGMA (ends held on an open one). */
function smoothPolyline(points, closed) {
  const loop = closed ? [...points, points[0]] : points
  let total = 0
  const at = [0]
  for (let k = 1; k < loop.length; k++) at.push(total += Math.hypot(...difference(loop[k], loop[k-1])))
  const count = Math.max(2, Math.round(total / SHUT_STEP) + (closed ? 0 : 1))
  const step = total / (closed ? count : count - 1)
  const out = []
  for (let k = 0, seg = 1; k < count; k++) {
    const s = Math.min(total, k * step)
    while (seg < loop.length - 1 && at[seg] < s) seg++
    const t = (s - at[seg-1]) / Math.max(at[seg] - at[seg-1], 1e-9)
    out.push(blend([loop[seg-1], loop[seg]], [1 - t, t]))
  }
  // Repeated [1/4, 1/2, 1/4] passes: each adds step^2 / 2 to the variance.
  const passes = Math.round(SHUT_SIGMA * SHUT_SIGMA / (step * step * 0.5))
  let from = out
  for (let pass = 0; pass < passes; pass++) {
    from = from.map((p, k) => {
      if (!closed && (k === 0 || k === from.length - 1)) return p
      const a = from[(k - 1 + from.length) % from.length], b = from[(k + 1) % from.length]
      return p.map((x, i) => x * 0.5 + (a[i] + b[i]) * 0.25)
    })
  }
  return closed ? [...from, from[0]] : from
}

/**
 * Coverage (0..1) of the shut lines at each surface point `points[k*3..]` with unit normal `normals[k*3..]` and
 * footprint `pixel[k]` (cells per mask pixel): a band SHUT_HALF_WIDTH either side of the nearest line, measured in the
 * point's tangent plane so a smoothed line a little off the surface still draws whole, box-filtered by the pixel's
 * width across the line. With `axes` (`axes[k*6..]`: the cells one mask pixel spans along the mask's x, then its y),
 * that width is the pixel's own extent across the line: an end chart's rim squeezes the side of the car into a few
 * pixels, and an isotropic footprint drew a gap there as a row of full dots between empty pixels instead of one fainter
 * continuous line. With `pointParts` (each point's part), a line draws only on the panels it borders (`panels`), never
 * on a sliver of a third part beside it (the body strip behind the hood's rear edge filled whole).
 */
export function shutLineCoverage(lines, points, normals, pixel, axes = null, pointParts = null) {
  const reach = SHUT_HALF_WIDTH + 1
  const grid = new Map()
  const cell = (x) => Math.floor(x / reach)
  const segments = []
  for (const { points: line, panels = null } of lines) for (let k = 1; k < line.length; k++) {
    const a = line[k-1], b = line[k]
    const s = segments.length
    segments.push([a, b, panels])
    for (let x = cell(Math.min(a[0], b[0]) - reach); x <= cell(Math.max(a[0], b[0]) + reach); x++)
      for (let y = cell(Math.min(a[1], b[1]) - reach); y <= cell(Math.max(a[1], b[1]) + reach); y++)
        for (let z = cell(Math.min(a[2], b[2]) - reach); z <= cell(Math.max(a[2], b[2]) + reach); z++) {
          const key = `${x},${y},${z}`
          if (!grid.has(key)) grid.set(key, [])
          grid.get(key).push(s)
        }
  }
  const coverage = new Float32Array(points.length / 3)
  for (let k = 0; k < coverage.length; k++) {
    const p = [points[k*3], points[k*3+1], points[k*3+2]]
    const n = [normals[k*3], normals[k*3+1], normals[k*3+2]]
    const list = grid.get(`${cell(p[0])},${cell(p[1])},${cell(p[2])}`)
    if (!list) continue
    let best = Infinity, nearest = -1
    for (const s of list) {
      const [a, b, panels] = segments[s]
      if (pointParts && panels && !panels.includes(pointParts[k])) continue
      const ab = difference(b, a)
      const t = Math.max(0, Math.min(1, dot(difference(p, a), ab) / Math.max(dot(ab, ab), 1e-12)))
      const v = difference(p, a.map((x, i) => x + ab[i] * t))
      const along = dot(v, n)
      if (Math.abs(along) > SHUT_NORMAL_REACH) continue
      const d = Math.hypot(v[0] - along * n[0], v[1] - along * n[1], v[2] - along * n[2])
      if (d < best) { best = d; nearest = s }
    }
    if (nearest < 0) continue
    let w = pixel[k]
    if (axes) {
      const across = cross(n, unit(difference(segments[nearest][1], segments[nearest][0])))
      const a = axes.subarray(k * 6, k * 6 + 6)
      w = Math.abs(dot(a.subarray(0, 3), across)) + Math.abs(dot(a.subarray(3, 6), across))
    }
    w = Math.max(w, 1e-3)
    // The share of the pixel's width across the line that the band covers.
    coverage[k] = Math.max(0, Math.min(best + w / 2, SHUT_HALF_WIDTH) - Math.max(best - w / 2, -SHUT_HALF_WIDTH)) / w
  }
  return coverage
}

// Glass fairing (#584 Wave 6A): paint fairing (40 bilateral Taubin rounds at 20 degrees) staircased curved
// tailgate panels into blotches and smeared black door reflections, so exterior paint keeps the transferred 322K
// source normals while glass panes (no character lines) keep 80 rounds at 30 degrees.
export const GLASS_FAIRING = Object.freeze({ iterations: 80, lambda: 0.6, mu: -0.63, sigma: 30 })

/**
 * Feature-preserving Taubin fairing of unit normals over a vertex graph (`links[k]`: neighbour indices). Each of
 * `iterations` rounds takes a `lambda` step then a `mu` step (lambda > 0 > mu, |mu| > lambda, so the pair low-passes
 * without the shrinking a plain Laplacian brings) toward the inverse-distance-weighted mean of its neighbours, each
 * weighted by exp(-(angle / sigma degrees)^2 / 2) to its own normal: ripples a few degrees off smooth out, while a
 * neighbour across a crease (more than CREASE off, 35 degrees) never counts and a soft character line much sharper
 * than sigma counts little. With `guide` (the reduced mesh's own facet normals), a neighbour whose guide normal turns
 * more than `lock` degrees from this one's never counts either.
 */
export function fairNormals({ normals, points, links, iterations, lambda, mu, sigma, guide = null, lock = 35 }) {
  const count = links.length
  const locked = Math.cos(lock * Math.PI / 180)
  let from = Float32Array.from(normals)
  const range = 1 / (2 * (sigma * Math.PI / 180) ** 2)
  for (let round = 0; round < iterations * 2; round++) {
    const step = round % 2 ? mu : lambda
    const to = new Float32Array(count * 3)
    for (let k = 0; k < count; k++) {
      const n = from.subarray(k * 3, k * 3 + 3)
      let sx = 0, sy = 0, sz = 0, weight = 0
      for (const j of links[k]) {
        const m = from.subarray(j * 3, j * 3 + 3)
        const c = n[0] * m[0] + n[1] * m[1] + n[2] * m[2]
        if (c < CREASE) continue
        if (guide && guide[k*3] * guide[j*3] + guide[k*3+1] * guide[j*3+1] + guide[k*3+2] * guide[j*3+2] < locked) continue
        const angle = Math.acos(Math.min(1, c))
        const d = Math.hypot(points[j*3] - points[k*3], points[j*3+1] - points[k*3+1], points[j*3+2] - points[k*3+2])
        const w = Math.exp(-angle * angle * range) / Math.max(d, 0.3)
        sx += m[0] * w; sy += m[1] * w; sz += m[2] * w
        weight += w
      }
      let x = n[0], y = n[1], z = n[2]
      if (weight > 0) {
        x += step * (sx / weight - n[0]); y += step * (sy / weight - n[1]); z += step * (sz / weight - n[2])
      }
      const length = Math.hypot(x, y, z) || 1
      to[k * 3] = x / length; to[k * 3 + 1] = y / length; to[k * 3 + 2] = z / length
    }
    from = to
  }
  return from
}

/** Defaults the patrol and the Richter K3 were checked with (vehicle-pipeline skill). */
export const PAINT_FAIRING = Object.freeze({ radius: 12, residualDeg: 4, keepFromDeg: 8, keepDeg: 14, reweights: 3, minNeighbours: 12, creaseDeg: 35, priorDeg: 8 })

/**
 * Fairs every rear lamp lens (layer 4, centroid behind the middle of `size`) on the chart's shade groups (`faces[f]`
 * `{ layer, centroid, fans: [{ group: { p, transferred } }] }`), setting each group's `transferred` normal. The groups
 * are split at creases, so a moulded ring's two walls keep their own normals.
 */
export function fairRearLenses(faces, size, options = LENS_FAIRING) {
  const lens = faces.filter((face) => face.layer === 4 && face.centroid[0] < size[0] / 2)
  const groups = [...new Set(lens.flatMap((face) => face.fans.map((fan) => fan.group)))]
  const index = new Map(groups.map((group, k) => [group, k]))
  const positions = new Float32Array(groups.length * 3)
  groups.forEach((group, k) => positions.set(group.p, k * 3))
  const indices = Uint32Array.from(lens.flatMap((face) => face.fans.map((fan) => index.get(fan.group))))
  const lensNormals = fairLensNormals({ positions, indices, faces: lens.map((_, f) => f) }, options)
  groups.forEach((group, k) => { if (lensNormals.has(k)) group.transferred = lensNormals.get(k) })
}

/**
 * Lamp lenses: the mean's reach in fine cells (a tail lamp is 8-12 cells tall), the facing gate in degrees, and how
 * many times the mean runs (each pass reads the last one's normals). One pass at 8 left the patrol's faired lens
 * wavy enough that a studio strip reflected as blotches; three straighten it while the gate keeps each wall (two at
 * 12 did as well on the patrol but bent a curved lens near its outline).
 */
export const LENS_FAIRING = Object.freeze({ radius: 8, facingDeg: 50, iterations: 3 })

/**
 * Smooth lens normals (#584): every vertex of the given `faces` (triangle ids into `indices`) takes the
 * Gaussian-weighted (sigma radius/2) mean of the unit area normals of the lens vertices within `radius`, reached over
 * the lens faces, counting only those facing within `facingDeg` of the neighbourhood's own mean. Crumpled facets
 * average out; a lens that wraps a corner or turns over a bevel keeps each face apart. A quadric fitted to the
 * positions instead (tried first) bent over the bevels of the steiner's thin tail bar, a few cells tall, and drew
 * white veins across it. With `iterations` above 1 each pass means the last pass's normals. Give it a mesh split at
 * creases (the chart's shade groups): a vertex shared by two walls has one normal. Returns vertex -> normal.
 */
export function fairLensNormals({ positions, indices, faces }, { radius = LENS_FAIRING.radius, facingDeg = LENS_FAIRING.facingDeg, iterations = LENS_FAIRING.iterations } = LENS_FAIRING) {
  const facing = Math.cos(facingDeg * Math.PI / 180)
  const sum = new Map(), adj = new Map()
  for (const f of faces) {
    const ids = [indices[f * 3], indices[f * 3 + 1], indices[f * 3 + 2]]
    const [a, b, c] = ids.map((id) => pointAt(positions, id))
    const n = cross(difference(b, a), difference(c, a))
    for (const id of ids) {
      const s = sum.get(id)
      sum.set(id, s ? s.map((x, i) => x + n[i]) : n)
      if (!adj.has(id)) adj.set(id, new Set())
      for (const other of ids) if (other !== id) adj.get(id).add(other)
    }
  }
  let own = new Map([...sum].map(([v, s]) => [v, unit(s)]))
  const spread = 1 / (2 * (radius / 2) ** 2)
  for (let pass = 0; pass < iterations; pass++) own = lensMeanPass(positions, own, adj, radius, spread, facing)
  return own
}

function lensMeanPass(positions, own, adj, radius, spread, facing) {
  const out = new Map()
  for (const v of own.keys()) {
    const p = pointAt(positions, v)
    const near = [v], seen = new Set(near)
    for (let k = 0; k < near.length; k++) for (const j of adj.get(near[k])) {
      if (seen.has(j)) continue
      seen.add(j)
      const q = pointAt(positions, j)
      if (Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) <= radius) near.push(j)
    }
    const weight = near.map((j) => { const q = pointAt(positions, j); return Math.exp(-((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2) * spread) })
    const mean = (ref) => {
      const n = [0, 0, 0]
      near.forEach((j, k) => {
        const s = own.get(j)
        if (ref && j !== v && s[0] * ref[0] + s[1] * ref[1] + s[2] * ref[2] < facing) return
        for (let i = 0; i < 3; i++) n[i] += s[i] * weight[k]
      })
      return n
    }
    const ref = mean(null)
    const n = Math.hypot(...ref) > 1e-9 ? mean(unit(ref)) : own.get(v)
    out.set(v, Math.hypot(...n) > 1e-9 ? unit(n) : own.get(v))
  }
  return out
}

/**
 * Fairs a per-vertex paint normal field by a robust local fit (#584). Every `paint` group takes the normal of a
 * quadric height field fitted, by weighted least squares on slopes, to the normals of the paint groups within
 * `radius` (fine cells) of it, reached over paint faces only, so the flood stops at glass, trim, lamps and chrome.
 * A quadric holds a panel's own curvature (no flat blotches on a curved tailgate) while waves shorter than about
 * the radius fall out. Neighbours far off the fit are down-weighted on their residual (`residualDeg`, `reweights`
 * passes, the first leaning toward neighbours facing as the centre does by `priorDeg`), so a soft character line
 * beside a vertex never bends it; a vertex far off its own neighbourhood's fit sits on such a feature and keeps its
 * normal: none of it up to `keepFromDeg` off the fit (the waves: a few degrees), all of it from `keepDeg` (a door
 * handle's pocket walls, 15-35 degrees, whose recess shading a softer keep wiped out), smoothly between. Positions
 * never move.
 *
 * points, normals: group positions and unit normals (n x 3); `vertex[i]`: the mesh vertex group i sits on (groups
 * on one corner share it); `paint[i]`: smooth and read group i; `faces`: group triangles, `faceOk[f]` when face f is
 * paint. At each vertex the flood reads the paint group facing most nearly as the centre does, within `creaseDeg`.
 */
export function fairPaintNormals({ points, normals, vertex, paint, faces, faceOk }, options = {}) {
  const { radius, residualDeg, keepFromDeg, keepDeg, reweights, minNeighbours, creaseDeg, priorDeg } = { ...PAINT_FAIRING, ...options }
  const n = points.length / 3, fcount = faces.length / 3
  let vn = 0
  for (let i = 0; i < n; i++) vn = Math.max(vn, vertex[i] + 1)
  const paintFace = (f) => faceOk[f] && paint[faces[f * 3]] && paint[faces[f * 3 + 1]] && paint[faces[f * 3 + 2]]
  // Group areas (a third of each paint face) and the vertex graph over paint faces (CSR, duplicates harmless).
  const area = new Float64Array(n), vdeg = new Int32Array(vn), gdeg = new Int32Array(vn)
  for (let i = 0; i < n; i++) if (paint[i]) gdeg[vertex[i]]++
  for (let f = 0; f < fcount; f++) {
    if (!paintFace(f)) continue
    const a = faces[f * 3], b = faces[f * 3 + 1], c = faces[f * 3 + 2]
    const ux = points[b * 3] - points[a * 3], uy = points[b * 3 + 1] - points[a * 3 + 1], uz = points[b * 3 + 2] - points[a * 3 + 2]
    const vx = points[c * 3] - points[a * 3], vy = points[c * 3 + 1] - points[a * 3 + 1], vz = points[c * 3 + 2] - points[a * 3 + 2]
    const third = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 6
    area[a] += third; area[b] += third; area[c] += third
    vdeg[vertex[a]] += 2; vdeg[vertex[b]] += 2; vdeg[vertex[c]] += 2
  }
  const off = new Int32Array(vn + 1), goff = new Int32Array(vn + 1)
  for (let v = 0; v < vn; v++) { off[v + 1] = off[v] + vdeg[v]; goff[v + 1] = goff[v] + gdeg[v] }
  const adj = new Int32Array(off[vn]), fill = off.slice(0, vn), groupsAt = new Int32Array(goff[vn]), gfill = goff.slice(0, vn)
  for (let i = 0; i < n; i++) if (paint[i]) groupsAt[gfill[vertex[i]]++] = i
  for (let f = 0; f < fcount; f++) {
    if (!paintFace(f)) continue
    for (let k = 0; k < 3; k++) {
      const a = vertex[faces[f * 3 + k]]
      adj[fill[a]++] = vertex[faces[f * 3 + (k + 1) % 3]]
      adj[fill[a]++] = vertex[faces[f * 3 + (k + 2) % 3]]
    }
  }

  const out = Float32Array.from(normals)
  const seen = new Int32Array(vn).fill(-1), queue = new Int32Array(vn)
  const creaseCos = Math.cos(creaseDeg * Math.PI / 180)
  const inv2s = 1 / (2 * Math.tan(residualDeg * Math.PI / 180) ** 2)
  const M = new Float64Array(25), rhs = new Float64Array(5), sol = new Float64Array(5)
  let U = new Float64Array(256), V = new Float64Array(256), GU = new Float64Array(256), GV = new Float64Array(256), W0 = new Float64Array(256), W = new Float64Array(256), C = new Float64Array(256)
  const stats = { paint: 0, fitted: 0, sparse: 0, widened: 0, kept: 0, stamp: 0 }
  for (let i = 0; i < n; i++) {
    if (!paint[i] || !(area[i] > 0)) continue
    stats.paint++
    const px = points[i * 3], py = points[i * 3 + 1], pz = points[i * 3 + 2]
    const nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2]
    // A tangent frame on the centre's own normal.
    const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = 1 - ax
    let t1x = -ay * nz, t1y = ax * nz, t1z = ay * nx - ax * ny
    const l1 = Math.hypot(t1x, t1y, t1z); t1x /= l1; t1y /= l1; t1z /= l1
    const t2x = ny * t1z - nz * t1y, t2y = nz * t1x - nx * t1z, t2z = nx * t1y - ny * t1x
    // Flood within the radius; widen up to twice (by 1.6x) where the reduced mesh is too sparse to fit.
    let m = 0, grown = 0
    for (let reach = radius; ; reach *= 1.6, grown++) {
      const stamp = stats.stamp++, reach2 = reach * reach, spread = 1 / (2 * (reach / 2) ** 2)
      let head = 0, tail = 0
      m = 0
      queue[tail++] = vertex[i]; seen[vertex[i]] = stamp
      while (head < tail) {
        const v = queue[head++]
        let j = -1, best = creaseCos
        for (let e = goff[v]; e < goff[v + 1]; e++) {
          const g = groupsAt[e], c = normals[g * 3] * nx + normals[g * 3 + 1] * ny + normals[g * 3 + 2] * nz
          if (c > best) { best = c; j = g }
        }
        if (j >= 0 && area[j] > 0) {
          if (m === U.length) [U, V, GU, GV, W0, W, C] = [U, V, GU, GV, W0, W, C].map((a) => { const b = new Float64Array(a.length * 2); b.set(a); return b })
          const dx = points[j * 3] - px, dy = points[j * 3 + 1] - py, dz = points[j * 3 + 2] - pz
          const mx = normals[j * 3], my = normals[j * 3 + 1], mz = normals[j * 3 + 2]
          U[m] = dx * t1x + dy * t1y + dz * t1z; V[m] = dx * t2x + dy * t2y + dz * t2z
          GU[m] = -(mx * t1x + my * t1y + mz * t1z) / best; GV[m] = -(mx * t2x + my * t2y + mz * t2z) / best
          W0[m] = area[j] * Math.exp(-(dx * dx + dy * dy + dz * dz) * spread); C[m] = best
          m++
        }
        for (let e = off[v]; e < off[v + 1]; e++) {
          const k = adj[e]
          if (seen[k] === stamp) continue
          seen[k] = stamp
          const g = groupsAt[goff[k]] // any group of k: they share the position
          const ex = points[g * 3] - px, ey = points[g * 3 + 1] - py, ez = points[g * 3 + 2] - pz
          if (ex * ex + ey * ey + ez * ez <= reach2) queue[tail++] = k
        }
      }
      if (m >= minNeighbours || grown >= 2) break
    }
    if (m < minNeighbours) { stats.sparse++; continue }
    if (grown) stats.widened++
    // Slopes of h(u, v) = a u + b v + c u²/2 + d uv + e v²/2: h_u = a + c u + d v, h_v = b + d u + e v.
    // The first pass leans toward neighbours facing as the centre does, so a fit beside a soft character line
    // starts on the centre's own side of it; later passes weigh by residual to the fit alone.
    const prior = 1 / (2 * (priorDeg * Math.PI / 180) ** 2)
    for (let j = 0; j < m; j++) W[j] = W0[j] * Math.exp(-2 * (1 - C[j]) * prior)
    let ok = false
    for (let pass = 0; pass <= reweights; pass++) {
      M.fill(0); rhs.fill(0)
      for (let j = 0; j < m; j++) {
        const u = U[j], v = V[j], w = W[j], gu = GU[j], gv = GV[j]
        // Row u: [1, 0, u, v, 0]; row v: [0, 1, 0, u, v].
        M[0] += w; M[2] += w * u; M[3] += w * v
        M[6] += w; M[8] += w * u; M[9] += w * v
        M[12] += w * u * u; M[13] += w * u * v
        M[18] += w * (v * v + u * u); M[19] += w * u * v
        M[24] += w * v * v
        rhs[0] += w * gu; rhs[1] += w * gv; rhs[2] += w * u * gu; rhs[3] += w * (v * gu + u * gv); rhs[4] += w * v * gv
      }
      for (let r = 0; r < 5; r++) for (let c = 0; c < r; c++) M[r * 5 + c] = M[c * 5 + r]
      const ridge = 1e-6 * (M[0] + M[6] + M[12] + M[18] + M[24])
      M[12] += ridge; M[18] += ridge; M[24] += ridge
      if (!(ok = solveN(M, rhs, sol, 5))) break
      if (pass === reweights) break
      for (let j = 0; j < m; j++) {
        const u = U[j], v = V[j]
        const r = (GU[j] - sol[0] - sol[2] * u - sol[3] * v) ** 2 + (GV[j] - sol[1] - sol[3] * u - sol[4] * v) ** 2
        W[j] = W0[j] * Math.exp(-r * inv2s)
      }
    }
    if (!ok) { stats.sparse++; continue }
    const a = sol[0], b = sol[1]
    let ox = nx - a * t1x - b * t2x, oy = ny - a * t1y - b * t2y, oz = nz - a * t1z - b * t2z
    let l = Math.hypot(ox, oy, oz)
    ox /= l; oy /= l; oz /= l
    // A centre far off its neighbourhood's fit sits on a feature (an arch lip's roll, a character line the crease
    // split kept whole) and keeps its own normal in proportion, so the fit never paints the panel over it.
    const keep = smooth(keepFromDeg, keepDeg, Math.atan(Math.hypot(a, b)) * 180 / Math.PI)
    if (keep > 0.5) stats.kept++
    ox += (nx - ox) * keep; oy += (ny - oy) * keep; oz += (nz - oz) * keep
    l = Math.hypot(ox, oy, oz)
    out[i * 3] = ox / l; out[i * 3 + 1] = oy / l; out[i * 3 + 2] = oz / l
    stats.fitted++
  }
  delete stats.stamp
  return { normals: out, stats }
}

/** Solves the n x n system M x = y (Gaussian elimination, partial pivoting); false when singular. */
function solveN(M, y, x, n) {
  const w = n + 1, A = new Float64Array(n * w)
  for (let r = 0; r < n; r++) { for (let c = 0; c < n; c++) A[r * w + c] = M[r * n + c]; A[r * w + n] = y[r] }
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r * w + c]) > Math.abs(A[p * w + c])) p = r
    if (!(Math.abs(A[p * w + c]) > 1e-12)) return false
    if (p !== c) for (let k = 0; k < w; k++) { const t = A[c * w + k]; A[c * w + k] = A[p * w + k]; A[p * w + k] = t }
    for (let r = 0; r < n; r++) {
      if (r === c) continue
      const f = A[r * w + c] / A[c * w + c]
      if (f) for (let k = c; k < w; k++) A[r * w + k] -= f * A[c * w + k]
    }
  }
  for (let r = 0; r < n; r++) x[r] = A[r * w + n] / A[r * w + r]
  return true
}

const smooth = (lo, hi, x) => {
  const t = Math.max(0, Math.min(1, (x - lo) / (hi - lo)))
  return t * t * (3 - 2 * t)
}

/**
 * Pixels (four-neighbour steps, capped at `max`) from the nearest `seed` pixel, over a `side` x `side` grid where
 * `chart[i]` names each pixel's chart (-1 outside every chart). A neighbour in another chart or outside them all is
 * a seed when `outside` is set (a chart's edge), and a wall otherwise.
 */
export function maskChartDistance({ side, pixels, chart, seed, max, outside = false }) {
  const d = new Uint8Array(side * side).fill(max)
  const steps = (i, visit) => {
    const x = i % side, y = (i - x) / side
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const xx = x + dx, yy = y + dy
      visit(xx < 0 || yy < 0 || xx >= side || yy >= side ? -1 : yy * side + xx)
    }
  }
  // Breadth-first from the seeds (step 0) and the chart's edge pixels (step 1), in step order.
  const ring = Array.from({ length: max + 1 }, () => [])
  for (const i of pixels) {
    if (seed(i)) { d[i] = 0; ring[0].push(i); continue }
    if (!outside || max < 1) continue
    let edge = false
    steps(i, (j) => { if (j < 0 || chart[j] !== chart[i]) edge = true })
    if (edge) { d[i] = 1; ring[1].push(i) }
  }
  for (let step = 0; step < max; step++) {
    for (const i of ring[step]) {
      if (d[i] !== step) continue
      steps(i, (j) => {
        if (j < 0 || chart[j] !== chart[i] || d[j] <= step + 1) return
        d[j] = step + 1
        ring[step + 1].push(j)
      })
    }
  }
  return d
}

/**
 * Trim amount per pixel with a trusted 4K texel (`lum`, sRGB luminance; NaN elsewhere, left 0). The source's
 * paint/trim labels only say where a border may be: more than `band` pixels from any trim-labelled texel is paint
 * (a dark shadow on a door or a mirror cap stays paint), more than `band` from any paint-labelled texel is trim (a
 * bright highlight inside a bumper or diffuser stays trim), and between them the texture's own luminance draws the
 * border, so the labels' facet staircase never shows. Distances stay inside a chart: its edge is a wall, so a thin
 * trim strip against glass or another chart still reads deep. With `coarseTrim` (1 where a pixel's coarse face is
 * trim), a trusted pixel within MASK_EDGE_COARSE of its chart's edge takes that instead of the texture, where
 * `coarseEdge(i)` says that edge is one the coarse faces should draw (the sill, see `sillBand`; there is no default).
 */
export function maskTrim({ side, pixels, chart, lum, trimLabel, coarseTrim = null, coarseEdge = null, band = MASK_TRIM_BAND }) {
  const valid = (i) => !Number.isNaN(lum[i])
  const paintDistance = maskChartDistance({ side, pixels, chart, seed: (i) => valid(i) && !trimLabel[i], max: band })
  const trimLabelDistance = maskChartDistance({ side, pixels, chart, seed: (i) => valid(i) && trimLabel[i] === 1, max: band })
  const trim = new Float32Array(side * side)
  const reach = 3 * band
  for (const i of pixels) {
    if (!valid(i)) continue
    if (trimLabelDistance[i] >= band) { trim[i] = 0; continue }
    if (paintDistance[i] >= band) { trim[i] = 1; continue }
    // The border is drawn against this neighbourhood's own paint and trim, not at a fixed grey: the generated
    // textures shade paint darker toward a sill or under a wing (patrol rocker ~128, steiner wing ~150), and a fixed
    // 185..115 ramp read that shading as trim in a blob round every stray trim-labelled spot (#584 sawtooth). The
    // paint reference is paint a band or more clear of any trim label (paint by the rule above), so a dark window
    // surround the labels half call paint never lowers it.
    const x = i % side, y = (i - x) / side
    let paintSum = 0, paintCount = 0, trimSum = 0, trimCount = 0
    for (let dy = -reach; dy <= reach; dy += 3) for (let dx = -reach; dx <= reach; dx += 3) {
      const xx = x + dx, yy = y + dy
      if (xx < 0 || yy < 0 || xx >= side || yy >= side || dx * dx + dy * dy > reach * reach) continue
      const j = yy * side + xx
      if (chart[j] !== chart[i] || !valid(j)) continue
      if (trimLabel[j]) { trimSum += lum[j]; trimCount++ }
      else if (trimLabelDistance[j] >= band) { paintSum += lum[j]; paintCount++ }
    }
    const paintLum = paintCount ? paintSum / paintCount : NaN, trimLum = trimCount ? trimSum / trimCount : NaN
    if (paintLum - trimLum >= MASK_TRIM_CONTRAST && trimLum <= paintLum * MASK_TRIM_RATIO) {
      const mid = (paintLum + trimLum) / 2, half = Math.max(8, (paintLum - trimLum) * 0.12)
      trim[i] = smooth(mid + half, mid - half, lum[i])
    } else if (paintCount) {
      // The trim labels here look like the paint round them (the label staircase over shaded paint): only a texel
      // clearly darker than that paint is trim.
      trim[i] = smooth(Math.min(paintLum - MASK_TRIM_CONTRAST * 0.6, paintLum * 0.7), Math.min(paintLum - MASK_TRIM_CONTRAST * 1.8, paintLum * 0.5), lum[i])
    } else {
      trim[i] = smooth(185, 115, lum[i])
    }
  }
  // Along the sill's own chart edge the coarse faces draw the border (see MASK_EDGE_COARSE).
  if (coarseTrim && coarseEdge) {
    const edge = maskChartDistance({ side, pixels, chart, seed: () => false, max: MASK_EDGE_COARSE + 1, outside: true })
    for (const i of pixels) if (valid(i) && edge[i] <= MASK_EDGE_COARSE && coarseEdge(i)) trim[i] = coarseTrim[i]
  }
  return trim
}

/**
 * Clears mask specks in place and returns how many it cleared. A component is every eight-connected pixel of one
 * chart with `values > threshold`; it is cleared when its bounding box spans fewer than `minSpan` pixels (a badge
 * letter, a hatch dot, a cowl dash) or when over `edgeShare` of its pixels sit within six of a chart edge
 * (`edgeDistance`): the dark outline the texture draws round a lamp, the glass or a hatch lip, which the per-pixel
 * edge ramp only thins to a line of bumps. A component with any pixel `keep` accepts stays whole; a cleared one
 * takes the fainter pixels touching it along.
 */
export function pruneMaskSpecks({ side, pixels, chart, values, edgeDistance = null, keep = null, threshold = 0.02, minSpan = MASK_SPECK_MIN_SPAN, edgeShare = MASK_SPECK_EDGE_SHARE }) {
  const seen = new Uint8Array(side * side)
  let pruned = 0
  for (const start of pixels) {
    if (seen[start] || !(values[start] > threshold)) continue
    const members = [start]
    seen[start] = 1
    let minX = side, maxX = 0, minY = side, maxY = 0, nearEdge = 0, kept = false
    for (let k = 0; k < members.length; k++) {
      const i = members[k], x = i % side, y = (i - x) / side
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y)
      if (edgeDistance && edgeDistance[i] < 6) nearEdge++
      if (keep && keep(i)) kept = true
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy
        if (xx < 0 || yy < 0 || xx >= side || yy >= side) continue
        const j = yy * side + xx
        if (seen[j] || chart[j] !== chart[i] || !(values[j] > threshold)) continue
        seen[j] = 1
        members.push(j)
      }
    }
    if (!kept && (Math.max(maxX - minX, maxY - minY) < minSpan || nearEdge > members.length * edgeShare)) {
      // With its soft rim: the fainter pixels touching it.
      for (const i of members) {
        const x = i % side, y = (i - x) / side
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy
          if (xx < 0 || yy < 0 || xx >= side || yy >= side) continue
          const j = yy * side + xx
          if (chart[j] === chart[i] && values[j] <= threshold) values[j] = 0
        }
      }
      for (const i of members) values[i] = 0
      pruned++
    }
  }
  return pruned
}

/**
 * The mask's G per pixel (0..1): shut-line coverage `shut[i]` hidden under trim (`trim(i)`, 0..1) at MASK_SHUT_GAIN,
 * with every gap component drawn at MASK_SHUT_MIN or more but spanning under MASK_SHUT_MIN_SPAN pixels cleared, with its
 * fainter rim. Trim cuts a gap into pieces, and a squeezed chart edge into dots; a fragment that short is a speck or a
 * tick beside an arch, never a gap.
 */
export function shutMaskValues({ side, pixels, chart, shut, trim }) {
  const gap = new Float32Array(side * side)
  for (const i of pixels) gap[i] = shut[i] * (1 - trim(i)) * MASK_SHUT_GAIN
  pruneMaskSpecks({ side, pixels, chart, values: gap, threshold: MASK_SHUT_MIN, minSpan: MASK_SHUT_MIN_SPAN, edgeShare: Infinity })
  return gap
}

/**
 * The 2048 x 2048 RGBA8 exterior surface mask over the shared paint/trim charts (#584), rasterized per pixel
 * from the 322K source and its 4K base colour texture: R trim (0 paint .. 255 black trim), G shut-line
 * darkness from the exterior's own panel-part borders (`heroShutLines`, never the texture), B piano-black trim
 * (255 gloss .. 0 satin), A 255 inside a chart (dilated four pixels into its gutter) and 0 outside. Paint colour
 * itself stays flat: only the paint/trim split comes from the texture.
 */
function rasterSurfaceMask({ maskFaces, source, glb, size, shutLines, trimBands = [] }) {
  const side = MASK_SIDE
  const owner = new Int32Array(side * side).fill(-1)
  const depth = new Float32Array(side * side).fill(-Infinity)
  const bary = new Float32Array(side * side * 3)
  const edge = (a,b,c) => (b[0]-a[0]) * (c[1]-a[1]) - (b[1]-a[1]) * (c[0]-a[0])
  for (let f = 0; f < maskFaces.length; f++) {
    const { points, uv, chart } = maskFaces[f]
    const [a,b,c] = uv.map((p) => p.map((x) => x * side - 0.5))
    const area = edge(a,b,c)
    if (Math.abs(area) < 1e-9) continue
    const x0 = Math.max(0, Math.ceil(Math.min(a[0],b[0],c[0]))), x1 = Math.min(side - 1, Math.floor(Math.max(a[0],b[0],c[0])))
    const y0 = Math.max(0, Math.ceil(Math.min(a[1],b[1],c[1]))), y1 = Math.min(side - 1, Math.floor(Math.max(a[1],b[1],c[1])))
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = [x,y]
      const w0 = edge(b,c,p)/area, w1 = edge(c,a,p)/area, w2 = 1 - w0 - w1
      if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue
      const d = chart.depth(points[0])*w0 + chart.depth(points[1])*w1 + chart.depth(points[2])*w2
      const i = y * side + x
      if (depth[i] >= d) continue
      depth[i] = d
      owner[i] = f
      bary.set([w0,w1,w2], i * 3)
    }
  }
  const pixels = []
  for (let i = 0; i < owner.length; i++) if (owner[i] >= 0) pixels.push(i)
  const queries = new Float32Array(pixels.length * 7)
  const positions = new Float32Array(pixels.length * 3)
  pixels.forEach((i, k) => {
    const { points, normal } = maskFaces[owner[i]]
    const w = bary.subarray(i * 3, i * 3 + 3)
    for (let axis = 0; axis < 3; axis++) {
      positions[k*3+axis] = queries[k*7+axis] = points[0][axis]*w[0] + points[1][axis]*w[1] + points[2][axis]*w[2]
      queries[k*7+3+axis] = normal[axis]
    }
  })
  // One lookup across paint and trim source faces (trim relabelled as paint), so the nearest source face
  // decides, whichever side of the coarse border the pixel's own triangle sits on.
  const merged = Uint8Array.from(source.labels, (label) => label === 2 ? 0 : label)
  const hits = heroSurface(source.positions, source.indices, merged)(queries, CREASE)

  // Per pixel: texture luminance (sRGB 0..255) and whether the source face is labelled trim. NaN marks a
  // pixel that keeps its coarse layer.
  const lum = new Float32Array(side * side).fill(NaN)
  const trimLabel = new Uint8Array(side * side)
  pixels.forEach((i, k) => {
    const face = hits[k*5]
    // A coarse facet more than 2.5 mm off the source surface (a cowl, an arch return) maps to a neighbouring
    // source face and would smear its texels: it keeps its coarse layer.
    if (face < 0 || hits[k*5+4] > MASK_MAX_GAP) return

    const ids = source.indices.subarray(face*3, face*3+3)
    const w = hits.subarray(k*5+1, k*5+4)
    let u = 0, v = 0
    for (let j = 0; j < 3; j++) {
      u += glb.uvs[ids[j]*2] * w[j]
      v += glb.uvs[ids[j]*2+1] * w[j]
    }
    const [r,g,b] = texture(glb.baseTex, [u,v], [255,255,255])
    lum[i] = 0.213*r + 0.715*g + 0.072*b
    trimLabel[i] = source.labels[face] === 2 ? 1 : 0
  })
  // Each pixel's chart, so distances, fills and shut-line components never cross from one chart into another.
  const chartIds = new Map()
  const chart = new Int32Array(side * side).fill(-1)
  for (const i of pixels) {
    const c = maskFaces[owner[i]].chart
    if (!chartIds.has(c)) chartIds.set(c, chartIds.size)
    chart[i] = chartIds.get(c)
  }
  // Trim from the 4K texture inside a band along the source's paint/trim label border; a pixel without a trusted
  // texel keeps its coarse layer.
  const coarseTrim = new Uint8Array(side * side)
  for (const i of pixels) coarseTrim[i] = maskFaces[owner[i]].layer === 2 ? 1 : 0
  const inSill = sillBand({ wells: source.wells, size })
  const at = new Int32Array(side * side).fill(-1)
  pixels.forEach((i, k) => { at[i] = k })
  const coarseEdge = (i) => inSill(positions[at[i] * 3], positions[at[i] * 3 + 1])
  const trim = maskTrim({ side, pixels, chart, lum, trimLabel, coarseTrim, coarseEdge })
  for (const i of pixels) if (Number.isNaN(lum[i])) trim[i] = coarseTrim[i]
  // A trim island of trusted texels under MASK_TRIM_MIN_SPAN pixels across is a badge letter or a dark texel beside a
  // stray trim-labelled source facet, never a part: it turns paint. One touching a coarse pixel stays.
  pruneMaskSpecks({ side, pixels, chart, values: trim, keep: (i) => Number.isNaN(lum[i]), threshold: 0.1, minSpan: MASK_TRIM_MIN_SPAN, edgeShare: Infinity })
  // Shut lines from the exterior's panel-part borders: every pixel of a panel's paint or trim, trusted texel or not,
  // by its distance to the nearest smoothed border in its own tangent plane. Trim hides them (a gap under black trim
  // does not show).
  const normals = new Float32Array(pixels.length * 3)
  const footprint = new Float32Array(pixels.length)
  const axes = new Float32Array(pixels.length * 6)
  // Cells one mask pixel spans along the mask's x and y on each face (the inverse of its UV map's Jacobian).
  const pixelAxes = maskFaces.map(({ points, uv }) => {
    const e = difference(points[1], points[0]), f = difference(points[2], points[0])
    const [a, b, c] = uv.map((p) => p.map((x) => x * side))
    const [du1, dv1] = difference(b, a), [du2, dv2] = difference(c, a)
    const det = du1 * dv2 - du2 * dv1
    if (Math.abs(det) < 1e-9) return [0, 0, 0, 0, 0, 0]
    return [...e.map((x, i) => (x * dv2 - f[i] * dv1) / det), ...e.map((x, i) => (f[i] * du1 - x * du2) / det)]
  })
  pixels.forEach((i, k) => {
    normals.set(maskFaces[owner[i]].normal, k * 3)
    axes.set(pixelAxes[owner[i]], k * 6)
    footprint[k] = Math.sqrt(Math.hypot(...cross(pixelAxes[owner[i]].slice(0, 3), pixelAxes[owner[i]].slice(3))))
  })
  const coverage = shutLineCoverage(shutLines, positions, normals, footprint, axes, Uint8Array.from(pixels, (i) => maskFaces[owner[i]].part))
  const shut = new Float32Array(side * side)
  pixels.forEach((i, k) => {
    if (SHUT_PANEL_PARTS.has(maskFaces[owner[i]].part)) shut[i] = coverage[k]
  })
  const out = new Uint8Array(side * side * 4)
  const belt = size[1] * 0.42
  pixels.forEach((i, k) => {
    const { normal } = maskFaces[owner[i]]
    // Window surround, pillar trim and breather above the belt are piano black; arch, sill and bumper trim satin.
    // Gloss eases in over the belt and off as the face turns up, so a roof rail's top shows no specular seam.
    const gloss = smooth(belt - 2, belt + 4, positions[k*3+1]) * smooth(0.76, 0.48, Math.abs(normal[1]))
    out.set([Math.round(trim[i] * 255), 0, Math.round(gloss * 255), 255], i * 4)
  })
  // A pixel without a trusted source texel takes the trim of the nearest one within MASK_FILL pixels in its chart,
  // so the coarse facet staircase never reappears in a patch; only patches out of reach keep the coarse layer.
  const fill = new Int32Array(side * side).fill(-1)
  let frontier = []
  for (const i of pixels) if (!Number.isNaN(lum[i])) { fill[i] = i; frontier.push(i) }
  for (let step = 0; step < MASK_FILL && frontier.length; step++) {
    const next = []
    for (const i of frontier) {
      const x = i % side, y = (i - x) / side
      for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const xx = x + dx, yy = y + dy
        if (xx < 0 || yy < 0 || xx >= side || yy >= side) continue
        const j = yy * side + xx
        if (fill[j] !== -1 || chart[j] !== chart[i]) continue
        fill[j] = fill[i]
        next.push(j)
      }
    }
    frontier = next
  }
  for (const i of pixels) {
    if (!Number.isNaN(lum[i]) || fill[i] < 0) continue
    out[i*4] = out[fill[i]*4]
  }
  // A car's `trimBands` (cut spec): a part its reference shows as black trim that its source's texture paints in body
  // colour, such as the Richter's sill (m10, #584). A pixel inside a band's `x`/`y` box (fine cells) on a face that
  // looks sideways or down is trim; the paint above it keeps its own edge.
  if (trimBands.length) pixels.forEach((i, k) => {
    const [px, py] = [positions[k*3], positions[k*3+1]], normal = maskFaces[owner[i]].normal
    if (Math.abs(normal[2]) < 0.35 && normal[1] > -0.35) return
    if (trimBands.some((b) => px >= b.x[0] && px <= b.x[1] && py >= b.y[0] && py <= b.y[1])) out[i*4] = 255
  })
  const gap = shutMaskValues({ side, pixels, chart, shut, trim: (i) => out[i*4] / 255 })
  for (const i of pixels) out[i*4+1] = Math.round(gap[i] * 255)
  // Grow each chart four pixels into its gutter so bilinear and mip footprints never read an empty texel.
  for (let pass = 0; pass < 4; pass++) {
    const grown = []
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
      const i = y * side + x
      // A pixel some chart face owns keeps its own value: the gutter never bleeds into a chart.
      if (out[i*4+3] || owner[i] >= 0) continue
      for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const xx = x + dx, yy = y + dy
        if (xx < 0 || yy < 0 || xx >= side || yy >= side) continue
        const j = yy * side + xx
        if (out[j*4+3]) { grown.push(i, j); break }
      }
    }
    for (let g = 0; g < grown.length; g += 2) out.copyWithin(grown[g]*4, grown[g+1]*4, grown[g+1]*4 + 4)
  }
  return out
}
