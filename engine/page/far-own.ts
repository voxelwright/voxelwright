// A landmark's own far tile (#2325, sf/far/own.ts): faces that ship with the page and are drawn in place of the pinned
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

export const ownKey = (id: number): string => `own-${id}`

// One landmark per section (pack.ts). Old packs used the map building id, so fall back to its box.
// Use the same identity to strip a regular band and to recognise what a landing cut actually draws.
export const ownLandmark = (s: Section, at: DataView, ids: ReadonlySet<number>, boxes: readonly OwnFar[], matched?: string[]): string | undefined => {
  if ((s.layer !== 'hero' && s.layer !== 'hero-coated') || !s.count) return
  const id = at.getUint32(s.start * 20 + 16, true)
  const owner = ids.has(id) ? id : boxes.find((r) => insideOwn(s, r))?.id
  if (owner === undefined) return
  const key = ownKey(owner)
  if (matched && !matched.includes(key)) matched.push(key)
  return key
}

/** The regular band's sections, recording which landmarks now depend on a standalone tile. */
export const withoutOwn = (sections: Section[], faces: Uint8Array, ids: ReadonlySet<number>, boxes: readonly OwnFar[] = [], replaced?: string[]): Section[] => {
  if ((!ids.size && !boxes.length) || !sections.some((s) => s.layer === 'hero' || s.layer === 'hero-coated')) return sections
  const at = new DataView(faces.buffer, faces.byteOffset, faces.byteLength)
  return sections.filter((s) => ownLandmark(s, at, ids, boxes, replaced) === undefined)
}
