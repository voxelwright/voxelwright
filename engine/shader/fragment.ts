// Offscreen material adapters for the bundled surface contracts (#1534).
// Both reference and generated draws use the same geometry, lights and input fields.
import type { CompileResult } from './index.ts'
import { rows } from './offscreen.ts'

export type Surface = 'body_coat' | 'wet_surface' | 'printed_tile'

export function fragmentShader(program: Extract<CompileResult, { ok: true }>): string {
  const name = program.ir.name
  if (name === 'body_coat') return surfaceShader(name, program.wgsl + `
@group(0) @binding(0) var<uniform> params: BodyCoatParams;
fn evaluate(s: Surface) -> vec4f {
  let coat = body_coat_eval(BodyCoatIn(s.rgb, s.mask, s.nv, s.metal), params);
  return vec4f(coat.albedo, s.rough);
}`)
  if (name === 'wet_surface') return surfaceShader(name, program.wgsl + `
@group(0) @binding(0) var<uniform> params: WetSurfaceParams;
fn evaluate(s: Surface) -> vec4f {
  let stone = wet_surface_eval(WetSurfaceIn(s.rgb, s.rough, s.mask, s.marking, s.nv), params);
  return vec4f(stone.albedo, stone.roughness);
}`)
  if (name === 'printed_tile') return surfaceShader(name, program.wgsl + `
@group(0) @binding(0) var<uniform> params: PrintedTileParams;
fn evaluate(s: Surface, uv: vec2f) -> vec4f {
  let tile = printed_tile_eval(PrintedTileIn(uv, s.rgb, s.rough), params);
  return vec4f(tile.albedo, tile.roughness);
}`)
  throw new Error(`No fragment fixture for ${name}`)
}

// Horizontal rows of a cylinder or a plane. The camera is at (0, 0, 5),
// looking down -Z. Rotate the specimen under a directional light.
export function surfaceShader(surface: Surface, evaluator: string): string {
  const panel = surface === 'body_coat'
  return `
struct Vertex {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) normal: vec3f,
  @location(2) toEye: vec3f,
}
struct Surface {
  rgb: vec3f, rough: f32, mask: f32, marking: f32, nv: f32, metal: f32,
}
struct Pixel {
  @location(0) material: vec4f,
  @location(1) masks: vec4f,
  @location(2) lit: vec4f,
}
@group(0) @binding(1) var<uniform> scene: vec4f; // key direction, tilt in radians
@vertex fn vertex(@builtin(vertex_index) i: u32) -> Vertex {
  let uv = vec2f(f32(i % 2u), f32(i / 2u) / ${rows}.0);
  let xy = uv * 2.0 - 1.0;
  let a = scene.w;
  ${panel ? `
  let arc = xy.y * 1.26;
  let n = vec3f(0.0, sin(a + arc), cos(a + arc));
  let pos = vec3f(xy.x * 2.05, 0.0, 0.0) + 1.52 * (n - vec3f(0.0, sin(a), cos(a)));` : `
  let n = vec3f(0.0, sin(a), cos(a));
  let pos = vec3f(xy.x * 1.56, xy.y * 1.55 * n.z, -xy.y * 1.55 * n.y);`}
  let eye = vec3f(0.0, 0.0, 5.0) - pos;
  // Centre the slab between its projected near and far edges.
  let offset = ${panel ? '0.0' : '3.85 * 1.55 * 1.55 * n.y * n.z / (25.0 - 1.55 * 1.55 * n.y * n.y)'};
  return Vertex(vec4f(pos.x * 2.2, pos.y * 3.85 + offset * eye.z, 1.0, eye.z), uv, n, eye);
}

${panel ? panelInputs : slabInputs}
${evaluator}

@fragment fn fragment(v: Vertex) -> Pixel {
  let n = normalize(v.normal);
  let view = normalize(v.toEye);
  let nv = saturate(dot(n, view));
  let s = inputs(v.uv, nv);
  let m = evaluate(s${surface === 'printed_tile' ? ', v.uv * 1.5 - 0.25' : ''});
  let key = normalize(scene.xyz);
  let nh = saturate(dot(n, normalize(view + key)));
  let highlight = pow(nh, 2.0 / (m.a * m.a)) * (1.0 - m.a);
  let light = 0.19 + 0.81 * saturate(dot(n, key));
  let lit = m.rgb * light + vec3f(0.82, 0.91, 1.0) * highlight * 0.56;
  return Pixel(m, vec4f(s.mask, s.marking, nv, 1.0), vec4f(lit, 1.0));
}`
}

const panelInputs = `
fn inputs(uv: vec2f, nv: f32) -> Surface {
  // Discrete bands keep the threshold exact even under perspective interpolation.
  let d = abs(uv.x - 0.5);
  var mask = 1.0;
  if (d > 0.40) { mask = 0.575; }
  if (d > 0.415) { mask = 0.501; }
  if (d > 0.42) { mask = 0.5; }
  if (d > 0.43) { mask = 0.499; }
  if (d > 0.435) { mask = 0.0; }
  let crease = smoothstep(0.0, 0.008, abs(uv.y - 0.32));
  let base = vec3f(0.32, 0.37, 0.41) * (0.63 + 0.37 * crease);
  return Surface(select(base, vec3f(0.027, 0.032, 0.04), mask == 0.0),
                 select(0.24, 0.52, mask == 0.0), mask, 0.0, nv, 0.82);
}`

const slabInputs = `
fn inputs(uv: vec2f, nv: f32) -> Surface {
  let edge = abs(uv.x - 0.46 - abs(uv.y - 0.5) * 0.36);
  var marking = 0.0;
  if (edge < 0.06) { marking = 0.42; }
  if (edge < 0.054) { marking = 0.5; }
  if (edge < 0.048) { marking = 1.0; }
  let wet = smoothstep(0.23, 0.41, uv.x + 0.12 * sin(uv.y * 9.0) + 0.025 * sin(uv.y * 45.0));
  let cell = vec2u(uv * 280.0);
  let seed = (cell.x * 1597334677u) ^ (cell.y * 3812015801u);
  let grain = f32(((seed ^ (seed >> 16u)) * 2246822519u) >> 16u) / 65536.0;
  let stone = vec3f(0.36, 0.33, 0.29) * (0.76 + grain * 0.32);
  return Surface(mix(stone, vec3f(0.98, 0.69, 0.11), marking), 0.82, quantizeToF16(wet), marking, nv, 0.0);
}`
