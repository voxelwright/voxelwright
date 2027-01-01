// How somebody in passive mode is drawn, and the car they drive (#2447, rules/passive.ts): see-through like a ghost.
// The middle of a body is thin and its outline thicker (not whole: over something bright that would be a broken black
// line), and far away all of it is thicker, which keeps a figure at forty metres a figure. A person, what they hold and
// their car are blended over the city by pipelines of their own, made when the first ghost is near (characters.ts,
// sculpted-car-runtime/pipelines.ts), after all that is solid. Until those are ready pixels are left out in a fine pattern that moves on every
// frame for the temporal filter to even out; without one it stands still (phase 0).
//
// An instance's amount says which: above 0 it is the pattern's, below 0 the same amount blended. Above 1 it is no ghost's but
// what somebody carries who fades as a whole (near-eye.ts): all of it evenly, from whole at 1 to none at 2.

/** How much of the middle of a ghost is drawn, near and at forty metres, and of its outline, seen edge-on. */
const INSIDE = 0.5, FAR_INSIDE = 0.7, RIM = 0.8
/** Seconds from whole to ghost and back. */
export const GHOST_SECONDS = 2

/** One frame nearer to being a ghost, or whole again. */
export function towardGhost(now: number, passive: boolean, dt: number): number {
  const step = Math.max(0, dt) / GHOST_SECONDS
  return passive ? Math.min(1, now + step) : Math.max(0, now - step)
}
/** The amount for what is carried by somebody of whom `fade` is drawn. (A ghost's stays a ghost's until they are gone.) */
export const carriedAmount = (ghost: number, fade: number): number => (fade < 1 && !(ghost > 0) ? 2 - Math.max(0, fade) : ghost)
/** Which of the pattern's 64 places a frame has: none of them where nothing averages the frames. */
export const ghostPhase = (frame: number, temporal: boolean): number => (temporal ? frame & 63 : 0)

/** One of this frame's ghosts, blended: how far it is from the eye (cells), and what draws it, with all it needs bound anew. */
export interface GhostDraw { readonly far: number; draw(pass: GPURenderPassEncoder): void }
/** Somebody at a wheel is drawn after the car round them, and what someone holds after them: they count as this much nearer (cells). */
export const IN_CAR = 30, IN_HAND = 12
/** How far a place is from the eye, both counted from the frame's anchor (cells): that lies up to 64 cells from the eye along each axis. */
export const farFrom = (eye: ArrayLike<number>, x: number, y: number, z: number): number => Math.hypot(x - eye[0], y - eye[1], z - eye[2])
/** Draws them once all that is solid has been, the farthest first: each is blended over what stands behind it, another ghost too. Empties the list. */
export function drawGhosts(pass: GPURenderPassEncoder, list: GhostDraw[]): void {
  if (!list.length) return
  list.sort((a, b) => b.far - a.far)
  for (const g of list) g.draw(pass)
  list.length = 0
}

/** `amount` 0 is whole and 1 a ghost, `normal` the surface's and `seen` the way to it from the eye (cells). */
export const GHOST_WGSL = /* wgsl */ `
fn ghostCover(amount: f32, normal: vec3f, seen: vec3f) -> f32 {
  let far = max(length(seen), 0.001);
  let edge = 1.0 - clamp(abs(dot(normalize(normal), seen)) / far, 0.0, 1.0);
  let inside = mix(${INSIDE}, ${FAR_INSIDE}, smoothstep(100.0, 400.0, far));
  return mix(1.0, mix(inside, ${RIM}, smoothstep(0.3, 0.95, edge)), clamp(amount, 0.0, 1.0));
}
fn ghostGone(pix: vec2f, amount: f32, normal: vec3f, seen: vec3f, phase: f32) -> bool {
  if (amount <= 0.0) { return false; }
  let p = floor(pix) + 5.588238 * phase;
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715)))) >= select(ghostCover(amount, normal, seen), 2.0 - amount, amount > 1.0);
}
`
