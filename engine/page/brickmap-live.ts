import { pagedWgsl } from './paged-bricks-wgsl.ts'

// The streaming encoder in tree.rs retains the bounds and Kind mip used by
// distant rays. Only occupied-cell lookups need to resolve BrickTopo.attr_ref.
// Resolve the payload address once per leaf, outside the ray's cell loop.
// x points into the sector pool. y selects the decoder (4 is an inline Kind).
export function leafKindWgsl(pool: 'pool' | 'voxPool' | 'voxelPool', brickmap: boolean, paged: boolean | 'auto' = 'auto') {
  // Main passes specialize at pipeline build. Auxiliary passes also serve
  // standalone callers, and can identify an indirect mid by its reserved bit.
  const indirect = 'return ' + pool + '[' + pool + '[base - 0x80000u] + rank];'
  const linear = 'return base + 4u * rank;'
  return /* wgsl */ `
${paged ? pagedWgsl(pool) : ''}
fn leafNode(entry: u32, base: u32, rank: u32) -> u32 {
  ${paged === true ? indirect : paged === false ? linear :
    `if (((base - entry) & 0x80000u) != 0u) { ${indirect} }
  ${linear}`}
}
// Only the paged format classifies every occupied cell in a brick.
fn leafOpaque(info: u32) -> bool {
  return ${paged ? '(info & 0x70000000u) == 0x40000000u' : 'false'};
}
fn leafPayload(entry: u32, node: u32) -> vec2u {
  ${paged === true ? 'return vec2u(node, 5u);' : `
  ${paged ? `if ((${pool}[node + 3u] & 0x40000000u) != 0u) { return vec2u(node, 5u); }` : ''}
  let attrRef = ${pool}[node + 2u];
  ${brickmap ? `
  if (attrRef == 0u) { return vec2u(node + 3u, 4u); }
  return vec2u(entry + (attrRef & 0x3fffffffu), attrRef >> 30u);` : 'return vec2u(entry + attrRef, 0u);'}
  `}
}
fn leafKind(payload: vec2u, bit: u32, rank: u32) -> u32 {
  ${paged === true ? 'return pagedKind(payload.x, bit);' : `
  let base = payload.x;
  ${paged ? 'if (payload.y == 5u) { return pagedKind(base, bit); }' : ''}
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
  `}
}
fn leafFineWord(payload: vec2u, bit: u32, nth: u32, lo: u32, hi: u32) -> u32 {
  ${paged ? `if (payload.y == 5u) {
    let s = pagedExtra(pagedSide(payload.x), bit);
    if ((s & 0x80000000u) == 0u) { return 0u; }
    return 0x40000000u | (s & 0xfffffffu) | ((s & 0x40000000u) << 1u);
  }` : ''}
  return ${pool}[payload.x + ((countOneBits(lo) + countOneBits(hi) + 1u) >> 1u) + nth];
}
fn leafFineBlock(entry: u32, word: u32) -> u32 {
  ${paged ? 'if ((word & 0x40000000u) != 0u) { return word & 0xfffffffu; }' : ''}
  return entry + (word & 0x7fffffffu);
}
`
}
