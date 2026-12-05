// San Francisco race courses (engine/sf/races/sf-courses.json): their shape, and the check that holds them to the
// city. A course is a start pose, gates (checkpoints, then a finish) and optional alley shortcuts, all as [x, z] in
// world metres in the SF realm's frame (the frame of sf/corridor-views.json; the renderer's 10 cm cells are these
// times ten).
//
// Each gate carries the drivable road it stands on as the pinned release's street graph has it: the road's name, its
// highway class, whether it is a tunnel, and the graph segment nearest the gate. `validateCourses` checks the shape,
// that every point is inside San Francisco, and that every gate is within ROAD_MAX_M of its own road, with no release
// on disk. `crossCheckRoads` checks the same gates against a live street graph where one is staged, so a baked road
// that drifted from the city is caught there. Nothing throws on a bad file: it is a list of problems.
//
// No Node imports: the page loads courses with `loadCourses`, the test reads the file and calls `validateCourses`.

export const COURSES_SCHEMA = 'voxelwright.sf-courses/1'
export const COURSES_FRAME = '10n4250'

/** San Francisco as corridor-shots' cameras have it (WGS84). */
export const SF_BOUNDS = { lat: [37.7, 37.835], lon: [-122.53, -122.34] } as const
/** SF_BOUNDS' corners in world metres (x, z): sf/places.mjs `latLonToWorldM`, held to it by test/racing-core.mjs. */
export const SF_WORLD_BOX = { x: [41357.1, 58181.8], z: [62286.6, 77365.8] } as const
/** A gate may stand at most this far (metres) from its road's segment. */
export const ROAD_MAX_M = 15
/** A gate's radius (metres): narrower misses on a wide road, wider takes the next street. */
export const GATE_RADIUS_M = [6, 30] as const
/** Most laps a circuit may ask for. */
export const MAX_LAPS = 9

export type CourseMode = 'sprint' | 'circuit' | 'open'
export type XZ = readonly [number, number]

export interface CourseRoad {
  readonly name: string
  readonly highway: string
  readonly tunnel: boolean
  /** The street graph's segment nearest the gate, [x, z] metres at each end. */
  readonly segment: readonly [XZ, XZ]
}

export interface Gate {
  readonly id: string
  readonly label: string
  readonly at: XZ
  readonly radiusM: number
  /** When set, the gate counts only within `bandM` of this height (metres): a bore under a street that crosses it. */
  readonly floorM?: number
  readonly bandM?: number
  /** Under a roof (a tunnel): its beacon is short, not a column through the hill. */
  readonly covered?: boolean
  readonly road: CourseRoad
}

export interface CourseStart {
  readonly at: XZ
  /** Degrees clockwise from north (-z). */
  readonly headingDeg: number
  readonly road: CourseRoad
}

export interface Shortcut {
  readonly id: string
  readonly label: string
  readonly road: { readonly name: string; readonly highway: string }
  readonly line: readonly XZ[]
}

export interface Course {
  readonly id: string
  /** Bumped when gates move, so best times from the old layout are not compared with the new. */
  readonly rev: number
  readonly name: string
  /** sprint: the gates in order, then the finish. circuit: the gates in order, then the start/finish line, `laps`
   * times. open: the gates in any order, then the finish. */
  readonly mode: CourseMode
  readonly laps: number
  readonly blurb: string
  readonly start: CourseStart
  readonly checkpoints: readonly Gate[]
  readonly finish: Gate
  readonly shortcuts: readonly Shortcut[]
}

export interface CoursesDoc {
  readonly schema: string
  readonly frame: string
  /** The SF release whose street graph the roads were read from. */
  readonly release: string
  readonly courses: readonly Course[]
}

export interface CourseRow {
  readonly id: string
  readonly mode: CourseMode | string
  readonly gates: number
  /** Straight lines from the start through every gate (and every lap), metres: a floor on the driven length. */
  readonly lengthM: number
  /** The farthest any gate stands from its road, metres. */
  readonly worstRoadM: number
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const isXZ = (p: unknown): p is XZ => Array.isArray(p) && p.length === 2 && finite(p[0]) && finite(p[1])
const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/
const MODES: readonly string[] = ['sprint', 'circuit', 'open']

/** Distance (metres) from `p` to the segment a–b, all in the xz plane. */
export function distanceToSegmentM(p: XZ, a: XZ, b: XZ): number {
  const dx = b[0] - a[0], dz = b[1] - a[1], len2 = dx * dx + dz * dz
  const u = len2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len2)) : 0
  return Math.hypot(a[0] + u * dx - p[0], a[1] + u * dz - p[1])
}

const metres = (a: XZ, b: XZ) => Math.hypot(a[0] - b[0], a[1] - b[1])
const inBox = (p: XZ) => p[0] >= SF_WORLD_BOX.x[0] && p[0] <= SF_WORLD_BOX.x[1] && p[1] >= SF_WORLD_BOX.z[0] && p[1] <= SF_WORLD_BOX.z[1]

/** The gates a racer crosses, in course order, for one lap (open courses: as listed; any order is allowed). */
export function lapGates(course: Course): readonly Gate[] {
  return [...course.checkpoints, course.finish]
}

/** Straight lines from the start through each gate, every lap: a floor on how far a racer drives. */
export function courseLengthM(course: Course): number {
  let length = 0, from: XZ = course.start.at
  for (let lap = 0; lap < course.laps; lap++) for (const g of lapGates(course)) { length += metres(from, g.at); from = g.at }
  return length
}

/** Every problem with the courses document, and a row per course for printing. Nothing is thrown. */
export function validateCourses(doc: unknown): { problems: string[]; rows: CourseRow[] } {
  const problems: string[] = []
  const rows: CourseRow[] = []
  const d = doc as Partial<CoursesDoc> | null
  if (!d || d.schema !== COURSES_SCHEMA) return { problems: [`schema must be "${COURSES_SCHEMA}"`], rows }
  if (d.frame !== COURSES_FRAME) problems.push(`frame must be "${COURSES_FRAME}" (world metres of the SF realm)`)
  if (typeof d.release !== 'string' || !/^[0-9a-f]{64}$/.test(d.release)) problems.push('release must be the SF release hash the roads were read from')
  const courses = Array.isArray(d.courses) ? d.courses : []
  if (!courses.length) problems.push('needs at least one course')
  const courseIds = new Set<string>()
  for (const c of courses as Partial<Course>[]) {
    const cid = typeof c?.id === 'string' ? c.id : '(no id)'
    const bad = (what: string) => problems.push(`${cid}: ${what}`)
    if (!ID.test(cid)) bad('id must be lower-case words joined by hyphens')
    if (courseIds.has(cid)) bad('id is used twice')
    courseIds.add(cid)
    if (!Number.isInteger(c.rev) || (c.rev as number) < 1) bad('rev must be a whole number from 1')
    if (typeof c.name !== 'string' || !c.name.trim()) bad('needs a name')
    if (typeof c.blurb !== 'string' || !c.blurb.trim()) bad('needs a blurb')
    if (!MODES.includes(c.mode as string)) bad(`mode must be sprint, circuit or open, not ${JSON.stringify(c.mode)}`)
    if (!Number.isInteger(c.laps) || (c.laps as number) < 1 || (c.laps as number) > MAX_LAPS) bad(`laps must be 1 to ${MAX_LAPS}`)
    else if (c.mode !== 'circuit' && c.laps !== 1) bad(`a ${c.mode} runs once: laps must be 1`)
    let worstRoad = 0
    const road = (where: string, p: XZ, r: unknown) => {
      const rd = r as Partial<CourseRoad> | null
      if (!rd || typeof rd.name !== 'string' || !rd.name || typeof rd.highway !== 'string' || typeof rd.tunnel !== 'boolean' || !Array.isArray(rd.segment) || rd.segment.length !== 2 || !rd.segment.every(isXZ)) {
        bad(`${where}: road needs name, highway, tunnel and segment [[x, z], [x, z]]`)
        return
      }
      const away = distanceToSegmentM(p, rd.segment[0], rd.segment[1])
      worstRoad = Math.max(worstRoad, away)
      if (away > ROAD_MAX_M) bad(`${where} is ${away.toFixed(1)} m from ${rd.name} (allowed ${ROAD_MAX_M} m): off the road`)
      if (metres(rd.segment[0], rd.segment[1]) > 1000) bad(`${where}: road segment is over 1 km long, not a graph segment`)
    }
    const point = (where: string, p: unknown): p is XZ => {
      if (!isXZ(p)) { bad(`${where}: at must be [x, z] in metres`); return false }
      if (!inBox(p)) { bad(`${where}: (${p[0]}, ${p[1]}) is outside San Francisco's box (x ${SF_WORLD_BOX.x.join(' to ')}, z ${SF_WORLD_BOX.z.join(' to ')}): metres, not cells?`); return false }
      return true
    }
    const s = c.start as Partial<CourseStart> | undefined
    if (!s) bad('needs a start')
    else {
      if (point('start', s.at)) road('start', s.at, s.road)
      if (!finite(s.headingDeg) || !(s.headingDeg > -180 && s.headingDeg <= 180)) bad('start: headingDeg must be in (-180, 180]')
    }
    const gates: Partial<Gate>[] = [...(Array.isArray(c.checkpoints) ? c.checkpoints : []), ...(c.finish ? [c.finish] : [])]
    if (!Array.isArray(c.checkpoints) || c.checkpoints.length < 2) bad('needs at least two checkpoints')
    if (!c.finish) bad('needs a finish')
    const gateIds = new Set<string>()
    for (const g of gates) {
      const gid = typeof g?.id === 'string' ? g.id : '(no id)'
      const where = `gate ${gid}`
      if (!ID.test(gid)) bad(`${where}: id must be lower-case words joined by hyphens`)
      if (gateIds.has(gid)) bad(`${where}: id is used twice`)
      gateIds.add(gid)
      if (typeof g.label !== 'string' || !g.label.trim()) bad(`${where}: needs a label`)
      if (!finite(g.radiusM) || g.radiusM < GATE_RADIUS_M[0] || g.radiusM > GATE_RADIUS_M[1]) bad(`${where}: radiusM must be ${GATE_RADIUS_M[0]} to ${GATE_RADIUS_M[1]}`)
      if ((g.floorM === undefined) !== (g.bandM === undefined)) bad(`${where}: floorM and bandM go together`)
      if (g.floorM !== undefined && (!finite(g.floorM) || !finite(g.bandM) || (g.bandM as number) <= 0 || g.floorM < -20 || g.floorM > 300)) bad(`${where}: floorM must be -20 to 300 m and bandM above 0`)
      if (g.covered !== undefined && typeof g.covered !== 'boolean') bad(`${where}: covered is true or false`)
      if (g.covered && !g.road?.tunnel) bad(`${where}: a covered gate must stand on a tunnel`)
      if (g.road?.tunnel && g.floorM === undefined) bad(`${where}: a gate in a tunnel needs floorM, or the street over it would count`)
      if (point(where, g.at)) road(where, g.at, g.road)
    }
    // Two gates closer than their radii would be taken in one pass.
    for (let i = 0; i < gates.length; i++) for (let j = i + 1; j < gates.length; j++) {
      const a = gates[i], b = gates[j]
      if (!isXZ(a.at) || !isXZ(b.at) || !finite(a.radiusM) || !finite(b.radiusM)) continue
      const sameLevel = a.floorM === undefined || b.floorM === undefined || Math.abs(a.floorM - b.floorM) < (a.bandM ?? 0) + (b.bandM ?? 0)
      if (sameLevel && metres(a.at, b.at) < a.radiusM + b.radiusM + 20) bad(`gates ${a.id} and ${b.id} are ${metres(a.at, b.at).toFixed(0)} m apart: one pass would take both`)
    }
    const shortcuts = Array.isArray(c.shortcuts) ? c.shortcuts : (bad('shortcuts must be a list (empty is fine)'), [])
    for (const sc of shortcuts as Partial<Shortcut>[]) {
      const sid = typeof sc?.id === 'string' ? sc.id : '(no id)'
      if (!ID.test(sid)) bad(`shortcut ${sid}: id must be lower-case words joined by hyphens`)
      if (typeof sc.label !== 'string' || !sc.label.trim()) bad(`shortcut ${sid}: needs a label`)
      if (!sc.road || typeof sc.road.name !== 'string' || typeof sc.road.highway !== 'string') bad(`shortcut ${sid}: road needs name and highway`)
      if (!Array.isArray(sc.line) || sc.line.length < 2) bad(`shortcut ${sid}: line needs two points or more`)
      else sc.line.forEach((p, i) => point(`shortcut ${sid} point ${i}`, p))
    }
    const ok = problems.every((p) => !p.startsWith(`${cid}:`))
    rows.push({ id: cid, mode: c.mode ?? '?', gates: gates.length, lengthM: ok ? Math.round(courseLengthM(c as Course)) : 0, worstRoadM: Math.round(worstRoad * 10) / 10 })
  }
  return { problems, rows }
}

export class CourseError extends Error {
  readonly problems: readonly string[]
  constructor(problems: readonly string[]) {
    super(`race courses are not usable:\n  ${problems.join('\n  ')}`)
    this.problems = problems
  }
}

/** The document, checked; throws CourseError with every problem when it is not usable. */
export function parseCourses(doc: unknown): CoursesDoc {
  const { problems } = validateCourses(doc)
  if (problems.length) throw new CourseError(problems)
  return doc as CoursesDoc
}

/** Fetches and checks the courses file (the page's way in; the test reads the file itself). */
export async function loadCourses(url: string | URL): Promise<CoursesDoc> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`race courses: ${url} answered ${res.status}`)
  return parseCourses(await res.json())
}

export function courseById(doc: CoursesDoc, id: string): Course | null {
  return doc.courses.find((c) => c.id === id) ?? null
}

/** A drivable road from a street graph: its name and its centre line, [x, z] metres. */
export interface RoadLine {
  readonly name: string
  readonly tunnel?: boolean
  readonly line: readonly XZ[]
}

/**
 * Holds a course's gates, start and shortcuts to a live street graph: each must lie within `maxM` of a road with the
 * same name (and a tunnel gate on a tunnel). `covers` says which points the roads given cover (a partial graph: some
 * squares of the city); a point it does not cover is not checked, and counted as unchecked so the caller can say how
 * much of the course was held to the graph. Without it the roads are taken to be the whole city.
 */
export function crossCheckRoads(course: Course, roads: Iterable<RoadLine>, options: { readonly maxM?: number; readonly covers?: (p: XZ) => boolean } = {}): { problems: string[]; checked: number; unchecked: number } {
  const maxM = options.maxM ?? ROAD_MAX_M
  const covered = options.covers ?? (() => true)
  const byName = new Map<string, RoadLine[]>()
  for (const r of roads) {
    const list = byName.get(r.name)
    if (list) list.push(r)
    else byName.set(r.name, [r])
  }
  const problems: string[] = []
  let checked = 0, unchecked = 0
  const near = (where: string, p: XZ, name: string, tunnel: boolean | null) => {
    if (!covered(p)) { unchecked++; return }
    checked++
    let best = Infinity
    for (const r of byName.get(name) ?? []) {
      if (tunnel !== null && Boolean(r.tunnel) !== tunnel) continue
      for (let i = 0; i + 1 < r.line.length; i++) best = Math.min(best, distanceToSegmentM(p, r.line[i], r.line[i + 1]))
    }
    if (best > maxM) problems.push(`${course.id} ${where}: ${Number.isFinite(best) ? `${best.toFixed(1)} m from` : 'no'} ${tunnel ? 'tunnel of ' : ''}${name} in the graph (allowed ${maxM} m)`)
  }
  near('start', course.start.at, course.start.road.name, null)
  for (const g of lapGates(course)) near(`gate ${g.id}`, g.at, g.road.name, g.road.tunnel ? true : null)
  for (const s of course.shortcuts) s.line.forEach((p, i) => near(`shortcut ${s.id} point ${i}`, p, s.road.name, null))
  return { problems, checked, unchecked }
}
