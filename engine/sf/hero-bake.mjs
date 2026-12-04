import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeSemanticMask, MASK_VIEWS } from './asset-masks.mjs'
import { chartHeroMesh } from './hero-atlas.mjs'
import { crashedFrontLeft, heroCenterOfMass, heroDeformError, heroSilhouette, refineHeroAttributes, refineHeroDeformation } from './hero-check.mjs'
import { buildHeroCabin } from './hero-cabin.mjs'
import { HERO_SUBROLE, MAX_HMS_BYTES, MAX_HMS_TRIANGLES, inspectHeroTopology, packHeroMesh, quantizeHeroExterior, reduceHeroExterior } from './hero-mesh.mjs'
import { heroViewEvidence, segmentHeroMesh } from './hero-segment.mjs'
import { assembleHms, HERO_PART_ID } from './hero-multipart.mjs'
import { buildRichterK3 } from './cars/richter-k3.mjs'
import { fitCabin } from '../page/living.ts'
import { computeCarPlayScreenLocal } from '../page/carplay.ts'

const masksDir = new URL('./masks/suv/', import.meta.url)
const reviewedSource = '44a229d88dec44b25fbde8c3665f98aecba5af4f321f3d17739b1a6f15852573'
const recipeVersion = 'richter-hero:8:hms1'
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

export function decodeReviewedHeroMask(name, png, expectedDigest) {
  if (sha256(png) !== expectedDigest) throw new Error(`Richter ${name} mask differs from the reviewed sheet`)
  return decodeSemanticMask(png)
}

export function reviewedHeroRecipe(id, glbBytes, pose) {
  if (id !== 'suv' || sha256(glbBytes) !== reviewedSource) return null
  const manifest = readFileSync(new URL('mask.json', masksDir))
  const recipe = JSON.parse(manifest)
  if (recipe.sourceSha256 !== reviewedSource) throw new Error('Richter mask review source mismatch')
  if (Object.entries(recipe.projection.pose).some(([key, value]) => pose[key] !== value)
     || pose.flipFront || pose.creaseCos !== 0.72 || !pose.symmetrize) return null
  const hash = createHash('sha256').update(recipeVersion).update(manifest)
  const views = {}
  for (const name of MASK_VIEWS) {
    const png = readFileSync(new URL(`${name}.png`, masksDir))
    views[name] = decodeReviewedHeroMask(name, png, recipe.maskSha256[name])
    hash.update(png)
  }
  return { ...recipe, masks: views, cacheKey: hash.digest('hex') }
}

export function selectHeroBody(glb, baked, recipe) {
  const { components, membership } = inspectHeroTopology(baked.posedVerts, glb.indices)
  if (JSON.stringify(components.map((c) => c.triangles)) !== JSON.stringify(recipe.components)
      || components.some((c) => c.invalidEdges)
      || sha256(new Uint8Array(membership.buffer)) !== recipe.componentSha256
      || !baked.size.every((n,i) => n === recipe.projection.size[i])) {
    throw new Error('Richter posed component identity does not match the reviewed recipe')
  }
  const indices = new Uint32Array(components[0].triangles * 3)
  const materials = new Uint32Array(components[0].triangles)
  const envelopes = components.slice(1).map(() => ({ min: [Infinity,Infinity,Infinity], max: [-Infinity,-Infinity,-Infinity] }))
  let at = 0, primitive = 0
  for (let face = 0; face < membership.length; face++) {
    const tri = glb.indices.subarray(face*3, face*3+3)
    const component = membership[face]
    if (component === 0) {
      indices.set(tri, at*3)
      while (face >= glb.hero.primitives[primitive].firstTriangle + glb.hero.primitives[primitive].triangleCount) primitive++
      materials[at++] = glb.hero.primitives[primitive].material
    } else {
      const { min, max } = envelopes[component - 1]
      for (const id of tri) for (let i = 0; i < 3; i++) {
        const x = baked.posedVerts[id*3+i]
        min[i] = Math.min(x,min[i])
        max[i] = Math.max(x,max[i])
      }
    }
  }
  const wheels = envelopes.map(({min,max}) => ({
    x: (max[0]+min[0])*0.5, y: (max[1]+min[1])*0.5, z: (max[2]+min[2])*0.5,
    r: (max[1]-min[1])*0.5, ground: min[1], width: max[2]-min[2],
  })).sort((a,b) => a.x-b.x || a.z-b.z)
  const axle = ([a,b]) => ({
    x: (a.x+b.x)*0.5, y: (a.y+b.y)*0.5, r: (a.r+b.r)*0.5, ground: Math.min(a.ground,b.ground),
  })
  const wells = [axle(wheels.slice(0,2)),axle(wheels.slice(2))]
  return { positions: baked.posedVerts, indices, materials, wheels, wells, components }
}

function markRoles(exterior, size, marks) {
  const { views } = heroViewEvidence(exterior.positions, exterior.indices, size, 4)
  const roles = new Uint8Array(exterior.labels.length)
  for (const { view, layer, role, line, radius } of marks) {
    const { W, H, ids } = views[view]
    if (!Object.hasOwn(HERO_SUBROLE,role)) throw new Error(`unknown Richter detail subrole ${role}`)
    for (let i = 1; i < line.length; i++) {
      const [ax,ay] = line[i-1], [bx,by] = line[i]
      const dx = bx-ax, dy = by-ay, span = dx*dx+dy*dy
      for (let y = Math.max(0,Math.floor(Math.min(ay,by)-radius)); y <= Math.min(H-1,Math.ceil(Math.max(ay,by)+radius)); y++) {
        for (let x = Math.max(0,Math.floor(Math.min(ax,bx)-radius)); x <= Math.min(W-1,Math.ceil(Math.max(ax,bx)+radius)); x++) {
          const t = Math.max(0, Math.min(1, ((x-ax)*dx+(y-ay)*dy)/span))
          if ((x-ax-t*dx)**2 + (y-ay-t*dy)**2 > radius**2) continue
          const face = ids[y*W+x]
          if (exterior.labels[face] === layer) roles[face] = HERO_SUBROLE[role]
        }
      }
    }
  }
  return roles
}

export function bakeReviewedHero({ glb, baked, source, recipe, outside, eye, seats, bodyCoarse, mechanical }) {
  const primitives = []
  for (let at = 0; at < source.materials.length;) {
    const material = source.materials[at]
    let end = at + 1
    while (end < source.materials.length && source.materials[end] === material) end++
    primitives.push({ firstTriangle: at, triangleCount: end-at, material })
    at = end
  }
  const { labels } = segmentHeroMesh({
    positions: source.positions, indices: source.indices, size: baked.size, scale: recipe.projection.scale,
    masks: recipe.masks, metadata: { primitives, materials: glb.hero.materials }, overrides: recipe.seeds,
  })
  const state = crashedFrontLeft({ size: bodyCoarse.size, centerOfMass: heroCenterOfMass(bodyCoarse), outside, seats, eye })
  const reduced = reduceHeroExterior(source.positions, source.indices, labels, 22_680)
  const exterior = quantizeHeroExterior(refineHeroDeformation(reduced, state))
  const silhouette = heroSilhouette(source, exterior, baked.size)
  const deform = heroDeformError({ ...source, labels }, exterior, state)
  if (Object.values(silhouette).some((error) => error >= 0.5) || deform.deformedSurface >= 0.5) {
    throw new Error(`Richter geometry exceeds half a fine cell (${JSON.stringify({ silhouette, deform })})`)
  }
  if (exterior.labels.length < 21_000 || exterior.labels.length > 24_000) {
    throw new Error(`Richter exterior exceeds its triangle target (${exterior.labels.length})`)
  }
  const reducedTopology = inspectHeroTopology(exterior.positions, exterior.indices).components
  if (reducedTopology.length !== 1 || reducedTopology[0].invalidEdges || reducedTopology[0].euler !== source.components[0].euler) {
    throw new Error('Richter exterior topology changed during reduction')
  }
  const cabin = buildHeroCabin(exterior, { outside, eye, seats })
  if (cabin.clear !== cabin.rays || cabin.panesClear !== cabin.panes || cabin.joined !== cabin.panes-1 || !cabin.enclosed) {
    throw new Error(`Richter cabin clearance failed (${cabin.clear}/${cabin.rays} display rays, ${cabin.panesClear}/${cabin.panes} panes, ${cabin.joined} joins, enclosed ${cabin.enclosed})`)
  }
  const roles = markRoles(exterior, baked.size, recipe.marks)
  const mesh = chartHeroMesh({ source: { ...source, labels }, exterior, roles, cabin, glb, normalAxes: baked.normalAxes, size: baked.size, marks: recipe.marks })
  const triangles = mesh.indices.length / 3
  if (triangles < 12000 || triangles > MAX_HMS_TRIANGLES || mesh.layers.some((layer) => !layer.triangles)) {
    throw new Error(`Richter triangle budget or layer coverage failed (${triangles} triangles)`)
  }
  const heroBytes = packHeroMesh(mesh)
  const immutableBytes = heroBytes.length + Buffer.byteLength(JSON.stringify(mesh.detailCharts)) + Buffer.byteLength(JSON.stringify(mechanical))
  if (immutableBytes > MAX_HMS_BYTES) throw new Error(`Richter hero mesh, detail charts and mechanical ownership exceed the byte budget (${immutableBytes})`)
  return {
    heroBytes,
    heroCharts: mesh.detailCharts,
    // The simulation motor lists front left/right first, followed by rear left/right.
    heroWheels: [...source.wheels.slice(2).sort((a,b) => a.z-b.z), ...source.wheels.slice(0,2).sort((a,b) => a.z-b.z)]
      .map(wheel => ({ centerLat: wheel.z/4, restHubY: wheel.y/4, minY: wheel.ground/4,
        radius: wheel.r/4, width: wheel.width/4, maxBump: .85 })),
    stats: {
      byteLength: heroBytes.length, immutableBytes, triangles, vertices: mesh.vertices.length / 8, layers: mesh.layers,
      silhouette, deform, components: source.components, exteriorTriangles: exterior.labels.length,
      cabin: { clear: cabin.clear, rays: cabin.rays, clear40Cm: cabin.clear40Cm, rays40Cm: cabin.rays40Cm, panesClear: cabin.panesClear, panes: cabin.panes, joins: cabin.joined, enclosed: cabin.enclosed },
    },
  }
}

/** Reviewed segmentation of the posed source, cached by recipe and posed geometry (it is the slow step of a hero-only repack). */
function segmentLabels(input, cacheDir = join(homedir(), '.village', 'engine', 'bake-cache')) {
  const { source, recipe } = input
  const key = createHash('sha256').update('richter-labels:1:').update(recipe.cacheKey)
    .update(new Uint8Array(source.positions.buffer, source.positions.byteOffset, source.positions.byteLength))
    .update(new Uint8Array(source.indices.buffer, source.indices.byteOffset, source.indices.byteLength)).digest('hex')
  const path = join(cacheDir, `${key}.vwlabels`)
  if (existsSync(path)) {
    const bytes = readFileSync(path)
    if (bytes.length === source.indices.length / 3) return new Uint8Array(bytes)
  }
  const labels = segmentFresh(input)
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(`${path}.tmp`, labels)
    renameSync(`${path}.tmp`, path)
  } catch { /* the cache is best effort */ }
  return labels
}

function segmentFresh({ glb, baked, source, recipe }) {
  const primitives = []
  for (let at = 0; at < source.materials.length;) {
    const material = source.materials[at]
    let end = at + 1
    while (end < source.materials.length && source.materials[end] === material) end++
    primitives.push({ firstTriangle: at, triangleCount: end-at, material })
    at = end
  }
  return segmentHeroMesh({
    positions: source.positions, indices: source.indices, size: baked.size, scale: recipe.projection.scale,
    masks: recipe.masks, metadata: { primitives, materials: glb.hero.materials }, overrides: recipe.seeds,
  }).labels
}

function rayHitsTriangle(origin, target, a, b, c) {
  const motion = [target[0]-origin[0], target[1]-origin[1], target[2]-origin[2]]
  const ab = [b[0]-a[0], b[1]-a[1], b[2]-a[2]], ac = [c[0]-a[0], c[1]-a[1], c[2]-a[2]]
  const h = [motion[1]*ac[2]-motion[2]*ac[1], motion[2]*ac[0]-motion[0]*ac[2], motion[0]*ac[1]-motion[1]*ac[0]]
  const det = ab[0]*h[0]+ab[1]*h[1]+ab[2]*h[2]
  if (Math.abs(det) < 1e-7) return false
  const s = [origin[0]-a[0], origin[1]-a[1], origin[2]-a[2]]
  const u = (s[0]*h[0]+s[1]*h[1]+s[2]*h[2]) / det
  if (u < 0 || u > 1) return false
  const q = [s[1]*ab[2]-s[2]*ab[1], s[2]*ab[0]-s[0]*ab[2], s[0]*ab[1]-s[1]*ab[0]]
  const v = (motion[0]*q[0]+motion[1]*q[1]+motion[2]*q[2]) / det
  if (v < 0 || u + v > 1) return false
  const t = (ac[0]*q[0]+ac[1]*q[1]+ac[2]*q[2]) / det
  return t > 1e-5 && t < 1 - 1e-5
}

/** CarPlay sight lines from the driver's eye and from 40 cm, against every opaque hero triangle. */
function heroCarPlayClearance(mesh, { outside, eye, seats }) {
  const per = outside.per
  const toFine = (p) => p.map((x, i) => (x - outside.low[i]) * per)
  const screen = computeCarPlayScreenLocal('suv', { eye, outside: { ...outside, cells: outside.kinds } })
  const eyeFine = toFine(eye)
  const center = toFine(screen.center)
  const aim = center.map((x, i) => eyeFine[i] - x)
  const len = Math.hypot(...aim)
  const nearEye = center.map((x, i) => x + aim[i] / len * 4 * per)
  const V = mesh.vertices, T = mesh.tags
  const blockers = mesh.triangles.filter(([a]) => T[a*4] !== 1).map(([a,b,c]) => [a,b,c].map((id) => [V[id*8], V[id*8+1], V[id*8+2]]))
  // Only triangles near the sight cone can block it.
  const lo = [0,1,2].map((i) => Math.min(eyeFine[i], nearEye[i], center[i]) - 3*per)
  const hi = [0,1,2].map((i) => Math.max(eyeFine[i], nearEye[i], center[i]) + 3*per)
  const near = blockers.filter((tri) => [0,1,2].every((i) => Math.max(...tri.map((p) => p[i])) >= lo[i] && Math.min(...tri.map((p) => p[i])) <= hi[i]))
  const hits = (a, b) => near.some((tri) => rayHitsTriangle(a, b, ...tri))
  let clear = 0, rays = 0, clear40Cm = 0, rays40Cm = 0
  for (const origin of [eyeFine, nearEye]) {
    for (let row = 0; row <= 8; row++) for (let column = 0; column <= 12; column++) {
      const u = column / 6 - 1, v = row / 4 - 1
      const target = center.map((x, i) => x + per * (screen.hu[i] * u + screen.hv[i] * v))
      const open = !hits(origin, target)
      rays++
      if (open) clear++
      if (origin === nearEye) { rays40Cm++; if (open) clear40Cm++ }
    }
  }
  const size = outside.size.map((v) => v / per)
  const fit = fitCabin(size, 0, seats, eye, [outside])
  return { clear, rays, clear40Cm, rays40Cm, clearEye: clear - clear40Cm, raysEye: rays - rays40Cm, enclosed: fit.enclosed }
}

/**
 * Richter K3 as authored Class-A parts (#584). The reviewed posed source only
 * supplies the fitted surfaces' envelope, the wheel wells and the glass
 * evidence; every panel, opening and trim piece is authored in cars/richter-k3.mjs.
 */
export function bakeMultipartHero({ glb, baked, source, recipe, outside, eye, seats, bodyCoarse, mechanical }) {
  const t0 = performance.now()
  const labels = segmentLabels({ glb, baked, source, recipe })
  const tSeg = performance.now()
  const [rearWell, frontWell] = source.wells
  const built = buildRichterK3({ positions: source.positions, indices: source.indices, labels }, { wheels: { front: frontWell, rear: rearWell } })
  const { mesh } = built
  const authored = mesh.triangles.length
  const exterior = (part) => part !== HERO_PART_ID.COCKPIT && part !== HERO_PART_ID.ENGINE_BAY
  const exteriorMesh = () => {
    const tris = mesh.triangles.filter(([a]) => exterior(mesh.tags[a*4+3]))
    return {
      positions: Float32Array.from(mesh.vertices.filter((_, i) => i % 8 < 3)),
      indices: Uint32Array.from(tris.flatMap(([a,b,c]) => [a,b,c])),
    }
  }
  const tBuild = performance.now()
  const silhouette = heroSilhouette(source, exteriorMesh(), baked.size)
  const tSil = performance.now()
  const cabin = heroCarPlayClearance(mesh, { outside, eye, seats })
  if (cabin.clear !== cabin.rays || !cabin.enclosed) {
    throw new Error(`Richter cockpit blocks the display (${cabin.clear}/${cabin.rays} rays, enclosed ${cabin.enclosed})`)
  }
  const state = crashedFrontLeft({ size: bodyCoarse.size, centerOfMass: heroCenterOfMass(bodyCoarse), outside, seats, eye })
  const deform = refineHeroAttributes(mesh, state, { skip: (part) => part === HERO_PART_ID.ENGINE_BAY })
  if (deform.deformedSurface >= 0.5) throw new Error(`Richter crash deformation exceeds half a fine cell (${deform.deformedSurface})`)
  const hms = assembleHms(mesh)
  const triangles = hms.indices.length / 3
  if (triangles > MAX_HMS_TRIANGLES) throw new Error(`Richter multi-part mesh exceeds the triangle budget (${triangles})`)
  for (let part = 0; part <= HERO_PART_ID.LAMPS_REAR; part++) {
    if (!hms.parts[part]) throw new Error(`Richter multi-part mesh is missing part ${part}`)
  }
  if (hms.layers.some((layer) => !layer.triangles)) throw new Error('Richter multi-part mesh is missing a material layer')
  const heroBytes = packHeroMesh(hms)
  const immutableBytes = heroBytes.length + Buffer.byteLength(JSON.stringify(hms.detailCharts)) + Buffer.byteLength(JSON.stringify(mechanical))
  if (immutableBytes > MAX_HMS_BYTES) throw new Error(`Richter hero mesh, detail charts and mechanical ownership exceed the byte budget (${immutableBytes})`)
  const badge = (b) => b && { centre: b.centre.map((v) => +v.toFixed(3)), ...(b.normal ? { normal: b.normal.map((v) => +v.toFixed(4)) } : {}) }
  const heroBadges = { front: badge(built.badges.roundelFront), rear: badge(built.badges.roundelRear), plate: badge(built.badges.plateRear) }
  return {
    heroBytes,
    heroCharts: hms.detailCharts,
    heroWheels: [...source.wheels.slice(2).sort((a,b) => a.z-b.z), ...source.wheels.slice(0,2).sort((a,b) => a.z-b.z)]
      .map(wheel => ({ centerLat: wheel.z/4, restHubY: wheel.y/4, minY: wheel.ground/4,
        radius: wheel.r/4, width: wheel.width/4, maxBump: .85 })),
    heroBadges,
    stats: {
      source: 'multipart', byteLength: heroBytes.length, immutableBytes, triangles, authoredTriangles: authored, vertices: hms.vertices.length / 8,
      layers: hms.layers, parts: hms.parts, demoted: hms.demoted, silhouette, deform, components: source.components, badges: heroBadges,
      cabin: { ...cabin, panes: 0, panesClear: 0, joins: 0 }, ms: +(performance.now() - t0).toFixed(0),
      timings: { segment: +(tSeg - t0).toFixed(0), build: +(tBuild - tSeg).toFixed(0), silhouette: +(tSil - tBuild).toFixed(0), rest: +(performance.now() - tSil).toFixed(0) },
    },
  }
}
