// Built-in AI Game-Dev IDE extensions (#98):
// Every core Voxelwright dev tool registers through the same `StudioExtension` interface that
// user/agent engine plugins (`engine/plugins/*/page.ts`) use — panels, T3 bug context collectors,
// dynamic MCP Game-Use tools (`game_ext_*`), and 1-click AI playbooks.
import type { PickInfo } from '../recorder.ts'
import { isWorldSettled } from './agent-bridge.ts'
import type { StudioExtensionRegistry } from './ext.ts'
import type { StudioCtx, StudioEngineHandle, StudioExtension } from './types.ts'
import { makeAssetWorkbenchExtension } from './workbench-ext.ts'
import { makeCharactersExtension } from './characters-ext.ts'

/**
 * San Francisco landmarks in world metres (UTM 10N, as `engine.pose` has them on the SF realm). `target` is where the
 * landmark stands (sf/heroes.json's place, `yaw` its facing, degrees clockwise from north) or the spot itself; `at`
 * and `look` ([yaw, pitch] in degrees, as a bookmark has them) are the camera that frames it, made from the target
 * by `framed` below. `arrive` is the realm's own first view (sf/realm.json `arrive`).
 */
export interface SfLandmark { label: string; at: [number, number, number]; look: [number, number]; target?: [number, number, number]; yaw?: number }

/** A camera `dist` m from `target` along compass `bearing` (where the camera stands, seen from the target), `up` m above it, aimed at `aimUp` m above the target (`aimAhead` m further along `aimBearing`). */
function framed(label: string, target: [number, number, number], view: { bearing: number; dist: number; up: number; aimUp?: number; aimAhead?: number; aimBearing?: number }, yaw?: number): SfLandmark {
  const rad = (d: number) => (d * Math.PI) / 180
  const aimB = rad(view.aimBearing ?? yaw ?? 0), ahead = view.aimAhead ?? 0
  const aim: [number, number, number] = [target[0] + Math.sin(aimB) * ahead, target[1] + (view.aimUp ?? 0), target[2] - Math.cos(aimB) * ahead]
  const b = rad(view.bearing)
  const at: [number, number, number] = [target[0] + Math.sin(b) * view.dist, target[1] + view.up, target[2] - Math.cos(b) * view.dist]
  const dx = aim[0] - at[0], dy = aim[1] - at[1], dz = aim[2] - at[2]
  const r2 = (n: number) => Math.round(n * 100) / 100
  return {
    label,
    target,
    ...(yaw !== undefined ? { yaw } : {}),
    at: [r2(at[0]), r2(at[1]), r2(at[2])],
    look: [r2((Math.atan2(dx, -dz) * 180) / Math.PI), r2((Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI)],
  }
}

export const SF_LANDMARKS: Record<string, SfLandmark> = {
  arrive: { label: 'Ina Coolbrith Park (arrival)', at: [51646.7, 86.0, 66402.3], look: [120.21, -0.52] },
  // (The saloon's and Taylor & Green's given heights are under Russian Hill's ground, about 79 m and 69 m there: the eye is set from the ground.
  // The saloon itself stands on the kerb at sf/realm.json `kept`, cells [516046, 0, 663900].)
  saloon: framed('Kept Marconi 3', [51604.6, 30, 66390.0], { bearing: 200, dist: 26, up: 66, aimUp: 50 }),
  salesforce: framed('Salesforce Tower', [53099, 24, 67338], { bearing: 300, dist: 700, up: 230, aimUp: 170 }, 139),
  transamerica: framed('Transamerica Pyramid', [52580, 24, 66743], { bearing: 320, dist: 520, up: 140, aimUp: 120 }, 90),
  ferry: framed('Ferry Building', [53402, 23, 66697], { bearing: 70, dist: 260, up: 25, aimUp: 25 }, 143),
  goldengate: framed('Golden Gate Bridge', [45893, 20, 64055], { bearing: 110, dist: 1500, up: 70, aimUp: 90, aimAhead: 640 }, -6),
  baybridge: framed('Bay Bridge (western span)', [54772, 20, 66394], { bearing: 320, dist: 1000, up: 60, aimUp: 60, aimAhead: 700 }, 40),
  sutro: framed('Sutro Tower', [48198, 274, 71200], { bearing: 80, dist: 900, up: 90, aimUp: 150 }, 90),
  civic: framed('City Hall', [51142, 38, 68516], { bearing: 90, dist: 230, up: 22, aimUp: 30 }, 170),
  palace: framed('Palace of Fine Arts', [48557, 22, 65907], { bearing: 90, dist: 230, up: 18, aimUp: 15 }, 90),
  ladies: framed('Painted Ladies (Alamo Square)', [49954, 81, 68856], { bearing: 270, dist: 130, up: 12, aimUp: 6 }, 171),
  google: framed('Google Bayfront (Pier 30-32)', [54030, 3, 67703], { bearing: 255, dist: 125, up: 26, aimUp: 22 }, 85),
  gemini: framed('Gemini Neon Monument', [54150, 3, 67693], { bearing: 25, dist: 185, up: 48, aimUp: 52 }, 85),
  coit: framed('Coit Tower / Telegraph Hill', [52309, 135, 65943], { bearing: 225, dist: 380, up: 25, aimUp: 0 }),
  // (At street height the corner is walled in on every side; 60 m up it looks clear over the plaza to the clock tower.)
  embarcadero: { label: 'Embarcadero & Market', ...lookingAt([53284, 30, 66913], [53402, 45, 66697], 60) },
  columbus: { label: 'Columbus Ave, North Beach', ...lookingAt([51985, 25, 66155], [52580, 140, 66743]) },
  viaduct: { label: 'US-101 Central Freeway viaduct', ...lookingAt([52313, 35, 69316], [53099, 120, 67338]) },
  taylorgreen: { label: 'Taylor & Green, Russian Hill', ...lookingAt([51599, 60, 66346], [51599, 10, 65300], 72) },
}

/** A camera spot (`spot`, in metres) aimed at a point, the eye at `eyeY` where the spot's own height is in the ground. */
function lookingAt(spot: [number, number, number], aim: [number, number, number], eyeY = spot[1]): Pick<SfLandmark, 'at' | 'look' | 'target'> {
  const at: [number, number, number] = [spot[0], eyeY, spot[2]]
  const dx = aim[0] - at[0], dy = aim[1] - at[1], dz = aim[2] - at[2], r2 = (n: number) => Math.round(n * 100) / 100
  return { at, target: spot, look: [r2((Math.atan2(dx, -dz) * 180) / Math.PI), r2((Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI)] }
}

/**
 * Teleports the camera to a landmark's framing, then (once what is around it has loaded, at most `settleMs`) lifts it
 * out of anything solid it landed in: a framing is checked against the release it was made on, and a later release
 * can put a roof or a hill where the eye was.
 */
async function goToLandmark(ctx: StudioCtx, lm: SfLandmark, settleMs = 15_000): Promise<{ raisedM: number }> {
  const cur = ctx.captureBookmark()
  ctx.teleportToBookmark({ ...cur, at: lm.at, look: lm.look, mode: 'flying' })
  // Let world.update() enqueue sectors round the teleported eye before checking settled state (#391).
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const until = performance.now() + settleMs
  while (!isWorldSettled(ctx.engine) && performance.now() < until) await new Promise((r) => setTimeout(r, 100))
  const M = 10, p = ctx.engine.pose
  const solid = (x: number, y: number, z: number) => { const k = ctx.engine.kind(x * M, y * M, z * M) & 15; return k !== 0 && k !== 13 }
  const inside = () => [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => solid(p.x + dx, p.y, p.z + dz) || solid(p.x + dx, p.y - 1, p.z + dz))
  let raisedM = 0
  while (inside() && raisedM < 300) { p.y += 2; raisedM += 2 }
  return { raisedM }
}

/**
 * Reads ground elevation (in 10 cm world cells), walkable feet height (cells), and surface material kind (`topKind`)
 * for a world cell column `[x, z]`. `engine.ground(xM, zM)` takes and returns metres, whereas `engine.feet(x, z)` and
 * `engine.top(x, z)` take 10 cm cells (#391).
 */
export function inspectVoxelColumn(
  engine: Pick<StudioEngineHandle, 'ground' | 'feet' | 'top' | 'kind'>,
  x: number,
  z: number,
  opts: { yMin?: number; yMax?: number; step?: number } = {},
) {
  const cx = Math.round(x)
  const cz = Math.round(z)
  const groundCellY = Math.round(engine.ground(cx / 10, cz / 10) * 10)
  const feetCellY = engine.feet(cx, cz)
  const topKind = engine.top(cx, cz)
  const yMin = opts.yMin !== undefined ? Math.round(opts.yMin) : groundCellY - 10
  const yMax = opts.yMax !== undefined ? Math.round(opts.yMax) : Math.max(groundCellY, feetCellY) + 40
  const step = Math.max(1, Math.min(20, Math.round(opts.step ?? 2)))
  const samples: Array<{ y: number; kind: number }> = []
  for (let y = yMin; y <= yMax && samples.length < 200; y += step) {
    const k = engine.kind(cx, y, cz)
    if (k !== 0) samples.push({ y, kind: k })
  }
  return { x: cx, z: cz, ground: groundCellY, groundCellY, feet: feetCellY, topKind, yMin, yMax, nonEmptyCount: samples.length, samples }
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text) n.textContent = text
  return n
}

function makeVoxelInspectorExtension(): StudioExtension {
  let lastPick: (PickInfo & { farBuildingId?: number | null; farFace?: number | null }) | null = null
  return {
    id: 'voxel-inspector',
    title: 'Voxel & 3D Ray-Pick Inspector',
    panels: [
      {
        id: 'voxel-inspector',
        title: 'Voxel Pick',
        icon: '⌖',
        slot: 'rail',
        mount(container, ctx) {
          const root = el('div', 'st-ext-box')
          const out = el('pre', 'st-mono', 'Click "Pick Crosshair" to inspect voxel cell, material, geo street, and far building ID.')
          const bar = el('div', 'st-row')
          const pickBtn = el('button', 'st-btn primary', 'Pick Crosshair (0.5, 0.5)')
          const bugBtn = el('button', 'st-btn', 'Fire T3 Bug for Pick')
          const cutBtn = el('button', 'st-btn', 'Cut r=12')
          const igniteBtn = el('button', 'st-btn', 'Ignite')
          const blastBtn = el('button', 'st-btn danger', 'Blast')

          const refresh = async () => {
            pickBtn.disabled = true
            try {
              const p = await ctx.pickAt(0.5, 0.5)
              lastPick = p
              const g = Math.round(ctx.engine.ground(p.cell[0] / 10, p.cell[2] / 10) * 10)
              const topKind = ctx.engine.top(p.cell[0], p.cell[2])
              out.textContent = JSON.stringify({
                cell: p.cell,
                distanceM: Number(p.distanceM.toFixed(2)),
                material: p.material,
                colourHex: `#${(p.colour >>> 0).toString(16).padStart(6, '0')}`,
                groundCellY: g,
                topKind,
                farBuildingId: p.farBuildingId ?? null,
                farFace: p.farFace ?? null,
                geo: p.geo ?? null,
              }, null, 2)
            } finally {
              pickBtn.disabled = false
            }
          }

          pickBtn.onclick = () => void refresh()
          bugBtn.onclick = () => void ctx.fireBugInView(
            lastPick ? `Bug on picked cell [${lastPick.cell.join(',')}]${lastPick.geo?.street ? ` (${lastPick.geo.street})` : ''}${lastPick.farBuildingId ? ` building #${lastPick.farBuildingId}` : ''}` : 'Bug at current crosshair pick',
          )
          cutBtn.onclick = () => { if (lastPick) { ctx.engine.cut(lastPick.cell, 12); ctx.notice(`Cut r=12 at [${lastPick.cell.join(',')}]`, 2000) } }
          igniteBtn.onclick = () => { if (lastPick) { if (ctx.engine.replayEdit) ctx.engine.replayEdit({ op: 'ignite', at: lastPick.cell, radius: 6 }); else ctx.engine.ignite(lastPick.cell, 6); ctx.notice(`Ignited [${lastPick.cell.join(',')}]`, 2000) } }
          blastBtn.onclick = () => { ctx.engine.blast(24); ctx.notice('Blasted crosshair target', 2000) }

          bar.append(pickBtn, bugBtn, cutBtn, igniteBtn, blastBtn)
          root.append(bar, out)
          container.replaceChildren(root)
          void refresh()
          return () => { container.replaceChildren() }
        },
      },
    ],
    collectors: [
      {
        kind: 'game-voxel',
        label: 'Voxel Ground & Eye Context',
        collect(ctx) {
          const cx = Math.round(ctx.engine.pose.x * 10)
          const cy = Math.round(ctx.engine.pose.y * 10)
          const cz = Math.round(ctx.engine.pose.z * 10)
          return {
            eyeCell: [cx, cy, cz],
            eyeKind: ctx.engine.kind(cx, cy, cz),
            groundCellY: Math.round(ctx.engine.ground(cx / 10, cz / 10) * 10),
            feetCellY: ctx.engine.feet(cx, cz),
            topKind: ctx.engine.top(cx, cz),
            lastPick,
          }
        },
      },
    ],
    gameTools: [
      {
        name: 'sample_column',
        description: 'Sample voxel cell material kinds along a vertical column [x, z] in 10cm world cells.',
        access: 'observe',
        schema: {
          type: 'object',
          properties: {
            x: { type: 'integer', description: 'World cell X' },
            z: { type: 'integer', description: 'World cell Z' },
            yMin: { type: 'integer', description: 'Lowest cell Y (default groundCellY-10)' },
            yMax: { type: 'integer', description: 'Highest cell Y (default max(groundCellY, feetCellY)+40)' },
            step: { type: 'integer', description: 'Sampling stride in cells (default 2)' },
          },
          required: ['x', 'z'],
        },
        run(ctx, args) {
          return inspectVoxelColumn(ctx.engine, Number(args.x), Number(args.z), {
            ...(args.yMin !== undefined ? { yMin: Number(args.yMin) } : {}),
            ...(args.yMax !== undefined ? { yMax: Number(args.yMax) } : {}),
            ...(args.step !== undefined ? { step: Number(args.step) } : {}),
          })
        },
      },
    ],
    actions: [
      {
        id: 'audit-picked-facade',
        title: 'Audit Geometry & Facade at Crosshair',
        async prompt(ctx) {
          const bookmark = ctx.captureBookmark()
          const pick = await ctx.pickAt(0.5, 0.5).catch(() => null)
          const shot = await ctx.captureFrame('color')
          return {
            title: `Facade & Voxel Audit: ${pick?.geo?.street || bookmark.where || bookmark.at.join(',')}`,
            text: `Inspect the voxel geometry, material shading, and facade continuity at ${bookmark.reproUrl}. Identify any seams, floating roofs, z-fighting, or wrong materials and fix them with a regression check.`,
            contextRecords: [
              { kind: 'game-frame', label: 'Audit Frame', payload: bookmark as unknown as Record<string, unknown> },
              ...(pick ? [{ kind: 'game-pick', label: 'Target Cell', payload: pick as unknown as Record<string, unknown> }] : []),
            ],
            files: [{ name: 'audit-frame.png', mimeType: 'image/png', dataBase64: shot.dataUrl, label: 'Current View', type: 'image' }],
            workspaceStrategy: { type: 'worktree', startFromOrigin: true },
            bookmark,
          }
        },
      },
    ],
  }
}

function makeRenderLabExtension(): StudioExtension {
  return {
    id: 'render-lab',
    title: 'WebGPU Render Pass & Lighting Lab',
    panels: [
      {
        id: 'render-lab',
        title: 'Render Lab',
        icon: '◐',
        slot: 'rail',
        mount(container, ctx) {
          const root = el('div', 'st-ext-box')
          const e = ctx.engine
          const flagsRow = el('div', 'st-row')
          const mkFlag = (bit: number, name: string) => {
            const b = el('button', `st-btn ${(e.flags & bit) ? 'on' : ''}`, name)
            b.onclick = () => {
              e.flags = (e.flags & bit) ? (e.flags & ~bit) : (e.flags | bit)
              b.classList.toggle('on', Boolean(e.flags & bit))
            }
            return b
          }
          const pauseBtn = el('button', `st-btn ${e.resting ? 'on' : ''}`, e.resting ? 'Resume Sim' : 'Pause Sim')
          pauseBtn.onclick = () => {
            e.pause(!e.resting)
            pauseBtn.classList.toggle('on', e.resting)
            pauseBtn.textContent = e.resting ? 'Resume Sim' : 'Pause Sim'
          }
          flagsRow.append(mkFlag(1, 'Shadows'), mkFlag(2, 'Mirrors'), mkFlag(4, 'Ray Heat'), pauseBtn)

          const sliders = el('div', 'st-grid')
          const mkRange = (label: string, min: number, max: number, step: number, val: number, onSet: (v: number) => void) => {
            const row = el('label', 'st-slider')
            const txt = el('span', '', `${label}: ${val.toFixed(2)}`)
            const inp = document.createElement('input')
            inp.type = 'range'; inp.min = String(min); inp.max = String(max); inp.step = String(step); inp.value = String(val)
            inp.oninput = () => {
              const n = Number(inp.value)
              txt.textContent = `${label}: ${n.toFixed(2)}`
              onSet(n)
            }
            row.append(txt, inp)
            return row
          }
          sliders.append(
            mkRange('Hour', 0, 24, 0.25, e.hour ?? 11, (v) => { e.hour = v }),
            mkRange('Rain', 0, 1, 0.05, e.rain ?? 0, (v) => { e.rain = v }),
            mkRange('Fog', 0, 1, 0.05, e.fog ?? 0, (v) => { e.fog = v }),
            mkRange('Scale', 0.35, 1.5, 0.05, e.scale ?? 1, (v) => { e.scale = v }),
            mkRange('FOV', 35, 105, 1, e.fov ?? 65, (v) => { e.fov = v }),
          )

          const perfOut = el('pre', 'st-mono', `frame=${e.frameMs.toFixed(1)} ms · totalGpu=${(e.totalGpuMs ?? e.gpuMs).toFixed(1)} ms · march=${e.gpuMs.toFixed(1)} ms · cpu=${e.cpuMs.toFixed(1)} ms`)
          const actRow = el('div', 'st-row')
          const benchBtn = el('button', 'st-btn primary', 'Run GPU Passes Benchmark')
          const heatShotBtn = el('button', 'st-btn', 'Send Heat + Perf to T3')
          benchBtn.onclick = async () => {
            benchBtn.disabled = true
            perfOut.textContent = 'Running GPU pass timing (20 frames)…'
            try {
              const pacedMs = typeof e.paced === 'function' ? await e.paced(e.flags) : null
              const passes = typeof e.passes === 'function' ? await e.passes(e.flags, 20) : null
              perfOut.textContent = JSON.stringify({
                frameMs: Number(e.frameMs.toFixed(2)),
                gpuMs: Number(e.gpuMs.toFixed(2)),
                totalGpuMs: Number((e.totalGpuMs ?? e.gpuPassMs?.totalGpuMs ?? e.gpuMs).toFixed(2)),
                gpuPassMs: e.gpuPassMs ?? null,
                cpuMs: Number(e.cpuMs.toFixed(2)),
                pacedMs,
                passes,
                flags: e.flags,
                scale: e.scale,
              }, null, 2)
            } catch (err) {
              perfOut.textContent = `Benchmark failed: ${err instanceof Error ? err.message : String(err)}`
            } finally {
              benchBtn.disabled = false
            }
          }
          heatShotBtn.onclick = async () => {
            const bookmark = ctx.captureBookmark()
            const color = await ctx.captureFrame('color')
            const heat = await ctx.captureFrame('heat')
            ctx.openComposerWithDraft({
              title: `GPU Pass Optimization @ ${bookmark.where || bookmark.at.join(',')}`,
              text: `Analyze the raymarch step heatmap and frame timings at ${bookmark.reproUrl}. Find the hottest shader pass or marching region and optimize it while keeping visual parity.`,
              contextRecords: [
                { kind: 'game-perf', label: `Perf ${e.frameMs.toFixed(1)} ms`, payload: { frameMs: e.frameMs, gpuMs: e.gpuMs, totalGpuMs: e.totalGpuMs ?? e.gpuMs, gpuPassMs: e.gpuPassMs ?? null, cpuMs: e.cpuMs, scale: e.scale, flags: e.flags, worldStats: e.world?.stats ?? null } },
              ],
              files: [
                { name: 'scene-color.png', mimeType: 'image/png', dataBase64: color.dataUrl, label: 'Scene Color', type: 'image' },
                { name: 'scene-heat.png', mimeType: 'image/png', dataBase64: heat.dataUrl, label: 'Raymarch Heatmap', type: 'image' },
              ],
              workspaceStrategy: { type: 'worktree', startFromOrigin: true },
              bookmark,
            })
          }
          actRow.append(benchBtn, heatShotBtn)
          root.append(flagsRow, sliders, actRow, perfOut)
          container.replaceChildren(root)
          return () => { container.replaceChildren() }
        },
      },
    ],
    collectors: [
      {
        kind: 'game-render',
        label: 'Render Flags & GPU Timing',
        collect(ctx) {
          const e = ctx.engine
          return {
            frameMs: Number((e.frameMs ?? 0).toFixed(2)),
            gpuMs: Number((e.gpuMs ?? 0).toFixed(2)),
            totalGpuMs: Number((e.totalGpuMs ?? e.gpuPassMs?.totalGpuMs ?? e.gpuMs ?? 0).toFixed(2)),
            gpuPassMs: e.gpuPassMs ?? null,
            cpuMs: Number((e.cpuMs ?? 0).toFixed(2)),
            scale: e.scale,
            fov: e.fov,
            flags: e.flags,
            graphicsPreset: e.graphics?.preset ?? null,
            gpuFaultCount: e.gpu?.faults?.length ?? 0,
          }
        },
      },
    ],
    gameTools: [
      {
        name: 'profile',
        description: 'Run paced GPU frame timing and per-pass WebGPU breakdown on the current camera view.',
        access: 'observe',
        schema: {
          type: 'object',
          properties: {
            frames: { type: 'integer', description: 'Number of timed frames (default 20)' },
          },
        },
        async run(ctx, args) {
          const n = Math.max(5, Math.min(60, Number(args.frames ?? 20)))
          const e = ctx.engine
          const pacedMs = typeof e.paced === 'function' ? await e.paced(e.flags) : null
          const passes = typeof e.passes === 'function' ? await e.passes(e.flags, n) : null
          return { frameMs: e.frameMs, gpuMs: e.gpuMs, totalGpuMs: e.totalGpuMs ?? e.gpuMs, gpuPassMs: e.gpuPassMs ?? null, cpuMs: e.cpuMs, scale: e.scale, flags: e.flags, pacedMs, passes }
        },
      },
    ],
    actions: [
      {
        id: 'profile-view',
        title: 'Profile & Optimize Current View (Heatmap + GPU Passes)',
        async prompt(ctx) {
          const bookmark = ctx.captureBookmark()
          const color = await ctx.captureFrame('color')
          const heat = await ctx.captureFrame('heat')
          return {
            title: `Perf Profile: ${bookmark.where || bookmark.at.join(',')}`,
            text: `Profile and optimize frame rendering at ${bookmark.reproUrl}. Run \`game_ext_render_lab_profile\` before and after your change and keep visual quality intact.`,
            contextRecords: [{ kind: 'game-frame', label: 'Perf Bookmark', payload: bookmark as unknown as Record<string, unknown> }],
            files: [
              { name: 'color.png', mimeType: 'image/png', dataBase64: color.dataUrl, label: 'Color Frame', type: 'image' },
              { name: 'heat.png', mimeType: 'image/png', dataBase64: heat.dataUrl, label: 'Raymarch Heat', type: 'image' },
            ],
            workspaceStrategy: { type: 'worktree', startFromOrigin: true },
            bookmark,
          }
        },
      },
    ],
  }
}

function makeCityTilesExtension(): StudioExtension {
  return {
    id: 'city-tiles',
    title: 'City Tiles, World Memory & Landmarks',
    panels: [
      {
        id: 'city-tiles',
        title: 'City & Tiles',
        icon: '▦',
        slot: 'rail',
        mount(container, ctx) {
          const root = el('div', 'st-ext-box')
          const stats = el('pre', 'st-mono')
          const update = () => {
            const b = ctx.captureBookmark()
            stats.textContent = JSON.stringify({
              where: b.where ?? null,
              at: b.at,
              look: b.look,
              mode: b.mode,
              settling: ctx.engine.settling,
              settled: isWorldSettled(ctx.engine),
              bodies: ctx.engine.bodies,
              burning: ctx.engine.burning,
              flowing: ctx.engine.flowing,
              worldStats: ctx.engine.world?.stats ?? null,
            }, null, 2)
          }
          const marks = el('div', 'st-row')
          for (const [key, lm] of Object.entries(SF_LANDMARKS)) {
            const btn = el('button', 'st-btn', lm.label)
            btn.dataset.landmark = key
            btn.onclick = () => {
              void goToLandmark(ctx, lm).then(({ raisedM }) => {
                ctx.notice(`Teleported to ${lm.label}${raisedM ? ` (raised ${raisedM} m clear)` : ''}`, 2000)
                update()
              })
            }
            marks.append(btn)
          }
          const copyBtn = el('button', 'st-btn primary', 'Copy Repro URL')
          copyBtn.onclick = () => {
            const u = ctx.captureBookmark().reproUrl
            void navigator.clipboard?.writeText(u)
            ctx.notice('Copied repro URL', 1800)
          }
          root.append(el('div', 'st-label', 'SF Landmark Teleports'), marks, copyBtn, stats)
          container.replaceChildren(root)
          update()
          const iv = setInterval(update, 1000)
          return () => { clearInterval(iv); container.replaceChildren() }
        },
      },
    ],
    collectors: [
      {
        kind: 'game-tiles',
        label: 'Sector Pool & Tile Stats',
        collect(ctx) {
          return {
            settling: ctx.engine.settling,
            worldStats: ctx.engine.world?.stats ?? null,
            bodies: ctx.engine.bodies,
            burning: ctx.engine.burning,
            flowing: ctx.engine.flowing,
          }
        },
      },
    ],
    gameTools: [
      {
        name: 'teleport_landmark',
        description: `Teleport camera to a named San Francisco landmark (${Object.keys(SF_LANDMARKS).join(', ')}).`,
        access: 'act',
        schema: {
          type: 'object',
          properties: {
            landmark: { type: 'string', enum: Object.keys(SF_LANDMARKS) },
          },
          required: ['landmark'],
        },
        async run(ctx, args) {
          const lm = SF_LANDMARKS[String(args.landmark)]
          if (!lm) throw new Error(`Unknown landmark: ${String(args.landmark)}`)
          const { raisedM } = await goToLandmark(ctx, lm)
          return { landmark: args.landmark, label: lm.label, target: lm.target ?? null, raisedM, bookmark: ctx.captureBookmark() }
        },
      },
    ],
  }
}

function makeSoundLabExtension(): StudioExtension {
  return {
    id: 'sound-lab',
    title: 'AudioWorklet Sound Patch Lab',
    panels: [
      {
        id: 'sound-lab',
        title: 'Sound Lab',
        icon: '♪',
        slot: 'rail',
        mount(container, ctx) {
          const root = el('div', 'st-ext-box')
          const info = el('pre', 'st-mono', JSON.stringify({
            hasEars: Boolean(ctx.engine.ears),
            hasVoice: Boolean(ctx.engine.ears?.voice),
            hasRadio: Boolean(ctx.engine.ears?.radio),
            hint: 'All game audio is synthesized in AudioWorklet patches (engine/page/sound/) judged automatically by engine/ears/.',
          }, null, 2))
          const tuneBtn = el('button', 'st-btn primary', 'Open T3 Sound Patch Tuning Thread')
          tuneBtn.onclick = () => {
            ctx.openComposerWithDraft({
              title: 'Tune Synth Sound Patch with engine/ears Judge',
              text: 'Inspect the procedural AudioWorklet patches in `engine/page/sound/` and run the `engine/ears/` sound judge climb check. Load the `game-sound` and `sound-judge` skills first, propose improvements, and verify zero clipping or regression.',
              workspaceStrategy: { type: 'worktree', startFromOrigin: true },
            })
          }
          root.append(info, tuneBtn)
          container.replaceChildren(root)
          return () => { container.replaceChildren() }
        },
      },
    ],
  }
}

function makeWorkshopPlusExtension(): StudioExtension {
  return {
    id: 'workshop-plus',
    title: 'Workshop Rules & Engine Gaps',
    panels: [
      {
        id: 'workshop-plus',
        title: 'Workshop',
        icon: '⚙',
        slot: 'rail',
        mount(container, ctx) {
          const root = el('div', 'st-ext-box')
          const desc = el('p', 'st-muted', 'Upgrade rule engine gaps into live T3 Code worktree threads or open the classic Workshop drawer.')
          const row = el('div', 'st-row')
          const openOld = el('button', 'st-btn', 'Toggle Classic Workshop')
          openOld.onclick = () => {
            if (ctx.engine.workshop) {
              ctx.engine.workshop.show(!ctx.engine.workshop.open)
            } else {
              ctx.notice('Classic Workshop requires local helper (engine/helper.mjs)', 2500)
            }
          }
          const newPlugin = el('button', 'st-btn primary', 'Build New Engine Plugin in T3')
          newPlugin.onclick = () => {
            ctx.openComposerWithDraft({
              title: 'New Voxelwright Engine Plugin',
              text: 'Design and build a new engine plugin under `engine/plugins/<name>/` (both world-side and page-side) that also registers a `StudioExtension` via `engine.studio?.registerExtension(...)`. Include an automated check in `engine/test/`.',
              workspaceStrategy: { type: 'worktree', startFromOrigin: true },
            })
          }
          row.append(openOld, newPlugin)
          root.append(desc, row)
          container.replaceChildren(root)
          return () => { container.replaceChildren() }
        },
      },
    ],
  }
}

export function registerBuiltInExtensions(registry: StudioExtensionRegistry): void {
  registry.register(makeVoxelInspectorExtension())
  registry.register(makeRenderLabExtension())
  registry.register(makeCityTilesExtension())
  registry.register(makeSoundLabExtension())
  registry.register(makeWorkshopPlusExtension())
  registry.register(makeAssetWorkbenchExtension())
  registry.register(makeCharactersExtension())
}
