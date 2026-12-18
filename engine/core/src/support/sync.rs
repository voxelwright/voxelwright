//! Synchronous support reachability, topple/adrift detection, and piece extraction (#1499).

use super::*;

/// Which solid cells of a region the ground does not hold: one true a cell.
///
/// The ground is reached for outwards, cheapest way first, and each cell is joined to the one it was reached from.
/// Then every join is asked what it carries. One that carries too much tears (or, for a cell resting on another,
/// crushes it), and the whole is asked again without it: the load may go another way, and tear that in turn, which
/// is how a thing gives way bit by bit. When nothing more tears, what the ground no longer reaches is loose.
pub fn loose(r: &Region) -> Vec<bool> {
    if AGAIN == 0 && r.size[0] <= 1024 && r.size[1] <= 4096 && r.size[2] <= 1024 {
        let [nx, _, nz] = r.size;
        let layer = nx * nz;
        let words_x = nx.div_ceil(64);
        let layer_words = words_x * nz;
        let mut out = vec![false; r.cells.len()];
        let mut full = false;
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            let (active_ny, any_loose) = loose_bits_pruned(r, s, #[cfg(not(target_arch = "wasm32"))] None);
            full = active_ny == FULL;
            if any_loose {
                let loose_bits = &s.loose_bits[..active_ny * layer_words];
                for y in 0..active_ny {
                    let y_off = y * layer;
                    let yw_off = y * layer_words;
                    for z in 0..nz {
                        let row = y_off + z * nx;
                        let rw = yw_off + z * words_x;
                        for wx in 0..words_x {
                            let mut w = loose_bits[rw + wx];
                            while w != 0 {
                                let bit = w.trailing_zeros() as usize;
                                w &= w - 1;
                                out[row + (wx << 6) + bit] = true;
                            }
                        }
                    }
                }
            }
        });
        if !full {
            return out;
        }
    }
    loose_inner(r, None, false).0
}

/// Fast vertical-column-pruned support solver for fine regions (`blocks = None`, `AGAIN = 0`).
///
/// Packs `solid_bits`, `ground_bits`, `built_bits`, `non_vert_built_bits`, and `non_ground_bits` in one pass,
/// then runs Dijkstra, load accumulation, and tearing ONLY inside the tight padded bounding box of
/// `non_vert_built_bits` (typically 2-8% of a 160x224x160 box on a building blast) plus an exact downward
/// column bearing check on any vertical `V` column that receives overhanging load.
/// Writes the resulting bit-packed loose mask into `s.loose_bits[..active_ny * layer_words]`.
/// Returns `(active_ny, any_loose)`.
/// What `loose_bits_pruned` answers when the region is to be asked of the full solver (`loose_inner`) instead.
const FULL: usize = usize::MAX;

pub(super) fn loose_bits_pruned(r: &Region, s: &mut SupportScratch, #[cfg(not(target_arch = "wasm32"))] mut report: Option<&mut Vec<Bearing>>) -> (usize, bool) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 {
        return (0, false);
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    debug_assert!(nx <= 1024 && ny <= 4096 && nz <= 1024);

    if s.solid_bits.len() < total_words { s.solid_bits.resize(total_words, 0); }
    if s.ground_bits.len() < total_words { s.ground_bits.resize(total_words, 0); }
    if s.built_bits.len() < total_words { s.built_bits.resize(total_words, 0); }
    if s.non_vert_built_bits.len() < total_words { s.non_vert_built_bits.resize(total_words, 0); }
    if s.non_ground_bits.len() < total_words { s.non_ground_bits.resize(total_words, 0); }
    if s.loose_bits.len() < total_words { s.loose_bits.resize(total_words, 0); }
    if s.vert_prev.len() < layer_words { s.vert_prev.resize(layer_words, 0); }

    let solid_bits = &mut s.solid_bits[..total_words];
    let ground_bits = &mut s.ground_bits[..total_words];
    let built_bits = &mut s.built_bits[..total_words];
    let non_vert_built_bits = &mut s.non_vert_built_bits[..total_words];
    let non_ground_bits = &mut s.non_ground_bits[..total_words];
    let loose_bits = &mut s.loose_bits[..total_words];
    let vert_prev = &mut s.vert_prev[..layer_words];
    loose_bits.fill(0);
    let cells = &r.cells[..active_n];

    let mut any_built = false;
    let mut all_vert_supported = true;
    let mut nv_count = 0usize;
    let (mut nx0, mut nx1) = (nx, 0usize);
    let (mut ny0, mut ny1) = (active_ny, 0usize);
    let (mut nz0, mut nz1) = (nz, 0usize);

    for y in 0..active_ny {
        let y_edge = y == 0;
        let y_off = y * layer;
        let yw_off = y * layer_words;
        if y == 0 {
            for z in 0..nz {
                let row = y_off + z * nx;
                let rw = z * words_x;
                let (ab, av, _) = pack_row_bits(
                    &cells[row..row + nx],
                    nx,
                    true,
                    None,
                    &mut vert_prev[rw..rw + words_x],
                    &mut solid_bits[rw..rw + words_x],
                    &mut ground_bits[rw..rw + words_x],
                    &mut built_bits[rw..rw + words_x],
                    &mut non_vert_built_bits[rw..rw + words_x],
                    Some(&mut non_ground_bits[rw..rw + words_x]),
                );
                any_built |= ab;
                all_vert_supported &= av;
            }
        } else {
            let (prev_g, cur_g) = ground_bits.split_at_mut(yw_off);
            let prev_layer_g = &prev_g[yw_off - layer_words..];
            for z in 0..nz {
                let yz_edge = y_edge || z == 0 || z + 1 == nz;
                let row = y_off + z * nx;
                let rw = z * words_x;
                let w_off = yw_off + rw;
                let (ab, av, _) = pack_row_bits(
                    &cells[row..row + nx],
                    nx,
                    yz_edge,
                    Some(&prev_layer_g[rw..rw + words_x]),
                    &mut vert_prev[rw..rw + words_x],
                    &mut solid_bits[w_off..w_off + words_x],
                    &mut cur_g[rw..rw + words_x],
                    &mut built_bits[w_off..w_off + words_x],
                    &mut non_vert_built_bits[w_off..w_off + words_x],
                    Some(&mut non_ground_bits[w_off..w_off + words_x]),
                );
                any_built |= ab;
                all_vert_supported &= av;
                if !av {
                    for wx in 0..words_x {
                        let nv = non_vert_built_bits[w_off + wx];
                        if nv != 0 {
                            nv_count += nv.count_ones() as usize;
                            ny0 = ny0.min(y);
                            ny1 = ny1.max(y + 1);
                            nz0 = nz0.min(z);
                            nz1 = nz1.max(z + 1);
                            let lo_x = (wx << 6) + nv.trailing_zeros() as usize;
                            let hi_x = (wx << 6) + 64 - nv.leading_zeros() as usize;
                            nx0 = nx0.min(lo_x);
                            nx1 = nx1.max(hi_x);
                        }
                    }
                }
            }
        }
    }

    // Fast-path 1: nothing built, or every built cell stands vertically on ground within `MIN_BEARS`.
    if !any_built || (all_vert_supported && active_ny <= MIN_BEARS) {
        return (active_ny, false);
    }
    // A region taller than the least any stuff bears: the pruned path bears only the columns its leaning cells load,
    // so a column that crushes itself under its own weight is the full solver's to ask. (Answered here as held, a
    // 320 m glass column stood, with or without a brick beside it, #332.) Every region of a city box is far lower.
    if nv_count == 0 || active_ny > MIN_BEARS {
        return (FULL, false);
    }

    let sx0 = nx0.saturating_sub(1);
    let sx1 = (nx1 + 1).min(nx);
    let sy0 = ny0.saturating_sub(1);
    let sy1 = (ny1 + 1).min(active_ny);
    let sz0 = nz0.saturating_sub(1);
    let sz1 = (nz1 + 1).min(nz);
    let snx = sx1 - sx0;
    let sny = sy1 - sy0;
    let snz = sz1 - sz0;
    let slayer = snx * snz;
    let sub_n = slayer * sny;

    #[inline]
    fn grow_zeroed<T: Copy>(v: &mut Vec<T>, len: usize, zero: T) {
        if v.len() < len {
            if v.capacity() >= len {
                v.resize(len, zero);
            } else {
                *v = Vec::new();
                *v = vec![zero; len];
            }
        }
    }
    grow_zeroed(&mut s.cost_enc, sub_n, 0);
    grow_zeroed(&mut s.join, sub_n, NONE);
    grow_zeroed(&mut s.load, sub_n, 0);
    grow_zeroed(&mut s.sub_out, sub_n, 0);

    let cost_enc = &mut s.cost_enc[..sub_n];
    let join = &mut s.join[..sub_n];
    let load = &mut s.load[..sub_n];
    let sub_out = &mut s.sub_out[..sub_n];
    let order = &mut s.order;
    let anchors = &mut s.anchors;
    let waiting = &mut s.waiting;
    if waiting.len() < 256 {
        waiting.resize_with(256, std::collections::VecDeque::new);
    }
    order.clear();
    anchors.clear();
    for q in waiting.iter_mut() {
        q.clear();
    }

    let ground_bits: &[u64] = &*ground_bits;
    let built_bits: &[u64] = &*built_bits;
    let non_vert_built_bits: &[u64] = &*non_vert_built_bits;

    let to_sub = |x: usize, y: usize, z: usize| -> usize {
        (x - sx0) + snx * ((z - sz0) + snz * (y - sy0))
    };

    // Seed cost-0 boundary anchors in two passes:
    // Pass 0: `ground_bits` (G) anchors FIRST, matching `loose_inner`/`SupportJob` FIFO order so box-edge walls
    // attach to `GROUND` rather than dumping overhanging load onto an interior vertical wood column.
    // Pass 1: vertically-supported built (`V = built & !non_vert_built`) anchors SECOND.
    let wx_lo = sx0 >> 6;
    let wx_hi = (sx1 - 1) >> 6;
    for pass in 0..2u8 {
        for y in sy0..sy1 {
            let y_off = y * layer;
            let yw_off = y * layer_words;
            for z in sz0..sz1 {
                let row = y_off + z * nx;
                let rw_off = yw_off + z * words_x;
                for wx in wx_lo..=wx_hi {
                    let idx = rw_off + wx;
                    let vg = if pass == 0 {
                        ground_bits[idx]
                    } else {
                        built_bits[idx] & !non_vert_built_bits[idx]
                    };
                    if vg == 0 {
                        continue;
                    }
                    let nv = non_vert_built_bits[idx];
                    let nv_prev = if wx > 0 { non_vert_built_bits[idx - 1] } else { 0 };
                    let nv_next = if wx + 1 < words_x { non_vert_built_bits[idx + 1] } else { 0 };
                    let mut adj = ((nv << 1) | (nv_prev >> 63)) | ((nv >> 1) | (nv_next << 63));
                    if y > 0 {
                        adj |= non_vert_built_bits[idx - layer_words];
                    }
                    if z > 0 {
                        adj |= non_vert_built_bits[idx - words_x];
                    }
                    if z + 1 < nz {
                        adj |= non_vert_built_bits[idx + words_x];
                    }
                    let mut seeds = vg & adj;
                    if seeds == 0 {
                        continue;
                    }
                    let x_base = wx << 6;
                    if x_base < sx0 {
                        seeds &= !((1u64 << (sx0 - x_base)) - 1);
                    }
                    if x_base + 64 > sx1 {
                        let keep = sx1 - x_base;
                        if keep < 64 {
                            seeds &= (1u64 << keep) - 1;
                        }
                    }
                    while seeds != 0 {
                        let bit = seeds.trailing_zeros() as usize;
                        seeds &= seeds - 1;
                        let x = x_base + bit;
                        let fi = row + x;
                        let si = to_sub(x, y, z);
                        cost_enc[si] = 1; // cost 0
                        join[si] = GROUND | 128;
                        anchors.push(pack_xyz(x, y, z));

                        let src_kind = cells[fi];
                        if rubble(src_kind) {
                            continue;
                        }
                        let src_leaves = material(src_kind) == LEAVES;
                        let mut seed_n = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8| {
                            let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                            if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                                return;
                            }
                            let fj = nx_c + nx * (nz_c + nz * ny_c);
                            let kind = cells[fj];
                            if rubble(kind) || (material(kind) == LEAVES) != src_leaves {
                                return;
                            }
                            if more > spans(material(kind)) as usize {
                                return;
                            }
                            let sj = to_sub(nx_c, ny_c, nz_c);
                            if more >= cost_enc[sj].wrapping_sub(1) as usize {
                                return;
                            }
                            cost_enc[sj] = (more + 1) as u8;
                            join[sj] = how;
                            waiting[more].push_back(pack_xyz(nx_c, ny_c, nz_c));
                        };
                        if x > nx0 { seed_n(x - 1, y, z, 1, LEANS + 1) }
                        if x + 1 < nx1 { seed_n(x + 1, y, z, 1, LEANS) }
                        if z > nz0 { seed_n(x, y, z - 1, 1, LEANS + 3) }
                        if z + 1 < nz1 { seed_n(x, y, z + 1, 1, LEANS + 2) }
                        if y > ny0 { seed_n(x, y - 1, z, 2, HANGS) }
                    }
                }
            }
        }
    }

    // Fast-path 2: no cell in N touches any vertically-supported or ground cell at all.
    if anchors.is_empty() {
        loose_bits.copy_from_slice(non_vert_built_bits);
        return (active_ny, true);
    }

    if order.capacity() < nv_count {
        *order = Vec::new();
        order.reserve_exact(nv_count);
    }

    for c in 1..255usize {
        if waiting[c].is_empty() {
            continue;
        }
        let mut at_cost = std::mem::take(&mut waiting[c]);
        let c_enc = (c + 1) as u8;
        while let Some(raw) = at_cost.pop_front() {
            let (x, y, z) = unpack_xyz(raw);
            let si = to_sub(x, y, z);
            if cost_enc[si] != c_enc || join[si] & 128 != 0 {
                continue;
            }
            join[si] |= 128;
            order.push(raw);
            let fi = x + nx * (z + nz * y);
            let src_kind = cells[fi];
            let src_rubble = rubble(src_kind);
            let src_leaves = material(src_kind) == LEAVES;
            let mut reach = |nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8, list: &mut std::collections::VecDeque<u32>, waiting: &mut Vec<std::collections::VecDeque<u32>>| {
                let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                if (non_vert_built_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                    return;
                }
                let fj = nx_c + nx * (nz_c + nz * ny_c);
                let kind = cells[fj];
                let to = c + more;
                let sj = to_sub(nx_c, ny_c, nz_c);
                if to >= cost_enc[sj].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                    return;
                }
                if more != 0 && (rubble(kind) || src_rubble) {
                    return;
                }
                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                    return;
                }
                cost_enc[sj] = (to + 1) as u8;
                join[sj] = how;
                let entry = pack_xyz(nx_c, ny_c, nz_c);
                if more == 0 { list.push_back(entry) } else { waiting[to].push_back(entry) }
            };
            if y + 1 < ny1 { reach(x, y + 1, z, 0, RESTS, &mut at_cost, waiting) }
            if x > nx0 { reach(x - 1, y, z, 1, LEANS + 1, &mut at_cost, waiting) }
            if x + 1 < nx1 { reach(x + 1, y, z, 1, LEANS, &mut at_cost, waiting) }
            if z > nz0 { reach(x, y, z - 1, 1, LEANS + 3, &mut at_cost, waiting) }
            if z + 1 < nz1 { reach(x, y, z + 1, 1, LEANS + 2, &mut at_cost, waiting) }
            if y > ny0 { reach(x, y - 1, z, 2, HANGS, &mut at_cost, waiting) }
        }
        at_cost.clear();
        if at_cost.capacity() > 131_072 {
            at_cost = std::collections::VecDeque::new();
        }
        waiting[c] = at_cost;
    }

    // Reverse-order load accumulation across reached N cells into their holders (including V U G boundary anchors).
    for &raw in order.iter().rev() {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        load[si] += 1;
        let how = join[si] & 127;
        let sh = holder_of(si, how, snx, slayer);
        load[sh] += load[si];
    }

    // Exact downward bearing check on any vertical V column that took extra load from leaning/hanging N cells.
    let mut any_loose = false;
    let mut loaded_cols: Vec<u32> = Vec::new();
    for &raw in anchors.iter() {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        if load[si] > 0 {
            let bw = y * layer_words + z * words_x + (x >> 6);
            if (built_bits[bw] & (1u64 << (x & 63))) != 0 {
                loaded_cols.push((x as u32) | ((z as u32) << 16));
            }
        }
    }
    if !loaded_cols.is_empty() {
        loaded_cols.sort_unstable();
        loaded_cols.dedup();
        for col in loaded_cols {
            let x = (col & 0xFFFF) as usize;
            let z = (col >> 16) as usize;
            let wx = x >> 6;
            let bit = 1u64 << (x & 63);
            let mut in_v = false;
            let mut run_top = 0usize;
            let mut running_load = 0u32;
            let mut tear_y: Option<usize> = None;
            for y in (0..active_ny).rev() {
                let bw = y * layer_words + z * words_x + wx;
                let is_v = ((built_bits[bw] & !non_vert_built_bits[bw]) & bit) != 0;
                if is_v {
                    if !in_v {
                        in_v = true;
                        run_top = y;
                        running_load = 0;
                        tear_y = None;
                    }
                    running_load += 1;
                    if x >= sx0 && x < sx1 && y >= sy0 && y < sy1 && z >= sz0 && z < sz1 {
                        let si = to_sub(x, y, z);
                        if join[si] == (GROUND | 128) {
                            running_load += load[si];
                        }
                    }
                    let fi = x + nx * (z + nz * y);
                    let below = cells[fi - layer];
                    if running_load > bears(material(below)) {
                        tear_y = Some(y);
                    }
                    #[cfg(not(target_arch = "wasm32"))] record(&mut report, fi, fi - layer, running_load);
                } else if in_v {
                    if let Some(ty) = tear_y {
                        for cy in ty..=run_top {
                            loose_bits[cy * layer_words + z * words_x + wx] |= bit;
                            if x >= sx0 && x < sx1 && cy >= sy0 && cy < sy1 && z >= sz0 && z < sz1 {
                                let si = to_sub(x, cy, z);
                                if join[si] == (GROUND | 128) {
                                    sub_out[si] = 1;
                                }
                            }
                        }
                        any_loose = true;
                    }
                    in_v = false;
                }
            }
        }
    }
    // Forward-order tear check across reached N cells.
    for &raw in order.iter() {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        let fi = x + nx * (z + nz * y);
        let how = join[si] & 127;
        let sh = holder_of(si, how, snx, slayer);
        let fh = holder_of(fi, how, nx, layer);
        let over = if how == RESTS {
            load[si] > bears(material(cells[fh]))
        } else {
            load[si] > join_carries(material(cells[fi]), material(cells[fh]))
        };
        if sub_out[sh] != 0 || over {
            sub_out[si] = 1;
            loose_bits[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
            any_loose = true;
        }
        #[cfg(not(target_arch = "wasm32"))] record(&mut report, fi, fh, load[si]);
    }
    // Unreached N cells are loose too.
    let nwx_lo = nx0 >> 6;
    let nwx_hi = (nx1 - 1) >> 6;
    for y in ny0..ny1 {
        let yw_off = y * layer_words;
        for z in nz0..nz1 {
            let rw_off = yw_off + z * words_x;
            for wx in nwx_lo..=nwx_hi {
                let idx = rw_off + wx;
                let mut b = non_vert_built_bits[idx];
                if b == 0 {
                    continue;
                }
                let x_base = wx << 6;
                let mut add_mask = 0u64;
                while b != 0 {
                    let bit = b.trailing_zeros() as usize;
                    b &= b - 1;
                    let x = x_base + bit;
                    if cost_enc[to_sub(x, y, z)] == 0 {
                        add_mask |= 1u64 << bit;
                    }
                }
                if add_mask != 0 {
                    loose_bits[idx] |= add_mask;
                    any_loose = true;
                }
            }
        }
    }

    // Sparse reset so the next call skips zeroing megabytes of scratch arrays.
    for &raw in order.iter().chain(anchors.iter()) {
        let (x, y, z) = unpack_xyz(raw);
        let si = to_sub(x, y, z);
        cost_enc[si] = 0;
        join[si] = NONE;
        load[si] = 0;
        sub_out[si] = 0;
    }

    // Trim oversized scratch allocations so peak WASM memory drops back down after huge blasts
    // while avoiding per-blast reallocation churn on normal building blasts. A desktop keeps cost and join, which its
    // queued jobs solve in too (`keep_settle_region`, #1924).
    const SCRATCH_TRIM: usize = 2_500_000;
    let kept = if KEEP_SOLVER.get() { MERGED_CELLS } else { SCRATCH_TRIM };
    if s.cost_enc.len() > kept { s.cost_enc = Vec::new(); }
    if s.join.len() > kept { s.join = Vec::new(); }
    if s.load.len() > SCRATCH_TRIM { s.load = Vec::new(); }
    if s.sub_out.len() > SCRATCH_TRIM { s.sub_out = Vec::new(); }
    if s.order.capacity() > SCRATCH_TRIM { s.order = Vec::new(); }

    (active_ny, any_loose)
}

/// As `loose`, and with it how each cell was joined to what holds it and what reaching it cost: for counting.
/// With `blocks`, the region's cells are blocks (see `Blocks`).
#[cfg(test)]
pub(crate) fn loose_how(r: &Region, blocks: Option<(&[u8], usize)>) -> (Vec<bool>, Vec<u8>, Vec<u8>) {
    loose_inner(r, blocks, true)
}

pub(super) fn loose_inner(r: &Region, blocks: Option<(&[u8], usize)>, need_meta: bool) -> (Vec<bool>, Vec<u8>, Vec<u8>) {
    let by = blocks.map_or(1, |b| b.1);
    // How many cells a block is, and how many cells' worth of joins a face of it has.
    let cells_of = |i: usize| blocks.map_or(1, |b| (b.0[i] as u32).max(1));
    let face = |i: usize| blocks.map_or(1, |b| (b.0[i] as u32 / b.1 as u32).max(1));
    let [nx, ny, nz] = r.size;
    let (n, layer) = (r.cells.len(), nx * nz);
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    let mut out = vec![false; n];
    if active_n == 0 {
        return if need_meta { (out, vec![NONE; n], vec![UNREACHED; n]) } else { (out, Vec::new(), Vec::new()) };
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;

    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.solid_bits.len() < total_words { s.solid_bits.resize(total_words, 0); }
        if s.ground_bits.len() < total_words { s.ground_bits.resize(total_words, 0); }
        if s.built_bits.len() < total_words { s.built_bits.resize(total_words, 0); }
        if s.non_vert_built_bits.len() < total_words { s.non_vert_built_bits.resize(total_words, 0); }
        if s.vert_prev.len() < layer_words { s.vert_prev.resize(layer_words, 0); }

        let solid_bits = &mut s.solid_bits[..total_words];
        let ground_bits = &mut s.ground_bits[..total_words];
        let built_bits = &mut s.built_bits[..total_words];
        let non_vert_built_bits = &mut s.non_vert_built_bits[..total_words];
        let vert_prev = &mut s.vert_prev[..layer_words];
        let cells = &r.cells[..active_n];

        // Single pass packs solid, ground (borders + vertical ground columns), built, and non-vertically-supported
        // built bitsets, and checks whether every solid cell rests vertically on ground (trivially anchored fast-path).
        let mut any_built = false;
        let mut all_vert_supported = true;
        let mut built_count = 0usize;
        for y in 0..active_ny {
            let y_edge = y == 0;
            let y_off = y * layer;
            let yw_off = y * layer_words;
            if y == 0 {
                for z in 0..nz {
                    let yz_edge = true;
                    let row = y_off + z * nx;
                    let rw = z * words_x;
                    let (ab, av, bc) = pack_row_bits(
                        &cells[row..row + nx],
                        nx,
                        yz_edge,
                        None,
                        &mut vert_prev[rw..rw + words_x],
                        &mut solid_bits[rw..rw + words_x],
                        &mut ground_bits[rw..rw + words_x],
                        &mut built_bits[rw..rw + words_x],
                        &mut non_vert_built_bits[rw..rw + words_x],
                        None,
                    );
                    any_built |= ab;
                    all_vert_supported &= av;
                    built_count += bc;
                }
            } else {
                let (prev_g, cur_g) = ground_bits.split_at_mut(yw_off);
                let prev_layer_g = &prev_g[yw_off - layer_words..];
                for z in 0..nz {
                    let yz_edge = y_edge || z == 0 || z + 1 == nz;
                    let row = y_off + z * nx;
                    let rw = z * words_x;
                    let w_off = yw_off + rw;
                    let (ab, av, bc) = pack_row_bits(
                        &cells[row..row + nx],
                        nx,
                        yz_edge,
                        Some(&prev_layer_g[rw..rw + words_x]),
                        &mut vert_prev[rw..rw + words_x],
                        &mut solid_bits[w_off..w_off + words_x],
                        &mut cur_g[rw..rw + words_x],
                        &mut built_bits[w_off..w_off + words_x],
                        &mut non_vert_built_bits[w_off..w_off + words_x],
                        None,
                    );
                    any_built |= ab;
                    all_vert_supported &= av;
                    built_count += bc;
                }
            }
        }

        // Fast-path 1: no built cells at all, or every built cell stands purely vertically on ground
        // within the minimum bearing limit (cost 0 RESTS everywhere, zero tears possible).
        if !need_meta && (!any_built || (all_vert_supported && blocks.is_none() && active_ny <= MIN_BEARS)) {
            return (out, Vec::new(), Vec::new());
        }
        let ground_bits: &[u64] = &*ground_bits;
        let built_bits: &[u64] = &*built_bits;
        let non_vert_built_bits: &[u64] = &*non_vert_built_bits;

        #[inline]
        fn grow_zeroed<T: Copy>(v: &mut Vec<T>, len: usize, zero: T) {
            if v.len() < len {
                if v.capacity() >= len {
                    v.resize(len, zero);
                } else {
                    // Entries are zeroed between calls; drop old buffer first so WASM linear memory
                    // never holds old + 2x doubled capacity simultaneously on large blasts.
                    *v = Vec::new();
                    *v = vec![zero; len];
                }
            }
        }
        grow_zeroed(&mut s.cost_enc, active_n, 0);
        grow_zeroed(&mut s.join, active_n, NONE);
        grow_zeroed(&mut s.load, active_n, 0);
        if AGAIN != 0 {
            grow_zeroed(&mut s.torn, active_n, 0);
            s.torn[..active_n].fill(0);
        }
        let cost_enc = &mut s.cost_enc[..active_n];
        let join = &mut s.join[..active_n];
        let load = &mut s.load[..active_n];
        let torn = &mut s.torn;
        let order = &mut s.order;
        let waiting = &mut s.waiting;
        if waiting.len() < 256 {
            waiting.resize_with(256, std::collections::VecDeque::new);
        }

        let mut full_join = if need_meta { vec![NONE; n] } else { Vec::new() };
        let mut full_cost = if need_meta { vec![UNREACHED; n] } else { Vec::new() };

        for pass in 0..=AGAIN {
            order.clear();
            for q in waiting.iter_mut() {
                q.clear();
            }

            // Bit-parallel frontier detection: only GROUND cells touching a built (non-ground solid)
            // 6-neighbor seed the reach search, emitted in exact (y, z, x) order.
            for y in 0..active_ny {
                let y_off = y * layer;
                let yw_off = y * layer_words;
                for z in 0..nz {
                    let row = y_off + z * nx;
                    let rw_off = yw_off + z * words_x;
                    for wx in 0..words_x {
                        let idx = rw_off + wx;
                        let mut seeds = frontier_seed_mask(
                            ground_bits,
                            built_bits,
                            active_ny,
                            nz,
                            words_x,
                            layer_words,
                            y,
                            z,
                            wx,
                            idx,
                        );
                        while seeds != 0 {
                            let bit = seeds.trailing_zeros() as usize;
                            seeds &= seeds - 1;
                            let x = (wx << 6) + bit;
                            let i = row + x;
                            cost_enc[i] = 1; // cost 0
                            join[i] = GROUND;
                            waiting[0].push_back(if pack { pack_xyz(x, y, z) } else { i as u32 });
                        }
                    }
                }
            }

            // Fast-path 2: trivially disconnected region (no built cell touches ground at all).
            if waiting[0].is_empty() {
                if any_built {
                    for y in 0..active_ny {
                        let y_off = y * layer;
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let row = y_off + z * nx;
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let mut b = built_bits[rw_off + wx];
                                while b != 0 {
                                    let bit = b.trailing_zeros() as usize;
                                    b &= b - 1;
                                    out[row + (wx << 6) + bit] = true;
                                }
                            }
                        }
                    }
                }
                if need_meta {
                    for y in 0..active_ny {
                        let y_off = y * layer;
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let row = y_off + z * nx;
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let mut g = ground_bits[rw_off + wx];
                                while g != 0 {
                                    let bit = g.trailing_zeros() as usize;
                                    g &= g - 1;
                                    let i = row + (wx << 6) + bit;
                                    full_cost[i] = 0;
                                    full_join[i] = GROUND;
                                }
                            }
                        }
                    }
                }
                break;
            }

            // Pre-size `order` to the exact worst-case reached count so `Vec::push` never 2x-doubles
            // a 16 MB buffer into a transient 48 MB WASM linear-memory spike on solid skyscrapers.
            let max_order = (built_count + waiting[0].len()).min(active_n);
            if order.capacity() < max_order {
                *order = Vec::new();
                order.reserve_exact(max_order);
            }

            for c in 0..255usize {
                let mut at_cost = std::mem::take(&mut waiting[c]);
                let c_enc = (c + 1) as u8;
                // Resting costs nothing, so cells join this round as it goes; using a VecDeque ring buffer
                // keeps queue memory proportional to 1-2 horizontal layers (~200 KB) instead of the entire
                // 3D solid volume (~32 MB), while preserving exact FIFO visit order.
                while let Some(raw) = at_cost.pop_front() {
                    let (x, y, z, i) = if pack {
                        let (x, y, z) = unpack_xyz(raw);
                        (x, y, z, x + nx * (z + nz * y))
                    } else {
                        let i = raw as usize;
                        let (x, y, z) = r.place(i);
                        (x, y, z, i)
                    };
                    if cost_enc[i] != c_enc {
                        continue;
                    }
                    // A cell may be listed twice at one cost: count it once.
                    if join[i] & 128 != 0 {
                        continue;
                    }
                    join[i] |= 128;
                    order.push(i as u32);
                    let src_kind = cells[i];
                    let src_rubble = rubble(src_kind);
                    let src_leaves = material(src_kind) == LEAVES;
                    let mut reach = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8, list: &mut std::collections::VecDeque<u32>, waiting: &mut Vec<std::collections::VecDeque<u32>>| {
                        // Bit-packed check rejects air, GROUND, and (for more != 0) vertically-supported
                        // cost-0 cells in one L2 bit test, avoiding hundreds of thousands of stale pushes.
                        let bw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                        let mask_bits = if AGAIN == 0 && more != 0 { non_vert_built_bits } else { built_bits };
                        if (mask_bits[bw] & (1u64 << (nx_c & 63))) == 0 {
                            return;
                        }
                        let kind = cells[j];
                        let to = c + more;
                        if to >= cost_enc[j].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                            return;
                        }
                        if AGAIN != 0 && torn[j] & (1 << how) != 0 {
                            return;
                        }
                        // Rubble lies on what is under it and that is all: it is joined to nothing beside it or over it,
                        // and nothing beside it or under it is joined to it.
                        if more != 0 && (rubble(kind) || src_rubble) {
                            return;
                        }
                        // Leaves hold on to leaves and to nothing else: a crown that brushes a wall is not hung on it, though it may rest on what is under it.
                        if more != 0 && (material(kind) == LEAVES) != src_leaves {
                            return;
                        }
                        cost_enc[j] = (to + 1) as u8;
                        join[j] = how;
                        let entry = if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 };
                        if more == 0 { list.push_back(entry) } else { waiting[to].push_back(entry) }
                    };
                    if y + 1 < active_ny { reach(i + layer, x, y + 1, z, 0, RESTS, &mut at_cost, waiting) }
                    if x > 0 { reach(i - 1, x - 1, y, z, by, LEANS + 1, &mut at_cost, waiting) }
                    if x + 1 < nx { reach(i + 1, x + 1, y, z, by, LEANS, &mut at_cost, waiting) }
                    if z > 0 { reach(i - nx, x, y, z - 1, by, LEANS + 3, &mut at_cost, waiting) }
                    if z + 1 < nz { reach(i + nx, x, y, z + 1, by, LEANS + 2, &mut at_cost, waiting) }
                    if y > 0 { reach(i - layer, x, y - 1, z, 2 * by, HANGS, &mut at_cost, waiting) }
                }
                at_cost.clear();
                if at_cost.capacity() > 131_072 {
                    at_cost = std::collections::VecDeque::new();
                }
                waiting[c] = at_cost;
            }
            // What each join carries: the cell and all that is joined on through it. Last joined first.
            for &i in order.iter().rev() {
                let i = i as usize;
                load[i] += cells_of(i);
                let how = join[i] & 127;
                if how != GROUND {
                    let h = holder_of(i, how, nx, layer);
                    load[h] += load[i];
                }
            }
            // A sideways or hanging join that carries more than it can tears; what rests on a cell must not be more than
            // that cell can bear (a house does not stand on a post one cell thick).
            let last = pass == AGAIN;
            let mut tore = false;
            if pass > 0 {
                out[..active_n].fill(false);
            }
            for &i in order.iter() {
                let i = i as usize;
                let how = join[i] & 127;
                if how == GROUND {
                    continue;
                }
                let h = holder_of(i, how, nx, layer);
                let over = if how == RESTS {
                    load[i] > bears(material(cells[h])).saturating_mul(face(h))
                } else {
                    load[i] > join_carries(material(cells[i]), material(cells[h])).saturating_mul(face(i).min(face(h)))
                };
                if over {
                    if AGAIN != 0 {
                        torn[i] |= 1 << how;
                    }
                    tore = true;
                }
                // Asked for the last time, what a torn join carried is loose with it.
                if last && (out[h] || over) {
                    out[i] = true;
                }
            }
            let done = !tore || last;
            if done {
                // Only built cells can be unreached: iterate set bits of built_bits instead of all cells.
                for y in 0..active_ny {
                    let y_off = y * layer;
                    let yw_off = y * layer_words;
                    for z in 0..nz {
                        let row = y_off + z * nx;
                        let rw_off = yw_off + z * words_x;
                        for wx in 0..words_x {
                            let mut b = built_bits[rw_off + wx];
                            while b != 0 {
                                let bit = b.trailing_zeros() as usize;
                                b &= b - 1;
                                let j = row + (wx << 6) + bit;
                                if cost_enc[j] == 0 {
                                    out[j] = true;
                                }
                            }
                        }
                    }
                }
                if need_meta {
                    for y in 0..active_ny {
                        let y_off = y * layer;
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let row = y_off + z * nx;
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let mut g = ground_bits[rw_off + wx];
                                while g != 0 {
                                    let bit = g.trailing_zeros() as usize;
                                    g &= g - 1;
                                    let i = row + (wx << 6) + bit;
                                    full_cost[i] = 0;
                                    full_join[i] = GROUND;
                                }
                            }
                        }
                    }
                    for &i in order.iter() {
                        let i = i as usize;
                        full_cost[i] = cost_enc[i].wrapping_sub(1);
                        full_join[i] = join[i];
                    }
                }
            }
            // Sparsely reset `cost_enc`, `join`, and `load` back to zero so the next call does not memset 34 MB.
            for &i in order.iter() {
                let i = i as usize;
                cost_enc[i] = 0;
                join[i] = NONE;
                load[i] = 0;
            }
            if done {
                break;
            }
        }
        (out, full_join, full_cost)
    })
}

/// The rows a set of cells makes, sorted by y, then z, then x: neighbours along x of one kind are one row.
pub(super) fn rows(r: &Region, cells: &mut [u32]) -> Vec<Run> {
    cells.sort_unstable();
    let mut runs: Vec<Run> = Vec::new();
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let (mut prev_i, mut x, mut y, mut z) = (usize::MAX, 0usize, 0usize, 0usize);
    for &i in cells.iter() {
        let iu = i as usize;
        if iu == prev_i.wrapping_add(1) && x + 1 < nx {
            x += 1;
        } else {
            y = iu / layer;
            let rem = iu - y * layer;
            z = rem / nx;
            x = rem - z * nx;
        }
        prev_i = iu;
        let (wx, wy, wz, kind) = (r.low[0] + x as i32, r.low[1] + y as i32, r.low[2] + z as i32, r.cells[iu]);
        match runs.last_mut() {
            Some(last) if last.y == wy && last.z == wz && last.x1 == wx && last.kind == kind => last.x1 += 1,
            _ => runs.push(Run { x0: wx, x1: wx + 1, y: wy, z: wz, kind }),
        }
    }
    runs
}

/// The loose cells of a region as pieces: loose cells that touch are one. A piece that reaches the box's sides or
/// top goes on beyond it, and what it is joined to there is not known, so it is left where it is (and comes back empty).
pub(super) fn pieces_of(r: &Region, is_loose: &[bool], seen_bits: &mut Vec<u64>, [sides, top]: [bool; 2]) -> Vec<Vec<u32>> {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    let mut pieces: Vec<Vec<u32>> = Vec::new();
    if active_n == 0 {
        return pieces;
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    if seen_bits.len() < total_words {
        seen_bits.resize(total_words, 0);
    }
    let mut seen_cleared = false;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let mut stack: Vec<u32> = Vec::new();
    let mut start = 0usize;
    while start < active_n {
        // Fast skip 8 false bytes at a time (99%+ of a region is not loose).
        if start + 8 <= active_n {
            let any8 = is_loose[start] | is_loose[start + 1] | is_loose[start + 2] | is_loose[start + 3]
                | is_loose[start + 4] | is_loose[start + 5] | is_loose[start + 6] | is_loose[start + 7];
            if !any8 {
                start += 8;
                continue;
            }
        }
        if !is_loose[start] {
            start += 1;
            continue;
        }
        if !seen_cleared {
            seen_bits[..total_words].fill(0);
            seen_cleared = true;
        }
        let (sx, sy, sz) = r.place(start);
        let sw = sy * layer_words + sz * words_x + (sx >> 6);
        let sbit = 1u64 << (sx & 63);
        if (seen_bits[sw] & sbit) != 0 {
            start += 1;
            continue;
        }
        let mut cells: Vec<u32> = Vec::new();
        let mut edge = false;
        seen_bits[sw] |= sbit;
        stack.push(if pack { pack_xyz(sx, sy, sz) } else { start as u32 });
        while let Some(raw) = stack.pop() {
            let (x, y, z, i) = if pack {
                let (x, y, z) = unpack_xyz(raw);
                (x, y, z, x + nx * (z + nz * y))
            } else {
                let i = raw as usize;
                let (x, y, z) = r.place(i);
                (x, y, z, i)
            };
            cells.push(i as u32);
            edge |= (sides && (x == 0 || x == nx - 1 || z == 0 || z == nz - 1)) || (top && y == ny - 1);
            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                if !is_loose[j] {
                    return;
                }
                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                let jbit = 1u64 << (nx_c & 63);
                if (seen_bits[jw] & jbit) == 0 {
                    seen_bits[jw] |= jbit;
                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                }
            };
            if x > 0 { join(i - 1, x - 1, y, z) }
            if x + 1 < nx { join(i + 1, x + 1, y, z) }
            if z > 0 { join(i - nx, x, y, z - 1) }
            if z + 1 < nz { join(i + nx, x, y, z + 1) }
            if y > 0 { join(i - layer, x, y - 1, z) }
            if y + 1 < active_ny { join(i + layer, x, y + 1, z) }
        }
        if edge {
            cells.clear();
        }
        pieces.push(cells);
        start += 1;
    }
    pieces
}

/// Whether a cell is the ground itself and not something that stands on it.
pub(crate) fn is_ground(kind: Kind) -> bool {
    matches!(material(kind), EARTH | ROCK | GRASS | SAND | ASPHALT | WATER)
}

/// Packs standing non-ground cells (`cells != 0 && !is_ground && !is_loose`) and seeds their
/// box-edge boundary bits for bit-parallel edge-component pruning in `topple` and `adrift`.
/// Returns `(any_edge_seed, any_interior_standing)`.
pub(super) fn build_standing_and_edge_bits(
    r: &Region,
    is_loose: &[bool],
    active_ny: usize,
    standing_bits: &mut [u64],
    edge_bits: &mut [u64],
) -> (bool, bool) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let rcells = &r.cells[..active_ny * layer];
    let mut any_edge_seed = false;
    let mut any_interior_standing = false;
    for y in 0..active_ny {
        let y_off = y * layer;
        let yw_off = y * layer_words;
        for z in 0..nz {
            let row = y_off + z * nx;
            let rw_off = yw_off + z * words_x;
            for wx in 0..words_x {
                let x0 = wx << 6;
                let x1 = (x0 + 64).min(nx);
                let mut s_word = 0u64;
                let mut x = x0;
                while x + 4 <= x1 {
                    let (c0, c1, c2, c3) = (rcells[row + x], rcells[row + x + 1], rcells[row + x + 2], rcells[row + x + 3]);
                    if (c0 | c1 | c2 | c3) != 0 {
                        let base = x - x0;
                        for (dx, k) in [(0usize, c0), (1, c1), (2, c2), (3, c3)] {
                            if k != 0 && !is_ground(k) && !is_loose[row + x + dx] {
                                s_word |= 1u64 << (base + dx);
                            }
                        }
                    }
                    x += 4;
                }
                while x < x1 {
                    let k = rcells[row + x];
                    if k != 0 && !is_ground(k) && !is_loose[row + x] {
                        s_word |= 1u64 << (x - x0);
                    }
                    x += 1;
                }
                let e_word = s_word & border_word_mask(nx, ny, nz, y, z, wx, words_x);
                standing_bits[rw_off + wx] = s_word;
                edge_bits[rw_off + wx] = e_word;
                if e_word != 0 {
                    any_edge_seed = true;
                }
                if (s_word & !e_word) != 0 {
                    any_interior_standing = true;
                }
            }
        }
    }
    if any_edge_seed && any_interior_standing {
        loop {
            let mut changed = false;
            for y in 0..active_ny {
                changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, true);
            }
            for y in (0..active_ny).rev() {
                changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, false);
            }
            if !changed {
                break;
            }
        }
    }
    (any_edge_seed, any_interior_standing)
}

/// After `topple` marks all component cells with `cy >= from` loose and clears their `standing_bits`,
/// re-checks ground reachability among the component's remaining cells below `from` (`cy < from`)
/// for the `Vec<bool>` `is_loose` path (`topple_and_adrift_sync`). Any cell below `from` that was
/// only supported up-and-over the hinge (e.g. a hanging hook or arch tip) is marked loose too (#332).
#[allow(clippy::too_many_arguments)]
pub(super) fn detach_unreached_below_hinge_bool(
    r: &Region,
    active_ny: usize,
    words_x: usize,
    layer_words: usize,
    from: usize,
    cells: &[u32],
    pack: bool,
    standing_bits: &mut [u64],
    is_loose: &mut [bool],
    stack: &mut Vec<u32>,
) {
    if from == 0 {
        return;
    }
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let min_idx = from * layer;
    let rcells = &r.cells;

    let mut below_count = 0usize;
    for &i in cells {
        let iu = i as usize;
        if iu < min_idx {
            is_loose[iu] = true;
            below_count += 1;
        }
    }
    if below_count == 0 {
        return;
    }

    stack.clear();
    let is_g = |is_loose: &[bool], j: usize| -> bool { is_ground(rcells[j]) && !is_loose[j] };
    for &i in cells {
        let iu = i as usize;
        if iu >= min_idx {
            continue;
        }
        let (cx, cy, cz) = r.place(iu);
        let k = rcells[iu];
        let mut anchored = cy == 0 || is_g(is_loose, iu - layer);
        if !anchored && !rubble(k) && material(k) != LEAVES {
            anchored = (cx > 0 && is_g(is_loose, iu - 1))
                || (cx + 1 < nx && is_g(is_loose, iu + 1))
                || (cz > 0 && is_g(is_loose, iu - nx))
                || (cz + 1 < nz && is_g(is_loose, iu + nx))
                || (cy + 1 < active_ny && is_g(is_loose, iu + layer));
        }
        if anchored {
            is_loose[iu] = false;
            stack.push(if pack { pack_xyz(cx, cy, cz) } else { iu as u32 });
        }
    }

    while let Some(raw) = stack.pop() {
        let (x, cy, cz, i) = if pack {
            let (x, cy, cz) = unpack_xyz(raw);
            (x, cy, cz, x + nx * (cz + nz * cy))
        } else {
            let i = raw as usize;
            let (x, cy, cz) = r.place(i);
            (x, cy, cz, i)
        };
        let src = rcells[i];
        let src_rubble = rubble(src);
        let src_leaves = material(src) == LEAVES;
        let mut try_step = |nx_c: usize, ny_c: usize, nz_c: usize, j: usize, rests: bool| {
            if !is_loose[j] {
                return;
            }
            let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
            if (standing_bits[jw] & (1u64 << (nx_c & 63))) == 0 {
                return;
            }
            if !rests {
                let dst = rcells[j];
                if src_rubble || rubble(dst) || (material(dst) == LEAVES) != src_leaves {
                    return;
                }
            }
            is_loose[j] = false;
            stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
        };
        if cy + 1 < from { try_step(x, cy + 1, cz, i + layer, true); }
        if x > 0 { try_step(x - 1, cy, cz, i - 1, false); }
        if x + 1 < nx { try_step(x + 1, cy, cz, i + 1, false); }
        if cz > 0 { try_step(x, cy, cz - 1, i - nx, false); }
        if cz + 1 < nz { try_step(x, cy, cz + 1, i + nx, false); }
        if cy > 0 { try_step(x, cy - 1, cz, i - layer, false); }
    }

    for &i in cells {
        let iu = i as usize;
        if iu < min_idx && is_loose[iu] {
            let (cx, cy, cz) = r.place(iu);
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            standing_bits[cw] &= !(1u64 << (cx & 63));
        }
    }
}

/// Bit-packed twin of [`detach_unreached_below_hinge_bool`] for `release_bits_fast` and `SupportJob`.
/// Returns work units spent so `SupportJob` can charge its slice budget.
#[allow(clippy::too_many_arguments)]
pub(super) fn detach_unreached_below_hinge_bits(
    r: &Region,
    active_ny: usize,
    words_x: usize,
    layer_words: usize,
    from: usize,
    cells: &[u32],
    cells_packed: bool,
    pack: bool,
    standing_bits: &mut [u64],
    loose_bits: &mut [u64],
    stack: &mut Vec<u32>,
) -> usize {
    if from == 0 {
        return 0;
    }
    let [nx, _, nz] = r.size;
    let layer = nx * nz;
    let rcells = &r.cells;

    let mut below_count = 0usize;
    for &raw in cells {
        let (cx, cy, cz) = if cells_packed { unpack_xyz(raw) } else { r.place(raw as usize) };
        if cy < from {
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            loose_bits[cw] |= 1u64 << (cx & 63);
            below_count += 1;
        }
    }
    if below_count == 0 {
        return 0;
    }

    stack.clear();
    let is_g = |loose_bits: &[u64], x: usize, y: usize, z: usize, j: usize| -> bool {
        is_ground(rcells[j])
            && (loose_bits[y * layer_words + z * words_x + (x >> 6)] & (1u64 << (x & 63))) == 0
    };
    for &raw in cells {
        let (cx, cy, cz, ci) = if cells_packed {
            let (cx, cy, cz) = unpack_xyz(raw);
            (cx, cy, cz, cx + nx * (cz + nz * cy))
        } else {
            let ci = raw as usize;
            let (cx, cy, cz) = r.place(ci);
            (cx, cy, cz, ci)
        };
        if cy >= from {
            continue;
        }
        let k = rcells[ci];
        let mut anchored = cy == 0 || is_g(loose_bits, cx, cy - 1, cz, ci - layer);
        if !anchored && !rubble(k) && material(k) != LEAVES {
            anchored = (cx > 0 && is_g(loose_bits, cx - 1, cy, cz, ci - 1))
                || (cx + 1 < nx && is_g(loose_bits, cx + 1, cy, cz, ci + 1))
                || (cz > 0 && is_g(loose_bits, cx, cy, cz - 1, ci - nx))
                || (cz + 1 < nz && is_g(loose_bits, cx, cy, cz + 1, ci + nx))
                || (cy + 1 < active_ny && is_g(loose_bits, cx, cy + 1, cz, ci + layer));
        }
        if anchored {
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            loose_bits[cw] &= !(1u64 << (cx & 63));
            stack.push(if pack { pack_xyz(cx, cy, cz) } else { ci as u32 });
        }
    }

    let mut visited = 0usize;
    while let Some(raw) = stack.pop() {
        visited += 1;
        let (x, cy, cz, i) = if pack {
            let (x, cy, cz) = unpack_xyz(raw);
            (x, cy, cz, x + nx * (cz + nz * cy))
        } else {
            let i = raw as usize;
            let (x, cy, cz) = r.place(i);
            (x, cy, cz, i)
        };
        let src = rcells[i];
        let src_rubble = rubble(src);
        let src_leaves = material(src) == LEAVES;
        let mut try_step = |nx_c: usize, ny_c: usize, nz_c: usize, j: usize, rests: bool| {
            let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
            let jbit = 1u64 << (nx_c & 63);
            if (standing_bits[jw] & jbit) == 0 || (loose_bits[jw] & jbit) == 0 {
                return;
            }
            if !rests {
                let dst = rcells[j];
                if src_rubble || rubble(dst) || (material(dst) == LEAVES) != src_leaves {
                    return;
                }
            }
            loose_bits[jw] &= !jbit;
            stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
        };
        if cy + 1 < from { try_step(x, cy + 1, cz, i + layer, true); }
        if x > 0 { try_step(x - 1, cy, cz, i - 1, false); }
        if x + 1 < nx { try_step(x + 1, cy, cz, i + 1, false); }
        if cz > 0 { try_step(x, cy, cz - 1, i - nx, false); }
        if cz + 1 < nz { try_step(x, cy, cz + 1, i + nx, false); }
        if cy > 0 { try_step(x, cy - 1, cz, i - layer, false); }
    }

    for &raw in cells {
        let (cx, cy, cz) = if cells_packed { unpack_xyz(raw) } else { r.place(raw as usize) };
        if cy < from {
            let cw = cy * layer_words + cz * words_x + (cx >> 6);
            let cbit = 1u64 << (cx & 63);
            if (loose_bits[cw] & cbit) != 0 {
                standing_bits[cw] &= !cbit;
            }
        }
    }
    below_count + visited
}

/// Runs `topple` and optionally `adrift` sharing a single bit-parallel box-edge pruning pass.
pub(super) fn topple_and_adrift_sync(r: &Region, shove: Option<([i32; 3], i32)>, is_loose: &mut [bool]) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 {
        return;
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let rcells = &r.cells[..active_n];

    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.standing_bits.len() < total_words { s.standing_bits.resize(total_words, 0); }
        if s.edge_bits.len() < total_words { s.edge_bits.resize(total_words, 0); }
        if s.seen_bits.len() < total_words { s.seen_bits.resize(total_words, 0); }
        let standing_bits = &mut s.standing_bits[..total_words];
        let edge_bits = &mut s.edge_bits[..total_words];
        let seen_bits = &mut s.seen_bits[..total_words];

        let (_, any_interior) = build_standing_and_edge_bits(r, is_loose, active_ny, standing_bits, edge_bits);
        if !any_interior {
            return;
        }

        let stack = &mut s.stack;
        let cells = &mut s.cells;
        let levels = &mut s.levels;
        let feet = &mut s.feet;

        // Pass 1: topple on non-edge freestanding components.
        seen_bits.fill(0);
        stack.clear();
        let mut any_freestanding = false;
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w = rw_off + wx;
                    loop {
                        let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                        if cand == 0 {
                            break;
                        }
                        any_freestanding = true;
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let start = y * layer + z * nx + sx;
                        cells.clear();
                        levels.clear();
                        levels.resize(active_ny, (0.0, 0.0, 0.0, [usize::MAX; 2], [0; 2], 0.0));
                        feet.clear();
                        feet.resize(active_ny, ([usize::MAX; 2], [0; 2]));
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = r.place(i);
                                (x, cy, cz, i)
                            };
                            cells.push(i as u32);
                            let stuff = material(rcells[i]);
                            let m = weighs(stuff) as f64;
                            let l = &mut levels[cy];
                            l.0 += m;
                            l.1 += m * (x as f64 + 0.5);
                            l.2 += m * (cz as f64 + 0.5);
                            l.3 = [l.3[0].min(x), l.3[1].min(cz)];
                            l.4 = [l.4[0].max(x), l.4[1].max(cz)];
                            l.5 = l.5.max(leans(stuff) as f64);
                            if cy > 0 && is_ground(rcells[i - layer]) {
                                let f = &mut feet[cy];
                                *f = ([f.0[0].min(x), f.0[1].min(cz)], [f.1[0].max(x), f.1[1].max(cz)]);
                            }
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                        }
                        // From the top down, the weight at and above each level; the lowest level it is not over is where the thing goes.
                        let (mut mass, mut mx, mut mz) = (0.0f64, 0.0f64, 0.0f64);
                        let mut hinge: Option<usize> = None;
                        // Where it stands on the ground above the level asked about.
                        let (mut low, mut high) = ([usize::MAX; 2], [0usize; 2]);
                        for ly in (0..active_ny).rev() {
                            let l = &levels[ly];
                            if l.0 == 0.0 {
                                continue;
                            }
                            mass += l.0;
                            mx += l.1;
                            mz += l.2;
                            let (cx, cz_m) = (mx / mass, mz / mass);
                            let (lo, hi) = ([l.3[0].min(low[0]), l.3[1].min(low[1])], [l.4[0].max(high[0]), l.4[1].max(high[1])]);
                            if cx < lo[0] as f64 - l.5 || cx > hi[0] as f64 + 1.0 + l.5 || cz_m < lo[1] as f64 - l.5 || cz_m > hi[1] as f64 + 1.0 + l.5 {
                                hinge = Some(ly);
                            }
                            (low, high) = ([low[0].min(feet[ly].0[0]), low[1].min(feet[ly].0[1])], [high[0].max(feet[ly].1[0]), high[1].max(feet[ly].1[1])]);
                        }
                        if let Some(from) = hinge {
                            let min_idx = from * layer;
                            for &i in cells.iter() {
                                let iu = i as usize;
                                if iu >= min_idx {
                                    is_loose[iu] = true;
                                    let (cx, cy, cz) = r.place(iu);
                                    let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                    standing_bits[cw] &= !(1u64 << (cx & 63));
                                }
                            }
                            detach_unreached_below_hinge_bool(
                                r,
                                active_ny,
                                words_x,
                                layer_words,
                                from,
                                cells,
                                pack,
                                standing_bits,
                                is_loose,
                                stack,
                            );
                        }
                    }
                }
            }
        }

        // Pass 2: adrift on remaining non-edge freestanding components (reusing edge_bits).
        let Some((at, radius)) = shove else { return };
        if !any_freestanding {
            return;
        }
        let centre = [at[0] - r.low[0], at[1] - r.low[1], at[2] - r.low[2]];
        let reach = (2 * radius as i64).pow(2);
        seen_bits.fill(0);
        stack.clear();
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w = rw_off + wx;
                    loop {
                        let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                        if cand == 0 {
                            break;
                        }
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let start = y * layer + z * nx + sx;
                        cells.clear();
                        let (mut hard, mut near) = (0usize, i64::MAX);
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = r.place(i);
                                (x, cy, cz, i)
                            };
                            cells.push(i as u32);
                            hard += matches!(material(rcells[i]), STEEL | GLASS | LAMP) as usize;
                            near = near.min((x as i64 - centre[0] as i64).pow(2) + (cy as i64 - centre[1] as i64).pow(2) + (cz as i64 - centre[2] as i64).pow(2));
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                        }
                        if near <= reach && cells.len() <= 20_000 && hard * 10 >= cells.len() * 7 {
                            for &i in cells.iter() {
                                is_loose[i as usize] = true;
                            }
                        }
                    }
                }
            }
        }
    });
}

/// Things that no longer stand over what they stand on. The reach rule cannot say this: a tank on two of its four
/// legs is still reached from the ground. So each thing that stands free in the box (cells that touch, not the
/// ground's, not reaching the box's sides or top) is asked, level by level from its foot up, where the weight of all
/// that is at and above that level lies. If the middle of that weight is further outside the stretch the thing
/// covers at that level than its material can lean (`leans`), everything from there up is loose, and goes over as
/// one body. Steel leans far, so a lamp holds its arm out; brick hardly at all. Where the thing stands on the ground
/// higher up as well (a car across a slope, its uphill wheels shorter), that footing is part of the stretch below.
pub fn topple(r: &Region, is_loose: &mut [bool]) {
    topple_and_adrift_sync(r, None, is_loose);
}


/// Takes out of a region everything in it that is not held, and says what: the pieces, for the solver to move
/// (bodies.rs), and the rows of crumbs too small to be one, which are dust.
pub fn release(r: &mut Region, shove: Option<([i32; 3], i32)>) -> (Vec<Loose>, Vec<Run>) {
    if AGAIN == 0 && r.size[0] <= 1024 && r.size[1] <= 4096 && r.size[2] <= 1024 {
        return release_bits_fast(r, shove);
    }
    let mut is_loose = loose(r);
    topple_and_adrift_sync(r, shove, &mut is_loose);
    taken(r, &is_loose)
}

/// Bit-packed fast path for [`release`]: avoids the 5.7 MB `Vec<bool>` allocation, reuses `non_ground_bits`
/// already packed during `loose_bits_pruned` (skipping a second 5.7M-cell `Kind` scan in `topple`/`adrift`),
/// and scans loose components 64 cells per `u64` word.
fn release_bits_fast(r: &mut Region, shove: Option<([i32; 3], i32)>) -> (Vec<Loose>, Vec<Run>) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;

    let mut full = false;
    let pieces: Vec<Vec<u32>> = SUPPORT_SCRATCH.with_borrow_mut(|s| {
        let (active_ny, mut any_loose) = loose_bits_pruned(r, s, #[cfg(not(target_arch = "wasm32"))] None);
        full = active_ny == FULL;
        if active_ny == 0 || full {
            return Vec::new();
        }
        let total_words = layer_words * active_ny;
        let active_n = active_ny * layer;
        let rcells = &r.cells[..active_n];

        if s.standing_bits.len() < total_words { s.standing_bits.resize(total_words, 0); }
        if s.edge_bits.len() < total_words { s.edge_bits.resize(total_words, 0); }
        if s.seen_bits.len() < total_words { s.seen_bits.resize(total_words, 0); }

        // Build standing_bits = non_ground_bits & !loose_bits and border edge_bits purely in u64 word ops.
        let mut any_edge_seed = false;
        let mut any_interior = false;
        {
            let non_ground_bits = &s.non_ground_bits[..total_words];
            let loose_bits = &s.loose_bits[..total_words];
            let standing_bits = &mut s.standing_bits[..total_words];
            let edge_bits = &mut s.edge_bits[..total_words];
            for y in 0..active_ny {
                let yw_off = y * layer_words;
                for z in 0..nz {
                    let rw_off = yw_off + z * words_x;
                    for wx in 0..words_x {
                        let w = rw_off + wx;
                        let sw = non_ground_bits[w] & !loose_bits[w];
                        let ew = sw & border_word_mask(nx, ny, nz, y, z, wx, words_x);
                        standing_bits[w] = sw;
                        edge_bits[w] = ew;
                        if ew != 0 { any_edge_seed = true; }
                        if (sw & !ew) != 0 { any_interior = true; }
                    }
                }
            }
            if any_edge_seed && any_interior {
                loop {
                    let mut changed = false;
                    for y in 0..active_ny {
                        changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, true);
                    }
                    for y in (0..active_ny).rev() {
                        changed |= bit_reach_layer_raw(standing_bits, edge_bits, active_ny, nz, words_x, y, false);
                    }
                    if !changed {
                        break;
                    }
                }
            }
        }

        if any_interior {
            let standing_bits = &mut s.standing_bits[..total_words];
            let edge_bits = &s.edge_bits[..total_words];
            let loose_bits = &mut s.loose_bits[..total_words];
            let seen_bits = &mut s.seen_bits[..total_words];
            let stack = &mut s.stack;
            let cells = &mut s.cells;
            let levels = &mut s.levels;
            let feet = &mut s.feet;

            // Pass 1: topple on non-edge freestanding components.
            seen_bits.fill(0);
            stack.clear();
            let mut any_freestanding = false;
            for y in 0..active_ny {
                let yw_off = y * layer_words;
                for z in 0..nz {
                    let rw_off = yw_off + z * words_x;
                    for wx in 0..words_x {
                        let w = rw_off + wx;
                        loop {
                            let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                            if cand == 0 {
                                break;
                            }
                            any_freestanding = true;
                            let bit = cand.trailing_zeros() as usize;
                            seen_bits[w] |= 1u64 << bit;
                            let sx = (wx << 6) + bit;
                            cells.clear();
                            levels.clear();
                            levels.resize(active_ny, (0.0, 0.0, 0.0, [usize::MAX; 2], [0; 2], 0.0));
                            feet.clear();
                            feet.resize(active_ny, ([usize::MAX; 2], [0; 2]));
                            stack.push(pack_xyz(sx, y, z));
                            while let Some(raw) = stack.pop() {
                                let (x, cy, cz) = unpack_xyz(raw);
                                let i = x + nx * (cz + nz * cy);
                                cells.push(raw);
                                let stuff = material(rcells[i]);
                                let m = weighs(stuff) as f64;
                                let l = &mut levels[cy];
                                l.0 += m;
                                l.1 += m * (x as f64 + 0.5);
                                l.2 += m * (cz as f64 + 0.5);
                                l.3 = [l.3[0].min(x), l.3[1].min(cz)];
                                l.4 = [l.4[0].max(x), l.4[1].max(cz)];
                                l.5 = l.5.max(leans(stuff) as f64);
                                if cy > 0 && is_ground(rcells[i - layer]) {
                                    let f = &mut feet[cy];
                                    *f = ([f.0[0].min(x), f.0[1].min(cz)], [f.1[0].max(x), f.1[1].max(cz)]);
                                }
                                let mut join = |nx_c: usize, ny_c: usize, nz_c: usize| {
                                    let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                    let jbit = 1u64 << (nx_c & 63);
                                    if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                        seen_bits[jw] |= jbit;
                                        stack.push(pack_xyz(nx_c, ny_c, nz_c));
                                    }
                                };
                                if x > 0 { join(x - 1, cy, cz) }
                                if x + 1 < nx { join(x + 1, cy, cz) }
                                if cz > 0 { join(x, cy, cz - 1) }
                                if cz + 1 < nz { join(x, cy, cz + 1) }
                                if cy > 0 { join(x, cy - 1, cz) }
                                if cy + 1 < active_ny { join(x, cy + 1, cz) }
                            }
                            let (mut mass, mut mx, mut mz) = (0.0f64, 0.0f64, 0.0f64);
                            let mut hinge: Option<usize> = None;
                            let (mut low, mut high) = ([usize::MAX; 2], [0usize; 2]);
                            for ly in (0..active_ny).rev() {
                                let l = &levels[ly];
                                if l.0 == 0.0 {
                                    continue;
                                }
                                mass += l.0;
                                mx += l.1;
                                mz += l.2;
                                let (cx, cz_m) = (mx / mass, mz / mass);
                                let (lo, hi) = ([l.3[0].min(low[0]), l.3[1].min(low[1])], [l.4[0].max(high[0]), l.4[1].max(high[1])]);
                                if cx < lo[0] as f64 - l.5 || cx > hi[0] as f64 + 1.0 + l.5 || cz_m < lo[1] as f64 - l.5 || cz_m > hi[1] as f64 + 1.0 + l.5 {
                                    hinge = Some(ly);
                                }
                                (low, high) = ([low[0].min(feet[ly].0[0]), low[1].min(feet[ly].0[1])], [high[0].max(feet[ly].1[0]), high[1].max(feet[ly].1[1])]);
                            }
                            if let Some(from) = hinge {
                                for &raw in cells.iter() {
                                    let (cx, cy, cz) = unpack_xyz(raw);
                                    if cy >= from {
                                        let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                        let cbit = 1u64 << (cx & 63);
                                        loose_bits[cw] |= cbit;
                                        standing_bits[cw] &= !cbit;
                                        any_loose = true;
                                    }
                                }
                                detach_unreached_below_hinge_bits(
                                    r,
                                    active_ny,
                                    words_x,
                                    layer_words,
                                    from,
                                    cells,
                                    true,
                                    true,
                                    standing_bits,
                                    loose_bits,
                                    stack,
                                );
                            }
                        }
                    }
                }
            }

            // Pass 2: adrift on remaining non-edge freestanding components.
            if let Some((at, radius)) = shove {
                if any_freestanding {
                    let centre = [at[0] - r.low[0], at[1] - r.low[1], at[2] - r.low[2]];
                    let reach = (2 * radius as i64).pow(2);
                    seen_bits.fill(0);
                    stack.clear();
                    for y in 0..active_ny {
                        let yw_off = y * layer_words;
                        for z in 0..nz {
                            let rw_off = yw_off + z * words_x;
                            for wx in 0..words_x {
                                let w = rw_off + wx;
                                loop {
                                    let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                                    if cand == 0 {
                                        break;
                                    }
                                    let bit = cand.trailing_zeros() as usize;
                                    seen_bits[w] |= 1u64 << bit;
                                    let sx = (wx << 6) + bit;
                                    cells.clear();
                                    let (mut hard, mut near) = (0usize, i64::MAX);
                                    stack.push(pack_xyz(sx, y, z));
                                    while let Some(raw) = stack.pop() {
                                        let (x, cy, cz) = unpack_xyz(raw);
                                        let i = x + nx * (cz + nz * cy);
                                        cells.push(raw);
                                        hard += matches!(material(rcells[i]), STEEL | GLASS | LAMP) as usize;
                                        near = near.min((x as i64 - centre[0] as i64).pow(2) + (cy as i64 - centre[1] as i64).pow(2) + (cz as i64 - centre[2] as i64).pow(2));
                                        let mut join = |nx_c: usize, ny_c: usize, nz_c: usize| {
                                            let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                            let jbit = 1u64 << (nx_c & 63);
                                            if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                                seen_bits[jw] |= jbit;
                                                stack.push(pack_xyz(nx_c, ny_c, nz_c));
                                            }
                                        };
                                        if x > 0 { join(x - 1, cy, cz) }
                                        if x + 1 < nx { join(x + 1, cy, cz) }
                                        if cz > 0 { join(x, cy, cz - 1) }
                                        if cz + 1 < nz { join(x, cy, cz + 1) }
                                        if cy > 0 { join(x, cy - 1, cz) }
                                        if cy + 1 < active_ny { join(x, cy + 1, cz) }
                                    }
                                    if near <= reach && cells.len() <= 20_000 && hard * 10 >= cells.len() * 7 {
                                        any_loose = true;
                                        for &raw in cells.iter() {
                                            let (cx, cy, cz) = unpack_xyz(raw);
                                            let cw = cy * layer_words + cz * words_x + (cx >> 6);
                                            loose_bits[cw] |= 1u64 << (cx & 63);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if !any_loose {
            return Vec::new();
        }

        // Extract connected loose components scanning 64 cells per u64 word.
        let loose_bits = &s.loose_bits[..total_words];
        let seen_bits = &mut s.seen_bits[..total_words];
        seen_bits.fill(0);
        let stack = &mut s.stack;
        stack.clear();
        let mut out_pieces: Vec<Vec<u32>> = Vec::new();
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w_idx = rw_off + wx;
                    loop {
                        let cand = loose_bits[w_idx] & !seen_bits[w_idx];
                        if cand == 0 {
                            break;
                        }
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w_idx] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let mut comp: Vec<u32> = Vec::new();
                        let mut edge = false;
                        stack.push(pack_xyz(sx, y, z));
                        while let Some(raw) = stack.pop() {
                            let (cx, cy, cz) = unpack_xyz(raw);
                            let ci = cx + nx * (cz + nz * cy);
                            comp.push(ci as u32);
                            edge |= cx == 0 || cx == nx - 1 || cz == 0 || cz == nz - 1 || cy == ny - 1;
                            let mut join = |nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (loose_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(pack_xyz(nx_c, ny_c, nz_c));
                                }
                            };
                            if cx > 0 { join(cx - 1, cy, cz) }
                            if cx + 1 < nx { join(cx + 1, cy, cz) }
                            if cz > 0 { join(cx, cy, cz - 1) }
                            if cz + 1 < nz { join(cx, cy, cz + 1) }
                            if cy > 0 { join(cx, cy - 1, cz) }
                            if cy + 1 < active_ny { join(cx, cy + 1, cz) }
                        }
                        if !edge {
                            out_pieces.push(comp);
                        }
                    }
                }
            }
        }
        out_pieces
    });
    if full {
        let mut is_loose = loose_inner(r, None, false).0;
        topple_and_adrift_sync(r, shove, &mut is_loose);
        return taken(r, &is_loose);
    }

    let (mut out, mut dust) = (Vec::new(), Vec::new());
    for mut cells in pieces {
        if cells.is_empty() {
            continue;
        }
        let runs = rows(r, &mut cells);
        for &i in &cells {
            r.cells[i as usize] = 0;
        }
        if cells.len() < 4 {
            dust.extend(runs);
            continue;
        }
        let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
        for run in &runs {
            low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
            high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
        }
        out.push(Loose { runs, cells: cells.len(), low, high });
    }
    (out, dust)
}


/// Takes the loose cells out of a region as pieces and dust (see `release`).
pub(super) fn taken(r: &mut Region, is_loose: &[bool]) -> (Vec<Loose>, Vec<Run>) {
    taken_from(r, is_loose, [true; 2])
}

pub(super) fn taken_from(r: &mut Region, is_loose: &[bool], edged: [bool; 2]) -> (Vec<Loose>, Vec<Run>) {
    let pieces = SUPPORT_SCRATCH.with_borrow_mut(|s| pieces_of(r, is_loose, &mut s.seen_bits, edged));
    let (mut out, mut dust) = (Vec::new(), Vec::new());
    for mut cells in pieces {
        if cells.is_empty() {
            continue;
        }
        let runs = rows(r, &mut cells);
        for &i in &cells {
            r.cells[i as usize] = 0;
        }
        if cells.len() < 4 {
            dust.extend(runs);
            continue;
        }
        let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
        for run in &runs {
            low = [low[0].min(run.x0), low[1].min(run.y), low[2].min(run.z)];
            high = [high[0].max(run.x1), high[1].max(run.y + 1), high[2].max(run.z + 1)];
        }
        out.push(Loose { runs, cells: cells.len(), low, high });
    }
    (out, dust)
}

/// Things a blast shoves: what only stands on the ground, joined to nothing, is not held against a push. A car or a
/// container within two of the blast's radii comes loose whole, for the solver to throw. Only things mostly of steel
/// and glass, and not big ones: a tree is rooted and a chimney is built into the ground, though the rule of reach
/// knows no difference between standing on the ground and being part of it. `at` is the blast's middle in the world.
pub fn adrift(r: &Region, at: [i32; 3], radius: i32, is_loose: &mut [bool]) {
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 {
        return;
    }
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * active_ny;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let centre = [at[0] - r.low[0], at[1] - r.low[1], at[2] - r.low[2]];
    let reach = (2 * radius as i64).pow(2);
    let rcells = &r.cells[..active_n];
    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.standing_bits.len() < total_words { s.standing_bits.resize(total_words, 0); }
        if s.edge_bits.len() < total_words { s.edge_bits.resize(total_words, 0); }
        if s.seen_bits.len() < total_words { s.seen_bits.resize(total_words, 0); }
        let standing_bits = &mut s.standing_bits[..total_words];
        let edge_bits = &mut s.edge_bits[..total_words];
        let seen_bits = &mut s.seen_bits[..total_words];

        let (_, any_interior) = build_standing_and_edge_bits(r, is_loose, active_ny, standing_bits, edge_bits);
        if !any_interior {
            return;
        }
        seen_bits.fill(0);
        let stack = &mut s.stack;
        let cells = &mut s.cells;
        stack.clear();
        for y in 0..active_ny {
            let yw_off = y * layer_words;
            for z in 0..nz {
                let rw_off = yw_off + z * words_x;
                for wx in 0..words_x {
                    let w = rw_off + wx;
                    loop {
                        let cand = standing_bits[w] & !edge_bits[w] & !seen_bits[w];
                        if cand == 0 {
                            break;
                        }
                        let bit = cand.trailing_zeros() as usize;
                        seen_bits[w] |= 1u64 << bit;
                        let sx = (wx << 6) + bit;
                        let start = y * layer + z * nx + sx;
                        cells.clear();
                        let (mut hard, mut near) = (0usize, i64::MAX);
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (x, cy, cz, i) = if pack {
                                let (x, cy, cz) = unpack_xyz(raw);
                                (x, cy, cz, x + nx * (cz + nz * cy))
                            } else {
                                let i = raw as usize;
                                let (x, cy, cz) = r.place(i);
                                (x, cy, cz, i)
                            };
                            cells.push(i as u32);
                            hard += matches!(material(rcells[i]), STEEL | GLASS | LAMP) as usize;
                            near = near.min((x as i64 - centre[0] as i64).pow(2) + (cy as i64 - centre[1] as i64).pow(2) + (cz as i64 - centre[2] as i64).pow(2));
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (standing_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if x > 0 { join(i - 1, x - 1, cy, cz) }
                            if x + 1 < nx { join(i + 1, x + 1, cy, cz) }
                            if cz > 0 { join(i - nx, x, cy, cz - 1) }
                            if cz + 1 < nz { join(i + nx, x, cy, cz + 1) }
                            if cy > 0 { join(i - layer, x, cy - 1, cz) }
                            if cy + 1 < active_ny { join(i + layer, x, cy + 1, cz) }
                        }
                        if near <= reach && cells.len() <= 20_000 && hard * 10 >= cells.len() * 7 {
                            for &i in cells.iter() {
                                is_loose[i as usize] = true;
                            }
                        }
                    }
                }
            }
        }
    });
}


/// One loaded join in the native baker's fine grid. Indices are relative to the region.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, Copy)]
pub struct Bearing {
    pub cell: usize,
    pub holder: usize,
    pub load: u32,
}

#[cfg(not(target_arch = "wasm32"))]
fn record(report: &mut Option<&mut Vec<Bearing>>, cell: usize, holder: usize, load: u32) {
    // Skip small branches. Even the lightest joint carries 60 cells.
    if let Some(out) = report && load >= 50 {
        out.push(Bearing { cell, holder, load });
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Bearing {
    pub fn limit(self, r: &Region) -> u32 {
        let held_by = material(r.cells[self.holder]);
        if self.cell == self.holder + r.size[0] * r.size[2] {
            bears(held_by)
        } else {
            join_carries(held_by, material(r.cells[self.cell]))
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn overloads(r: &Region) -> Option<Vec<Bearing>> {
    let mut joins = bearings(r)?;
    joins.retain(|b| b.load > b.limit(r));
    Some(joins)
}

/// Load diagnostics for the pruned solver only. A missing path has no join
/// to report. Returns branches bearing 50 cells or more. Always check the finished region with `loose`.
#[cfg(not(target_arch = "wasm32"))]
pub fn bearings(r: &Region) -> Option<Vec<Bearing>> {
    if AGAIN != 0 || r.size[0] > 1024 || r.size[1] > 4096 || r.size[2] > 1024 {
        return None;
    }
    let mut out = Vec::new();
    let (height, _) = SUPPORT_SCRATCH.with_borrow_mut(|s| loose_bits_pruned(r, s, Some(&mut out)));
    (height != FULL).then_some(out)
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn reports_only_the_overloaded_join_and_leaves_support_unchanged() {
    let mut r = Region::new([0; 3], [5, 210, 4]);
    for y in 0..205 {
        let i = r.at(2, y, 1);
        r.cells[i] = GLASS.into();
    }
    let post = r.at(1, 0, 1);
    r.cells[post] = EARTH.into();
    let first = r.at(2, 0, 1);
    r.cells[first] = 0;
    let anchor = r.at(1, 1, 1);
    r.cells[anchor] = GLASS.into();
    let next = r.at(2, 1, 1);
    let before = loose(&r);
    assert!(before[next]);
    let breaks = overloads(&r).unwrap();
    assert_eq!(breaks.len(), 1);
    let b = breaks[0];
    assert_eq!((b.cell, b.holder, b.load), (next, anchor, 204));
    assert_eq!(before, loose(&r));
    r.cells[anchor] = STEEL.into();
    assert!(overloads(&r).unwrap().is_empty());
    assert!(bearings(&r).unwrap().iter().any(|b| b.holder == anchor && b.load == 204));
    assert!(!loose(&r).contains(&true));
}
