// The streaming encoder in tree.rs retains the bounds and Kind mip used by
// distant rays. Only occupied-cell lookups need to resolve BrickTopo.attr_ref.
// Resolve the payload address once per leaf, outside the ray's cell loop.
// x points into the sector pool. y selects the decoder (4 is an inline Kind).
export function leafKindWgsl(pool: 'pool' | 'voxPool' | 'voxelPool', brickmap: boolean) {
  return /* wgsl */ `
fn leafPayload(entry: u32, node: u32) -> vec2u {
  let attrRef = ${pool}[node + 2u];
  ${brickmap ? `
  if (attrRef == 0u) { return vec2u(node + 3u, 4u); }
  return vec2u(entry + (attrRef & 0x3fffffffu), attrRef >> 30u);` : 'return vec2u(entry + attrRef, 0u);'}
}
fn leafKind(payload: vec2u, bit: u32, rank: u32) -> u32 {
  let base = payload.x;
  ${brickmap ? `
  let mode = payload.y;
  if (mode == 4u) { return ${pool}[base] & 0xffffu; }
  if (mode == 1u) {
    let indices = ${pool}[base + 4u + (bit >> 4u)];
    return ${pool}[base + ((indices >> ((bit & 15u) * 2u)) & 3u)];
  }
  if (mode == 2u) {
    let indices = ${pool}[base + 16u + (bit >> 3u)];
    return ${pool}[base + ((indices >> ((bit & 7u) * 4u)) & 15u)];
  }
  if (mode == 3u) { return ${pool}[base + bit]; }
  // Fine sub-cell tables and coarser levels keep rank-packed pairs.
  ` : ''}
  return (${pool}[base + (rank >> 1u)] >> (16u * (rank & 1u))) & 0xffffu;
}
`
}
