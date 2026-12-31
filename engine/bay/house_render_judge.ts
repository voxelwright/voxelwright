/// <reference lib="es2024.collection" />
// Draws the game from the camera of each street photograph and lists the house fronts that look least like theirs (#2580).
//
//   J=engine/bay/house_render_judge.ts V=~/.village/ws4/views/clay_powell/views-manifest.json O=~/.village/ws4/judge/clay_powell
//   node $J --manifest $V --out $O --dry-run        # no browser: checks every camera, writes render-plan.json
//   node $J --manifest $V --out $O --dist DIST      # GPU: also draws renders/<view>.png, then scores them
//   node $J --manifest $V --out $O --score-only     # no browser: scores the renders already there
//
// `house_views.py` cut the photographs and wrote the manifest. Its `score` command compares each pair; this program
// takes the pictures, and adds the scores up by building and by kind of fault. Views marked `doubtful` (the outline
// misses the photographed house) are scored but listed apart, and never count towards a building's place.
//
// The page's frame (game-math skill): x east, y up, z south. `engine.pose` is in metres and radians, everything the core
// and `engine.view()` say is in cells of 10 cm. Yaw 0 looks north and turns clockwise, a positive pitch looks up, and
// `engine.fov` is the angle from top to bottom.
//
// The photographs are private, and so is everything written here: `--out` inside a git repository is refused.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { Browser, Page } from 'playwright'
import type { PageEngine } from '../../scripts/typescript/page-globals.ts'
import type { ReleasePointer } from '../sf/place-rules.ts'
import type { TurnOptions, Vec3 } from '../sf/shapes.ts'

declare global {
  /** Since when the city has been whole (`performance.now()`), while `drawView` waits for it. */
  var __judgeSince: number | undefined
}

// ── What house_views.py writes: the views manifest and the scores

/** A camera of the manifest, in metres and degrees, and its picture's size in pixels. */
export interface ViewPose { x_m: number; y_m: number; z_m: number; yaw_deg: number; pitch_deg: number; fov_deg: number; width: number; height: number }
/** A front's plane. The pairs are x and z: the left end of the wall, the unit way along it to the right, and the way it looks. */
export interface FrontPlane {
  origin_m: [x: number, z: number]
  right: [x: number, z: number]
  normal: [x: number, z: number]
  width_m: number
  /** The foot and the top of the front's picture. */
  picture_low_m: number
  picture_high_m: number
}
/** A photograph of a front. `doubtful`: the outline misses the photographed house. */
export interface FrontView { name: string; pose: ViewPose; doubtful: boolean; role: string }
export interface ViewsFront { front: number; primary: boolean; plane: FrontPlane; views: FrontView[] }
export interface ViewsBuilding { id: string; neighbourhood: string; fronts: ViewsFront[] }
export interface ViewsManifest { version: number; split: string; release: string; eye_above_ground_m: number; buildings: ViewsBuilding[] }

/** Shares of a weakness by the kind of fault, 0 to 1. A kind that could not be measured is left out. */
export type FaultShares = Record<string, number>
interface PairScored {
  status: 'scored'
  weakness: number
  dominant: string | null
  shares: FaultShares
  slid_px: [number, number]
  lightness_off: number
  /** Null where too little of the wall, or of its trim, is in sight. */
  delta_e_wall: number | null
  delta_e_trim: number | null
  contrast_log2: number
  /** Null without sky. */
  roofline: number | null
  edge_iou_upright: number
  edge_iou_level: number
}
interface PairAbstained { status: 'abstained'; reason: string; weakness?: undefined }
/** One photograph against its render. */
export type PairScore = PairScored | PairAbstained
export interface ViewScore { name: string; rectified: PairScore; context?: PairScore }

// ── What this program makes of them

export interface Viewport { width: number; height: number }
/** The page's frame at a pose. `pose` is what `engine.pose` takes (metres, radians). */
export interface EngineCamera {
  pose: { x: number; y: number; z: number; yaw: number; pitch: number }
  /** Degrees from top to bottom. */
  fov: number
  viewport: Viewport
  eyeCells: Vec3
  forward: Vec3
  right: Vec3
  up: Vec3
  tanHalf: number
}
export interface PlanOptions { hour?: number; rain?: number; quality?: string; /** Only this one, by its id. */ building?: string | null; limit?: number; skipDoubtful?: boolean }
/** A view to draw. What comes from its camera is there only where the camera has no `problem`. */
export interface PlannedView extends FrontView {
  building: string
  neighbourhood: string
  front: number
  primary: boolean
  problem: string | null
  engine?: Pick<EngineCamera, 'pose' | 'fov' | 'viewport'> & { eye_cells: number[]; forward: number[] }
  target_cells?: number[]
  target_px?: number[]
  facing?: number
  query?: string
}
export type DrawableView = PlannedView & Required<Pick<PlannedView, 'engine' | 'query'>>
export interface RenderPlan extends Required<Pick<PlanOptions, 'hour' | 'rain' | 'quality'>>, Pick<ViewsManifest, 'split' | 'release' | 'eye_above_ground_m'> {
  version: 1
  counts: { buildings: number; views: number; doubtful: number; doubtful_skipped: number; problems: number }
  views: PlannedView[]
}
/** Why a view has no score or no picture, by the view's name. */
export type Reasons = Record<string, string>

export interface ScoredView extends Omit<PairScored, 'status'> { name: string; building: string; neighbourhood: string; front: number; role: string; context_weakness: number | null }
export interface UnscoredView { name: string; building: string; neighbourhood: string; doubtful: boolean; reason: string }
export interface RankedBuilding { /** 1 is the worst. */ rank: number; id: string; neighbourhood: string; weakness: number; shares: FaultShares; dominant: string | null; views: ScoredView[] }
/** A kind of fault over the ranked buildings: how many could measure it, and of how many it is the worst. */
export interface FaultAxis { axis: string; mean_share: number; buildings: number; dominant_in: number }
/** What a folder's renders were drawn with, and how many were. */
export interface CaptureKind { hour: number; rain: number; quality: string; commit: string; release: string; views: number }
export interface Scorecard {
  version: 1
  split: string
  release: string
  counts: { views: number; scored: number; trusted: number; doubtful: number; unscored: number; buildings_ranked: number }
  /** Null where no building is ranked. */
  weakness: number | null
  axes: FaultAxis[]
  buildings: RankedBuilding[]
  doubtful: ScoredView[]
  unscored: UnscoredView[]
  captures?: CaptureKind[]
}

/** What the page says it drew a frame with: cells, degrees and the canvas's own pixels. */
export interface LiveFrame { eye: number[]; forward: number[]; fov: number; canvas: number[]; scale: number; hour: number; rain?: number; ground_m: number; failed_tiles?: number }
/** What a view asks of its frame. */
export interface WantedFrame { eye: number[]; forward: number[]; fov: number; viewport: Viewport; hour: number }
/** The record beside a render. */
interface RenderRecord extends Omit<CaptureKind, 'views'> { pose: ViewPose; live: LiveFrame }

const HERE = dirname(fileURLToPath(import.meta.url))
/** Cells in a metre. */
export const M = 10
/** A wider window than this narrows the lens (page/fov.ts), and the picture would no longer be the photograph's. */
export const WIDEST = 16 / 9
/** How square on a camera must at least look at its wall, as the dot product with the outward normal. */
export const FACING = -0.3
/** Views that fail one after another before a run gives up: the page or the card is gone, not one camera bad. */
const GIVE_UP = 3

const rad = (deg: number) => (deg * Math.PI) / 180
const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const round = (v: number, n = 4) => Number(v.toFixed(n)) + 0

// ── The camera

/** What the page is given for a manifest's pose, and the frame it then draws with (`view()` in the realm's camera.ts). */
export function engineCamera(p: ViewPose): EngineCamera {
  const yaw = rad(p.yaw_deg), pitch = rad(p.pitch_deg), cp = Math.cos(pitch), sp = Math.sin(pitch)
  return {
    pose: { x: p.x_m, y: p.y_m, z: p.z_m, yaw, pitch },
    fov: p.fov_deg,
    viewport: { width: p.width, height: p.height },
    eyeCells: [p.x_m * M, p.y_m * M, p.z_m * M],
    forward: [Math.sin(yaw) * cp, sp, -Math.cos(yaw) * cp],
    right: [Math.cos(yaw), 0, Math.sin(yaw)],
    up: [-Math.sin(yaw) * sp, cp, Math.cos(yaw) * sp],
    tanHalf: Math.tan(rad(p.fov_deg) / 2),
  }
}

/** Where a point (cells) is drawn, in CSS pixels from the top left, or null behind the eye. */
export function projectCells(camera: EngineCamera, at: Vec3): [x: number, y: number] | null {
  const rel = at.map((v, i) => v - camera.eyeCells[i]), depth = dot(rel, camera.forward)
  if (depth <= 1) return null
  const { width: w, height: h } = camera.viewport
  return [w / 2 + (dot(rel, camera.right) / depth / camera.tanHalf) * (h / 2), h / 2 - (dot(rel, camera.up) / depth / camera.tanHalf) * (h / 2)]
}

/** The middle of a front (cells): what its context pictures look at. */
export function frontMiddle(plane: FrontPlane): Vec3 {
  const u = plane.width_m / 2
  // (The picture runs 1.5 m over the eave and 0.5 m under the pavement: HEADROOM and FOOT in house_views.py.)
  const y = (plane.picture_low_m + 0.5 + plane.picture_high_m - 1.5) / 2
  return [(plane.origin_m[0] + plane.right[0] * u) * M, y * M, (plane.origin_m[1] + plane.right[1] * u) * M]
}

/** How a camera stands to its front: 1 looks straight away from the wall, -1 straight at it. */
export const facing = (camera: EngineCamera, plane: FrontPlane) => camera.forward[0] * plane.normal[0] + camera.forward[2] * plane.normal[1]

/** Why this view cannot be drawn as the photograph was taken, or null. */
export function cameraProblem(pose: ViewPose, plane: FrontPlane): string | null {
  const numbers = (['x_m', 'y_m', 'z_m', 'yaw_deg', 'pitch_deg', 'fov_deg', 'width', 'height'] as const).filter((k) => !Number.isFinite(pose?.[k]))
  if (numbers.length) return `the pose has no ${numbers.join(', ')}`
  if (![pose.width, pose.height].every((v) => Number.isInteger(v) && v > 0)) return 'the picture size is not in whole pixels'
  if (pose.width / pose.height > WIDEST) return 'the picture is wider than 16:9, where the page narrows the lens'
  if (!(pose.fov_deg > 0 && pose.fov_deg < 180)) return `no lens has ${pose.fov_deg} degrees`
  const camera = engineCamera(pose), towards = facing(camera, plane), { width, height } = camera.viewport
  if (towards > FACING) return `the camera does not look at the wall (forward along its normal ${round(towards)})`
  const px = projectCells(camera, frontMiddle(plane))
  if (!px || Math.abs(px[0] - width / 2) > 0.05 * width || Math.abs(px[1] - height / 2) > 0.05 * height) return 'the middle of the front is not in the middle of the picture'
  return null
}

/** Fixed streets, still: no first view, no arrival, no people, cars or boards, and every frame drawn at full size. */
const STILL = { first: '0', arrival: '0', intro: '0', boards: '0', street: '0', people: '0', fire: '0', sound: '0', music: '0', rest: '0', scale: '1' }

export function pageQuery(pose: ViewPose, { hour, rain, quality }: Pick<RenderPlan, 'hour' | 'rain' | 'quality'>) {
  return new URLSearchParams({
    ...STILL, tier: quality === 'ultra' ? 'ultra' : 'desktop', quality, hour: String(hour), rain: String(rain),
    at: `${pose.x_m},${pose.y_m},${pose.z_m}`, look: `${pose.yaw_deg},${pose.pitch_deg}`, fov: String(pose.fov_deg),
  }).toString().replaceAll('%2C', ',')
}

/**
 * The views to draw, in the manifest's order, each with the exact camera. The same manifest and options give the same
 * plan. `limit` counts buildings that have a view.
 */
export function renderPlan(manifest: ViewsManifest, { hour = 13, rain = 0, quality = 'high', building = null, limit = Infinity, skipDoubtful = false }: PlanOptions = {}): RenderPlan {
  if (manifest.version !== 1) throw new Error(`expected a views manifest of version 1, not ${manifest.version}`)
  if (building && !manifest.buildings.some((b) => b.id === building)) throw new Error(`the manifest has no building ${building}`)
  const views: PlannedView[] = []
  let taken = 0, skipped = 0
  for (const b of manifest.buildings) {
    if (building && b.id !== building) continue
    const own: PlannedView[] = []
    for (const front of b.fronts) for (const v of front.views) {
      if (skipDoubtful && v.doubtful) { skipped++; continue }
      const problem = cameraProblem(v.pose, front.plane), camera = problem ? null : engineCamera(v.pose), target = frontMiddle(front.plane)
      own.push({
        name: v.name, building: b.id, neighbourhood: b.neighbourhood, front: front.front, primary: front.primary,
        doubtful: v.doubtful, role: v.role, pose: v.pose, problem,
        ...(camera && {
          engine: { pose: camera.pose, fov: camera.fov, viewport: camera.viewport, eye_cells: camera.eyeCells.map((c) => round(c)), forward: camera.forward.map((c) => round(c, 6)) },
          target_cells: target.map((c) => round(c, 2)), target_px: projectCells(camera, target)! /* `cameraProblem` saw it in front of the eye */.map((c) => round(c, 2)), facing: round(facing(camera, front.plane)),
          query: pageQuery(v.pose, { hour, rain, quality }),
        }),
      })
    }
    if (!own.length) continue
    if (taken >= limit) break
    taken++
    views.push(...own)
  }
  return {
    version: 1, split: manifest.split, release: manifest.release, eye_above_ground_m: manifest.eye_above_ground_m, hour, rain, quality,
    counts: { buildings: taken, views: views.length, doubtful: views.filter((v) => v.doubtful).length, doubtful_skipped: skipped, problems: views.filter((v) => v.problem).length },
    views,
  }
}

// ── The scores, added up

const mean = (list: readonly number[]) => list.reduce((a, b) => a + b, 0) / list.length
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
/** The mean share of each kind of fault over the views that could measure it, and the largest. */
function faults(views: readonly { shares: FaultShares }[]): { shares: FaultShares; dominant: string | null } {
  const all: Record<string, number[]> = {}
  for (const v of views) for (const [k, s] of Object.entries(v.shares)) (all[k] ??= []).push(s)
  const shares = Object.fromEntries(Object.entries(all).sort(([a], [b]) => byName(a, b)).map(([k, s]) => [k, round(mean(s))]))
  const worst = Object.keys(shares).reduce<string | null>((a, b) => (a !== null && shares[a] >= shares[b] ? a : b), null)
  return { shares, dominant: worst && shares[worst] > 0 ? worst : null }
}

/**
 * One building's or the whole split's place comes from views that can be trusted. `buildings` is worst first, `axes` the
 * kinds of fault by their mean share over those buildings. `doubtful` has the views whose outline misses the house, and
 * `unscored` every view without a number and why. `why` gives the reason a view of the plan has no render, by name.
 */
export function scorecard(plan: RenderPlan, scores: readonly ViewScore[], why: Reasons = {}): Scorecard {
  const found = new Map(scores.map((s) => [s.name, s] as const)), trusted = new Map<string, ScoredView[]>(), doubtful: ScoredView[] = [], unscored: UnscoredView[] = []
  for (const v of plan.views) {
    const got = found.get(v.name), s = got?.rectified, about = { name: v.name, building: v.building, neighbourhood: v.neighbourhood }
    if (s?.status !== 'scored') { unscored.push({ ...about, doubtful: v.doubtful, reason: v.problem ?? why[v.name] ?? s?.reason ?? 'no_render' }); continue }
    const row: ScoredView = {
      ...about, front: v.front, role: v.role, weakness: s.weakness, dominant: s.dominant, shares: s.shares, slid_px: s.slid_px,
      lightness_off: s.lightness_off, delta_e_wall: s.delta_e_wall, delta_e_trim: s.delta_e_trim, contrast_log2: s.contrast_log2,
      roofline: s.roofline, edge_iou_upright: s.edge_iou_upright, edge_iou_level: s.edge_iou_level, context_weakness: got!.context?.weakness ?? null, // (`s` came out of `got`)
    }
    if (v.doubtful) doubtful.push(row)
    else trusted.set(v.building, [...(trusted.get(v.building) ?? []), row])
  }
  // (A view has a name, and a building an id.)
  const worstFirst = (a: { weakness: number; name?: string; id?: string }, b: { weakness: number; name?: string; id?: string }) => b.weakness - a.weakness || byName((a.name ?? a.id)!, (b.name ?? b.id)!)
  const buildings = [...trusted].map(([id, views]) => ({
    id, neighbourhood: views[0].neighbourhood, weakness: round(mean(views.map((v) => v.weakness))), ...faults(views), views: views.sort(worstFirst),
  })).sort(worstFirst).map((b, i) => ({ rank: i + 1, ...b }))
  const all = faults(buildings).shares
  const axes = Object.entries(all).map(([axis, share]) => ({
    axis, mean_share: share, buildings: buildings.filter((b) => axis in b.shares).length, dominant_in: buildings.filter((b) => b.dominant === axis).length,
  })).sort((a, b) => b.mean_share - a.mean_share || byName(a.axis, b.axis))
  const scored = plan.views.length - unscored.length
  return {
    version: 1, split: plan.split, release: plan.release,
    counts: { views: plan.views.length, scored, trusted: scored - doubtful.length, doubtful: doubtful.length, unscored: unscored.length, buildings_ranked: buildings.length },
    weakness: buildings.length ? round(mean(buildings.map((b) => b.weakness))) : null,
    axes, buildings, doubtful: doubtful.sort(worstFirst), unscored,
  }
}

const SAID: Record<string, string> = { colour_delta_e: 'colour', contrast_flatness: 'contrast', geometry_edges: 'edges', roofline_mismatch: 'roofline' }
const said = (axis: string | null) => (axis === null ? 'none' : SAID[axis] ?? axis)

/** The scorecard to read: worst buildings and faults first, `most` buildings at most. */
export function scorecardMarkdown(card: Scorecard, most = 40) {
  const c = card.counts, cell = (v: number | null | undefined) => (v === undefined || v === null ? '–' : v.toFixed(2)), kinds = Object.keys(SAID)
  const table = (head: string[], rows: (string | number)[][]) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`), '']
  const out = [
    `# Renders against photographs: ${card.split}`, '',
    `${c.scored} of ${c.views} views scored (${c.doubtful} doubtful, listed apart). ${c.buildings_ranked} buildings ranked, mean weakness ${card.weakness === null ? 'unknown' : card.weakness.toFixed(3)}.`,
    '0 is a render that matches its photograph, 1 is plainly wrong in every way measured.', '',
  ]
  if (card.captures?.length) out.push(...card.captures.map((k) => `Drawn ${k.views} views at ${k.hour} h, rain ${k.rain}, ${k.quality}, code ${k.commit}, city ${String(k.release).slice(0, 12)}.`), '')
  if (card.axes.length) out.push('## Faults, worst first', '', ...table(['fault', 'mean share', 'buildings', 'worst fault of'], card.axes.map((a) => [said(a.axis), a.mean_share.toFixed(3), a.buildings, a.dominant_in])))
  if (card.buildings.length) {
    out.push('## Buildings, worst first', '', ...table(['#', 'building', 'neighbourhood', 'weakness', 'worst fault', ...kinds.map(said), 'views'],
      card.buildings.slice(0, most).map((b) => [b.rank, `\`${b.id}\``, b.neighbourhood, b.weakness.toFixed(3), said(b.dominant), ...kinds.map((k) => cell(b.shares[k])), b.views.map((v) => `\`${v.name}\``).join(' ')])))
    if (card.buildings.length > most) out.push(`${card.buildings.length - most} better buildings are in scorecard.json.`, '')
  }
  if (card.doubtful.length) out.push('## Doubtful views, not ranked', '', 'The outline misses the photographed house. Look at the pair before believing the number.', '', ...table(['view', 'weakness', 'worst fault'], card.doubtful.map((v) => [`\`${v.name}\``, v.weakness.toFixed(3), said(v.dominant)])))
  if (card.unscored.length) {
    const why = Map.groupBy(card.unscored, (v) => v.reason)
    out.push('## Not scored', '', ...table(['reason', 'views', 'first ones'], [...why].map(([k, v]) => [k, v.length, v.slice(0, 5).map((x) => `\`${x.name}\``).join(' ')])))
  }
  return `${out.join('\n').trimEnd()}\n`
}

// ── Files

/** `~`, and a path whole. Photographs of people's houses must not end up in a commit, so no folder of a repository. */
export function privateFolder(path: string) {
  const full = resolve(path.replace(/^~(?=\/|$)/, homedir()))
  for (let p = full; ; p = dirname(p)) {
    if (existsSync(join(p, '.git'))) throw new Error(`${full} is inside a git repository. Write under ~/.village/ws4/judge.`)
    if (p === dirname(p)) return full
  }
}
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
/** Text as it is, anything else as JSON. */
function write(file: string, text: unknown) {
  writeFileSync(`${file}.part`, typeof text === 'string' ? text : `${JSON.stringify(text, null, 1)}\n`)
  renameSync(`${file}.part`, file)
}
const samePose = (a: ViewPose | undefined, b: ViewPose) => (['x_m', 'y_m', 'z_m', 'yaw_deg', 'pitch_deg', 'fov_deg', 'width', 'height'] as const).every((k) => a?.[k] === b[k])

/** Scores the renders in `out` and writes scorecard.json and scorecard.md. A render of another camera is not used. */
function scoreRenders({ manifestPath, out, plan, python, failed = {} }: { manifestPath: string; out: string; plan: RenderPlan; python: string; failed?: Reasons }) {
  const why = { ...failed }, names: string[] = [], captures = new Map<string, CaptureKind>()
  for (const v of plan.views) {
    const stem = join(out, 'renders', v.name)
    if (v.problem || why[v.name] || !existsSync(`${stem}.png`)) continue
    const told: RenderRecord | null = existsSync(`${stem}.json`) ? json(`${stem}.json`) : null
    if (told && !samePose(told.pose, v.pose)) { why[v.name] = 'render_of_another_pose'; continue }
    names.push(v.name)
    if (told) {
      const { hour, rain, quality, commit, release } = told, key = JSON.stringify([hour, rain, quality, commit, release])
      captures.set(key, { hour, rain, quality, commit, release, views: (captures.get(key)?.views ?? 0) + 1 })
    }
  }
  let scores: ViewScore[] = []
  if (names.length) {
    const file = join(out, 'scores.json')
    const ran = spawnSync(python, [join(HERE, 'house_views.py'), 'score', '--views-manifest', manifestPath, '--renders', join(out, 'renders'), '--out', file, '--views', ...names], { stdio: ['ignore', 'ignore', 'inherit'] })
    if (ran.error || ran.status !== 0) throw new Error(`${python} could not score the renders: ${ran.error?.message ?? `exit ${ran.status}`}`)
    scores = json(file).scores
  }
  const card: Scorecard = { ...scorecard(plan, scores, why), captures: [...captures.values()] }
  write(join(out, 'scorecard.json'), card)
  write(join(out, 'scorecard.md'), scorecardMarkdown(card))
  const c = card.counts
  console.log(`${join(out, 'scorecard.md')}  ${c.scored} of ${c.views} views scored, ${c.doubtful} doubtful, ${c.unscored} unscored, ${c.buildings_ranked} buildings ranked`)
  for (const b of card.buildings.slice(0, 5)) console.log(`  ${b.rank}. ${b.id}  ${b.weakness.toFixed(3)}  ${said(b.dominant)}`)
  return card
}

// ── The GPU half

/** Draws every view of the plan into `out`/renders. Returns why each view that has no picture has none, by name. */
async function capture({ plan, out, dist, code, frames }: { plan: RenderPlan; out: string; dist: string; code: string; frames: number }): Promise<Reasons> {
  // The two cities must be one: a front of another release may stand elsewhere, or not at all.
  const pointer = join(dist, 'sf', 'current.json')
  if (!existsSync(pointer)) throw new Error(`${dist} is not a built San Francisco (no sf/current.json): pass --dist`)
  const built = (json(pointer) as ReleasePointer).release
  if (built !== plan.release) throw new Error(`${dist} holds city ${built.slice(0, 12)} and the photographs were cut for ${plan.release.slice(0, 12)}: pass --dist with a build of that release`)
  const { launchChrome, shotBuffer, turn } = await import('../test/kit.mjs')
  const { mirrorPage } = await import('../test/lib/mirror.ts')
  const { overlay } = await import('../test/sf-overlay.mjs')
  // (A view whose camera has no problem has all that was made of it: see `renderPlan`.)
  const todo = plan.views.filter((v): v is DrawableView => !v.problem), failed: Reasons = {}, renders = join(out, 'renders')
  mkdirSync(renders, { recursive: true })
  // What an earlier run drew must not pass for this one's.
  for (const v of todo) for (const end of ['png', 'json']) rmSync(join(renders, `${v.name}.${end}`), { force: true })
  if (!todo.length) return failed
  const site = await overlay(dist, code)
  let back = () => {}, browser: Browser | undefined
  try {
    back = await turn({ maxMs: Math.max(3_600_000, todo.length * 90_000) } as TurnOptions)
    browser = await launchChrome() as Browser
    const context = await browser.newContext({ viewport: todo[0].engine.viewport, deviceScaleFactor: 1 })
    await context.addInitScript((setup) => { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup, autoDetect: false })) }, plan.quality)
    await mirrorPage(context) // without it a headless NVIDIA card gives black pictures
    const page = await context.newPage(), errors: string[] = []
    page.on('pageerror', (e) => { errors.push(e.message); console.log('  page error:', e.message.slice(0, 300)) })
    await page.goto(`${site.url}/sf/index.html?${todo[0].query}`)
    await page.waitForFunction(() => document.documentElement.dataset.failed === '1' || (globalThis.engine?.seen?.whole > 0 && engine.world?.stats && engine.realmControls && engine.tiles), null, { timeout: 300_000 })
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw new Error('the page could not start')
    const release = await page.evaluate(async () => (await engine.tiles.where()).release)
    if (release !== plan.release) throw new Error(`the page runs city ${release}, not ${plan.release}`)
    // The settings open by themselves on this address and pause the world (test/style-c-anchors.mjs).
    for (let i = 0; i < 6 && await page.evaluate(() => {
      const sky = document.querySelector('#realm-sky, #realm .sky'), open = Boolean(sky && !sky.hasAttribute('hidden') && getComputedStyle(sky).display !== 'none')
      if (open) document.querySelector<HTMLElement>('#realm .fold')?.click()
      return open || Boolean(engine.menuPaused)
    }); i++) await page.waitForTimeout(200)
    if (await page.evaluate(() => Boolean(engine.menuPaused))) throw new Error('the page stays paused behind its settings')
    await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' })

    let running = 0
    for (const [n, view] of todo.entries()) {
      const began = Date.now(), stem = join(renders, view.name), tag = `${n + 1}/${todo.length} ${view.name}${view.doubtful ? ' [doubtful]' : ''}`
      try {
        const live = await drawView(page, view, plan, { frames })
        write(`${stem}.json`, { pose: view.pose, hour: plan.hour, rain: plan.rain, quality: plan.quality, commit: site.commit, release, live } satisfies RenderRecord)
        writeFileSync(`${stem}.png`, await shotBuffer(page, { requireCanvas: true }))
        running = 0
        console.log(`${tag}  ${((Date.now() - began) / 1000).toFixed(1)} s`)
      } catch (e) {
        rmSync(`${stem}.json`, { force: true })
        failed[view.name] = 'capture_failed'
        console.log(`${tag}  FAILED: ${String((e as Partial<Error>).message ?? e).split('\n')[0].slice(0, 400)}`)
        const lost = page.isClosed() || await page.evaluate(() => document.documentElement.dataset.failed === '1').catch(() => true)
        if (lost || ++running >= GIVE_UP) {
          for (const v of todo.slice(n + 1)) failed[v.name] = 'run_stopped'
          console.log(lost ? 'The page or the card is gone. The run stops here.' : `${GIVE_UP} views failed in a row. The run stops here.`)
          break
        }
      }
    }
    if (errors.length) console.log(`${errors.length} page errors`)
  } finally {
    await browser?.close().catch(() => {})
    back()
    site.stop()
  }
  return failed
}

/** Whether the city around the eye and its sun maps have settled (`e.dropping` stays non-zero in SF, so it is ignored). */
export function sunReady(live?: PageEngine | null) {
  const e = live ?? globalThis.engine, s = e.world!.stats // (the page is asked only once its world is there)
  return s.wanted === 0 && s.stale === 0 && s.ready > 0 && !e.settling && e.march!.sun.undrawn === 0 && e.march!.sun.spoiled === 0
}

/** Puts the eye at one view, waits for the city and its light, and returns what the page then draws with. Throws if that is not the view. */
export async function drawView(page: Page, view: DrawableView, plan: Pick<RenderPlan, 'hour' | 'rain'>, { frames }: { frames: number }): Promise<LiveFrame> {
  const { pose, fov, viewport, eye_cells: eye, forward } = view.engine
  await page.setViewportSize(viewport)
  await page.evaluate(({ pose, fov, hour, rain }) => {
    const e = globalThis.engine
    e.scale = 0.25 // while the streets load
    if (e.me?.on) e.me.walk(false)
    if (e.street) e.street.enabled = false // (none at all with ?street=0)
    e.off.add('people')
    Object.assign(e.pose, pose)
    e.fov = fov
    if (!rain) e.realmControls!.sky.set('clear')
    e.hour = hour
    e.fog = 0
    e.rain = rain
    e.skyLut?.invalidate()
    e.envProbe?.invalidate()
  }, { pose, fov, hour: plan.hour, rain: plan.rain })
  // Just after a jump the counters still speak of the last place, so the city must stay whole for a second.
  await page.waitForFunction(() => {
    const e = globalThis.engine, s = e.world!.stats, whole = !e.settling && s.wanted === 0 && s.stale === 0 && s.ready > 0 && e.far?.whole && e.march!.glassReady !== false
    globalThis.__judgeSince = whole ? globalThis.__judgeSince ?? performance.now() : undefined
    return whole && performance.now() - globalThis.__judgeSince! > 1000
  }, null, { timeout: 120_000, polling: 100 })
  await page.evaluate(() => { globalThis.__judgeSince = undefined })
  await page.waitForFunction(() => !engine.gi?.enabled || Boolean(engine.gi.active), null, { timeout: 180_000, polling: 250 })
  await page.evaluate(() => { engine.scale = 1; engine.taa?.reset?.(); engine.gi?.reset?.(); engine.restir?.reset?.() })
  // `still()` in kit.mjs also waits for `e.dropping === 0`, which stays non-zero in SF, so wait on the sun maps directly.
  if (plan.hour >= 5.5 && plan.hour <= 20.5) await page.waitForFunction(sunReady, null, { timeout: 120_000, polling: 100 })
  await page.evaluate((frames) => new Promise<void>((done) => { let n = 0; const tick = () => (++n >= frames ? done() : requestAnimationFrame(tick)); requestAnimationFrame(tick) }), frames)
  const live = await page.evaluate(() => {
    const e = globalThis.engine, v = e.view(), canvas = document.querySelector<HTMLCanvasElement>('body > canvas')!
    return { eye: [...v.eye], forward: [...v.forward], fov: (Math.atan(v.tanHalf) * 360) / Math.PI, canvas: [canvas.width, canvas.height], scale: e.scale, hour: e.hour! /* set above */, rain: e.rain, ground_m: e.ground(e.pose.x, e.pose.z), failed_tiles: e.tiles.tally.failed }
  })
  const off = drawnOff(live, { eye, forward, fov, viewport, hour: plan.hour })
  if (off) throw new Error(off)
  return live
}

/** What about a drawn frame is not as the view asks, or null. */
export function drawnOff(live: LiveFrame, { eye, forward, fov, viewport, hour }: WantedFrame): string | null {
  if (live.canvas[0] !== viewport.width || live.canvas[1] !== viewport.height || live.scale !== 1) return `drew ${live.canvas.join('x')} at scale ${live.scale}, not ${viewport.width}x${viewport.height}`
  if (live.eye.some((v, i) => Math.abs(v - eye[i]) > 0.1)) return `the eye is at ${live.eye.map((v) => v.toFixed(1))} cells, not ${eye}`
  if (live.forward.some((v, i) => Math.abs(v - forward[i]) > 1e-4)) return `the eye looks along ${live.forward.map((v) => v.toFixed(4))}, not ${forward}`
  if (Math.abs(live.fov - fov) > 1e-3) return `the lens is ${live.fov.toFixed(3)} degrees, not ${fov}`
  if (Math.abs(live.hour - hour) > 0.05) return `it is ${live.hour} h, not ${hour}`
  if (live.eye[1] / M < live.ground_m + 0.3) return `the eye is under the ground (${live.ground_m} m)`
  return null
}

// ── The command

const USAGE = `node engine/bay/house_render_judge.ts --manifest <views-manifest.json> --out <folder outside git>
  [--dry-run | --score-only]  [--dist <built SF folder>] [--code <engine folder>] [--hour 13] [--rain 0] [--quality high|ultra]
  [--building <id>] [--limit <buildings>] [--skip-doubtful] [--frames 48] [--python <interpreter with numpy, pillow, shapely>]`

export function options(argv: string[]) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      manifest: { type: 'string' }, out: { type: 'string' }, dist: { type: 'string' }, code: { type: 'string' }, python: { type: 'string' },
      hour: { type: 'string', default: '13' }, rain: { type: 'string', default: '0' }, quality: { type: 'string', default: 'high' }, frames: { type: 'string', default: '48' },
      building: { type: 'string' }, limit: { type: 'string' },
      'skip-doubtful': { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false }, 'score-only': { type: 'boolean', default: false },
    },
  })
  const number = (name: 'hour' | 'rain' | 'frames' | 'limit', low: number, high: number, whole = false) => {
    const n = Number(v[name])
    if (v[name]!.trim() === '' || !(n >= low && n <= high) || (whole && !Number.isInteger(n))) throw new Error(`--${name} takes ${whole ? 'a whole number' : 'a number'} from ${low} to ${high}, not ${v[name]}`)
    return n
  }
  if (!v.manifest || !v.out) throw new Error('--manifest and --out are needed')
  if (v['dry-run'] && v['score-only']) throw new Error('--dry-run and --score-only are two different runs')
  if (!['high', 'ultra'].includes(v.quality)) throw new Error(`--quality is high or ultra, not ${v.quality}`)
  const path = (p: string) => resolve(p.replace(/^~(?=\/|$)/, homedir())), code = path(v.code ?? join(HERE, '..')), venv = join(homedir(), '.village/engine/bay/venv/bin/python')
  return {
    manifestPath: path(v.manifest), out: privateFolder(v.out), code, dist: path(v.dist ?? process.env.ENGINE_SF_DIST ?? join(code, 'dist-sf')),
    python: v.python ?? (existsSync(venv) ? venv : 'python3'), frames: number('frames', 1, 1000, true), dryRun: v['dry-run'], scoreOnly: v['score-only'],
    pick: { hour: number('hour', 0, 24), rain: number('rain', 0, 1), quality: v.quality, building: v.building ?? null, limit: v.limit === undefined ? Infinity : number('limit', 1, 1e6, true), skipDoubtful: v['skip-doubtful'] },
  }
}

export async function main(argv: string[]) {
  const o = options(argv), bytes = readFileSync(o.manifestPath)
  const plan = { manifest_sha256: createHash('sha256').update(bytes).digest('hex'), ...renderPlan(JSON.parse(bytes as Buffer & string) /* it reads the bytes as their text */, o.pick) }
  mkdirSync(o.out, { recursive: true })
  write(join(o.out, 'render-plan.json'), plan)
  const c = plan.counts
  console.log(`${join(o.out, 'render-plan.json')}  ${c.views} views of ${c.buildings} buildings, ${c.doubtful} doubtful${c.doubtful_skipped ? ` (${c.doubtful_skipped} more left out)` : ''}, ${c.problems} with a camera that cannot be drawn`)
  for (const v of plan.views) if (v.doubtful || v.problem) console.log(`  ${v.name}${v.doubtful ? ' [doubtful]' : ''}${v.problem ? `: ${v.problem}` : ''}`)
  if (o.dryRun) return c.problems ? 1 : 0
  const failed = o.scoreOnly ? {} : await capture({ plan, ...o })
  scoreRenders({ ...o, plan, failed })
  return Object.keys(failed).length || c.problems ? 1 : 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // (A browser that will not close must not keep the GPU turn.)
  main(process.argv.slice(2)).then((status) => process.exit(status), (e) => { console.error(e.code?.startsWith?.('ERR_PARSE_ARGS') ? `${e.message}\n${USAGE}` : e.message); process.exit(2) })
}
