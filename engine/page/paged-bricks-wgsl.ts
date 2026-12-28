// BMD2, engine/core/src/paged. The directory resolves to immutable six-word
// records. All addresses, including the palette inverse, share one binding.
import { UPPER_WINDOW_CI_MIN, WINDOW_UNLIT_CI } from './upper-window.ts'

export function pagedWgsl(pool: string) {
  return /* wgsl */ `
// Whole sectors store their Kind in the box. They use the exact same
// material table as mixed-sector bricks, following the RGB565 inverse.
fn pagedUniform(kind: u32) -> u32 {
  let i = (kind & 15u) | ((kind >> 4u) & 0xff0u) | ((kind & 128u) << 5u);
  return ${pool}[16384u + i] | ((kind & 16u) << 26u);
}
fn pagedAttr(node: u32, bit: u32) -> u32 {
  let refWord = ${pool}[node + 2u];
  let base = refWord & 0xfffffffu;
  switch (refWord >> 28u) {
    case 0u: { return ${pool}[node + 4u]; }
    case 1u: {
      let indices = ${pool}[base + 4u + (bit >> 4u)];
      return ${pool}[base + ((indices >> ((bit & 15u) * 2u)) & 3u)];
    }
    case 2u: {
      let indices = ${pool}[base + 16u + (bit >> 3u)];
      return ${pool}[base + ((indices >> ((bit & 7u) * 4u)) & 15u)];
    }
    case 4u: {
      let indices = ${pool}[base + 2u + (bit >> 4u)];
      let t = (indices >> ((bit & 15u) * 2u)) & 3u;
      let ab = ${pool}[base];
      let masks = vec3u(31u, 63u, 31u);
      let shifts = vec3u(11u, 5u, 0u);
      let a = (vec3u(ab) >> shifts) & masks;
      let b = (vec3u(ab >> 16u) >> shifts) & masks;
      let rgb = (a * (3u - t) + b * t + vec3u(1u)) / 3u;
      return ${pool}[base + 1u] | (rgb.x << 11u) | (rgb.y << 5u) | rgb.z;
    }
    default: { return ${pool}[base + bit]; }
  }
}
// (All glass is as smooth and no metal: a coat keeps the bearing of its wall there, paneBearing.)
fn pagedRoughness(attr: u32) -> f32 {
  if (((attr >> 16u) & 15u) == 11u) { return 0.045; }
  let r = f32((attr >> 20u) & 15u) / 15.0;
  return max(0.045, r * r);
}
fn pagedAlbedoLinear(attr: u32) -> vec3f {
  let srgb = vec3f(
    f32((attr >> 11u) & 31u) * (1.0 / 31.0),
    f32((attr >> 5u) & 63u) * (1.0 / 63.0),
    f32(attr & 31u) * (1.0 / 31.0),
  );
  return pow(srgb, vec3f(2.2));
}
fn pagedMetallic(attr: u32) -> f32 {
  if (((attr >> 16u) & 15u) == 11u) { return 0.0; }
  return f32((attr >> 24u) & 7u) * (1.0 / 7.0);
}
fn pagedEmissive(attr: u32) -> f32 {
  return f32((attr >> 27u) & 7u) * (4.0 / 7.0);
}
struct PagedSurface {
  albedo: vec3f,
  roughness: f32,
  metallic: f32,
  emissive: f32,
  materialClass: u32,
  rubble: bool,
  translucent: bool,
  valid: bool,
}
fn pagedUnpackSurface(attr: u32) -> PagedSurface {
  let mat = (attr >> 16u) & 15u;
  if (attr == 0u || mat == 0u) {
    return PagedSurface(vec3f(0.0), 0.85, 0.0, 0.0, 0u, false, false, false);
  }
  return PagedSurface(
    pagedAlbedoLinear(attr),
    pagedRoughness(attr),
    pagedMetallic(attr),
    pagedEmissive(attr),
    mat,
    ((attr >> 30u) & 1u) != 0u,
    ((attr >> 31u) & 1u) != 0u,
    true,
  );
}
fn pagedExtra(base: u32, bit: u32) -> u32 {
  if (base == 0u) { return 0u; }
  let word = ${pool}[base + (bit >> 5u)];
  let mask = 1u << (bit & 31u);
  if ((word & mask) == 0u) { return 0u; }
  var rank = countOneBits(word & (mask - 1u));
  if (bit >= 32u) { rank += countOneBits(${pool}[base]); }
  return ${pool}[base + 2u + rank];
}
fn pagedSide(node: u32) -> u32 {
  return (${pool}[node + 5u] & 0x03ffffffu) << 2u;
}
fn pagedSwatch(attr: u32) -> u32 {
  let rgb = attr & 65535u;
  return (${pool}[rgb >> 2u] >> ((rgb & 3u) * 8u)) & 255u;
}
// A light code in the side record can coexist with a real coating
// in the surface. Ordinary room codes have no daytime pigment.
fn paneHasColour(ci: u32, attr: u32) -> bool {
  if (ci < ${UPPER_WINDOW_CI_MIN}u) { return true; }
  if (ci < ${WINDOW_UNLIT_CI}u) { return false; }
  let swatch = pagedSwatch(attr);
  return swatch > 0u && swatch < ${UPPER_WINDOW_CI_MIN}u;
}
// The same of the cell round a pane cut in quarter cells, which may be of another stuff. (Met whole, from so far that its
// quarters are not told apart, such a cell has the coat itself for its colour.)
fn paneHasCoat(kind: u32, attr: u32) -> bool {
  let ci = (kind >> 8u) & 255u;
  let whole = (kind & 64u) != 0u && ci > 0u && ci < ${UPPER_WINDOW_CI_MIN}u;
  return (kind & 15u) == 11u && (whole || ci >= ${WINDOW_UNLIT_CI}u) && ((attr >> 16u) & 15u) == 11u && paneHasColour(ci, attr);
}
// Which way a coated pane looks, of the two ways along its wall's normal the one seen along the ray (core/src/scratch.rs,
// "coat"), or 0 where that is not told.
fn paneBearing(attr: u32, rd: vec3f) -> vec3f {
  let code = ((attr >> 20u) & 127u) ^ 3u;
  if (code == 0u) { return vec3f(0.0); }
  let turn = f32(code - 1u) * ${(Math.PI / 127).toFixed(9)};
  let n = vec3f(sin(turn), 0.0, cos(turn));
  return select(n, -n, dot(n, rd) > 0.0);
}

// The current visibility buffer carries a Kind. Preserve its exact color
// index, including the default swatch, until rich shading consumes RGB565.
fn pagedKind(node: u32, bit: u32) -> u32 {
  let side = pagedSide(node);
  if (side == 0u && ${pool}[node + 2u] == 0u) { return ${pool}[node + 3u] & 0xffffu; }
  let attr = pagedAttr(node, bit);
  var color = pagedSwatch(attr);
  let s = pagedExtra(side, bit);
  if ((s >> 31u) == 0u && (s & 255u) != 0u) { color = s & 255u; }
  return ((attr >> 16u) & 15u) | ((attr >> 26u) & 16u) | (color << 8u)
    | ((s >> 24u) & 32u) | ((s >> 21u) & 128u) | ((s >> 25u) & 64u);
}
`
}

/**
 * `pagedWgsl` and what a ray or a probe asks below a mid of the tree. `leafNode` takes the mid's own table address
 * (`entry + (child & 0xfffff)`, whose bit 19 says the child word leads to a table of records) and the leaf's rank.
 */
export function pagedLeafWgsl(pool: 'pool' | 'voxPool' | 'voxelPool') {
  return /* wgsl */ `
${pagedWgsl(pool)}
fn leafNode(table: u32, rank: u32) -> u32 {
  return ${pool}[${pool}[table - 0x80000u] + rank];
}
// Every occupied cell of the brick stops light, so a ray may stop before it reads which kind it met.
fn leafOpaque(info: u32) -> bool {
  return (info & 0x70000000u) == 0x40000000u;
}
// Bit 30 says the cell has finer cells, bit 31 that they are 8 a side rather than 4; the rest is where they are.
fn leafFineWord(node: u32, bit: u32) -> u32 {
  let s = pagedExtra(pagedSide(node), bit);
  if ((s & 0x80000000u) == 0u) { return 0u; }
  return 0x40000000u | (s & 0xfffffffu) | ((s & 0x40000000u) << 1u);
}
fn leafFineBlock(word: u32) -> u32 {
  return word & 0xfffffffu;
}
`
}
