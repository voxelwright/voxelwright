// A sector can leave while its maker's snapshot is waiting for upload.
// A write can pass independent debris, but never a read of its pre-image.
import type { Edit } from './edits.ts'
import { rubbleFloorOf, type Floor, type ReactionRequest } from './paged-effects.ts'
import type { Command, Drop, Seed, Write } from './paged-runtime.ts'
import { columnKey, WORLD_SIDE } from './world-types.ts'

type Box = Edit['box']
type Op = Exclude<Command, Seed | Drop | { type: 'furniture' | 'resetRooms' | 'rules' }>
export const sectorKey = (s: Seed | Drop) => `${s.level}/${s.x}/${s.y}/${s.z}`

// Solver batches of rows (1) and boxes (5) also reach the page as ordinary
// writes with upper windows explicitly disabled. Keep replay, group changes and far-state
// initialization in submission order.
export function bulk(cmd: Command): boolean {
  if (cmd.type === 'rubbleStamp') return true
  if (cmd.type !== 'edit') return false
  const r = cmd.request
  return !cmd.group && r?.upper === false && !r.impact && !r.breach && !r.retire && !r.farSeed && (cmd.edit.words[0] === 1 || cmd.edit.words[0] === 5)
}

export const touchesFloor = (b: Box, f: Floor) =>
  b[3] > f.x && b[0] < f.x + 256 && b[5] > f.z && b[2] < f.z + 256

// The grid can already be off-centre, and a re-used rubble floor can
// straddle a survey tile boundary well outside the cut itself.
export function surveyBounds(box: Box, request?: ReactionRequest): Box {
  if (!request?.impact && !request?.floors?.length) return box
  let [x0, , z0, x1, , z1] = box
  const cover = (x: number, z: number, size: number) => {
    x0 = Math.min(x0, x); z0 = Math.min(z0, z)
    x1 = Math.max(x1, x + size); z1 = Math.max(z1, z + size)
  }
  if (request.impact) {
    const { at, radius, region, rubble, deferFloor, deferSmoke } = request.impact
    if (region && !deferSmoke) cover(region.origin[0], region.origin[2], region.side * region.step)
    if (rubble && radius >= 10 && !deferFloor) {
      const floor = rubbleFloorOf(at)
      cover(floor.x, floor.z, 256)
    }
  }
  if (request.floors && !request.impact?.deferFloor) {
    for (const f of request.floors) if (touchesFloor(box, f)) cover(f.x, f.z, 256)
  }
  return [x0, box[1], z0, x1, box[4], z1]
}

export function footprint(cmd: Op): Box {
  if (cmd.type === 'rubbleStamp') return cmd.box
  if (cmd.type === 'smoke') {
    const { origin: [x, y, z], side, step } = cmd.region, n = side * step
    return [x, y, z, x + n, y + n, z + n]
  }
  const r = cmd.request
  const b = surveyBounds(cmd.edit.box, r)
  if (!r) return b
  // Include the room behind a breached window (up to 96 cells deep),
  // canopy probes, smoke above/below the crater and vertical floor scans.
  const pad = r.upper || r.breach ? 128 : r.impact ? 64 : 0
  const region = r.impact?.deferSmoke ? undefined : r.impact?.region
  const floor = r.impact?.deferFloor
    ? false
    : r.floors?.some(f => b[3] > f.x && b[0] < f.x + 256 && b[5] > f.z && b[2] < f.z + 256) || (r.impact?.rubble && r.impact.radius >= 10)
  return [b[0] - pad, floor ? -Infinity : Math.min(b[1] - pad, region?.origin[1] ?? Infinity), b[2] - pad,
    b[3] + pad, floor ? Infinity : Math.max(b[4] + pad, region ? region.origin[1] + region.step * region.side : -Infinity), b[5] + pad]
}

// What a write must not pass: cells it changes, with the room behind a
// breached window. Smoke, canopy and rubble floors are only looks. Waiting
// for all debris in their 51 m column held blasts for half a minute (#2443).
export function conflictBox(cmd: Op): Box {
  if (cmd.type !== 'edit') return footprint(cmd)
  const b = cmd.edit.box, pad = cmd.request?.upper || cmd.request?.breach ? 128 : 0
  return [b[0] - pad, b[1] - pad, b[2] - pad, b[3] + pad, b[4] + pad, b[5] + pad]
}

export function touches(s: Seed | Drop, b: Box) {
  const size = 64 << s.level, x = s.x * size, y = s.y * size, z = s.z * size
  return x <= b[3] && x + size >= b[0] && y <= b[4] && y + size >= b[1] && z <= b[5] && z + size >= b[2]
}

function overlaps(a: Box, b: Box) {
  return a[0] < b[3] && a[3] > b[0] && a[1] < b[4] && a[4] > b[1] && a[2] < b[5] && a[5] > b[2]
}

// Run even under arena pressure. Keep a dependent drop in place for the
// forward pass, where it can run as soon as its last dependency commits.
export function evict(queue: Command[], release: (drop: Drop) => void) {
  if (!queue.some(c => c.type === 'drop')) return
  // Remember the read count at the nearest following drop. Only reads
  // between a snapshot and that drop can still need the snapshot.
  const dropped = new Map<string, number>()
  const reads: Box[] = []
  let end = queue.length
  for (let i = end - 1; i >= 0; i--) {
    const cmd = queue[i]
    if (cmd.type === 'drop') dropped.set(sectorKey(cmd), reads.length)
    if (cmd.type === 'edit' || cmd.type === 'rubbleStamp' || cmd.type === 'smoke') reads.push(footprint(cmd))
    if (cmd.type === 'seed') {
      const since = dropped.get(sectorKey(cmd))
      if (since !== undefined) {
        let needed = false
        if (!cmd.level) for (let j = since; j < reads.length; j++) {
          if (touches(cmd, reads[j])) { needed = true; break }
        }
        if (!needed) continue
      }
    }
    queue[--end] = cmd
  }
  reads.length = 0
  let kept = 0, switched = false
  for (let i = end; i < queue.length; i++) {
    const cmd = queue[i]
    if (cmd.type === 'furniture' || cmd.type === 'rules') switched = true
    if (!switched && cmd.type === 'drop' && !reads.some(b => touches(cmd, b))) {
      release(cmd)
      continue
    }
    if (cmd.type === 'edit' || cmd.type === 'rubbleStamp' || cmd.type === 'smoke') reads.push(footprint(cmd))
    queue[kept++] = cmd
  }
  queue.length = kept
}

// Give the next interactive write (and only the earlier bulk writes it actually depends on)
// the front of the turn, jumping past all independent debris. Bring any earlier L0 inputs
// they read with them. A later seed must never supply an op's pre-image.
export function promote(queue: Command[]) {
  let at = queue.findIndex(c => c.type === 'edit' && !bulk(c))
  let cmd = queue[at]
  if (at <= 0 || cmd.type !== 'edit' || !cmd.request || cmd.request.retire) {
    // Even if an earlier non-bulk edit (e.g. a retire or already-at-0 edit) sits ahead,
    // still pull a later impact up behind it past unrelated seeds/smoke/debris (#2855).
    const imp = queue.findIndex((c, idx) => idx > Math.max(0, at) && c.type === 'edit' && !!c.request?.impact)
    if (imp <= 0) return
    at = imp
    cmd = queue[at]
    if (cmd.type !== 'edit' || !cmd.request || cmd.request.retire) return
  }
  const depBoxes: Box[] = [conflictBox(cmd)]
  const readBoxes: Box[] = [footprint(cmd)]
  const inputs: Seed[] = []
  const pulled = new Set<number>([at])
  let start = at
  for (let i = at - 1; i >= 0; i--) {
    const prev = queue[i]
    if (prev.type === 'seed') {
      if (!prev.level && readBoxes.some(b => touches(prev, b))) {
        inputs.push(prev)
        pulled.add(i)
      }
      start = i
      continue
    }
    if (prev.type === 'drop') {
      if (readBoxes.some(b => touches(prev, b))) break
      start = i
      continue
    }
    if (prev.type === 'smoke') {
      if (cmd.request.impact || !depBoxes.some(b => overlaps(b, footprint(prev)))) {
        start = i
        continue
      }
      break
    }
    if (prev.type !== 'edit' && prev.type !== 'rubbleStamp') break
    if (!bulk(prev)) break
    const pb = conflictBox(prev)
    // A pulled snapshot must stay behind writes that read the old sector.
    if (depBoxes.some(b => overlaps(b, pb)) || inputs.some(seed => touches(seed, pb))) {
      pulled.add(i)
      depBoxes.push(pb)
      readBoxes.push(footprint(prev))
    }
    start = i
  }
  if (start === at) return
  // Check whether anything actually moves ahead of an unpulled command.
  let moved = false, seenUnpulled = false
  for (let i = start; i <= at; i++) {
    if (pulled.has(i)) { if (seenUnpulled) { moved = true; break } }
    else seenUnpulled = true
  }
  if (!moved) return
  const slice = queue.slice(start, at + 1)
  let put = start
  // Preserve relative order among pulled commands (L0 seeds and overlapping deps before cmd)
  // and among the bypassed debris/seeds behind them.
  for (let i = 0; i < slice.length; i++) if (pulled.has(start + i)) queue[put++] = slice[i]
  for (let i = 0; i < slice.length; i++) if (!pulled.has(start + i)) queue[put++] = slice[i]
}

// How far one commit may grow: sectors of its joint box, words of its edits, and commands looked at to find them.
// BMD2 limits a mutation to 256 distinct level-zero sectors (paged/mod.rs).
const MAX_EDIT_SECTORS = 256
const FOLD_SECTORS = 4, FOLD_WORDS = 1 << 18, FOLD_REACH = 1024

const sectorBox = (b: Box): Box => [b[0] >> 6, b[1] >> 6, b[2] >> 6, (b[3] + 63) >> 6, (b[4] + 63) >> 6, (b[5] + 63) >> 6]
const volume = (b: Box) => (b[3] - b[0]) * (b[4] - b[1]) * (b[5] - b[2])
const join = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]),
  Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.max(a[5], b[5])]

// Take out of the queue the debris behind `at` that changes the same sectors.
// A commit costs by the sector, not by the write, and a fire writes to each
// sector it burns in ten times a second for as long as it burns. Folded, the
// longer the queue the more each commit does, so it cannot run away (#2443).
// A write stays behind anything skipped that shares its cells, and behind
// every write that is not debris. A partial brick inherits its untouched
// neighbours from the snapshot in force at that point in the queue.
export function fold(queue: Command[], at: number): Write[] {
  const head = queue[at]
  if (head.type !== 'edit' || !bulk(head)) return []
  const taken: Write[] = [], skipped: Box[] = []
  let sectors = sectorBox(head.edit.box), words = head.edit.words.length
  // A sparse wave can already fill the BMD2 allowance while its outer
  // box still has gaps. Filling one of those gaps can reject the whole wave.
  const limit = Math.max(FOLD_SECTORS, volume(sectors))
  if (limit > MAX_EDIT_SECTORS) return []
  const end = Math.min(queue.length, at + FOLD_REACH)
  let put = at + 1, i = put
  for (; i < end; i++) {
    const cmd = queue[i]
    if (cmd.type === 'edit' && bulk(cmd)) {
      const box = cmd.edit.box, joint = join(sectors, sectorBox(box))
      if (volume(joint) <= limit && words + cmd.edit.words.length <= FOLD_WORDS
        && !skipped.some(b => overlaps(b, box))) {
        sectors = joint
        words += cmd.edit.words.length
        taken.push(cmd)
        continue
      }
      skipped.push(box)
    } else if (cmd.type === 'rubbleStamp') skipped.push(cmd.box)
    else if (cmd.type === 'seed' || cmd.type === 'drop') {
      if (!cmd.level) {
        const x = cmd.x * 64, y = cmd.y * 64, z = cmd.z * 64
        skipped.push([x, y, z, x + 64, y + 64, z + 64])
      }
    } else break
    queue[put++] = cmd
  }
  if (taken.length) queue.splice(put, i - put)
  return taken
}

// Re-score held snapshots against the current view. Sort only road inputs,
// preserving same-key submission order. Never pull a re-ask past its drop
// or change a pending operation's pre-image.
export function prioritizeRoad(queue: Command[], road: Map<number, number> | undefined, eyeY: number, eye?: readonly [number, number]) {
  const urgent: { seed: Seed; band: number; rank: number }[] = [], prior: Box[] = [], drops = new Set<string>()
  let end = queue.length
  for (let i = 0; i < end; i++) {
    const cmd = queue[i]
    if (cmd.type === 'furniture' || cmd.type === 'rules') { end = i; break }
    if (cmd.type === 'drop') drops.add(sectorKey(cmd))
    if (cmd.type === 'edit' || cmd.type === 'rubbleStamp' || cmd.type === 'smoke') prior.push(footprint(cmd))
    if (cmd.type !== 'seed' || cmd.level > 2) continue
    // The express plan ranks only L0 and disappears on braking. When a turn
    // left seeds behind, keep the 32 m near road and its 100 m L1/L2 fallback
    // ahead of peripheral work. Compare the same physical heights and distances
    // across levels. The rest of an express column follows its ground.
    const dy = (eyeY >> cmd.level) - cmd.y
    const ground = dy === 0 || dy === 1
    let rank = cmd.level === 0 ? road?.get(columnKey(0, cmd.x, cmd.z)) : undefined
    if (rank === undefined) {
      if (!eye || !ground || (!cmd.level && road?.size)) continue
      const size = WORLD_SIDE << cmd.level
      const dx = (cmd.x + 0.5) * size - eye[0], dz = (cmd.z + 0.5) * size - eye[1]
      rank = dx * dx + dz * dz
      if (rank > (cmd.level ? 1000 : 320) ** 2) continue
    }
    if ((drops.size && drops.has(sectorKey(cmd))) || prior.some(b => touches(cmd, b))) continue
    urgent.push({ seed: cmd, band: !ground ? 2 : cmd.level ? 1 : 0, rank })
  }
  if (!urgent.length) return
  let next = urgent.length - 1, to = end
  for (let i = end - 1; i >= 0; i--) {
    if (next >= 0 && queue[i] === urgent[next].seed) next--
    else queue[--to] = queue[i]
  }
  urgent.sort((a, b) => a.band - b.band || a.rank - b.rank)
  for (let i = 0; i < urgent.length; i++) queue[i] = urgent[i].seed
}
