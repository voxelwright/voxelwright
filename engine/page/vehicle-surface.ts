/** Wheel ids for sleeping cars, clear of living things' and chunks' ids (wheels.ts keys its state by id). */
export const STREET_WHEEL_ID = 1 << 30

// One motion sample per vehicle per simulation step, shared by the main and reflected views.
export interface VehicleSurface {
  heat: number
  speedKmh: number
  grime: number
}

export function surfaceUnit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

export function stepVehicleSurface(state: VehicleSurface, dt: number, forwardCells: number, throttle: number): void {
  const seconds = Number.isFinite(dt) ? Math.min(0.1, Math.max(0, dt)) : 0
  const speed = Number.isFinite(forwardCells) ? Math.abs(forwardCells) * 0.1 : 0
  // A visual exhaust temperature proxy. The throttle can heat the tips even while stationary.
  const load = surfaceUnit(Math.abs(throttle) * 0.86 + speed / 85)
  const cooling = load < state.heat
  state.heat = surfaceUnit(state.heat + (load - state.heat) * (1 - Math.exp(-seconds / (cooling ? 24 : 4))))
  state.speedKmh = speed * 3.6
  state.grime = surfaceUnit(state.grime + seconds * speed / 1800)
}

export function writeVehicleSurface(out: Float32Array, at: number, state?: VehicleSurface, rain = 0): void {
  out[at] = surfaceUnit(state?.heat ?? 0)
  out[at + 1] = surfaceUnit((state?.speedKmh ?? 0) / 120)
  out[at + 2] = surfaceUnit(state?.grime ?? 0)
  out[at + 3] = surfaceUnit(rain)
}

// Spatial sampling stays in the fragment host. Both formats supply rest coordinates in 25 mm cells.
// Derivatives are taken by the caller before any divergent material or visibility branch.
export const VEHICLE_DETAIL = /* wgsl */ `
fn finishHash(cell: vec2f) -> vec3f {
  let p = fract(cell.xyx * vec3f(0.1031, 0.1030, 0.0973));
  let q = p + dot(p, p.yzx + 33.33);
  return fract((q.xxy + q.yzz) * q.zyx);
}

// A bounded Voronoi search. Sites jitter by at most .26 cells, and a flake's radius
// is at most .41, so only these four lattice points can contribute a visible disc.
fn nearestFlake(q: vec2f) -> vec2f {
  let cell = floor(q);
  let f = fract(q);
  var best = vec2f(1.0, 0.0);
  for (var i = 0u; i < 4u; i++) {
    let offset = vec2f(f32(i & 1u), f32(i >> 1u));
    let seed = finishHash(cell + offset);
    let d = f - offset - (seed.xy - 0.5) * 0.52;
    if (dot(d,d) < best.x) { best = vec2f(dot(d,d), seed.z); }
  }
  return vec2f(sqrt(best.x), best.y);
}

// Project onto the dominant plane in the car's own frame. U runs along the slipstream
// on horizontal and side panels, up the glass on steep windscreens.
fn panelUV(p: vec3f, n: vec3f) -> vec2f {
  let a = abs(n);
  return select(select(p.xy, p.xz, a.y > a.z), p.yz, a.x > max(a.y, a.z));
}
fn panelTilt(n: vec3f, restN: vec3f, world: mat4x4f, slope: vec2f) -> vec3f {
  let a = abs(restN);
  let s = select(select(vec3f(slope,0), vec3f(slope.x,0,slope.y), a.y > a.z),
                 vec3f(0,slope), a.x > max(a.y,a.z));
  let tilt = (world * vec4f(s,0)).xyz / max(length(world[0].xyz), 1e-5);
  return normalize(n + tilt - n * dot(n,tilt));
}

// Filtered orange peel in the clear resin, independent of the pigment flakes below.
fn lacquerSlope(uv: vec2f, fw: f32) -> vec2f {
  let q = uv * 2.8;
  let f = fract(q);
  let d = f * (1.0 - f);
  return (finishHash(floor(q)).xy - 0.5) * d.x * d.y * (0.38 * (1.0 - smoothstep(.07,.29,fw)));
}
fn flakeSun(uv: vec2f, fw: f32, nh: f32, strength: f32) -> f32 {
  var result = 0.0;
  let frequency = 8.0;
  if (fw * frequency < .95 && strength > .001 && nh > .70) {
    let flake = nearestFlake(uv * frequency);
    result = fn_sparkle(flake.x, flake.y, nh, fw * frequency) * strength * .43;
  }
  return result;
}

// A fixed random population of spherical caps. Stretch along U and narrow the
// cross-section as air draws a trail from each bead. The tail tapers away.
fn rainSlope(uv: vec2f, fw: f32, speed: f32, rain: f32) -> vec2f {
  let aspect = fn_bead_aspect(speed);
  // Keep each centre fixed as speed changes. Stagger rows so the long axis has room for the tail.
  let row = uv.y * 1.55;
  let q = vec2f(uv.x * .43 + finishHash(vec2f(floor(row),.618)).x,row);
  let seed = finishHash(floor(q));
  let d = (fract(q) - .5 - vec2f(.21,.55) * (seed.xy - .5)) * vec2f(3.60 / aspect,1.0);
  let radius = (.075 + .125 * seed.z) * (1.0 - .26 * speed) * (1.0 + speed * d.x * 1.35);
  let r = length(d) / max(.01, radius);
  let coverage = smoothstep(1.0 - rain, 1.15 - rain, seed.z) * (1.0 - smoothstep(.25,.50,fw));
  let cap = (1.0 - smoothstep(.72,1.0,r)) * coverage;
  return vec2f(d.x / aspect, d.y) * cap * 0.56 / max(.01, radius);
}

// Curved bead rims catch diffuse skylight even when the tilted pane reflects the road.
fn beadRim(drop: vec2f) -> f32 {
  return min(.24, 1.4 * dot(drop,drop));
}

// Limit grazing deflection on side panes so a bead cannot turn a sky highlight into a black pit.
fn wetPaneSlope(drop: vec2f, nv: f32) -> vec2f {
  return drop * mix(.14,.66,smoothstep(.15,.58,nv));
}

// Projected dot spacing includes the rake of the glass. Integrate the circle over a
// unit cell before the gaps between dots become subpixel on oblique glass.
fn fritCoverage(uv: vec2f, radius: f32, frequency: f32) -> f32 {
  let width = clamp(frequency * .5,.025,.25);
  let mask = (1.0 - smoothstep(radius-width,radius+width,length(fract(uv)-.5))) * smoothstep(0.0,width,radius);
  return mix(mask, 3.14159265*radius*radius, smoothstep(.10,.22,frequency));
}

// Facets across a stress line turn in opposite directions, following its local normal.
fn fractureSlope(p: vec2f, crack: f32) -> vec2f {
  let tangent = vec2f(-p.y,p.x) * inverseSqrt(max(dot(p,p),1e-8));
  return tangent * sign(sin(9.0*atan2(p.y,p.x+1e-6))) * crack * .42;
}

// The colour and auxiliary passes see the same stepped primer and exposed metal at a cut.
fn peeledEdge(base: vec3f, lip: vec3f, d: f32, lipW: f32) -> vec3f {
  let peel = fn_peel(1.0 - d);
  let primer = mix(base,vec3f(.11,.115,.12),peel.y * (1.0 - peel.z) * .72);
  return mix(primer,lip,max(lipW,peel.z * .68));
}

// Fixed front flutes, a moving reflector bowl, then a second, deeper projector.
fn lampReturn(uv: vec2f, ray: vec2f, fw: f32) -> f32 {
  let rib = abs(fract(uv.x * 2.0) - .5);
  let bowl = fract(uv - ray * .36) - .5;
  let cup = 1.0 - smoothstep(.025,.095,abs(length(bowl) - .34));
  let projector = fract(uv - ray * .72) - .5;
  let pin = 1.0 - smoothstep(.06,.23,length(projector));
  return (cup * (.32 + .65 * rib) + pin * .66) * (1.0 - smoothstep(.14,.55,fw));
}
fn roadDirt(p: vec3f, size: vec3f, grime: f32) -> f32 {
  // Normalized longitudinal placement for packs with no authored arch mask.
  let arch = length(vec2f(abs(p.x - .5 * size.x) - .30 * size.x, p.y - 13.0));
  let side = smoothstep(.31,.45,abs(p.z / max(size.z,1.0) - .5));
  let spray = (1.0 - smoothstep(14.0,25.0,arch)) * side;
  return spray * grime * (.28 + .58 * finishHash(floor(p.xy * 3.0)).z);
}
`
