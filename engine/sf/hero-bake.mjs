import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decodeSemanticMask, MASK_VIEWS } from './asset-masks.mjs'
import { chartHeroMesh, HERO_SURFACE_MASK_SIDE } from './hero-atlas.mjs'
import { writePng } from './detail.mjs'
import { crashedFrontLeft, deformHolds, heroCenterOfMass, heroDeformError, heroSilhouette, refineHeroDeformation } from './hero-check.mjs'
import { buildHeroCabin } from './hero-cabin.mjs'
import { buildHeroEngineBay, buildHeroExhaustTips, buildHeroWheelArchLiners, mergeHeroExtras } from './hero-engine-bay.mjs'
import { buildHeroGrille, recessGrilleCavity } from './hero-grille.mjs'
import { deriveGenericVehicleCuts, detectVehicleLandmarks } from './hero-landmarks.mjs'
import {
  MAX_HMS_BYTES, MAX_HMS_TRIANGLES, buildHeroPanelRims, inspectHeroTopology,
  packHeroMesh, prepareAndReduceHeroExterior, quantizeHeroExterior, reduceHeroExterior,
} from './hero-mesh.mjs'
import { HERO_LAYER, heroViewEvidence, segmentHeroMesh } from './hero-segment.mjs'
import { HERO_FLAG_DOUBLE_SIDED, HERO_PART_ID, MAX_HERO_LOD1_TRIANGLES, MAX_HERO_PART_ID, heroSubrole } from '../page/hero-limits.mjs'
import { HERO_VEHICLES, heroLamps, heroVehicle } from './hero-vehicles.mjs'
import { buildHeroEquipment } from './hero-equipment.mjs'
import { sizeProfile } from '../page/wheel-spec.ts'
import { lampMirrorFault } from './lamp-mirror.mjs'
import { bakeHeroRimCenter, bakeHeroSubMesh, cockpitScreenClearance, heroMeshTriangles } from './hero-modules.mjs'
import { buildHeroInterior } from './hero-interior.mjs'
import { cabinFill, cabinFillHolds, hollowWhere, placed } from './gates/cabin-fill.mjs'
import { decodeHms } from './gates/hms-read.mjs'
import { buildCoarseCoreFromMesh, computeSeatsAndEyeFromCoarse, DEFAULT_INTERIOR_KIND, DEFAULT_PAINT_KIND, triKindsFromHeroLabels } from './coarse-core.mjs'

const DEFAULT_MASKS_ROOT = new URL('./masks/', import.meta.url)
const recipeVersion = 'hero-vehicle:11:landmark-curve-sliced:hms1'
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

export function decodeReviewedHeroMask(name, png, expectedDigest) {
  if (sha256(png) !== expectedDigest) throw new Error(`Hero ${name} mask differs from the reviewed sheet`)
  return decodeSemanticMask(png)
}

/**
 * Loads the reviewed 5-view semantic mask recipe for ANY vehicle `id` under `masks/<id>/`
 * (verifying `mask.json`, `sourceSha256`, projection `pose`, and all 5 `maskSha256` digests).
 * Returns `null` cleanly when no reviewed mask folder exists for `id` or source/pose differs.
 */
export function reviewedHeroRecipe(id, glbBytes, pose, { masksRoot = DEFAULT_MASKS_ROOT } = {}) {
  if (!id || typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id)) return null
  const rootUrl = masksRoot instanceof URL ? masksRoot : pathToFileURL(`${resolve(masksRoot)}/`)
  const masksDir = new URL(`${id}/`, rootUrl)
  const manifestUrl = new URL('mask.json', masksDir)
  if (!existsSync(manifestUrl)) return null
  const manifest = readFileSync(manifestUrl)
  const recipe = JSON.parse(manifest)
  if (!recipe.sourceSha256 || sha256(glbBytes) !== recipe.sourceSha256) return null
  if (!recipe.projection?.pose) return null
  if (Object.entries(recipe.projection.pose).some(([key, value]) => pose[key] !== value)
     || pose.flipFront || pose.creaseCos !== 0.72 || !pose.symmetrize) return null
  const hash = createHash('sha256').update(recipeVersion).update(manifest)
  const views = {}
  for (const name of MASK_VIEWS) {
    const png = readFileSync(new URL(`${name}.png`, masksDir))
    views[name] = decodeReviewedHeroMask(name, png, recipe.maskSha256[name])
    hash.update(png)
  }
  // A lamp pair is two of the same lamp: a lopsided mask is refused here, before the cut and the bake draw it (m21, #584).
  const lopsided = lampMirrorFault(views, recipe.lampMirror, id)
  if (lopsided) throw new Error(lopsided)
  return { ...recipe, id, masks: views, cacheKey: hash.digest('hex') }
}

export function selectHeroBody(glb, baked, recipe) {
  const { components, membership } = inspectHeroTopology(baked.posedVerts, glb.indices)
  if (JSON.stringify(components.map((c) => c.triangles)) !== JSON.stringify(recipe.components)
      || components.some((c) => c.invalidEdges)
      || sha256(new Uint8Array(membership.buffer)) !== recipe.componentSha256
      || !baked.size.every((n,i) => n === recipe.projection.size[i])) {
    throw new Error(`Hero "${recipe.id ?? recipe.assetId}" posed component identity does not match the reviewed recipe`)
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
  for (const { view, layer, role, line, radius } of marks ?? []) {
    const { W, H, ids } = views[view]
    const sub = heroSubrole(layer, role)
    if (sub === undefined) throw new Error(`unknown sub-role ${role} on layer ${layer}`)
    for (let i = 1; i < line.length; i++) {
      const [ax,ay] = line[i-1], [bx,by] = line[i]
      const dx = bx-ax, dy = by-ay, span = dx*dx+dy*dy
      for (let y = Math.max(0,Math.floor(Math.min(ay,by)-radius)); y <= Math.min(H-1,Math.ceil(Math.max(ay,by)+radius)); y++) {
        for (let x = Math.max(0,Math.floor(Math.min(ax,bx)-radius)); x <= Math.min(W-1,Math.ceil(Math.max(ax,bx)+radius)); x++) {
          const t = Math.max(0, Math.min(1, ((x-ax)*dx+(y-ay)*dy)/span))
          if ((x-ax-t*dx)**2 + (y-ay-t*dy)**2 > radius**2) continue
          const face = ids[y*W+x]
          if (exterior.labels[face] === layer) roles[face] = sub
        }
      }
    }
  }
  return roles
}

/** Each hero's cut spec factory (`(landmarks) => spec`), from its entry in sf/hero-vehicles.mjs. */
export const CUT_SPECS = Object.freeze(Object.fromEntries(Object.values(HERO_VEHICLES).map((h) => [h.id, h.cuts])))

/** Per-vehicle modular GLB packs (#584): `(modulesDir?) => { subs, rim?, cockpit?, eye } | null`, from sf/hero-vehicles.mjs. */
export const HERO_MODULES = Object.freeze(Object.fromEntries(Object.values(HERO_VEHICLES).filter((h) => h.modules).map((h) => [h.id, h.modules])))

/**
 * The modular sub-mesh pack for vehicle `id`: `modulesDir` undefined uses the vehicle's own default folder,
 * null or false bakes the procedural cockpit, bay and rim, a string reads that folder. Null when none applies.
 */
export function resolveHeroModules(id, modulesDir = undefined) {
  if (modulesDir === null || modulesDir === false) return null
  const entry = HERO_MODULES[id]
  if (!entry) return null
  return modulesDir === undefined ? entry() : entry(modulesDir)
}

/** Whether a resolved pack replaces the voxel cockpit (`cabinOf`'s `modularCockpit`). */
export const heroModulesHaveCockpit = (modules) => Boolean(modules?.subs.some((s) => s.opts.slot === 'cockpit'))

/**
 * Bake a resolved pack: each sub-mesh (cached by GLB digest and options), the rim centre, and a ray check that
 * the live screens it anchors stand on the cockpit (never buried in it, never floating off it).
 */
export function bakeHeroModules(modules, { eye }) {
  if (!modules) return null
  const t0 = performance.now()
  const heroSubMeshes = modules.subs.map(({ file, opts }) => bakeHeroSubMesh(file, opts))
  const rimMesh = modules.rim ? bakeHeroRimCenter(modules.rim.file, modules.rim.opts) : null
  let screens = null
  if (modules.cockpit) {
    const parts = heroSubMeshes.filter((s) => s.slot === 'cockpit').map((s) => heroMeshTriangles(s.bytes))
    const triangles = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
    parts.reduce((at, p) => (triangles.set(p, at), at + p.length), 0)
    screens = cockpitScreenClearance(triangles, eye.map((x) => x * 4), modules.cockpit)
    for (const [name, r] of Object.entries(screens)) {
      if (r.buried || r.backed < Math.ceil(r.rays * 0.8)) {
        throw new Error(`modular cockpit ${name} is ${r.buried ? 'buried in' : 'floating off'} the cockpit (${JSON.stringify(r)})`)
      }
    }
  }
  const stats = {
    subs: heroSubMeshes.map((s) => ({ id: s.id, slot: s.slot, ...s.stats })),
    ...(rimMesh ? { rim: rimMesh.stats } : {}),
    ...(screens ? { screens } : {}),
    ms: +(performance.now() - t0).toFixed(0),
  }
  return {
    heroSubMeshes: heroSubMeshes.map(({ stats: _stats, ...sub }) => sub),
    rimMesh: rimMesh ? { count: rimMesh.count, dataB64: rimMesh.dataB64 } : null,
    cockpit: modules.cockpit ?? null,
    stats,
  }
}

/** Default QEM target of the coarse far exterior; a cut spec may set its own `lod1Target`. */
export const HERO_LOD1_TARGET = 8_500

/**
 * The coarse far exterior (`heroLod1`, #584): the reduced shell, reduced again with no part locks so panel
 * shut-line seams collapse freely (label borders still hold, so lamps, glass and trim keep their outlines), plus the
 * procedural grille (`grille`, without exhaust tips) over its recessed cavity, so a chrome kidney surround stays
 * chrome across the switch. No cabin, engine bay, wheel-arch liners or panel rims. It draws only for an intact car
 * far from the eye: the shell is one part (BODY), the grille FRONT_BUMPER, with its own detail charts for the lamps,
 * badges and plates. Its panes draw as opaque smoked glass (`HeroInstance.opaqueGlass`), since no cabin is behind them.
 */
export function bakeHeroLod1({ reduced, source, labels, glb, baked, recipe, cutSpec, grille = null, equipment = null, vehicleId = 'vehicle' }) {
  const target = cutSpec.lod1Target ?? HERO_LOD1_TARGET
  const coarseShell = quantizeHeroExterior(reduceHeroExterior(reduced.positions, reduced.indices, reduced.labels, target))
  const coarse = grille ? recessGrilleCavity(coarseShell, cutSpec.grille) : coarseShell
  const roles = markRoles(coarse, baked.size, recipe.marks)
  const mesh = chartHeroMesh({
    source: { ...source, labels },
    exterior: coarse,
    roles,
    cabin: null, engineBay: null, wheelLiners: null, grille: mergeHeroExtras(grille, equipment), panelRims: null,
    glb,
    normalAxes: baked.normalAxes,
    size: baked.size,
    marks: recipe.marks ?? [],
    normalSmoothZones: cutSpec.normalSmoothZones,
    paintFairing: cutSpec.paintFairing ?? null,
    trimBands: cutSpec.trimBands ?? [],
    badges: cutSpec.badges,
    intake: cutSpec.intake,
  })
  const triangles = mesh.indices.length / 3
  if (!(triangles > 0 && triangles <= MAX_HERO_LOD1_TRIANGLES)) {
    throw new Error(`Hero "${vehicleId}" lod1 has ${triangles} triangles (1..${MAX_HERO_LOD1_TRIANGLES}; target ${target})`)
  }
  for (let v = 0; v < mesh.tags.length; v += 4) {
    const [layer, flags, , part] = mesh.tags.subarray(v, v + 4)
    if (layer === HERO_LAYER.CABIN_SHELL || part === HERO_PART_ID.ENGINE_BAY || part === HERO_PART_ID.COCKPIT || (flags & HERO_FLAG_DOUBLE_SIDED)) {
      throw new Error(`Hero "${vehicleId}" lod1 vertex ${v / 4} is not exterior shell (layer ${layer}, flags ${flags}, part ${part})`)
    }
  }
  if (grille && !mesh.layers[HERO_LAYER.CHROME_METAL].triangles) {
    throw new Error(`Hero "${vehicleId}" lod1 lost its chrome grille`)
  }
  const bytes = packHeroMesh(mesh)
  if (bytes.length > MAX_HMS_BYTES) throw new Error(`Hero "${vehicleId}" lod1 exceeds the byte budget (${bytes.length})`)
  return {
    bytes,
    charts: mesh.detailCharts,
    stats: { triangles, vertices: mesh.vertices.length / 8, byteLength: bytes.length, target, layers: mesh.layers },
  }
}

/**
 * Resolves the cut specification for any vehicle `id` from detected landmarks:
 * supports static specs, `(landmarks) => spec` factories registered in `CUT_SPECS`,
 * and falls back cleanly to `deriveGenericVehicleCuts(landmarks)` for any new vehicle.
 */
export function resolveHeroCutSpec(id, landmarks, cutSpecOverride = null) {
  const entry = cutSpecOverride ?? CUT_SPECS[id] ?? ((lm) => deriveGenericVehicleCuts(lm, { id: id ?? 'vehicle' }))
  return typeof entry === 'function' ? entry(landmarks) : entry
}

/**
 * Scalable curve-sliced multi-part GLB -> HMS1 bake (#584):
 * Preserves 100% of the sculpted source GLB geometry while running Rust/Wasm
 * pre-QEM despeckling, undertray flap clipping, smooth-SDF semantic & panel
 * shut-line slicing, subtle 2-3 mm panel recesses, feature-preserving bilateral
 * fairing, and `(label, partId)`-preserving QEM reduction.
 */
/**
 * A hero's drawn wheels (`heroWheels`, page/wheels.ts `WheelProfile.feet`) from its source's wheels in fine cells:
 * front left/right first, then rear left/right, as the motor lists its feet. The bake fills its looks' tyres from the
 * same profile (sf/bake-mesh.mjs, #584).
 */
export const heroWheelsOf = (source, spec = null) => sizeProfile(
  [...source.wheels.slice(2).sort((a, b) => a.z - b.z), ...source.wheels.slice(0, 2).sort((a, b) => a.z - b.z)]
    .map(wheel => ({
      centerLat: wheel.z / 4, restHubY: wheel.y / 4, minY: wheel.ground / 4,
      radius: wheel.r / 4, width: wheel.width / 4, maxBump: .85,
    })),
  spec,
)

export function bakeReviewedHero({ glb, baked, source, recipe, outside = null, eye = null, seats = null, bodyCoarse = null, mechanical = null, cutSpec = null, modules = null, paintKind = DEFAULT_PAINT_KIND }) {
  const t0 = performance.now()
  const vehicleId = recipe?.id ?? recipe?.assetId ?? 'suv'
  const restBox = outside ?? { size: baked.size, per: 4, low: [0, 0, 0] }
  const coarseSize = bodyCoarse?.size ?? baked.size.map((n) => Math.ceil(n / 4))
  const landmarks = detectVehicleLandmarks({
    size: baked.size,
    wheels: source.wheels,
    wells: source.wells,
    masks: recipe?.masks ?? null,
    scale: recipe?.projection?.scale ?? null,
  })
  const resolvedCutSpec = resolveHeroCutSpec(vehicleId, landmarks, cutSpec)
  const rawLabels = segmentLabels({ glb, baked, source, recipe, trimBoxes: resolvedCutSpec.trimBoxes ?? [] })
  const tSeg = performance.now()

  const { preFair, reduced } = prepareAndReduceHeroExterior(source.positions, source.indices, rawLabels, resolvedCutSpec)
  const tQem = performance.now()

  // Derive preliminary 10 cm coarse core directly from the reduced exterior mesh when not supplied (#1213).
  const mirrorZ = baked.size[2] / 8
  let coarse = bodyCoarse
  let resolvedSeats = seats
  let resolvedEye = eye
  let windscreen = null
  if (!coarse) {
    const prelim = buildCoarseCoreFromMesh({
      positions: reduced.positions,
      indices: reduced.indices,
      triKinds: triKindsFromHeroLabels(reduced.labels, { paintKind }),
      coarseSize,
      scale: 0.25,
      offset: [0, 0, 0],
      mirrorZ,
      symmetrize: true,
      singleComponent: true,
      paintKind,
      interiorKind: DEFAULT_INTERIOR_KIND,
    })
    coarse = { size: prelim.size, kinds: prelim.kinds, stats: prelim }
  }
  if (!resolvedSeats || !resolvedEye) {
    const placed = computeSeatsAndEyeFromCoarse(coarse.kinds, coarse.size, { restBox, meshPositions: reduced.positions, scale: 0.25, offset: [0, 0, 0] })
    resolvedSeats = placed.seats
    resolvedEye = placed.eye
    windscreen = placed.windscreen
  }

  const state = crashedFrontLeft({ size: coarse.size, centerOfMass: heroCenterOfMass(coarse), outside: restBox, seats: resolvedSeats, eye: resolvedEye })
  const exterior = quantizeHeroExterior(refineHeroDeformation(reduced, state))
  const silhouette = heroSilhouette(preFair, exterior, baked.size)
  const deform = heroDeformError(preFair, exterior, state)
  if (Object.values(silhouette).some((error) => !(error < 0.5)) || !deformHolds(deform)) {
    throw new Error(`Hero "${vehicleId}" geometry exceeds half a fine cell (${JSON.stringify({ silhouette, deform })})`)
  }
  const reducedTopology = inspectHeroTopology(exterior.positions, exterior.indices).components
  if (reducedTopology.length !== 1 || reducedTopology[0].invalidEdges || reducedTopology[0].euler !== source.components[0].euler) {
    throw new Error(`Hero "${vehicleId}" exterior topology changed during reduction (${JSON.stringify(reducedTopology)})`)
  }
  const tCheck = performance.now()

  const grilleOnly = resolvedCutSpec.grille ? buildHeroGrille(resolvedCutSpec.grille) : null
  const exteriorClean = grilleOnly ? recessGrilleCavity(exterior, resolvedCutSpec.grille) : exterior

  // Derive the final shipped 10 cm coarse core (`Body.cells`) directly from `exteriorClean`,
  // the exact reduced exterior mesh packed into HMS1 (#1213).
  if (!bodyCoarse) {
    const finalCore = buildCoarseCoreFromMesh({
      positions: exteriorClean.positions,
      indices: exteriorClean.indices,
      triKinds: triKindsFromHeroLabels(exteriorClean.labels, { paintKind }),
      coarseSize,
      scale: 0.25,
      offset: [0, 0, 0],
      mirrorZ,
      symmetrize: true,
      singleComponent: true,
      paintKind,
      interiorKind: DEFAULT_INTERIOR_KIND,
    })
    coarse = { size: finalCore.size, kinds: finalCore.kinds, stats: finalCore }
    if (!seats || !eye) {
      const placed = computeSeatsAndEyeFromCoarse(coarse.kinds, coarse.size, { restBox, meshPositions: exteriorClean.positions, scale: 0.25, offset: [0, 0, 0] })
      resolvedSeats = placed.seats
      resolvedEye = placed.eye
      windscreen = placed.windscreen
    }
  }

  const moduleBake = bakeHeroModules(modules, { eye: resolvedEye })
  const modularBay = Boolean(moduleBake?.heroSubMeshes.some((s) => s.slot === 'engineBay'))
  // Every hero gets its fitted cabin (#1214), since #1188 no voxel cabin is drawn behind the glass; beside a modular
  // cockpit pack (its own dash, wheel and front seats) only the liner: floor, cowl, door cards, rear bench or deck.
  const liner = Boolean(moduleBake?.heroSubMeshes.some((s) => s.slot === 'cockpit'))
  const interior = buildHeroInterior(vehicleId, { mesh: exterior, size: baked.size, eye: resolvedEye, seats: resolvedSeats, liner, look: (heroVehicle(vehicleId)?.cabin ?? resolvedCutSpec.cabin)?.look })
  const heroSubMeshes = [...(moduleBake?.heroSubMeshes ?? []), ...(interior ? [interior.sub] : [])]
  // A hero's cabin spec is its entry's (sf/hero-vehicles.mjs); another asset's comes with the cut spec it was given.
  const cabinSpec = heroVehicle(vehicleId)?.cabin ?? resolvedCutSpec.cabin
  const coarseOutside = !outside?.kinds
    ? { low: [0, 0, 0], size: coarse.size, per: 1, kinds: coarse.kinds, cells: coarse.kinds }
    : null
  const cabin = buildHeroCabin(exterior, { outside: restBox, coarse: coarseOutside, eye: resolvedEye, seats: resolvedSeats, screenAnchor: moduleBake?.cockpit?.screen, spec: cabinSpec, entry: interior?.entry })
  if (cabin.clear !== cabin.rays || cabin.panesClear !== cabin.panes || cabin.joined !== cabin.panes - 1 || !cabin.enclosed) {
    throw new Error(`Hero "${vehicleId}" cabin clearance failed (${cabin.clear}/${cabin.rays} display rays, ${cabin.panesClear}/${cabin.panes} panes, ${cabin.joined} joins, enclosed ${cabin.enclosed}, blocked ${JSON.stringify(cabin.blockedPanes)}, display rays blocked by ${JSON.stringify(cabin.blockedBy)}, eye ${JSON.stringify(resolvedEye)})`)
  }
  // A modular engine bay sub-mesh replaces the procedural one (its ~1.5K triangles leave the exterior buffer).
  const engineBay = modularBay ? null : buildHeroEngineBay(resolvedCutSpec.engineBay)
  const wheelLiners = buildHeroWheelArchLiners({ wells: source.wells, ...resolvedCutSpec.wheelArchLiners })
  // Solid inward return flanges along every opening/breakaway panel border (separate double-sided extra).
  const rimSpec = resolvedCutSpec.panelRims
  const panelRims = rimSpec === false ? null : buildHeroPanelRims(exteriorClean, rimSpec ?? {})
  // Procedural trim (grille, exhaust tips, livery equipment) shares one draw path through the atlas.
  const equipment = buildHeroEquipment(resolvedCutSpec.equipment)
  const grille = mergeHeroExtras(grilleOnly, resolvedCutSpec.exhaustTips ? buildHeroExhaustTips(resolvedCutSpec.exhaustTips) : null, equipment)

  const roles = markRoles(exteriorClean, baked.size, recipe.marks)
  const mesh = chartHeroMesh({
    source: { ...source, labels: rawLabels },
    exterior: exteriorClean,
    roles,
    cabin,
    engineBay,
    wheelLiners,
    grille,
    panelRims,
    glb,
    normalAxes: baked.normalAxes,
    size: baked.size,
    marks: recipe.marks ?? [],
    normalSmoothZones: resolvedCutSpec.normalSmoothZones,
    paintFairing: resolvedCutSpec.paintFairing ?? null,
    trimBands: resolvedCutSpec.trimBands ?? [],
    badges: resolvedCutSpec.badges,
    intake: resolvedCutSpec.intake,
    surfaceMask: true,
  })
  const triangles = mesh.indices.length / 3
  if (triangles < 12000 || triangles > MAX_HMS_TRIANGLES || mesh.layers.some((layer) => !layer.triangles)) {
    const empty = Object.entries(HERO_LAYER).filter(([, layer]) => !mesh.layers[layer]?.triangles).map(([name]) => name)
    // Every layer must be drawn: a car with no plate traced (the Polygon's first bake, #584) fails here.
    throw new Error(`Hero "${vehicleId}" triangle budget or layer coverage failed (${triangles} triangles of 12000-${MAX_HMS_TRIANGLES}; empty layers: ${empty.join(', ') || 'none'})`)
  }
  for (const part of resolvedCutSpec.requiredParts ?? Array.from({ length: HERO_PART_ID.FENDER_FR + 1 }, (_, p) => p)) {
    if (part === HERO_PART_ID.ENGINE_BAY && modularBay) continue
    if (!mesh.parts[part]) throw new Error(`Hero "${vehicleId}" curve-sliced mesh is missing part ${part}`)
  }
  for (let i = 3; i < mesh.tags.length; i += 4) {
    if (mesh.tags[i] > MAX_HERO_PART_ID) throw new Error(`Hero "${vehicleId}" vertex partId ${mesh.tags[i]} exceeds ${MAX_HERO_PART_ID}`)
  }
  const heroBytes = packHeroMesh(mesh)
  // What a person on the pavement sees through the glass must be the cabin, not the inside of the shell (#1214).
  const hollowAt = []
  const cockpitSubs = heroSubMeshes.filter((s) => s.slot === 'cockpit').map((s) => placed(decodeHms(s.bytes), s.transform))
  const cabinThroughGlass = cabinFill(decodeHms(heroBytes), cockpitSubs, { eye: resolvedEye, seats: resolvedSeats, hollowAt })
  const cabinHeld = cabinFillHolds(cabinThroughGlass)
  if (process.env.VW_CABIN_DUMP) {
    const dir = process.env.VW_CABIN_DUMP
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${vehicleId}-hero.hms`), heroBytes)
    heroSubMeshes.filter((s) => s.slot === 'cockpit').forEach((s, i) => writeFileSync(join(dir, `${vehicleId}-cockpit${i}.hms`), s.bytes))
    writeFileSync(join(dir, `${vehicleId}-cabin.json`), JSON.stringify({ eye: resolvedEye, seats: resolvedSeats, size: baked.size, fill: cabinThroughGlass, hollowAt }))
  }
  if (!cabinHeld.ok) {
    throw new Error(`Hero "${vehicleId}" cabin is hollow through the glass: ${cabinHeld.note}; ${hollowWhere(cabinThroughGlass, hollowAt)}`)
  }
  const immutableBytes = heroBytes.length + Buffer.byteLength(JSON.stringify(mesh.detailCharts)) + (mechanical ? Buffer.byteLength(JSON.stringify(mechanical)) : 0)
  if (immutableBytes > MAX_HMS_BYTES) {
    throw new Error(`Hero "${vehicleId}" mesh, detail charts and mechanical ownership exceed the byte budget (${immutableBytes})`)
  }
  const lod1 = bakeHeroLod1({ reduced, source, labels: rawLabels, glb, baked, recipe, cutSpec: resolvedCutSpec, grille: grilleOnly, equipment, vehicleId })
  // Lossless per-pixel paint/trim, shut-line and gloss-trim mask over the LOD0 atlas UVs (`heroSurfaceMask`).
  const heroSurfaceMaskBytes = mesh.surfaceMask ? writePng(HERO_SURFACE_MASK_SIDE, HERO_SURFACE_MASK_SIDE, mesh.surfaceMask) : null
  const tEnd = performance.now()
  return {
    heroBytes,
    ...(heroSurfaceMaskBytes ? { heroSurfaceMaskBytes } : {}),
    heroCharts: mesh.detailCharts,
    heroLod1Bytes: lod1.bytes,
    heroLod1Charts: lod1.charts,
    bodyCoarse: coarse,
    seats: resolvedSeats,
    eye: resolvedEye,
    windscreen,
    heroRestBox: { size: [...baked.size], per: 4, low: [0, 0, 0] },
    // The simulation motor lists front left/right first, followed by rear left/right. Where each wheel sits is the
    // split's; its radius and width are its tyre's (the car's wheel spec, page/wheel-spec.ts), so the drawn wheel,
    // the looks' tyres and the foot's reach agree.
    heroWheels: heroWheelsOf(source, heroVehicle(vehicleId)?.wheels),
    heroBadges: resolvedCutSpec.badges || null,
    // The livery (page/hero-livery.ts) with the bolt-on part its equipment rides, which plain paints hide.
    ...(resolvedCutSpec.livery ? { heroLivery: { ...resolvedCutSpec.livery,
      equipmentParts: resolvedCutSpec.equipment ? [resolvedCutSpec.equipment.part ?? HERO_PART_ID.BOLT_ANTENNA] : [] } } : {}),
    // The drawn lamp signature (page/hero-livery.ts `HeroLamps`): its registry entry's `lamps`, or the default look.
    ...(heroLamps(vehicleId) ? { heroLamps: heroLamps(vehicleId) } : {}),
    ...(heroSubMeshes.length ? { heroSubMeshes } : {}),
    ...(moduleBake ? { rimMesh: moduleBake.rimMesh, heroCockpit: moduleBake.cockpit } : {}),
    stats: {
      modules: moduleBake ? moduleBake.stats : 'procedural',
      ...(interior ? { interior: interior.stats } : {}),
      cabinThroughGlass: { share: cabinThroughGlass.share, worst: cabinThroughGlass.worst, seats: cabinThroughGlass.seats, lines: cabinThroughGlass.lines, area: cabinThroughGlass.area },
      source: 'curve-sliced',
      landmarks,
      byteLength: heroBytes.length,
      surfaceMaskBytes: heroSurfaceMaskBytes?.length ?? 0,
      immutableBytes,
      triangles,
      vertices: mesh.vertices.length / 8,
      layers: mesh.layers,
      parts: mesh.parts,
      silhouette,
      deform,
      components: source.components,
      exteriorTriangles: exterior.labels.length,
      preFairTriangles: preFair.labels.length,
      engineBayTriangles: engineBay?.triangles.length ?? 0,
      wheelLinerTriangles: wheelLiners.triangles.length,
      grilleTriangles: grille?.triangles.length ?? 0,
      equipmentTriangles: equipment?.triangles.length ?? 0,
      panelRimTriangles: panelRims?.triangles.length ?? 0,
      panelRimVertices: panelRims?.vertices.length ?? 0,
      lod1: lod1.stats,
      cabin: {
        clear: cabin.clear, rays: cabin.rays,
        clear40Cm: cabin.clear40Cm, rays40Cm: cabin.rays40Cm,
        clearEye: cabin.clearEye, raysEye: cabin.raysEye,
        panesClear: cabin.panesClear, panes: cabin.panes,
        joins: cabin.joined, enclosed: cabin.enclosed,
      },
      ms: +(tEnd - t0).toFixed(0),
      timings: {
        segment: +(tSeg - t0).toFixed(0),
        preQemAndQem: +(tQem - tSeg).toFixed(0),
        check: +(tCheck - tQem).toFixed(0),
        chartAndPack: +(tEnd - tCheck).toFixed(0),
      },
    },
  }
}

/** Reviewed segmentation of the posed source, cached by recipe and posed geometry (it is the slow step of a hero-only repack). */
function segmentLabels(input, cacheDir = join(homedir(), '.village', 'engine', 'bake-cache')) {
  const { source, recipe, trimBoxes = [] } = input
  const hash = createHash('sha256').update('richter-labels:1:').update(recipe.cacheKey)
    .update(new Uint8Array(source.positions.buffer, source.positions.byteOffset, source.positions.byteLength))
    .update(new Uint8Array(source.indices.buffer, source.indices.byteOffset, source.indices.byteLength))
  if (trimBoxes.length) hash.update(JSON.stringify(trimBoxes))
  const key = hash.digest('hex')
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

function segmentFresh({ glb, baked, source, recipe, trimBoxes = [] }) {
  const primitives = []
  for (let at = 0; at < source.materials.length;) {
    const material = source.materials[at]
    let end = at + 1
    while (end < source.materials.length && source.materials[end] === material) end++
    primitives.push({ firstTriangle: at, triangleCount: end - at, material })
    at = end
  }
  const hasTex = trimBoxes.some((b) => b.maxLuma !== undefined) && glb?.uvs && glb?.baseTex?.data
  const faceLuma = hasTex ? (f) => {
    const { uvs, baseTex: { data, width, height } } = glb
    let sum = 0
    for (let k = 0; k < 3; k++) {
      const i = source.indices[f * 3 + k]
      const u = ((uvs[i * 2] % 1) + 1) % 1, v = ((uvs[i * 2 + 1] % 1) + 1) % 1
      const px = Math.min(width - 1, Math.floor(u * width)), py = Math.min(height - 1, Math.floor(v * height))
      const off = (py * width + px) * 4
      sum += (0.2126 * data[off] + 0.7152 * data[off + 1] + 0.0722 * data[off + 2]) / 255
    }
    return sum / 3
  } : null
  return segmentHeroMesh({
    positions: source.positions, indices: source.indices, size: baked.size, scale: recipe.projection.scale,
    masks: recipe.masks, metadata: { primitives, materials: glb.hero.materials }, overrides: recipe.seeds, trimBoxes, faceLuma,
  }).labels
}
