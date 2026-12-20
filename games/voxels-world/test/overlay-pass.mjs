// The cars' overlay pass holds no indirect draw (#957, page/main/overlay-pass.ts). With the crumbs' sparks (an indirect
// draw whose count crumbs-compute writes from this frame's depth) in the same pass, the cars' vertex work on Apple's GPU
// waited for the far model's fragments with nothing beside it; in a pass of their own it ran beside them and the
// chase's GPU frame took 0.7 ms less. Without a GPU:
//
//   - the split: `tail` ends the cars' pass before it begins `overlay-tbdr-crumbs`, over the same colour (and velocity)
//     views, its depth loaded even where the first pass cleared it (indoors), its viewport and scissor the picture's;
//     with `inline` the one pass goes on;
//   - the wiring: frame-overlays.ts records every draw of the cars' pass before the tail, and the crumbs (whose record
//     is the indirect draw), tube lights, beacons and in-pass glass on the tail, in the order they had;
//   - the same frame driven through a stand-in encoder: no pass that draws pieces or cars holds an indirect draw.
//
//   node ../games/voxels-world/test/overlay-pass.mjs
import { readFileSync } from 'node:fs'
import { createOverlayPass } from '../places/sf/main/overlay-pass.ts'
import { readSource } from '../../../engine/test/lib/page-source.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** A stand-in encoder: each pass's descriptor as it was at begin, what was drawn in it, and the order of begin and end. */
function standIn() {
  const passes = [], order = []
  return {
    passes, order,
    beginRenderPass(d) {
      const rec = {
        label: d.label,
        colors: d.colorAttachments.map((c) => ({ view: c.view, loadOp: c.loadOp })),
        depth: { view: d.depthStencilAttachment.view, loadOp: d.depthStencilAttachment.depthLoadOp },
        draws: [], viewport: null, scissor: null, ended: false,
      }
      passes.push(rec); order.push(`begin ${d.label}`)
      return {
        rec,
        setViewport(...a) { rec.viewport = a },
        setScissorRect(...a) { rec.scissor = a },
        draw(what) { rec.draws.push(what ?? 'draw') },
        drawIndirect() { rec.draws.push('indirect') },
        end() { rec.ended = true; order.push(`end ${d.label}`) },
      }
    },
  }
}

console.log('the split')
{
  const op = createOverlayPass(), enc = standIn()
  const pass = op.begin(enc, 'colour', 'velocity', 'depth', true, [640, 360])
  pass.draw('cars')
  const tail = op.tail(enc, pass, [640, 360], false)
  tail.drawIndirect()
  tail.end()
  const [a, b] = enc.passes
  check(enc.order.join(' > ') === 'begin overlay-tbdr > end overlay-tbdr > begin overlay-tbdr-crumbs > end overlay-tbdr-crumbs', `the cars' pass ends before the crumbs' begins (${enc.order.join(' > ')})`)
  check(b && JSON.stringify(b.colors.map((c) => c.view)) === JSON.stringify(['colour', 'velocity']) && b.colors.every((c) => c.loadOp === 'load'), 'the crumbs\' pass loads the same colour and velocity')
  check(a.depth.loadOp === 'clear' && b.depth.loadOp === 'load' && b.depth.view === 'depth', 'its depth is loaded, though the first pass cleared it (indoors)')
  check(JSON.stringify(b.viewport) === '[0,0,640,360,0,1]' && JSON.stringify(b.scissor) === '[0,0,640,360]', 'its viewport and scissor are the picture\'s')
  check(!a.draws.includes('indirect'), 'the cars\' pass holds no indirect draw')
  const op2 = createOverlayPass(), enc2 = standIn()
  const p2 = op2.begin(enc2, 'colour', null, 'depth', false, [800, 450])
  check(op2.tail(enc2, p2, [800, 450], true) === p2 && enc2.passes.length === 1 && enc2.passes[0].colors.length === 1 && enc2.passes[0].depth.loadOp === 'load', 'inline (crumbsInline): one pass goes on; without TAA one colour target')
  const p3 = op2.begin(enc2, 'colour2', 'vel2', 'depth2', false, [800, 450])
  const t3 = op2.tail(enc2, p3, [800, 450], false)
  check(t3.rec.colors.length === 2 && t3.rec.colors[1].view === 'vel2' && t3.rec.depth.view === 'depth2', 'the next frame\'s tail follows that frame\'s targets')
}

console.log('the wiring in frame-overlays.ts')
const src = readFileSync(new URL('../places/sf/main/frame-overlays.ts', import.meta.url), 'utf8')
const crumbs = readFileSync(new URL('../../../engine/page/crumbs.ts', import.meta.url), 'utf8')
const begin = src.indexOf('overlayPass.begin('), split = src.indexOf('overlayPass.tail('), end = src.indexOf('tail.end()')
const block = src.slice(begin, end + 20)
const onPass = [...block.matchAll(/(\w[\w.?]*)\((pass)\)/g)].map((m) => ({ at: m.index + begin, call: m[1] }))
const onTail = [...block.matchAll(/(\w[\w.?]*)\((tail)[,)]/g)].map((m) => ({ at: m.index + begin, call: m[1] }))
{
  check(begin > 0 && split > begin && end > split, 'frame-overlays.ts begins the overlay pass, splits it, and ends the tail')
  check(onPass.every((c) => c.at < split) && onPass.some((c) => /falling\.record$/.test(c.call)) && onPass.some((c) => /recordOpaque$/.test(c.call)), `every draw on the cars' pass is recorded before the split (${onPass.map((c) => c.call).join(', ')})`)
  check(JSON.stringify(onTail.map((c) => c.call)) === JSON.stringify(['debris.record', 'sparkling?.record', 'march.tubeLights.record', 'racing?.recordBeacons', 'sourceDisplay.recordGlass?.', 'husk.recordGlass', 'recordHeroGlass', 'falling.recordGlass']), `the crumbs, sparks, tube lights, beacons and glass on the tail, in their order (${onTail.map((c) => c.call).join(', ')})`)
  const rec = crumbs.slice(crumbs.indexOf('    record(pass) {'), crumbs.indexOf('    draw(encoder, to, view, temporal) {'))
  check(/drawIndirect\(/.test(rec), 'the crumbs\' record is the indirect draw (crumbs.ts), the reason for the split')
}

console.log('a frame through the stand-in')
{
  // The overlay block's calls, in source order, made on a stand-in: `pass` and `tail` as frame-overlays.ts makes them.
  const op = createOverlayPass(), enc = standIn()
  const pass = op.begin(enc, 'colour', 'velocity', 'depth', false, [640, 360])
  let tail = pass, split = false
  const calls = [...onPass, ...onTail].sort((x, y) => x.at - y.at)
  for (const c of calls) {
    const target = onTail.includes(c) ? (split ? tail : (split = true, tail = op.tail(enc, pass, [640, 360], false))) : pass
    if (c.call === 'debris.record') target.drawIndirect(); else target.draw(c.call)
  }
  tail.end()
  const carsPass = enc.passes.find((p) => p.draws.some((d) => /falling\.record$|recordOpaque$/.test(d)))
  check(carsPass && !carsPass.draws.includes('indirect'), `the pass that draws the pieces and cars holds no indirect draw (${carsPass?.label}: ${carsPass?.draws.length} draws)`)
  check(enc.passes.some((p) => p.draws.includes('indirect') && p.label === 'overlay-tbdr-crumbs'), 'the indirect draw is in overlay-tbdr-crumbs')
}

console.log('fixed-cost overlay & shader guards (#957, #1155, #1181, #1182)')
{
  const loopSrc = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
  const piecesSrc = readSource(new URL('../../../engine/page/pieces.ts', import.meta.url), 'utf8')
  const screensSrc = readFileSync(new URL('../../../engine/page/screens.ts', import.meta.url), 'utf8')
  const farSrc = readFileSync(new URL('../../../engine/page/far.ts', import.meta.url), 'utf8')
  const heroSrc = readFileSync(new URL('../../../engine/page/hero-mesh/shaders.ts', import.meta.url), 'utf8') + readFileSync(new URL('../../../engine/page/hero-mesh/renderer.ts', import.meta.url), 'utf8')
  const envProbeSrc = readFileSync(new URL('../../../engine/page/env-probe.ts', import.meta.url), 'utf8')
  const glowSrc = readSource(new URL('../../../engine/page/glow.ts', import.meta.url), 'utf8')
  const marchSrc = readSource(new URL('../../../engine/page/march.ts', import.meta.url), 'utf8')
  const marchShadeSrc = readSource(new URL('../../../engine/page/march-shade.ts', import.meta.url), 'utf8')
  const sceneSrc = readFileSync(new URL('../places/sf/main/frame-scene.ts', import.meta.url), 'utf8')
  const gtaoSrc = readFileSync(new URL('../../../engine/page/gtao.ts', import.meta.url), 'utf8')
  const streetSrc = readFileSync(new URL('../../../kits/open-world/street/types.ts', import.meta.url), 'utf8')
  const livingSrc = readFileSync(new URL('../../../kits/vehicles/living/controller.ts', import.meta.url), 'utf8')
  check(/overlayAuxNeeded\s*=\s*Boolean\(isLookCompositeActive\(glowLook\)\s*\|\|\s*isDofActive\(glowLook\)\)/.test(loopSrc) && /const runOverlayAux = taaActive && overlayAuxNeeded/.test(src), 'overlay surfaceAux passes are gated on active look composite or DoF (skipped in normal play)')
  check(/skin\.hasGlass !== false/.test(src) && !/label:\s*'overlay-voxel-glass'/.test(src) && /override GLASS_STAGE: u32 = 0u;/.test(heroSrc), 'hero glass filters out non-glass sub-meshes, merges voxel glass, and blends in two stages (#1155)')
  check(/getCarplayUnit\(\)\?\.record\(pass,/.test(src) && /anyInView/.test(screensSrc), 'CarPlay records inline inside overlay-tbdr and screens.ts frustum-culls before opening a pass')
  check(/override GHOST: bool = false;/.test(piecesSrc) && /override SOLID_CULL: bool = true;/.test(piecesSrc) && /constants:\s*\{\s*GHOST:\s*1\s*\}/.test(piecesSrc) && /constants:\s*\{\s*SOLID_CULL:\s*0\s*\}/.test(piecesSrc), 'pieces.ts specializes GHOST discard out of normal solid pipelines and early-rejects rigid back-facing solid quads')
  const farVs = farSrc.slice(farSrc.indexOf('fn farVertex('), farSrc.indexOf('@vertex fn vs('))
  check(farVs.length > 0 && !/\bpow\s*\(/.test(farVs) && /dot\(n, baseWorld\) >= 0\.0/.test(farVs), 'far.ts farVertex avoids per-vertex pow() and rejects back-facing quads before projection')
  const fsOpaqueIdx = farSrc.indexOf('@fragment fn fsOpaque(')
  const fsOpaqueEnd = farSrc.indexOf('@fragment fn fsOpaqueVel(', fsOpaqueIdx)
  const fsOpaqueBody = fsOpaqueIdx > 0 && fsOpaqueEnd > fsOpaqueIdx ? farSrc.slice(fsOpaqueIdx, fsOpaqueEnd) : ''
  const fsBoundaryColorIdx = farSrc.indexOf('@fragment fn fs(')
  const fsBoundaryColorEnd = farSrc.indexOf('@fragment fn fsVel(', fsBoundaryColorIdx)
  const fsBoundaryColorBody = fsBoundaryColorIdx > 0 && fsBoundaryColorEnd > fsBoundaryColorIdx ? farSrc.slice(fsBoundaryColorIdx, fsBoundaryColorEnd) : ''
  check(
    /@fragment fn fsSeed\(/.test(farSrc)
    && /@fragment fn fsBoundaryDepth\(/.test(farSrc)
    && fsOpaqueBody.length > 0
    && !/\bdiscard\b/.test(fsOpaqueBody)
    && !/textureLoad\s*\(\s*marched/.test(fsOpaqueBody)
    && fsBoundaryColorBody.length > 0
    && !/\bdiscard\b/.test(fsBoundaryColorBody)
    && /draws\.issueOpaque\(/.test(farSrc)
    && !/march-patch-vel/.test(marchSrc)
    && !/patchVelocity/.test(sceneSrc),
    'far.ts restores Early-Z/HSR (depth-only boundary prepass + zero-discard equal colour pass + fsOpaque) and folds velocity without march-patch-vel (#1181)',
  )
  const pfBody = envProbeSrc.slice(envProbeSrc.indexOf('prefilterMips(encoder'), envProbeSrc.indexOf('invalidate() {'))
  check(
    !/scratchTexture/.test(envProbeSrc)
    && !/copyTextureToTexture/.test(envProbeSrc)
    && (pfBody.match(/beginComputePass/g)?.length ?? 0) === 1
    && /envProbePrefilterFaces\(/.test(pfBody),
    'env-probe.ts prefilters mips in 1 compute pass, 0 copies, with rolling single-face updates for mips >= 32px (#1182)',
  )
  check(
    /override RCAS: bool = false;/.test(glowSrc)
    && /override RAIN: bool = false;/.test(glowSrc)
    && !/const RAIN = \/\* wgsl \*\//.test(glowSrc)
    && /glowRcasSharp/.test(loopSrc),
    'glow.ts folds RCAS and rain into the final display composite behind WGSL overrides (#1182)',
  )
  check(
    /override USE_VOL_CLOUDS: bool = false;/.test(marchShadeSrc)
    && /compositeVolumetricCloudsSky\(/.test(marchShadeSrc)
    && !/volClouds\.compositeSky\(/.test(sceneSrc),
    'volumetric clouds composite folds into march-shade.ts sky-miss branch behind USE_VOL_CLOUDS (#1182)',
  )
  const fxSrc = readFileSync(new URL('../places/sf/main/frame-post-fx.ts', import.meta.url), 'utf8')
  const froxelSrc = readFileSync(new URL('../places/sf/main/frame-froxel.ts', import.meta.url), 'utf8')
  check(
    /name:\s*'post-puffs'/.test(fxSrc) && /name:\s*'post-combat'/.test(fxSrc) && /name:\s*'post-froxel'/.test(fxSrc) && /overlayGraph\.execute\(encoder\)/.test(fxSrc)
    && /smoke\.prepare\(/.test(fxSrc)
    && /combat\.prepare\(/.test(fxSrc)
    && /froxelFog\.prepareApply\(/.test(froxelSrc)
    && /postFx\.record\(frameInput, resultScratch\)/.test(src),
    'the post-overlay stage merges puffs, combat-tools, and froxel-fog into one post-overlays-color pass (#1182, #1495)',
  )
  check(
    fxSrc.indexOf('smoke.prepare(') > 0 && fxSrc.indexOf('smoke.prepare(') < fxSrc.indexOf('froxel.prepare('),
    "smoke's solid flames write depth before froxel fog looks for depth edges (#1182)",
  )
  const looksSrc = readFileSync(new URL('../../../engine/page/looks.ts', import.meta.url), 'utf8')
  check(
    !/textureSampleLevel\(spread,[^;]*\bsrcLo\b/.test(looksSrc),
    "looks.ts clamps the bloom picture by its own lower bound, not the scene's half texel",
  )
  check(
    !/['"]march-vis-depth['"]/.test(marchSrc)
    && /visInput:\s*true/.test(marchSrc)
    && /vis1Tex:\s*texture_2d<f32>/.test(gtaoSrc)
    && /vis0Tex:\s*texture_2d<u32>/.test(gtaoSrc),
    'march.ts eliminates march-vis-depth and dispatches vis-direct compute GTAO (#1182)',
  )
  check(
    /export const CAR_DRAWN = DEVICE === 'phone' \? 1400 : STREET_MESH_DIST/.test(streetSrc)
    && /const LIVING_FINE_OUT_SQ = 620 \* 620/.test(livingSrc)
    && /const ang = rad \/ \(depthAlong \* tanHalf\)/.test(piecesSrc),
    'street cars align draw horizon with STREET_MESH_DIST, distant living vehicles fall back to coarse body past 60 m with hysteresis, and pieces.ts angular-culls tiny distant pieces (#957)',
  )
}

console.log('zero-copy car glass (#1155)')
{
  // See-through car glass drew in two passes of its own (`hero-glass`), each after a full-screen copy of the scene
  // (`heroSceneCopy`), and per skin in podium reflections and probes. It now blends at the tail of the overlay pass.
  const pipelinesSrc = ['pipelines', 'pipeline-warmup', 'pipeline-prewarm'].map((n) => readFileSync(new URL(`../places/sf/main/${n}.ts`, import.meta.url), 'utf8')).join('\n')
  const heroSrc = readFileSync(new URL('../../../engine/page/hero-mesh/shaders.ts', import.meta.url), 'utf8') + readFileSync(new URL('../../../engine/page/hero-mesh/renderer.ts', import.meta.url), 'utf8')
  const beginPasses = [...src.matchAll(/beginRenderPass\(\s*(\w+)/g)].map((m) => m[1])
  check(!/label:\s*'hero-glass'/.test(src) && !beginPasses.some((d) => /glass/i.test(d)), `no render pass of the glass's own (passes begun: ${beginPasses.join(', ')})`)
  check(!/heroSceneCopy|hero-behind-glass/.test(src + pipelinesSrc) && !/copyTextureToTexture/.test(src), 'no full-screen copy of the scene for the glass')
  check(!/\bopaqueScene\b/.test(heroSrc), 'the hero shader and renderer bind no copy of the scene')
  const glassAt = onTail.find((c) => c.call === 'recordHeroGlass')?.at ?? -1
  check(glassAt > 0 && glassAt > Math.max(...onTail.filter((c) => c.call !== 'recordHeroGlass' && c.call !== 'falling.recordGlass').map((c) => c.at)), 'the street\'s hero glass draws on the overlay tail, after every opaque draw')
  const refl = src.slice(src.indexOf('const rpass = encoder.beginRenderPass('), src.indexOf('rpass.end()'))
  check(/recordHeroGlass\(rpass, reflected\)/.test(refl), 'the podium reflection draws its glass in its own scene pass')
  check(!/heroGlassPasses/.test(src), 'the overlay pass count holds no glass passes')
  // All far panes before any near one let a nearer car's far pane depth-cull a farther car's near pane (review, #1155).
  const rhg = src.slice(src.indexOf('const recordHeroGlass = ('), src.indexOf('const sourceDisplay = getSourceDisplay'))
  check(/for \(let index = 0; index < prepared\.glassSkins\.length; index\+\+\) \{[\s\S]*?heroGlassSkinSet\.add\(prepared\.glassSkins\[index\]\)\s*prepared\.frame\.recordGlass\(pass, skins, 1\)\s*prepared\.frame\.recordGlass\(pass, skins, 2\)\s*\}/.test(rhg)
    && /heroGlassSkinsScratch\.push/.test(src) && /heroEntriesScratch\.sort\(compareDepthDesc\)/.test(src), 'car by car from the farthest, each car\'s far panes then its near ones')
}

console.log('vehicle glass refraction copy split (#2181)')
{
  const op = createOverlayPass(), enc = standIn()
  const p = op.begin(enc, 'colour', 'velocity', 'depth', true, [1280, 720])
  p.draw('husk-opaque')
  const g = op.glass(enc, p, [1280, 720], () => { enc.order.push('copy scene-color') })
  g.draw('husk-glass')
  g.end()
  const [, glassPass] = enc.passes
  check(
    enc.order.join(' > ') === 'begin overlay-tbdr > end overlay-tbdr > copy scene-color > begin overlay-tbdr-glass > end overlay-tbdr-glass',
    `overlayPass.glass ends opaque pass, runs copy callback outside render pass, and opens overlay-tbdr-glass (${enc.order.join(' > ')})`,
  )
  check(
    glassPass && JSON.stringify(glassPass.colors.map((c) => c.view)) === JSON.stringify(['colour', 'velocity'])
    && glassPass.colors.every((c) => c.loadOp === 'load') && glassPass.depth.loadOp === 'load' && glassPass.depth.view === 'depth'
    && JSON.stringify(glassPass.viewport) === '[0,0,1280,720,0,1]' && JSON.stringify(glassPass.scissor) === '[0,0,1280,720]',
    'overlay-tbdr-glass loads colour, velocity, and depth with the active viewport/scissor',
  )
  const opaqueAt = src.indexOf('if (drawHusk && husk) husk.record(pass)')
  const copySplitAt = src.indexOf('overlayPass.glass(encoder, tail, to.size')
  const glassAt = src.indexOf('if (drawHusk && husk) husk.recordGlass(tail)')
  check(opaqueAt > 0 && copySplitAt > opaqueAt && glassAt > copySplitAt, 'frame-overlays.ts schedules opaque -> overlayPass.glass copy -> husk.recordGlass in order')
  check(
    /isVehicleGlassRefractionEnabled\(qualityTier, off\)/.test(src)
    && /sceneColorCopy\.prepare\(to\.size\[0\], to\.size\[1\], to\.format, wantSceneColorCopy, to\.allocSize\)/.test(src)
    && /huskWorldScratch\.sceneColorTex = sceneColorSnap\.view/.test(src)
    && /huskWorldScratch\.sceneColorSampler = sceneColorSnap\.sampler/.test(src)
    && /huskWorldScratch\.sceneColorEnabled = sceneColorSnap\.enabled/.test(src)
    && /huskWorldScratch\.sceneColorUvScale = sceneColorSnap\.uvScale/.test(src)
    && /huskWorldScratch\.sceneColorUvClamp = sceneColorSnap\.uvClamp/.test(src)
    && /overlayPass\.glass\(encoder, tail, to\.size, runSceneColorCopy\)/.test(src)
    && /sceneColorCopy\.destroy\(\)/.test(src),
    'frame-overlays.ts tier-gates sceneColorCopy on to.allocSize, exposes HuskWorld bindings with zero-alloc callback, and destroys on teardown',
  )
}

if (failures.length) { console.log(`\noverlay-pass: ${failures.length} failed`); process.exit(1) }
console.log('\noverlay-pass: ok')
