//! Coarse far-field and tall-skyscraper structural support and staged release (#1499).

use super::*;

/// How big the blocks are that a wide box is asked about in, in cells.
pub const BLOCK: usize = 4;

/// Coarse 64 m skyscraper structural check (`by = 8` blocks, e.g. `80x32x80`) with real vertical overburden weight
/// (`overburden[x + nx * z]` = solid building cells standing above the box's top layer in column `(x, z)`).
/// Allows wide 50-60 m skyscrapers like the Transamerica Pyramid to fit completely inside the box without false
/// side-wall grounding, and crushes overloaded remaining base piers when ~65-75%+ of the foundation is blasted away
/// while leaving untouched neighbors 100% standing (`scars` filter).
pub fn tall_far_loose(blocks: &Blocks, overburden: &[u32], scars: &[([i32; 3], i32)]) -> Vec<bool> {
    let r = &blocks.region;
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let n = r.cells.len();
    let by = blocks.by;
    let by_i = by as i32;
    let active_ny = active_layers(r);
    let active_n = active_ny * layer;
    if active_n == 0 || n == 0 {
        return vec![false; n];
    }

    // Coarse Dijkstra with overburden load injection at the top layer (`y == ny - 1`).
    // Uses packed `(x, y, z)` coordinates (no integer div/mod in the wasm32 hot loop) and compact Vec buckets.
    let cells = &r.cells[..active_n];
    let mut cost_enc = vec![0u8; active_n];
    let mut join = vec![NONE; active_n];
    let mut load = vec![0u32; active_n];
    let mut order: Vec<u32> = Vec::with_capacity(active_n / 4);
    // Every material must reach as far as it spans (steel 150): at 64 the coarse steps of 8 stopped at 56, so a
    // concrete or steel floor more than 5.6 m from what carries it fell at the first blast anywhere near (#332).
    const MAX_TALL_COST: usize = spans(STEEL) as usize + 1;
    let mut waiting: Vec<Vec<u32>> = vec![Vec::new(); MAX_TALL_COST];

    // Seed ground & outer side borders (y == 0, x == 0/nx-1, z == 0/nz-1, plus vertical ground columns).
    let mut ground = vec![false; active_n];
    for y in 0..active_ny {
        let y_off = y * layer;
        for z in 0..nz {
            let row = y_off + z * nx;
            let yz_edge = y == 0 || z == 0 || z + 1 == nz;
            for x in 0..nx {
                let i = row + x;
                let k = cells[i];
                if k == 0 {
                    continue;
                }
                if yz_edge || x == 0 || x + 1 == nx || (is_ground(k) && y > 0 && ground[i - layer]) {
                    ground[i] = true;
                    cost_enc[i] = 1;
                    join[i] = GROUND;
                    waiting[0].push(pack_xyz(x, y, z));
                }
            }
        }
    }

    for c in 0..MAX_TALL_COST {
        if waiting[c].is_empty() {
            continue;
        }
        let mut at_cost = std::mem::take(&mut waiting[c]);
        let c_enc = (c + 1) as u8;
        let mut head = 0usize;
        while head < at_cost.len() {
            let raw = at_cost[head];
            head += 1;
            let (x, y, z) = unpack_xyz(raw);
            let i = x + nx * (z + nz * y);
            if cost_enc[i] != c_enc || join[i] & 128 != 0 {
                continue;
            }
            join[i] |= 128;
            order.push(i as u32);
            let src_kind = cells[i];
            let src_rubble = rubble(src_kind);
            let src_leaves = material(src_kind) == LEAVES;
            let mut reach = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize, more: usize, how: u8, list: &mut Vec<u32>, waiting: &mut Vec<Vec<u32>>| {
                let kind = cells[j];
                if kind == 0 || ground[j] {
                    return;
                }
                let to = c + more;
                if to >= MAX_TALL_COST || to >= cost_enc[j].wrapping_sub(1) as usize || to > spans(material(kind)) as usize {
                    return;
                }
                if more != 0 && (rubble(kind) || src_rubble) {
                    return;
                }
                if more != 0 && (material(kind) == LEAVES) != src_leaves {
                    return;
                }
                cost_enc[j] = (to + 1) as u8;
                join[j] = how;
                let entry = pack_xyz(nx_c, ny_c, nz_c);
                if more == 0 { list.push(entry) } else { waiting[to].push(entry) }
            };
            if y + 1 < active_ny { reach(i + layer, x, y + 1, z, 0, RESTS, &mut at_cost, &mut waiting) }
            if x > 0 { reach(i - 1, x - 1, y, z, by, LEANS + 1, &mut at_cost, &mut waiting) }
            if x + 1 < nx { reach(i + 1, x + 1, y, z, by, LEANS, &mut at_cost, &mut waiting) }
            if z > 0 { reach(i - nx, x, y, z - 1, by, LEANS + 3, &mut at_cost, &mut waiting) }
            if z + 1 < nz { reach(i + nx, x, y, z + 1, by, LEANS + 2, &mut at_cost, &mut waiting) }
            if y > 0 { reach(i - layer, x, y - 1, z, 2 * by, HANGS, &mut at_cost, &mut waiting) }
        }
    }

    // Weight of one 8x8x8 block (stored as count_u8 * 8 so 0..=64 maps to 0..=512 cells) + overburden above top layer.
    // Ground blocks carry `count == 0` because `Blocks` counts only built cells; they bear on their full `by * by` face (#332).
    let block_cells = |i: usize| -> u32 { ((blocks.count[i] as u32) * (by as u32)).max(1) };
    let block_face = |i: usize| -> u32 {
        if is_ground(cells[i]) { (by * by) as u32 } else { (blocks.count[i] as u32).max(1) }
    };
    let top_layer_start = if ny > 0 { (ny - 1) * layer } else { 0 };
    for &i in order.iter().rev() {
        let i = i as usize;
        let mut w = block_cells(i);
        // The weight standing above the box comes down on the column's highest block in the top two layers, as
        // `tall_far_step` measured it: a top layer left empty by a taper or a setback must not drop it (#332).
        let top_col = if i >= top_layer_start && i < ny * layer {
            Some(i - top_layer_start)
        } else if ny >= 2 && i >= top_layer_start - layer && i < top_layer_start && r.cells[i + layer] == 0 {
            Some(i + layer - top_layer_start)
        } else {
            None
        };
        if let Some(col) = top_col.filter(|&col| col < overburden.len()) {
            w = w.saturating_add(overburden[col]);
        }
        load[i] = load[i].saturating_add(w);
        let how = join[i] & 127;
        if how != GROUND {
            let h = holder_of(i, how, nx, layer);
            load[h] = load[h].saturating_add(load[i]);
        }
    }

    let mut unheld = vec![false; n];
    for &i in order.iter() {
        let i = i as usize;
        let how = join[i] & 127;
        if how == GROUND {
            continue;
        }
        let h = holder_of(i, how, nx, layer);
        let mat_h = material(cells[h]);
        let over = if how == RESTS {
            let cap = if rubble(cells[h]) && !rubble(cells[i]) {
                32u32.saturating_mul(block_face(h))
            } else if mat_h == STEEL || (ground[h] && is_ground(cells[h])) {
                bears(mat_h).saturating_mul(block_face(h))
            } else {
                // Tall masonry/concrete skyscraper columns carry ~2.4x their own 250 m static overburden,
                // so punching moderate facade holes holds while destroying ~65-75%+ of the base buckles the tower.
                let b_cap = (bears(mat_h) / 6).min(5_500);
                b_cap.saturating_mul(block_face(h))
            };
            load[i] > cap
        } else {
            load[i] > join_carries(material(cells[i]), mat_h).saturating_mul(block_face(i).min(block_face(h)))
        };
        if unheld[h] || over {
            unheld[i] = true;
        }
    }
    for i in 0..active_n {
        if cells[i] != 0 && !ground[i] && cost_enc[i] == 0 {
            unheld[i] = true;
        }
    }

    // Tall-tower horizontal cross-section shear check:
    // When blasts carve away >= 65% of a tall skyscraper's load-bearing cross-section at a floor (leaving only
    // scattered concrete splinters/legs holding < 35% of the tower's area directly above), the overloaded
    // remaining legs buckle cleanly under the tall shaft above rather than keeping a 260 m tower standing on toothpicks.
    if active_ny >= 10 {
        let mut tested_cols = vec![false; layer];
        let mut col_in_tower = vec![false; layer];
        let mut q2d: Vec<usize> = Vec::new();
        let mut tower_cols: Vec<usize> = Vec::new();
        for &(at, radius) in scars {
            if at[0] < r.low[0] || at[0] >= r.low[0] + (nx as i32) * by_i
                || at[1] < r.low[1] || at[1] >= r.low[1] + (active_ny as i32) * by_i
                || at[2] < r.low[2] || at[2] >= r.low[2] + (nz as i32) * by_i
            {
                continue;
            }
            let sx = ((at[0] - r.low[0]) / by_i) as usize;
            let sy = ((at[1] - r.low[1]) / by_i) as usize;
            let sz = ((at[2] - r.low[2]) / by_i) as usize;
            let ref_by = (sy + 6).min(active_ny - 1);
            if ref_by <= sy + 2 {
                continue;
            }
            // Find an intact non-ground shaft block above the scar at `ref_by` (searching outward up to radius + 4 blocks).
            let max_d = ((radius / by_i) as usize + 4).min(12);
            let mut seed_col: Option<usize> = None;
            'find_seed: for d in 0..=max_d {
                let x0 = sx.saturating_sub(d).max(1);
                let x1 = (sx + d).min(nx.saturating_sub(2));
                let z0 = sz.saturating_sub(d).max(1);
                let z1 = (sz + d).min(nz.saturating_sub(2));
                for cz in z0..=z1 {
                    for cx in x0..=x1 {
                        if d > 0 && cx != x0 && cx != x1 && cz != z0 && cz != z1 {
                            continue;
                        }
                        let col = cz * nx + cx;
                        let idx = ref_by * layer + col;
                        let k = cells[idx];
                        if k != 0 && !is_ground(k) && !rubble(k) && blocks.count[idx] >= 24 {
                            seed_col = Some(col);
                            break 'find_seed;
                        }
                    }
                }
            }
            let Some(scol) = seed_col else { continue };
            if tested_cols[scol] {
                continue;
            }

            // Flood-fill this tower's horizontal footprint at `ref_by` (stopping at open air so neighbors stay isolated).
            tower_cols.clear();
            q2d.clear();
            col_in_tower[scol] = true;
            q2d.push(scol);
            let mut touches_box_edge = false;
            while let Some(col) = q2d.pop() {
                tower_cols.push(col);
                let cx = col % nx;
                let cz = col / nx;
                if cx == 0 || cx + 1 == nx || cz == 0 || cz + 1 == nz {
                    touches_box_edge = true;
                }
                for (dx, dz) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1)] {
                    let nx_c = cx as isize + dx;
                    let nz_c = cz as isize + dz;
                    if nx_c < 0 || nx_c >= nx as isize || nz_c < 0 || nz_c >= nz as isize {
                        continue;
                    }
                    let ncol = (nz_c as usize) * nx + (nx_c as usize);
                    if col_in_tower[ncol] {
                        continue;
                    }
                    let nidx = ref_by * layer + ncol;
                    let k = cells[nidx];
                    if k != 0 && !is_ground(k) && !rubble(k) && blocks.count[nidx] >= 16 {
                        col_in_tower[ncol] = true;
                        q2d.push(ncol);
                    }
                }
            }

            // Only apply cross-section shear to standalone tall towers (carrying overburden or tall above scar).
            let mut tower_overburden = 0u64;
            let mut max_top_by = ref_by;
            for &col in &tower_cols {
                if col < overburden.len() {
                    tower_overburden += overburden[col] as u64;
                }
                for by_u in (ref_by + 1..active_ny).rev() {
                    if blocks.count[by_u * layer + col] >= 16 && !is_ground(cells[by_u * layer + col]) {
                        max_top_by = max_top_by.max(by_u);
                        break;
                    }
                }
            }
            let is_tall_tower = !touches_box_edge
                && tower_cols.len() >= 20
                && (tower_overburden >= 120 * 64 * 8 || max_top_by >= sy + 14);

            if is_tall_tower {
                // Reference shaft cross-section above the blast zone (max over `ref_by..ref_by+3`).
                let mut tower_area = 0u64;
                for rby in ref_by..(ref_by + 3).min(active_ny) {
                    let mut area = 0u64;
                    let y_off = rby * layer;
                    for &col in &tower_cols {
                        let idx = y_off + col;
                        let k = cells[idx];
                        if k != 0 && !is_ground(k) && !rubble(k) {
                            area += blocks.count[idx] as u64;
                        }
                    }
                    tower_area = tower_area.max(area);
                }
                // Find the weakest horizontal plane across the blasted zone (strictly above terrain level).
                let scan_lo = sy.saturating_sub(4).max(1);
                let scan_hi = (sy + 3).min(ref_by - 1);
                let mut min_support = u64::MAX;
                let mut cut_by = sy;
                for by_c in scan_lo..=scan_hi {
                    let y_off = by_c * layer;
                    let mut ground_cols = 0usize;
                    let mut sup = 0u64;
                    for &col in &tower_cols {
                        let idx = y_off + col;
                        let k = cells[idx];
                        if k != 0 && is_ground(k) {
                            ground_cols += 1;
                            sup += blocks.count[idx].max(64) as u64;
                        } else if k != 0 && !rubble(k) && blocks.count[idx] >= 16 {
                            sup += blocks.count[idx] as u64;
                        }
                    }
                    // Skip underground / half-buried terrain layers.
                    if ground_cols * 3 >= tower_cols.len() {
                        continue;
                    }
                    if sup < min_support {
                        min_support = sup;
                        cut_by = by_c;
                    }
                }
                // Shear when < 35% of the tower's load-bearing cross-section remains intact at `cut_by`.
                if tower_area >= 20 * 64 && min_support != u64::MAX && min_support * 100 < tower_area * TOWER_SHEAR_PERCENT {
                    // Only a tower that shears is done with: one that held at this scar's floors is asked again at
                    // a later scar's, which may be floors away (#332).
                    for &col in &tower_cols {
                        tested_cols[col] = true;
                    }
                    // Mark this tower from `cut_by` up via 3D flood-fill within `by >= cut_by` (keeping neighbors untouched).
                    let mut fstack: Vec<u32> = Vec::with_capacity(tower_cols.len() * (active_ny - cut_by));
                    for &col in &tower_cols {
                        for by_c in cut_by..active_ny {
                            let idx = by_c * layer + col;
                            if cells[idx] != 0 && !is_ground(cells[idx]) && blocks.count[idx] > 0 && !unheld[idx] {
                                unheld[idx] = true;
                                fstack.push(idx as u32);
                            }
                        }
                    }
                    while let Some(u) = fstack.pop() {
                        let u = u as usize;
                        let (ux, uy, uz) = r.place(u);
                        if ux == 0 || ux + 1 == nx || uz == 0 || uz + 1 == nz {
                            continue;
                        }
                        let mut push_n = |v: usize, vy: usize| {
                            if vy >= cut_by && cells[v] != 0 && !is_ground(cells[v]) && blocks.count[v] > 0 && !unheld[v] {
                                unheld[v] = true;
                                fstack.push(v as u32);
                            }
                        };
                        if ux > 1 { push_n(u - 1, uy); }
                        if ux + 2 < nx { push_n(u + 1, uy); }
                        if uz > 1 { push_n(u - nx, uy); }
                        if uz + 2 < nz { push_n(u + nx, uy); }
                        if uy > cut_by { push_n(u - layer, uy - 1); }
                        if uy + 1 < active_ny { push_n(u + layer, uy + 1); }
                    }
                }
            }
            for &col in &tower_cols {
                col_in_tower[col] = false;
            }
        }
    }

    // Filter to connected components actually reached by a blast scar so untouched neighbors never fall.
    let mut out = vec![false; n];
    let mut seen = vec![false; n];
    let (mut stack, mut piece): (Vec<u32>, Vec<u32>) = (Vec::new(), Vec::new());
    for start in 0..active_n {
        if !unheld[start] || seen[start] || blocks.count[start] == 0 {
            continue;
        }
        piece.clear();
        let mut struck = false;
        seen[start] = true;
        stack.push(start as u32);
        while let Some(i) = stack.pop() {
            let i = i as usize;
            piece.push(i as u32);
            let (x, y, z) = r.place(i);
            if !struck {
                let c = [r.low[0] + x as i32 * by_i + by_i / 2, r.low[1] + y as i32 * by_i + by_i / 2, r.low[2] + z as i32 * by_i + by_i / 2];
                struck = scars.iter().any(|(at, radius)| {
                    let reach = (radius * 2 + 3 * by_i) as i64;
                    (0..3).map(|a| ((c[a] - at[a]) as i64).pow(2)).sum::<i64>() <= reach * reach
                });
            }
            let mut join_c = |j: usize| {
                if unheld[j] && !seen[j] && blocks.count[j] > 0 {
                    seen[j] = true;
                    stack.push(j as u32);
                }
            };
            if x > 0 { join_c(i - 1) }
            if x + 1 < nx { join_c(i + 1) }
            if z > 0 { join_c(i - nx) }
            if z + 1 < nz { join_c(i + nx) }
            if y > 0 { join_c(i - layer) }
            if y + 1 < active_ny { join_c(i + layer) }
        }
        if struck {
            for &i in &piece {
                out[i as usize] = true;
            }
        }
    }
    out
}

/// Which blocks of a wide box come loose: those the rule does not hold (`loose_how`, in blocks), in pieces (blocks
/// that touch), and of the pieces only those a blast has reached. `scars` are blasts, each a place and a radius. A
/// narrow box's sides are taken for ground, so a row of storeys wider than it stands on them however little is left
/// under it; here it is found loose. But by the blocks' counts a few things in the town as made are loose as well (a
/// house built out over a slope, a pane at a tower's corner), and those must not fall because a charge went off down
/// the street: so the rule lets go only of what something has broken into.
pub fn far_loose(blocks: &Blocks, scars: &[([i32; 3], i32)]) -> Vec<bool> {
    let r = &blocks.region;
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    let by = blocks.by as i32;
    let unheld = loose_inner(r, Some((&blocks.count, blocks.by)), false).0;
    let mut out = vec![false; unheld.len()];
    let mut seen = vec![false; unheld.len()];
    let (mut stack, mut piece): (Vec<u32>, Vec<u32>) = (Vec::new(), Vec::new());
    for start in 0..unheld.len() {
        if !unheld[start] || seen[start] || blocks.count[start] == 0 {
            continue;
        }
        piece.clear();
        let mut struck = false;
        seen[start] = true;
        stack.push(start as u32);
        while let Some(i) = stack.pop() {
            let i = i as usize;
            piece.push(i as u32);
            let (x, y, z) = r.place(i);
            if !struck {
                let c = [r.low[0] + x as i32 * by + by / 2, r.low[1] + y as i32 * by + by / 2, r.low[2] + z as i32 * by + by / 2];
                struck = scars.iter().any(|(at, radius)| {
                    let reach = (radius * 3 / 2 + 2 * by) as i64;
                    (0..3).map(|a| ((c[a] - at[a]) as i64).pow(2)).sum::<i64>() <= reach * reach
                });
            }
            let mut join = |j: usize| {
                if unheld[j] && !seen[j] && blocks.count[j] > 0 {
                    seen[j] = true;
                    stack.push(j as u32);
                }
            };
            if x > 0 { join(i - 1) }
            if x + 1 < nx { join(i + 1) }
            if z > 0 { join(i - nx) }
            if z + 1 < nz { join(i + nx) }
            if y > 0 { join(i - layer) }
            if y + 1 < ny { join(i + layer) }
        }
        if struck {
            for &i in &piece {
                out[i as usize] = true;
            }
        }
    }
    out
}

/// The box of cells round the blocks that come loose, within the blocks' region: its low and high corners in the
/// world. Nothing if none do.
pub fn far_box(blocks: &Blocks, loose: &[bool]) -> Option<([i32; 3], [i32; 3])> {
    let r = &blocks.region;
    let by = blocks.by as i32;
    let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
    for i in (0..loose.len()).filter(|&i| loose[i]) {
        let (x, y, z) = r.place(i);
        let c = [x as i32, y as i32, z as i32];
        for k in 0..3 {
            lo[k] = lo[k].min(r.low[k] + c[k] * by);
            hi[k] = hi[k].max(r.low[k] + (c[k] + 1) * by);
        }
    }
    (lo[0] != i32::MAX).then_some((lo, hi))
}

fn middle(blocks: &Blocks, i: usize) -> [i32; 3] {
    let (x, y, z) = blocks.region.place(i);
    let by = blocks.by as i32;
    let at = [x, y, z].map(|v| v as i32 * by + by / 2);
    std::array::from_fn(|a| blocks.region.low[a] + at[a])
}

/// What a wide box could not tell of what stays in it (#3198). Its sides and its bottom are taken for ground, so what reaches
/// one is held whatever is past it. Of what stays, each piece that hangs together with no earth inside the box and that lay
/// against `loose` blocks until now, told by its lowest block against them: at most `most`, the biggest first.
pub(crate) fn hung(blocks: &Blocks, loose: &[bool], most: usize) -> Vec<[i32; 3]> {
    let r = &blocks.region;
    let [nx, ny, nz] = r.size;
    let layer = nx * nz;
    // (From the last to the first: down is followed first, and what stands is mostly found to in a few blocks.)
    let beside = |i: usize| {
        let (x, y, z) = r.place(i);
        [(y + 1 < ny).then(|| i + layer), (z + 1 < nz).then(|| i + nx), (x + 1 < nx).then(|| i + 1), (x > 0).then(|| i - 1), (z > 0).then(|| i - nx), (y > 0).then(|| i - layer)]
            .into_iter().flatten()
    };
    // Bits, not bytes: this is where a phone holds the most of a wide box at once.
    let has = |bits: &[u64], i: usize| bits[i / 64] & 1 << (i % 64) != 0;
    let mut seen = vec![0u64; r.cells.len().div_ceil(64)];
    // What was seen of pieces that have earth under them. Those are left there, so what comes to one of them has too.
    let mut stands = seen.clone();
    let mut stack: Vec<u32> = Vec::new();
    let mut found: Vec<(u64, usize)> = Vec::new();
    // Each starts at a block against what is loose: nearly all of a box of houses is never looked at.
    for start in (0..loose.len()).filter(|&i| loose[i]).flat_map(beside) {
        if has(&seen, start) || loose[start] || blocks.count[start] == 0 {
            continue;
        }
        seen[start / 64] |= 1 << (start % 64);
        stack.clear();
        stack.push(start as u32);
        let (mut cells, mut against, mut earth) = (0u64, start, false);
        while let Some(i) = stack.pop().filter(|_| !earth) {
            let i = i as usize;
            cells += u64::from(blocks.count[i]);
            for j in beside(i) {
                if loose[j] {
                    against = against.min(i);
                } else if blocks.count[j] == 0 {
                    // (Earth counts as nothing built.)
                    earth |= is_ground(r.cells[j]);
                } else if has(&stands, j) {
                    earth = true;
                } else if !has(&seen, j) {
                    seen[j / 64] |= 1 << (j % 64);
                    stack.push(j as u32);
                }
            }
        }
        if earth {
            stands.copy_from_slice(&seen);
        } else {
            found.push((cells, against));
        }
    }
    found.sort_unstable_by_key(|&(cells, at)| (std::cmp::Reverse(cells), at));
    found.iter().take(most).map(|&(_, i)| middle(blocks, i)).collect()
}

/// The blocks that stay and lay against `loose` ones, the highest first: at most `most`.
pub(crate) fn edge(blocks: &Blocks, loose: &[bool], most: usize) -> Vec<[i32; 3]> {
    let [nx, ny, nz] = blocks.region.size;
    let layer = nx * nz;
    let stays = |i: usize| !loose[i] && blocks.count[i] > 0;
    let on_edge = |i: usize| {
        let (x, y, z) = blocks.region.place(i);
        (y > 0 && loose[i - layer]) || (y + 1 < ny && loose[i + layer])
            || (x > 0 && loose[i - 1]) || (x + 1 < nx && loose[i + 1])
            || (z > 0 && loose[i - nx]) || (z + 1 < nz && loose[i + nx])
    };
    (0..loose.len()).rev().filter(|&i| stays(i) && on_edge(i)).take(most).map(|i| middle(blocks, i)).collect()
}

/// The middle of the lowest loose block that is over height `y`.
pub(crate) fn loose_over(blocks: &Blocks, loose: &[bool], y: i32) -> Option<[i32; 3]> {
    (0..loose.len()).filter(|&i| loose[i]).map(|i| middle(blocks, i)).find(|at| at[1] >= y)
}

/// Takes out of `part` (the world's cells in the box `far_box` gave) every built cell of a loose block, as pieces
/// and dust (see `release`). Struck unheld tree crowns (`LEAVES` inside a loose, scar-reached coarse block) are
/// also released/dusted so tall/wide severed trees never leave floating leaves behind (#930).
pub fn release_far(part: &mut Region, blocks: &Blocks, loose: &[bool], mut still: impl FnMut([i32; 3]) -> bool) -> (Vec<Loose>, Vec<Run>) {
    let (pieces, dust, _) = release_far_waves_with_kind(part, blocks, loose, false, false, |c, _| (still(c), None));
    (pieces, dust)
}

/// Like [`release_far`], but uses a 1-bit-per-cell mask (8x smaller than `Vec<bool>`, saving up to 23 MB on wide
/// collapses) and optionally shears massive undermined masonry towers reaching the top of the box so tall skyscrapers
/// collapse progressively in bounded-memory waves rather than floating forever. Returns `(pieces, dust, next_waves)`
/// where each entry of `next_waves` is the world-cell centroid on the top shear plane for the follow-up wave.
pub fn release_far_waves(
    part: &mut Region,
    blocks: &Blocks,
    loose: &[bool],
    allow_top_shear: bool,
    clamped_top: bool,
    mut still: impl FnMut([i32; 3]) -> bool,
) -> (Vec<Loose>, Vec<Run>, Vec<[i32; 3]>) {
    release_far_waves_with_kind(part, blocks, loose, allow_top_shear, clamped_top, |c, _| (still(c), None))
}

/// Like [`release_far_waves`], taking a probe closure `(solid, optional_cell_kind)` so lateral exterior anchors can
/// require `LEAVES` at the exact voxel even when an exterior coarse block mixes brick or wood with overhanging foliage.
pub(crate) fn release_far_waves_with_kind(
    part: &mut Region,
    blocks: &Blocks,
    loose: &[bool],
    allow_top_shear: bool,
    clamped_top: bool,
    mut probe: impl FnMut([i32; 3], bool) -> (bool, Option<Kind>),
) -> (Vec<Loose>, Vec<Run>, Vec<[i32; 3]>) {
    #[cfg(test)]
    let _stage = crate::bodies::stats::stages::stage("far: solve");
    let r = &blocks.region;
    let by = blocks.by as i32;
    let [nx, ny, nz] = part.size;
    let layer = nx * nz;
    let words_x = nx.div_ceil(64);
    let layer_words = words_x * nz;
    let total_words = layer_words * ny;
    let mut loose_bits = vec![0u64; total_words];
    let mut any_loose = false;
    let mut loose_leaves: Vec<u32> = SUPPORT_SCRATCH.with_borrow_mut(|s| {
        let mut v = std::mem::take(&mut s.anchors);
        v.clear();
        v
    });
    for y in 0..ny {
        let wy = part.low[1] + y as i32;
        let by_i = ((wy - r.low[1]) / by) as usize;
        let y_off = y * layer;
        let yw_off = y * layer_words;
        for z in 0..nz {
            let wz = part.low[2] + z as i32;
            let bz_i = ((wz - r.low[2]) / by) as usize;
            let row_off = y_off + z * nx;
            let rw_off = yw_off + z * words_x;
            for x in 0..nx {
                let i = row_off + x;
                let k = part.cells[i];
                if k == 0 || is_ground(k) {
                    continue;
                }
                let wx = part.low[0] + x as i32;
                let bx_i = ((wx - r.low[0]) / by) as usize;
                let is_loose = loose[r.at(bx_i, by_i, bz_i)];
                if is_loose {
                    if material(k) == LEAVES {
                        let (solid, exact) = probe([wx, wy, wz], true);
                        if !solid {
                            part.cells[i] = 0;
                            continue;
                        }
                        let live_k = exact.unwrap_or(k);
                        if exact.is_some() && live_k != k {
                            part.cells[i] = live_k;
                        }
                        if is_ground(live_k) {
                            continue;
                        }
                        if material(live_k) == LEAVES {
                            loose_leaves.push(i as u32);
                        } else {
                            loose_bits[rw_off + (x >> 6)] |= 1u64 << (x & 63);
                            any_loose = true;
                        }
                    } else if probe([wx, wy, wz], false).0 {
                        loose_bits[rw_off + (x >> 6)] |= 1u64 << (x & 63);
                        any_loose = true;
                    } else {
                        // Drop stale gathered cells before any support search runs.
                        part.cells[i] = 0;
                    }
                }
            }
        }
    }
    if !loose_leaves.is_empty() {
        // Validate coarse-loose leaves at cell resolution using pooled scratch buffers so intact mixed
        // WOOD/LEAVES crowns stay preserved while genuinely severed or unheld crowns release cleanly (#930).
        let max_span = spans(LEAVES) as usize;
        let (mut cost_enc, mut waiting, mut reconcile_q, mut reconcile_seen) = SUPPORT_SCRATCH.with_borrow_mut(|s| {
            let cost_enc = take_zeroed(&mut s.cost_enc, part.cells.len(), 0);
            let waiting = take_waiting(&mut s.waiting);
            let mut reconcile_q = std::mem::take(&mut s.stack);
            reconcile_q.clear();
            let reconcile_seen = take_zeroed(&mut s.seen_bits, total_words, 0);
            (cost_enc, waiting, reconcile_q, reconcile_seen)
        });
        // Reconcile held cells touching the leaf component (catching WOOD -> LEAVES as well as LEAVES -> BRICK/air edits
        // applied between multi-slice gathers) before selecting seeds.
        for &i_u32 in &loose_leaves {
            let i = i_u32 as usize;
            let (x, y, z) = part.place(i);
            reconcile_seen[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
            reconcile_q.push(i_u32);
        }
        while let Some(ci_u32) = reconcile_q.pop() {
            let ci = ci_u32 as usize;
            let (cx, cy, cz) = part.place(ci);
            let mut step_n = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                let w = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                let bit = 1u64 << (nx_c & 63);
                if (reconcile_seen[w] & bit) != 0 {
                    return;
                }
                reconcile_seen[w] |= bit;
                let nk = part.cells[j];
                if nk == 0 || is_ground(nk) {
                    return;
                }
                let wx = part.low[0] + nx_c as i32;
                let wy = part.low[1] + ny_c as i32;
                let wz = part.low[2] + nz_c as i32;
                let bx_i = ((wx - r.low[0]) / by) as usize;
                let by_i = ((wy - r.low[1]) / by) as usize;
                let bz_i = ((wz - r.low[2]) / by) as usize;
                if loose[r.at(bx_i, by_i, bz_i)] {
                    // Live loose LEAVES were already probed and seeded from `loose_leaves`; non-leaf loose cannot join leaves.
                    return;
                }
                let (solid, exact) = probe([wx, wy, wz], true);
                if !solid {
                    part.cells[j] = 0;
                    return;
                }
                if let Some(live_k) = exact {
                    part.cells[j] = live_k;
                }
                let updated = part.cells[j];
                if !is_ground(updated) && material(updated) == LEAVES {
                    reconcile_q.push(j as u32);
                }
            };
            if cy + 1 < ny { step_n(ci + layer, cx, cy + 1, cz); }
            if cx > 0 { step_n(ci - 1, cx - 1, cy, cz); }
            if cx + 1 < nx { step_n(ci + 1, cx + 1, cy, cz); }
            if cz > 0 { step_n(ci - nx, cx, cy, cz - 1); }
            if cz + 1 < nz { step_n(ci + nx, cx, cy, cz + 1); }
            if cy > 0 { step_n(ci - layer, cx, cy - 1, cz); }
        }
        for y in 0..ny {
            let wy = part.low[1] + y as i32;
            let by_i = ((wy - r.low[1]) / by) as usize;
            let y_off = y * layer;
            for z in 0..nz {
                let wz = part.low[2] + z as i32;
                let bz_i = ((wz - r.low[2]) / by) as usize;
                let row_off = y_off + z * nx;
                for x in 0..nx {
                    let i = row_off + x;
                    if material(part.cells[i]) != LEAVES {
                        continue;
                    }
                    let wx = part.low[0] + x as i32;
                    let bx_i = ((wx - r.low[0]) / by) as usize;
                    let in_held_block = !loose[r.at(bx_i, by_i, bz_i)];
                    let already_reconciled = (reconcile_seen[y * layer_words + z * words_x + (x >> 6)] & (1u64 << (x & 63))) != 0;
                    if in_held_block && !already_reconciled {
                        let (solid, exact) = probe([wx, wy, wz], true);
                        if !solid {
                            // Clear stale !loose leaf cells so Dijkstra cannot traverse vanished foliage.
                            part.cells[i] = 0;
                            continue;
                        }
                        if let Some(live_k) = exact && material(live_k) != LEAVES {
                            // Reconcile edits that replaced a held leaf with non-leaf material before searching.
                            part.cells[i] = live_k;
                            continue;
                        }
                    }
                    let mut seed_cost = if in_held_block { Some(0usize) } else { None };
                    if seed_cost.is_none() && y > 0 {
                        let below_i = i - layer;
                        let bk = part.cells[below_i];
                        if bk != 0 && material(bk) != LEAVES {
                            if is_ground(bk) {
                                seed_cost = Some(0);
                            } else {
                                let is_loose_below = (loose_bits[(y - 1) * layer_words + z * words_x + (x >> 6)] & (1u64 << (x & 63))) != 0;
                                if !is_loose_below {
                                    let (solid, exact) = probe([wx, wy - 1, wz], true);
                                    if !solid {
                                        part.cells[below_i] = 0;
                                    } else if let Some(live_bk) = exact {
                                        part.cells[below_i] = live_bk;
                                        if is_ground(live_bk) || material(live_bk) != LEAVES {
                                            seed_cost = Some(0);
                                        }
                                    } else {
                                        seed_cost = Some(0);
                                    }
                                }
                            }
                        }
                    }
                    if seed_cost.is_none() && (x == 0 || x + 1 == nx || z == 0 || z + 1 == nz || y == 0 || y + 1 == ny) {
                        let mut outer_held = |bx: i32, by_c: i32, bz: i32, ox: i32, oy: i32, oz: i32, require_leaf: bool| -> bool {
                            if bx < 0 || by_c < 0 || bz < 0 || bx as usize >= r.size[0] || by_c as usize >= r.size[1] || bz as usize >= r.size[2] {
                                return false;
                            }
                            let bi = r.at(bx as usize, by_c as usize, bz as usize);
                            if loose[bi] || (blocks.count[bi] == 0 && (require_leaf || !is_ground(r.cells[bi]))) {
                                return false;
                            }
                            if require_leaf {
                                let (solid, exact) = probe([ox, oy, oz], true);
                                solid && material(exact.unwrap_or(r.cells[bi])) == LEAVES
                            } else {
                                probe([ox, oy, oz], false).0
                            }
                        };
                        if y == 0 && outer_held(bx_i as i32, by_i as i32 - 1, bz_i as i32, wx, wy - 1, wz, false) {
                            seed_cost = Some(0);
                        } else if 1 <= max_span
                            && ((x == 0 && outer_held(bx_i as i32 - 1, by_i as i32, bz_i as i32, wx - 1, wy, wz, true))
                                || (x + 1 == nx && outer_held(bx_i as i32 + 1, by_i as i32, bz_i as i32, wx + 1, wy, wz, true))
                                || (z == 0 && outer_held(bx_i as i32, by_i as i32, bz_i as i32 - 1, wx, wy, wz - 1, true))
                                || (z + 1 == nz && outer_held(bx_i as i32, by_i as i32, bz_i as i32 + 1, wx, wy, wz + 1, true)))
                        {
                            // Stepping laterally into `part` from an exterior held leaf costs 1 (matches support.rs LEANS).
                            seed_cost = Some(1);
                        } else if y + 1 == ny && 2 <= max_span && outer_held(bx_i as i32, by_i as i32 + 1, bz_i as i32, wx, wy + 1, wz, true) {
                            // Downward HANGS join from an exterior supporting leaf above costs 2 (matches support.rs).
                            seed_cost = Some(2);
                        }
                    }
                    if let Some(cost) = seed_cost {
                        let enc = (cost + 1) as u8;
                        if cost_enc[i] == 0 || enc < cost_enc[i] {
                            cost_enc[i] = enc;
                            waiting[cost].push_back(i as u32);
                        }
                    }
                }
            }
        }
        for c in 0..=max_span {
            while let Some(i_u32) = waiting[c].pop_front() {
                let i = i_u32 as usize;
                if cost_enc[i] as usize != c + 1 {
                    continue;
                }
                let (x, y, z) = part.place(i);
                let mut visit = |j: usize, more: usize| {
                    let to = c + more;
                    if to <= max_span && (cost_enc[j] == 0 || to + 1 < cost_enc[j] as usize) && material(part.cells[j]) == LEAVES {
                        cost_enc[j] = (to + 1) as u8;
                        waiting[to].push_back(j as u32);
                    }
                };
                if y + 1 < ny { visit(i + layer, 0); }
                if x > 0 { visit(i - 1, 1); }
                if x + 1 < nx { visit(i + 1, 1); }
                if z > 0 { visit(i - nx, 1); }
                if z + 1 < nz { visit(i + nx, 1); }
                if y > 0 { visit(i - layer, 2); }
            }
        }
        for &i_u32 in &loose_leaves {
            let i = i_u32 as usize;
            if cost_enc[i] == 0 {
                let (x, y, z) = part.place(i);
                loose_bits[y * layer_words + z * words_x + (x >> 6)] |= 1u64 << (x & 63);
                any_loose = true;
            }
        }
        SUPPORT_SCRATCH.with_borrow_mut(|s| {
            return_buf_if(true, &mut s.cost_enc, cost_enc, u8_cap());
            return_waiting_if(true, &mut s.waiting, waiting);
            return_buf_if(true, &mut s.stack, reconcile_q, SCRATCH_U32_CAP);
            return_buf_if(true, &mut s.seen_bits, reconcile_seen, bits_cap());
        });
    }
    SUPPORT_SCRATCH.with_borrow_mut(|s| {
        return_buf_if(true, &mut s.anchors, loose_leaves, SCRATCH_U32_CAP);
    });
    if !any_loose {
        return (Vec::new(), Vec::new(), Vec::new());
    }
    let at_wide_top = part.low[1] + ny as i32 == r.low[1] + r.size[1] as i32 * by;
    let pack = nx <= 1024 && ny <= 4096 && nz <= 1024;
    let mut waves: Vec<[i32; 3]> = Vec::new();
    let pieces = SUPPORT_SCRATCH.with_borrow_mut(|s| {
        if s.seen_bits.len() < total_words {
            s.seen_bits.resize(total_words, 0);
        }
        let seen_bits = &mut s.seen_bits[..total_words];
        seen_bits.fill(0);
        let mut out_pieces: Vec<Vec<u32>> = Vec::new();
        let mut stack: Vec<u32> = Vec::new();
        for y in 0..ny {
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
                        let start = y * layer + z * nx + sx;
                        let mut cells: Vec<u32> = Vec::new();
                        let mut hit_top = false;
                        let mut steel = 0usize;
                        let (mut top_cnt, mut top_sx, mut top_sz) = (0i64, 0i64, 0i64);
                        stack.push(if pack { pack_xyz(sx, y, z) } else { start as u32 });
                        while let Some(raw) = stack.pop() {
                            let (cx, cy, cz, ci) = if pack {
                                let (cx, cy, cz) = unpack_xyz(raw);
                                (cx, cy, cz, cx + nx * (cz + nz * cy))
                            } else {
                                let ci = raw as usize;
                                let (cx, cy, cz) = part.place(ci);
                                (cx, cy, cz, ci)
                            };
                            cells.push(ci as u32);
                            if material(part.cells[ci]) == STEEL {
                                steel += 1;
                            }
                            if cy == ny - 1 {
                                hit_top = true;
                                top_cnt += 1;
                                top_sx += part.low[0] as i64 + cx as i64;
                                top_sz += part.low[2] as i64 + cz as i64;
                            }
                            let mut join = |j: usize, nx_c: usize, ny_c: usize, nz_c: usize| {
                                let jw = ny_c * layer_words + nz_c * words_x + (nx_c >> 6);
                                let jbit = 1u64 << (nx_c & 63);
                                if (loose_bits[jw] & jbit) != 0 && (seen_bits[jw] & jbit) == 0 {
                                    seen_bits[jw] |= jbit;
                                    stack.push(if pack { pack_xyz(nx_c, ny_c, nz_c) } else { j as u32 });
                                }
                            };
                            if cx > 0 { join(ci - 1, cx - 1, cy, cz) }
                            if cx + 1 < nx { join(ci + 1, cx + 1, cy, cz) }
                            if cz > 0 { join(ci - nx, cx, cy, cz - 1) }
                            if cz + 1 < nz { join(ci + nx, cx, cy, cz + 1) }
                            if cy > 0 { join(ci - layer, cx, cy - 1, cz) }
                            if cy + 1 < ny { join(ci + layer, cx, cy + 1, cz) }
                        }
                        if hit_top {
                            if clamped_top {
                                // Clamped to keep memory bounded: release this lower slab and continue upward.
                                if top_cnt > 0 {
                                    waves.push([(top_sx / top_cnt) as i32, part.low[1] + ny as i32, (top_sz / top_cnt) as i32]);
                                }
                                out_pieces.push(cells);
                            } else if at_wide_top {
                                if allow_top_shear && cells.len() >= 1_500 && steel * 3 < cells.len() {
                                    if top_cnt > 0 {
                                        waves.push([(top_sx / top_cnt) as i32, part.low[1] + ny as i32, (top_sz / top_cnt) as i32]);
                                    }
                                    out_pieces.push(cells);
                                }
                                // Otherwise left alone as continuing above the wide box.
                            } else {
                                out_pieces.push(cells);
                            }
                        } else {
                            out_pieces.push(cells);
                        }
                    }
                }
            }
        }
        out_pieces
    });
    let (mut out, mut dust) = (Vec::new(), Vec::new());
    for mut cells in pieces {
        if cells.is_empty() {
            continue;
        }
        let runs = rows(part, &mut cells);
        for &i in &cells {
            part.cells[i as usize] = 0;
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
    (out, dust, waves)
}

