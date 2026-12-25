import type { DynamicShadows } from '../dynamic-shadows.ts'
import type { Faces, Held, Pieces } from './types.ts'

export function createPieceShadows(
  liveList: readonly Held[],
  facesOf: (piece: Held, request: boolean) => Faces,
): Pick<Pieces, 'castShadows' | 'recordShadowMeshes'> {
  // Pre-allocated parallel arrays for dynamic directional shadow hero meshes (zero per-frame allocations).
  const MAX_SHADOW_HERO_PIECES = 16
  const MAX_SHADOW_HERO_FACES = 120_000
  const shadowHeroPieces: Held[] = []
  const shadowHeroFaces: Faces[] = []
  const shadowHeroDistSq = new Float64Array(MAX_SHADOW_HERO_PIECES)
  let shadowHeroCount = 0
  let shadowActiveTarget: DynamicShadows | null = null

  return {
    castShadows(shadows, view) {
      shadowHeroCount = 0
      shadowActiveTarget = shadows
      const n = liveList.length
      if (!n) {
        if (shadowHeroPieces.length) { shadowHeroPieces.length = 0; shadowHeroFaces.length = 0 }
        return false
      }
      const c0R = shadows.cascadeRadii[0]
      const c1R = shadows.cascadeRadii[1]
      const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
      let heroFaceTotal = 0

      for (let idx = 0; idx < n; idx++) {
        const piece = liveList[idx]
        // Mesh-drawn cars (`piece.hero` HMS1 and `piece.meshDrawn` HSK1) cast shadows from their LOD poly meshes
        // via HeroRenderer / HuskStreet instead of voxel `drawPieceFaces` or proxy boxes (#1141).
        if (!piece.cell || !piece.count || piece.ghost || (piece.meshDrawn && !piece.cellsCast) || piece.sbvDrawn || piece.hero) continue
        const [x, y, z, w] = piece.rot, b = piece.born, cell = piece.cell
        const midX = b.size[0] * 0.5, midY = b.size[1] * 0.5, midZ = b.size[2] * 0.5
        const hx = midX * cell, hy = midY * cell, hz = midZ * cell
        const rad = Math.hypot(hx, hy, hz)
        if (rad < 0.8) continue
        // Fast coarse reject before computing the 3x3 rotation matrix (debris far outside Cascade 1 skips work).
        const cdx = piece.pos[0] - ex, cdy = piece.pos[1] - ey, cdz = piece.pos[2] - ez
        const rCoarse = c1R + rad * 2.5
        if (cdx * cdx + cdy * cdy + cdz * cdz > rCoarse * rCoarse) continue
        const m00 = 1 - 2 * (y * y + z * z), m10 = 2 * (x * y + z * w), m20 = 2 * (x * z - y * w)
        const m01 = 2 * (x * y - z * w), m11 = 1 - 2 * (x * x + z * z), m21 = 2 * (y * z + x * w)
        const m02 = 2 * (x * z + y * w), m12 = 2 * (y * z - x * w), m22 = 1 - 2 * (x * x + y * y)
        const ox = (midX - b.com[0]) * cell, oy = (midY - b.com[1]) * cell, oz = (midZ - b.com[2]) * cell
        const wx = piece.pos[0] + m00 * ox + m01 * oy + m02 * oz
        const wy = piece.pos[1] + m10 * ox + m11 * oy + m12 * oz
        const wz = piece.pos[2] + m20 * ox + m21 * oy + m22 * oz
        const dx = wx - ex, dy = wy - ey, dz = wz - ez
        const d2 = dx * dx + dy * dy + dz * dz
        const r1 = c1R + rad
        if (d2 > r1 * r1) continue
        // Skip tiny first-person held blocks right in front of the camera lens, never cars.
        if (d2 < 36 && rad < 6) continue

        const r0 = c0R + rad
        const faces = facesOf(piece, false)
        const solidCount = faces.count - faces.glass
        if (solidCount > 0 && d2 <= r0 * r0 && heroFaceTotal + solidCount <= MAX_SHADOW_HERO_FACES) {
          if (shadowHeroCount < MAX_SHADOW_HERO_PIECES) {
            shadowHeroPieces[shadowHeroCount] = piece
            shadowHeroFaces[shadowHeroCount] = faces
            shadowHeroDistSq[shadowHeroCount] = d2
            shadowHeroCount++
            heroFaceTotal += solidCount
            continue
          }
          // Replace the farthest hero piece if this piece is closer, demoting the evicted piece to an OBB box.
          let farIdx = 0
          for (let k = 1; k < shadowHeroCount; k++) {
            if (shadowHeroDistSq[k] > shadowHeroDistSq[farIdx]) farIdx = k
          }
          if (d2 < shadowHeroDistSq[farIdx]) {
            const ev = shadowHeroPieces[farIdx]
            const evFaces = shadowHeroFaces[farIdx]
            heroFaceTotal -= (evFaces.count - evFaces.glass)
            const [exq, eyq, ezq, ewq] = ev.rot, eb = ev.born, ecell = ev.cell
            const emx = eb.size[0] * 0.5, emy = eb.size[1] * 0.5, emz = eb.size[2] * 0.5
            const ehx = emx * ecell, ehy = emy * ecell, ehz = emz * ecell
            const eox = (emx - eb.com[0]) * ecell, eoy = (emy - eb.com[1]) * ecell, eoz = (emz - eb.com[2]) * ecell
            const em00 = 1 - 2 * (eyq * eyq + ezq * ezq), em10 = 2 * (exq * eyq + ezq * ewq), em20 = 2 * (exq * ezq - eyq * ewq)
            const em01 = 2 * (exq * eyq - ezq * ewq), em11 = 1 - 2 * (exq * exq + ezq * ezq), em21 = 2 * (eyq * ezq + exq * ewq)
            const em02 = 2 * (exq * ezq + eyq * ewq), em12 = 2 * (eyq * ezq - exq * ewq), em22 = 1 - 2 * (exq * exq + eyq * eyq)
            shadows.addBoxCasterRaw(
              ev.pos[0] + em00 * eox + em01 * eoy + em02 * eoz,
              ev.pos[1] + em10 * eox + em11 * eoy + em12 * eoz,
              ev.pos[2] + em20 * eox + em21 * eoy + em22 * eoz,
              ehx * 0.92, ehy * 0.92, ehz * 0.92,
              exq, eyq, ezq, ewq,
            )
            shadowHeroPieces[farIdx] = piece
            shadowHeroFaces[farIdx] = faces
            shadowHeroDistSq[farIdx] = d2
            heroFaceTotal += solidCount
            continue
          }
        }
        shadows.addBoxCasterRaw(wx, wy, wz, hx * 0.92, hy * 0.92, hz * 0.92, x, y, z, w)
      }
      // Clear trailing shadow-hero slots so destroyed pieces and their `skin`/mesh buffers are never pinned (#544).
      if (shadowHeroPieces.length > shadowHeroCount) {
        shadowHeroPieces.length = shadowHeroCount
        shadowHeroFaces.length = shadowHeroCount
      }
      return shadowHeroCount > 0
    },
    recordShadowMeshes(pass, _cascade) {
      if (!shadowHeroCount || !shadowActiveTarget) return
      for (let i = 0; i < shadowHeroCount; i++) {
        const piece = shadowHeroPieces[i]
        const faces = shadowHeroFaces[i]
        const solidCount = faces.count - faces.glass
        if (solidCount <= 0) continue
        shadowActiveTarget.drawPieceFaces(pass, faces.faces, solidCount, piece.pos, piece.rot, piece.born.com, piece.cell, faces.first)
      }
    },
  }
}
