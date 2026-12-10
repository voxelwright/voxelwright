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
//   node test/overlay-pass.mjs
import { readFileSync } from 'node:fs'
import { createOverlayPass } from '../page/main/overlay-pass.ts'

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
const src = readFileSync(new URL('../page/main/frame-overlays.ts', import.meta.url), 'utf8')
const crumbs = readFileSync(new URL('../page/crumbs.ts', import.meta.url), 'utf8')
const begin = src.indexOf('overlayPass.begin('), split = src.indexOf('overlayPass.tail('), end = src.indexOf('tail.end()')
const block = src.slice(begin, end + 20)
const onPass = [...block.matchAll(/(\w[\w.?]*)\((pass)\)/g)].map((m) => ({ at: m.index + begin, call: m[1] }))
const onTail = [...block.matchAll(/(\w[\w.?]*)\((tail)\)/g)].map((m) => ({ at: m.index + begin, call: m[1] }))
{
  check(begin > 0 && split > begin && end > split, 'frame-overlays.ts begins the overlay pass, splits it, and ends the tail')
  check(onPass.every((c) => c.at < split) && onPass.some((c) => /falling\.record$/.test(c.call)) && onPass.some((c) => /recordOpaque$/.test(c.call)), `every draw on the cars' pass is recorded before the split (${onPass.map((c) => c.call).join(', ')})`)
  check(JSON.stringify(onTail.map((c) => c.call)) === JSON.stringify(['debris.record', 'march.tubeLights.record', 'racing?.recordBeacons', 'falling.recordGlass', 'sourceDisplay.recordGlass?.', 'husk.recordGlass']), `the crumbs, tube lights, beacons and glass on the tail, in their order (${onTail.map((c) => c.call).join(', ')})`)
  check(/mainHero\.frame\.recordGlassBlended\(tail,/.test(block.slice(split - begin)), 'inline street hero glass records on tail via hardware blending (#1155)')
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
  const loopSrc = readFileSync(new URL('../page/main/frame-loop.ts', import.meta.url), 'utf8')
  const piecesSrc = readFileSync(new URL('../page/pieces.ts', import.meta.url), 'utf8')
  const screensSrc = readFileSync(new URL('../page/screens.ts', import.meta.url), 'utf8')
  const farSrc = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
  const heroSrc = readFileSync(new URL('../page/hero-mesh.ts', import.meta.url), 'utf8')
  const envProbeSrc = readFileSync(new URL('../page/env-probe.ts', import.meta.url), 'utf8')
  const streetSrc = readFileSync(new URL('../page/street.ts', import.meta.url), 'utf8')
  const livingSrc = readFileSync(new URL('../page/living.ts', import.meta.url), 'utf8')
  check(/overlayAuxNeeded\s*=\s*Boolean\(isLookCompositeActive\(glowLook\)\s*\|\|\s*isDofActive\(glowLook\)\)/.test(loopSrc) && /const runOverlayAux = taaActive && overlayAuxNeeded/.test(src), 'overlay surfaceAux passes are gated on active look composite or DoF (skipped in normal play)')
  check(
    /skin\.hasGlass !== false/.test(src)
    && !/label:\s*'overlay-voxel-glass'/.test(src)
    && /const inlineHeroGlass = Boolean\(hasHeroGlass && !podiumActive && !activeProbe && !runOverlayAux\)/.test(src)
    && /const heroGlassPasses = hasHeroGlass && mainHero && !inlineHeroGlass/.test(src)
    && /override GLASS_BLEND: bool = false;/.test(heroSrc)
    && /if \(!GLASS_BLEND\)/.test(heroSrc)
    && /recordGlassBlended\(pass/.test(heroSrc),
    'hero glass filters out non-glass sub-meshes, composites street glass inline with hardware blending (0 extra passes/copies), and keeps podium/probe exact (#1155)',
  )
  check(/getCarplayUnit\(\)\?\.record\(pass,/.test(src) && /anyInView/.test(screensSrc), 'CarPlay records inline inside overlay-tbdr and screens.ts frustum-culls before opening a pass')
  check(/override GHOST: bool = false;/.test(piecesSrc) && /override SOLID_CULL: bool = true;/.test(piecesSrc) && /constants:\s*\{\s*GHOST:\s*1\s*\}/.test(piecesSrc) && /constants:\s*\{\s*SOLID_CULL:\s*0\s*\}/.test(piecesSrc), 'pieces.ts specializes GHOST discard out of normal solid pipelines and early-rejects rigid back-facing solid quads')
  const farVs = farSrc.slice(farSrc.indexOf('fn farVertex('), farSrc.indexOf('@vertex fn vs('))
  check(farVs.length > 0 && !/\bpow\s*\(/.test(farVs) && /dot\(n, baseWorld\) >= 0\.0/.test(farVs), 'far.ts farVertex avoids per-vertex pow() and rejects back-facing quads before projection')
  const fsOpaqueIdx = farSrc.indexOf('@fragment fn fsOpaque(')
  const fsOpaqueEnd = farSrc.indexOf('@fragment fn fsPortal(', fsOpaqueIdx)
  const fsOpaqueBody = fsOpaqueIdx > 0 && fsOpaqueEnd > fsOpaqueIdx ? farSrc.slice(fsOpaqueIdx, fsOpaqueEnd) : ''
  check(
    /@fragment fn fsSeed\(/.test(farSrc)
    && fsOpaqueBody.length > 0
    && !/\bdiscard\b/.test(fsOpaqueBody)
    && !/textureLoad\s*\(\s*marched/.test(fsOpaqueBody)
    && /draws\.issueOpaque\(/.test(farSrc),
    'far.ts pre-seeds marched depth and routes distant full-tile sections through zero-discard fsOpaque for hardware Early-Z/HSR (#1181)',
  )
  const pfBody = envProbeSrc.slice(envProbeSrc.indexOf('prefilterMips(encoder) {'), envProbeSrc.indexOf('invalidate() {'))
  check(
    !/scratchTexture/.test(envProbeSrc)
    && !/copyTextureToTexture/.test(envProbeSrc)
    && (pfBody.match(/beginComputePass/g)?.length ?? 0) === 1,
    'env-probe.ts prefilters all mips in 1 compute pass with 0 texture copies and no scratch texture (#1182)',
  )
  check(
    /export const CAR_DRAWN = DEVICE === 'phone' \? 1400 : STREET_MESH_DIST/.test(streetSrc)
    && /const LIVING_FINE_OUT_SQ = 620 \* 620/.test(livingSrc)
    && /const ang = rad \/ \(depthAlong \* tanHalf\)/.test(piecesSrc),
    'street cars align draw horizon with STREET_MESH_DIST, distant living vehicles fall back to coarse body past 60 m with hysteresis, and pieces.ts angular-culls tiny distant pieces (#957)',
  )
}

if (failures.length) { console.log(`\noverlay-pass: ${failures.length} failed`); process.exit(1) }
console.log('\noverlay-pass: ok')
