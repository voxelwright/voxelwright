import { floatLiteral } from './float.ts'

const PROBE_STEP = 16
export const COVER_TILE = PROBE_STEP * 2

export function resolveWgsl(output: 'rgba8unorm' | 'bgra8unorm'): string {
  return /* wgsl */ `
// Bindings 5/6 are the two retained textures here. Work directly in
// native pixels so a lit groove and a thin shoulder stay registered.
@group(0) @binding(7) var outputImage: texture_storage_2d<${output}, write>;

// One group covers four 16 px squares. Their shared corners need nine
// probes instead of sixteen. Keep the original sample lattice, including
// on the boundary with the next group and at a partial screen edge.
var<workgroup> diffuse: array<vec3f, 9>;

fn resolvePixel(id: vec2u, uv: vec2f, first: u32) {
  if (any(id >= textureDimensions(outputImage))) { return; }
  let surface = textureLoad(boardMap, id, 0);
  var rgb = surface.rgb;
  if (surface.a > 0.0) {
    let t = mix(mix(diffuse[first], diffuse[first + 1u], uv.x), mix(diffuse[first + 3u], diffuse[first + 4u], uv.x), uv.y);
    let outColor = shadeRetained(id, surface, t);
    rgb = outColor.rgb;
  }
  textureStore(outputImage, id, vec4f(rgb, surface.a));
}

fn coversTile(bounds: vec4f, at: vec2f) -> bool {
  return all(at >= bounds.xy) && all(at < bounds.zw);
}

fn clearPixel(id: vec2u) {
  if (all(id < textureDimensions(outputImage))) {
    textureStore(outputImage, id, vec4f(0.0));
  }
}

@compute @workgroup_size(${PROBE_STEP}, ${PROBE_STEP})
fn resolveCover(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_id) local: vec3u,
                @builtin(local_invocation_index) lane: u32) {
  let origin = group.xy * ${COVER_TILE}u;
  let id = origin + local.xy;
  let dx = vec2u(${PROBE_STEP}u, 0u);
  let dy = dx.yx;
  // Every lane takes the same path before the barrier. On a reused
  // target we must still erase any panel that occupied the tile.
  let cell = vec2f(group.xy);
  if (!coversTile(F.coverLeft, cell) && !coversTile(F.coverRight, cell)) {
    clearPixel(id);
    clearPixel(id + dx);
    clearPixel(id + dy);
    clearPixel(id + dx + dy);
    return;
  }
  let tile = ${floatLiteral(PROBE_STEP)};
  if (lane < 9u) {
    let corner = vec2f(origin) + vec2f(f32(lane % 3u), f32(lane / 3u)) * tile;
    let s = ${floatLiteral(PROBE_STEP * 0.25)};
    let value = (sceneAt(corner + vec2f(-s, -s)) + sceneAt(corner + vec2f(s, s)) + sceneAt(corner + vec2f(-s, s)) + sceneAt(corner + vec2f(s, -s))) * 0.25;
    diffuse[lane] = max(value, vec3f(0.0));
  }
  workgroupBarrier();
  let uv = (vec2f(local.xy) + 0.5) / tile;
  resolvePixel(id, uv, 0u);
  resolvePixel(id + dx, uv, 1u);
  resolvePixel(id + dy, uv, 3u);
  resolvePixel(id + dx + dy, uv, 4u);
}
`
}
