// The camera a film is shot with (#2365, the `trailer` skill). While `film.lens` is set, the page draws from it, whatever
// the car, a tumble, recoil or a spell does to the player's own view. Aiming still follows the player. Null in play.

export interface FilmLens {
  /** The eye, in metres. */
  readonly p: readonly [number, number, number]
  /** Radians: yaw clockwise from north, pitch up, roll to the right. */
  readonly yaw: number
  readonly pitch: number
  readonly roll?: number
  /** Vertical angle, in degrees. */
  readonly fov: number
}

type Vec = readonly [number, number, number]

export interface LensFrame { readonly forward: Vec; readonly right: Vec; readonly up: Vec; readonly tanHalf: number }

/** Which way a lens looks, in the page's own terms (`View`). */
export function lensFrame({ yaw, pitch, roll = 0, fov }: FilmLens): LensFrame {
  const cp = Math.cos(pitch), forward: Vec = [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp]
  const level: Vec = [Math.cos(yaw), 0, Math.sin(yaw)]
  const plumb: Vec = [level[1] * forward[2] - level[2] * forward[1], level[2] * forward[0] - level[0] * forward[2], level[0] * forward[1] - level[1] * forward[0]]
  const c = Math.cos(roll), s = Math.sin(roll)
  return {
    forward,
    right: [level[0] * c + plumb[0] * s, level[1] * c + plumb[1] * s, level[2] * c + plumb[2] * s],
    up: [plumb[0] * c - level[0] * s, plumb[1] * c - level[1] * s, plumb[2] * c - level[2] * s],
    tanHalf: Math.tan((fov * Math.PI) / 360),
  }
}

let lens: FilmLens | null = null

/** `engine.film`. A lens with a number missing is refused here, where the shot that made it can still be named. */
export const film = {
  get lens(): FilmLens | null { return lens },
  set lens(next: FilmLens | null) {
    if (next) {
      const bad = [...next.p, next.yaw, next.pitch, next.roll ?? 0, next.fov].findIndex((v) => !Number.isFinite(v))
      if (bad >= 0 || next.p.length !== 3) throw new Error(`film.lens: ${['x', 'y', 'z', 'yaw', 'pitch', 'roll', 'fov'][bad] ?? 'p'} is not a number`)
      if (next.fov <= 0 || next.fov >= 180) throw new Error(`film.lens: fov ${next.fov} is not between 0 and 180`)
    }
    lens = next
  },
}
