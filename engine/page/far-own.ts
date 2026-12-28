// A landmark's own far tile (#2325, sf/far/own.mjs): faces that ship with the page and are drawn in place of the pinned
// release's of the same landmark, which were packed from an older bake of it. Pure, for test/far-own.mjs.
import type { Section } from './far.ts'

/** A tile the build lists in the page (`realm.bay.far`): `id` the number its faces carry, `tile` where its middle stands (500 m tiles), `lo` and `hi` the box they fill (10 cm cells), `file` its name in bay/. */
export interface OwnFar { id: number; tile: [number, number]; lo: [number, number, number]; hi: [number, number, number]; file: string; bytes: number; sha256: string }

/** The records that can be drawn: a page can be older or newer than the build that listed them. */
export const ownFar = (listed: unknown): OwnFar[] =>
  Array.isArray(listed) ? listed.filter((r: OwnFar) => r && Number.isInteger(r.id) && Array.isArray(r.tile) && corner(r.lo) && corner(r.hi) && typeof r.file === 'string' && r.bytes > 0) : []
const corner = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)

/** Whether a release `hero` section's midpoint lies inside an own-far landmark's 3D box (catches legacy release hero ids). */
const insideOwn = (s: Section, r: OwnFar): boolean => {
  if (!corner(s.lo) || !corner(s.hi)) return false
  const mx = (s.lo[0] + s.hi[0]) * 0.5, mz = (s.lo[2] + s.hi[2]) * 0.5
  return mx >= r.lo[0] && mx <= r.hi[0] && mz >= r.lo[2] && mz <= r.hi[2] && s.lo[1] < r.hi[1] && s.hi[1] > r.lo[1]
}

/** A release tile's sections without the faces of the landmarks that have their own. A section is of one landmark (pack.mjs), so its first face says whose; older release packs that baked a landmark under its map building id are also matched by 3D box containment. */
export const withoutOwn = (sections: Section[], faces: Uint8Array, ids: ReadonlySet<number>, boxes: readonly OwnFar[] = []): Section[] => {
  if ((!ids.size && !boxes.length) || !sections.some((s) => s.layer === 'hero')) return sections
  const at = new DataView(faces.buffer, faces.byteOffset, faces.byteLength)
  return sections.filter((s) => s.layer !== 'hero' || !s.count || (!ids.has(at.getUint32(s.start * 20 + 16, true)) && !boxes.some((r) => insideOwn(s, r))))
}
