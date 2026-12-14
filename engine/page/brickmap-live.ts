// The streaming encoder in tree.rs retains the bounds and Kind mip used by
// distant rays. Only occupied-cell lookups need to resolve BrickTopo.attr_ref.
// Generate the original single load for worlds without the live experiment.
export function leafKindWgsl(pool: 'pool' | 'voxPool' | 'voxelPool', brickmap: boolean) {
  return /* wgsl */ `
fn leafKind(entry: u32, node: u32, bit: u32, rank: u32) -> u32 {
  let attrRef = ${pool}[node + 2u];
  ${brickmap ? `
  if (attrRef == 0u) { return ${pool}[node + 3u] & 0xffffu; }
  let mode = attrRef >> 30u;
  let base = entry + (attrRef & 0x3fffffffu);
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
  return (${pool}[entry + attrRef + (rank >> 1u)] >> (16u * (rank & 1u))) & 0xffffu;
}
`
}
