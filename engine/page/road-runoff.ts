// Visual water only. The survey and contact solver still own road height and grip.
// 48 m square, one packed word per half metre. A uniform fits alongside the
// existing 16 textures and eight storage buffers in the shade pipeline.
import { ROAD_SIDE } from './road-surface.ts'
import type { World } from './world.ts'
import type { Car } from './street-api.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'

const SIDE = 96
const CARS = 64
const HEADER = (4 + CARS * 8) * 4
export const ROAD_WATER_BYTES = HEADER + SIDE * SIDE * 4
const STEP = 0.1

const layout = /* wgsl */ `
const FLOW_SIDE = ${SIDE};
struct Canopy { center: vec2f, axis: vec2f, extent: vec2f, y: f32, pad: f32 }
struct RoadWater {
  origin: vec2i, count: i32, activeMap: i32,
  cars: array<Canopy, ${CARS}>,
  pixels: array<vec4u, ${SIDE * SIDE / 4}>,
}
@group(0) @binding(10) var<uniform> waterMap: RoadWater;
fn flowPixel(at: vec2i) -> vec4f {
  let k = at.x + at.y * FLOW_SIDE;
  return unpack4x8snorm(waterMap.pixels[k >> 2][k & 3]);
}
fn canopyOffset(car: Canopy, pos: vec2f) -> vec2f {
  let d = pos - car.center;
  return abs(vec2f(dot(d, car.axis), dot(d, vec2f(-car.axis.y, car.axis.x)))) - car.extent;
}
`

export const ROAD_WATER = /* wgsl */ `
${layout}
// x is film, y a parking bay. Fetch from the absolute lattice even
// between updates and across a camera rebase. Never filter a roof test.
fn roadWaterAt(p: vec3f) -> vec2f {
  let wet = g.weather.y;
  let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
  let local = vec2f(anchor - waterMap.origin) + p.xz / ROAD_UNIT;
  let uv = local * 0.2 - 0.5;
  let border = min(uv, vec2f(f32(FLOW_SIDE - 1)) - uv);
  let edge = min(border.x, border.y);
  var value = vec2f(wet, 0.0);
  if (waterMap.activeMap != 0 && edge > 0.0) {
    let i = vec2i(floor(uv));
    let f = fract(uv);
    let a = flowPixel(i);
    let b = flowPixel(i + vec2i(1,0));
    let c = flowPixel(i + vec2i(0,1));
    let d = flowPixel(i + vec2i(1));
    let w = vec4f(a.x,b.x,c.x,d.x);
    let film = select(vec4f(wet), w, w >= vec4f(0.0));
    value.x = mix(wet, mix(mix(film.x, film.y, f.x), mix(film.z, film.w, f.x), f.y), smoothstep(0.0, 8.0, edge));
    let index = i32(round(flowPixel(vec2i(floor(uv + 0.5))).w * 127.0)) - 1;
    if (index >= 0 && index < waterMap.count) {
      let car = waterMap.cars[index];
      let offset = canopyOffset(car, local);
      if (abs((p.y - g.sea) / ROAD_UNIT - car.y) < 10.0) {
        if (all(offset <= vec2f(0.0))) { value.x = 0.0; }
        value.y = 1.0 - smoothstep(0.0, 6.0, max(offset.x, offset.y));
      }
    }
  }
  return value;
}
`

// The previous frame stores signed downhill flux fractions in yz.
// Each face takes the upstream cell's water, so neighbours agree on
// transfers. No cell can give away more than 2 * 0.32 per step.
export const FLOW_STEP = /* wgsl */ `
fn flowStep(here: vec3f, west: vec3f, east: vec3f, north: vec3f, south: vec3f, rain: f32, sun: f32) -> f32 {
  let sent = dot(abs(here.yz), vec2f(here.x));
  let incoming = max(west.y, 0.0) * west.x - min(east.y, 0.0) * east.x
               + max(north.z, 0.0) * north.x - min(south.z, 0.0) * south.x;
  let drying = (0.009 + 0.024 * sun) * (1.0 - rain);
  return saturate(here.x - sent + incoming + 0.14 * rain * (1.0 - here.x) - drying);
}
`

export const FLOW_KERNEL = /* wgsl */ `
${layout}
${FLOW_STEP}
@group(0) @binding(5) var<storage, read_write> nextWater: array<u32>;
struct NextWindow { origin: vec2i, count: i32, activeMap: i32, cars: array<Canopy, ${CARS}> }
@group(0) @binding(6) var<uniform> windowIn: NextWindow;

fn previous(at: vec2i) -> vec4f {
  if (waterMap.activeMap == 0 || any(at < vec2i(0)) || any(at >= vec2i(FLOW_SIDE))) {
    return vec4f(g.weather.y, 0.0, 0.0, 0.0);
  }
  return flowPixel(at);
}
@compute @workgroup_size(8,8)
fn runoff(@builtin(global_invocation_id) id: vec3u) {
  let ij = vec2i(id.xy);
  let cell = windowIn.origin + 5 * ij + vec2i(2);
  let local = vec2f(5 * ij) + 2.5;
  let prev = ij + (windowIn.origin - waterMap.origin) / 5;
  let ground = roadGround(cell);
  var marker = 0.0;
  var covered = false;
  var nearest = 10.0;
  for (var j = 0; j < windowIn.count; j++) {
    let car = windowIn.cars[j];
    if (ground.w >= 0.0 && abs(ground.x - car.y) >= 10.0) { continue; }
    let d = canopyOffset(car, local);
    if (max(d.x, d.y) < nearest) {
      nearest = max(d.x, d.y);
      marker = f32(j + 1) / 127.0;
      covered = all(d <= vec2f(0.0));
      if (covered) { break; }
    }
  }
  // Negative water marks non-road samples. A sidewalk (-1) defines
  // a gutter on the adjoining road, missing terrain (-0.5) never does.
  var result = vec4f(ground.w, 0.0, 0.0, marker);
  if (ground.w >= 0.0) {
    let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
    let q = (vec2f(cell - anchor) + 0.5) * ROAD_UNIT;
    let p = vec3f(q.x, g.sea + (ground.x + 1.25) * ROAD_UNIT, q.y);
    let sky = verticalSkyColumn(p, 0u);
    let sun = saturate(sunlit(p, vec3f(0,1,0), 0u)) * g.lightSun.a;
    let w = previous(prev - vec2i(1,0));
    let e = previous(prev + vec2i(1,0));
    let n = previous(prev - vec2i(0,1));
    let s = previous(prev + vec2i(0,1));
    let here = previous(prev);
    let gutter = min(min(w.x,e.x),min(n.x,s.x)) < -0.9;
    let start = select(here.xyz, vec3f(g.weather.y,0,0), here.x < 0.0);
    let depth = flowStep(start, w.xyz, e.xyz, n.xyz, s.xyz, g.weather.x * sky, sun);
    let flow = clamp(-ground.yz * 1.6, vec2f(-0.32), vec2f(0.32)) * select(1.0, 0.35, gutter);
    let amount = select(depth, min(1.0, depth + 0.035 * g.weather.x), gutter);
    result = vec4f(amount, flow, marker);
    if (covered || sky == 0.0) { result = vec4f(0.0,0.0,0.0,marker); }
  }
  nextWater[ij.x + FLOW_SIDE * ij.y] = pack4x8snorm(result);
}
`

// Match the filtered survey's quadratic basis. The original column
// decides which course is present, including the raised sidewalk.
const ground = /* wgsl */ `
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var sunMap: texture_2d_array<f32>;
fn roadGround(cell: vec2i) -> vec4f {
  let delta = cell - vec2i(i32(roadField[0]), i32(roadField[1]));
  let ij = (delta + vec2i(5)) / 10;
  if (any(ij < vec2i(1)) || any(ij >= vec2i(${ROAD_SIDE - 1}))) { return vec4f(-0.5); }
  let i = roadKnotLayer(2 + ij.y * ${ROAD_SIDE} + ij.x, delta - 10 * ij);
  let a = roadRow(i - ${ROAD_SIDE});
  let b = roadRow(i);
  let c = roadRow(i + ${ROAD_SIDE});
  if (any(min(a, min(b,c)) < vec3f(-32000.0))) { return vec4f(-0.5); }
  let y = roadOriginal(delta, 10 * ij, a, b, c);
  let coord = vec3i(cell.x, y, cell.y) * i32(ROAD_UNIT) - g.level[0].cells;
  let above = kindExactAt(coord + vec3i(0,i32(ROAD_UNIT),0), 0u);
  if ((above & 0xff1fu) == 0x0607u) { return vec4f(-1.0); }
  if ((kindExactAt(coord, 0u) & 15u) != 6u) { return vec4f(-0.5); }
  let h = roadGrade(i, vec2f(delta - ij * 10) * 0.1);
  return vec4f(h, 0.0);
}
`

export async function createRoadRunoff(device: GPUDevice, world: World, globals: GPUBuffer,
  survey: GPUBuffer, sun: GPUTextureView, common: string) {
  const module = device.createShaderModule({ label: 'road-runoff', code: common + ground + FLOW_KERNEL })
  const C = GPUShaderStage.COMPUTE
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'road-runoff-bgl',
    entries: [
      { binding: 0, visibility: C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 4, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: C, buffer: { type: 'storage' } },
      { binding: 6, visibility: C, buffer: { type: 'uniform' } },
      { binding: 10, visibility: C, buffer: { type: 'uniform' } },
    ],
  })
  const pipeline = await createComputePipelineAsync(device, {
    label: 'road-runoff',
    layout: device.createPipelineLayout({ label: 'road-runoff-pl', bindGroupLayouts: [bindGroupLayout] }),
    compute: { module, entryPoint: 'runoff' },
  }, { warmPhase: 'lazy' })
  const map = device.createBuffer({ label: 'road-water', size: ROAD_WATER_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const output = device.createBuffer({ size: ROAD_WATER_BYTES - HEADER, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
  const params = device.createBuffer({ size: HEADER, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
  const data = new Int32Array(HEADER / 4)
  const floats = new Float32Array(data.buffer)
  const bind = () => device.createBindGroup({ layout: bindGroupLayout, entries: [
    { binding: 0, resource: { buffer: globals } }, { binding: 1, resource: { buffer: world.poolBuffer } },
    { binding: 2, resource: { buffer: world.topBuffer } }, { binding: 3, resource: sun },
    { binding: 4, resource: { buffer: survey } }, { binding: 5, resource: { buffer: output } },
    { binding: 6, resource: { buffer: params } }, { binding: 10, resource: { buffer: map } },
  ] })
  let group = bind()
  let last = -Infinity, wet = 0
  return {
    map,
    parked: undefined as ReadonlyMap<number, Car> | undefined,
    rebind() { group = bind() },
    destroy() { output.destroy(); params.destroy(); map.destroy() },
    advance(encoder: GPUCommandEncoder, eye: readonly number[], time: number, rain: number, enabled: boolean, timing?: GPUComputePassTimestampWrites) {
      if (!enabled || time < last || time - last > 15) {
        if (wet) encoder.clearBuffer(map)
        wet = 0
        last = -Infinity
      }
      if (!enabled || (!wet && rain <= 0.01)) return 0
      if (time - last < STEP && rain <= wet) return wet
      wet = Math.max(rain, wet - 0.007 * Math.min(10, (time - last) / STEP))
      last = time
      if (wet <= 0.01) { encoder.clearBuffer(map); wet = 0; return 0 }
      data[0] = (Math.floor(eye[0] / 5) - SIDE / 2) * 5
      data[1] = (Math.floor(eye[2] / 5) - SIDE / 2) * 5
      let count = 0
      if (this.parked) for (const car of this.parked.values()) {
        if (car.lifecycle.kind !== 'parked') continue
        const x = car.x - data[0], z = car.z - data[1]
        if (Math.max(Math.abs(x - 240), Math.abs(z - 240)) > 300) continue
        const k = 4 + count * 8
        floats[k] = x; floats[k + 1] = z
        floats[k + 2] = Math.cos(car.heading); floats[k + 3] = Math.sin(car.heading)
        floats[k + 4] = car.model.long / 2; floats[k + 5] = car.model.wide / 2; floats[k + 6] = car.y
        if (++count === CARS) break
      }
      data[2] = count
      data[3] = 1
      device.queue.writeBuffer(params, 0, data, 0, 4 + count * 8)
      const pass = encoder.beginComputePass({ label: 'road-runoff', timestampWrites: timing })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.dispatchWorkgroups(SIDE / 8, SIDE / 8)
      pass.end()
      encoder.copyBufferToBuffer(params, 0, map, 0, HEADER)
      encoder.copyBufferToBuffer(output, 0, map, HEADER, ROAD_WATER_BYTES - HEADER)
      return wet
    },
  }
}
