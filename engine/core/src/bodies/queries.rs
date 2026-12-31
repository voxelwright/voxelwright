use super::*;

impl Ground {
    /// One block of the world (`support::BLOCK` cells a side, at block coordinates `b`) as its sector's `Coarse` keeps
    /// it: what it is of (its strongest stuff; the ground's own if it is all ground; nothing if it is empty), and how
    /// many of its cells are built. Makes the sector if it is not yet made.
    #[inline]
    pub(super) fn block(&mut self, b: [i32; 3]) -> (Kind, u8) {
        let slot = self.slot([b[0] >> 4, b[1] >> 4, b[2] >> 4]);
        match &self.slots[slot] {
            Sector::Air => (0, 0),
            Sector::Solid => (EARTH as Kind, 0),
            Sector::Bits(_, _, coarse) => {
                let i = (b[0] & 15) as usize + ACROSS * ((b[2] & 15) as usize + ACROSS * (b[1] & 15) as usize);
                (coarse.kind[i], coarse.count[i])
            }
        }
    }

    /// Makes up to `most` of the sectors a box reaches that are not yet made. Pins the box against
    /// `evict_sectors` until `blocks` consumes it so small phone caps never livelock a 100-sector `WIDE` box (#255).
    /// Returns how many it made, and whether all of the box's are now there.
    #[cfg(test)]
    pub(super) fn ready(&mut self, low: [i32; 3], size: [usize; 3], most: usize) -> (usize, bool) {
        self.pinned_box = Some(Self::sector_box_of(low, size));
        let s = SIDE as i32;
        let mut made = 0;
        for sy in low[1].div_euclid(s)..=(low[1] + size[1] as i32 - 1).div_euclid(s) {
            for sz in low[2].div_euclid(s)..=(low[2] + size[2] as i32 - 1).div_euclid(s) {
                for sx in low[0].div_euclid(s)..=(low[0] + size[0] as i32 - 1).div_euclid(s) {
                    if let Some(&slot) = self.sectors.get(&[sx, sy, sz]) {
                        self.asked = self.asked.wrapping_add(1);
                        self.sector_stamps[slot as usize] = self.asked;
                        continue;
                    }
                    if made == most {
                        return (made, false);
                    }
                    self.slot([sx, sy, sz]);
                    made += 1;
                }
            }
        }
        (made, true)
    }

    /// A box of whole sectors, all of them made (`ready`), in blocks. Lazily builds any missing sector via `slot()`
    /// so it can never panic, then unpins the box and reclaims excess unpinned sectors back to steady-state caps (#255).
    #[cfg(test)]
    pub(super) fn blocks(&mut self, low: [i32; 3], size: [usize; 3]) -> support::Blocks {
        self.pinned_box = Some(Self::sector_box_of(low, size));
        let (s, by) = (SIDE as i32, support::BLOCK);
        let mut region = Region::new(low, [size[0] / by, size[1] / by, size[2] / by]);
        let mut count = vec![0u8; region.cells.len()];
        for sy in 0..size[1] / SIDE {
            for sz in 0..size[2] / SIDE {
                for sx in 0..size[0] / SIDE {
                    let key = [low[0].div_euclid(s) + sx as i32, low[1].div_euclid(s) + sy as i32, low[2].div_euclid(s) + sz as i32];
                    let slot = match self.sectors.get(&key).copied() {
                        Some(slot) => slot as usize,
                        None => self.slot(key),
                    };
                    for y in 0..ACROSS {
                        for z in 0..ACROSS {
                            let to = region.at(sx * ACROSS, sy * ACROSS + y, sz * ACROSS + z);
                            let from = ACROSS * (z + ACROSS * y);
                            match &self.slots[slot] {
                                Sector::Air => {}
                                Sector::Solid => region.cells[to..to + ACROSS].fill(EARTH as Kind),
                                Sector::Bits(_, _, coarse) => {
                                    region.cells[to..to + ACROSS].copy_from_slice(&coarse.kind[from..from + ACROSS]);
                                    count[to..to + ACROSS].copy_from_slice(&coarse.count[from..from + ACROSS]);
                                }
                            }
                        }
                    }
                }
            }
        }
        self.pinned_box = None;
        self.evict_sectors(None);
        support::Blocks { region, count, by }
    }

    /// Downsamples one 64³ sector of cells into the `ACROSS × ACROSS × ACROSS` (`16³`) 4-cell block slice
    /// at `(dst_sx, dst_sy, dst_sz)` of `blocks`, matching `Ground::make` + `Ground::blocks` bit-for-bit (#541).
    pub(super) fn downsample_cells_to_blocks4(
        cells: &[Kind],
        dst_sx: usize,
        dst_sy: usize,
        dst_sz: usize,
        r: &mut Region,
        count: &mut [u8],
    ) {
        let (mut any, mut all, mut any_built) = (false, true, false);
        for by in 0..ACROSS {
            for bz in 0..ACROSS {
                let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + by, dst_sz * ACROSS + bz);
                for bx in 0..ACROSS {
                    let mut best: Kind = 0;
                    let mut best_rk = 0u32;
                    let mut built = 0u8;
                    for dy in 0..support::BLOCK {
                        for dz in 0..support::BLOCK {
                            let row = at_cell(bx * support::BLOCK, by * support::BLOCK + dy, bz * support::BLOCK + dz);
                            for dx in 0..support::BLOCK {
                                let k = cells[row + dx];
                                if k != 0 {
                                    any = true;
                                    let rk = support::rank(k);
                                    if best == 0 || rk > best_rk {
                                        best = k;
                                        best_rk = rk;
                                    }
                                    if !support::is_ground(k) {
                                        built += 1;
                                        any_built = true;
                                    }
                                } else {
                                    all = false;
                                }
                            }
                        }
                    }
                    r.cells[to + bx] = best;
                    count[to + bx] = built;
                }
            }
        }
        if !any {
            return;
        }
        if all && !any_built {
            for by in 0..ACROSS {
                for bz in 0..ACROSS {
                    let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + by, dst_sz * ACROSS + bz);
                    r.cells[to..to + ACROSS].fill(EARTH as Kind);
                }
            }
        }
    }

    /// Samples one 64³ sector directly into a `by = 4` `support::Blocks` slice without allocating or pinning
    /// a 172 KB `Sector::Bits` slot (#541). When `overwrite` is true (re-sampling a mutated sector in place),
    /// air/ground branches explicitly clear any stale `cells`/`count` values from the previous sample.
    /// Returns `true` for a full 64³ scan, including a cached dense sector.
    pub(super) fn sample_sector_blocks4(
        &mut self,
        key: [i32; 3],
        dst_sx: usize,
        dst_sy: usize,
        dst_sz: usize,
        overwrite: bool,
        blocks: &mut support::Blocks,
    ) -> bool {
        let r = &mut blocks.region;
        let count = &mut blocks.count;
        if let Some(&slot) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[slot as usize] = self.asked;
            for y in 0..ACROSS {
                for z in 0..ACROSS {
                    let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                    let from = ACROSS * (z + ACROSS * y);
                    match &self.slots[slot as usize] {
                        Sector::Air => {
                            if overwrite {
                                r.cells[to..to + ACROSS].fill(0);
                                count[to..to + ACROSS].fill(0);
                            }
                        }
                        Sector::Solid => {
                            r.cells[to..to + ACROSS].fill(EARTH as Kind);
                            if overwrite {
                                count[to..to + ACROSS].fill(0);
                            }
                        }
                        Sector::Bits(_, _, coarse) => {
                            r.cells[to..to + ACROSS].copy_from_slice(&coarse.kind[from..from + ACROSS]);
                            count[to..to + ACROSS].copy_from_slice(&coarse.count[from..from + ACROSS]);
                        }
                    }
                }
            }
            return false;
        }
        let has_edits = self.sector_edits.contains_key(&key) || self.confirmed.holds(&key);
        if !has_edits {
            let (first, last) = city::span(key[0], key[2], 0);
            if key[1] > last {
                if overwrite {
                    for y in 0..ACROSS {
                        for z in 0..ACROSS {
                            let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                            r.cells[to..to + ACROSS].fill(0);
                            count[to..to + ACROSS].fill(0);
                        }
                    }
                }
                return false;
            }
            if key[1] < first {
                for y in 0..ACROSS {
                    for z in 0..ACROSS {
                        let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                        r.cells[to..to + ACROSS].fill(EARTH as Kind);
                        if overwrite {
                            count[to..to + ACROSS].fill(0);
                        }
                    }
                }
                return false;
            }
        }
        if let Some((kept, stamp)) = self.kept.get_mut(&key) {
            self.asked = self.asked.wrapping_add(1);
            *stamp = self.asked;
            match kept {
                Kept::Same(0) => {
                    if overwrite {
                        for y in 0..ACROSS {
                            for z in 0..ACROSS {
                                let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                                r.cells[to..to + ACROSS].fill(0);
                                count[to..to + ACROSS].fill(0);
                            }
                        }
                    }
                }
                Kept::Same(k) => {
                    let cell_kind = if support::is_ground(*k) { EARTH as Kind } else { *k };
                    let built = if support::is_ground(*k) { 0u8 } else { 64u8 };
                    for y in 0..ACROSS {
                        for z in 0..ACROSS {
                            let to = r.at(dst_sx * ACROSS, dst_sy * ACROSS + y, dst_sz * ACROSS + z);
                            r.cells[to..to + ACROSS].fill(cell_kind);
                            if built != 0 || overwrite {
                                count[to..to + ACROSS].fill(built);
                            }
                        }
                    }
                }
                Kept::Cells(cells) => {
                    Self::downsample_cells_to_blocks4(cells, dst_sx, dst_sy, dst_sz, r, count);
                    // The blast just populated this cache. Treating it as free
                    // let one far pass scan dozens of dense sectors in a tick.
                    return true;
                }
            }
            return false;
        }
        self.fills += 1;
        let edits = &self.edits;
        if let Some(indices) = self.sector_edits.get(&key) {
            fill_of(&mut self.scratch, key[0], key[1], key[2], 0, indices.iter().map(|&i| &edits[i as usize]));
        } else {
            fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
        }
        self.confirmed.project(key, &mut self.scratch.cells);
        self.note_charges();
        Self::downsample_cells_to_blocks4(&self.scratch.cells, dst_sx, dst_sy, dst_sz, r, count);
        true
    }

    /// Samples vertical sectors `start_sy..sy_n` of one `(dst_sx, dst_sz)` column into `blocks` (`by = 8`),
    /// respecting `*budget_fills` strictly so at most `budget_fills` full 262k-cell `fill_of` calls occur per frame.
    /// Returns `(next_sy, did_work)` where `next_sy == sy_n` means the column finished, and `did_work == false`
    /// means the entire column was unedited air above `city::span` (free to skip).
    #[allow(clippy::too_many_arguments)]
    pub(super) fn sample_col_coarse8(
        &mut self,
        base_sx: i32,
        base_sy: i32,
        base_sz: i32,
        dst_sx: usize,
        dst_sz: usize,
        start_sy: usize,
        sy_n: usize,
        budget_fills: &mut usize,
        blocks: &mut support::Blocks,
    ) -> (usize, bool) {
        const B8: usize = 8; // 64 / 8 blocks per sector axis
        let s = SIDE as i32;
        let r = &mut blocks.region;
        let count = &mut blocks.count;
        let mut unedited_bay_mask = 0u32;
        let mut bay_edits_mask = 0u32;
        let mut did_work = false;
        let mut next_sy = sy_n;
        let (first, last) = city::span(base_sx, base_sz, 0);

        for dst_sy in start_sy..sy_n {
            let key = [base_sx, base_sy + dst_sy as i32, base_sz];
            let indices_opt = self.sector_edits.get(&key);

            // 1. Already in `self.kept`: always exact (even when edited), downsample ignoring RUBBLE.
            if let Some((kept, _)) = self.kept.get(&key) {
                match kept {
                    Kept::Same(0) => {}
                    Kept::Same(k0) => {
                        did_work = true;
                        let built = if !support::is_ground(*k0) && !rubble(*k0) { 64u8 } else { 0u8 };
                        for by in 0..B8 {
                            for bz in 0..B8 {
                                let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                r.cells[to..to + B8].fill(*k0);
                                count[to..to + B8].fill(built);
                            }
                        }
                    }
                    Kept::Cells(cells) => {
                        did_work = true;
                        Self::downsample_cells_to_coarse8(cells, dst_sx, dst_sy, dst_sz, r, count);
                    }
                }
                continue;
            }

            // Classify edits on this sector:
            // In Bay mode, blasts (`Edit::Ball { kind: 0 }`), air-clearing `Edit::Runs` (`kind == 0`), and pure
            // `RUBBLE` runs are all applied directly at `8x8x8` block resolution on top of `bay::column_built` with
            // ZERO 262k-cell `fill_of` calls! Only non-rubble solid fills / fine edits fall back to `fill_of`.
            let mut needs_full_fill = self.confirmed.holds(&key);
            let mut has_bay_edits = false;
            if let Some(indices) = indices_opt {
                let (x0_s, y0_s, z0_s) = (key[0] * s, key[1] * s, key[2] * s);
                let (x1_s, y1_s, z1_s) = (x0_s + s - 1, y0_s + s - 1, z0_s + s - 1);
                for &ei in indices {
                    match &self.edits[ei as usize] {
                        Edit::Ball { centre, radius, kind: 0 } => {
                            let dx = if centre[0] < x0_s { (x0_s - centre[0]) as i64 } else if centre[0] > x1_s { (centre[0] - x1_s) as i64 } else { 0 };
                            let dy = if centre[1] < y0_s { (y0_s - centre[1]) as i64 } else if centre[1] > y1_s { (centre[1] - y1_s) as i64 } else { 0 };
                            let dz = if centre[2] < z0_s { (z0_s - centre[2]) as i64 } else if centre[2] > z1_s { (centre[2] - z1_s) as i64 } else { 0 };
                            let sr = (*radius as i64) * 24 / 16 + 4;
                            if dx * dx + dy * dy + dz * dz <= sr * sr {
                                if crate::bay::on() {
                                    has_bay_edits = true;
                                } else {
                                    needs_full_fill = true;
                                    break;
                                }
                            }
                        }
                        Edit::Runs(runs) | Edit::Rows(runs) if crate::bay::on() && !runs.is_empty() && runs.iter().all(|r| rubble(r.kind)) => {
                            // `TallFar` ignores RUBBLE when computing structural cross-sections.
                        }
                        Edit::Runs(runs) | Edit::Rows(runs) if crate::bay::on() && !runs.is_empty() && runs.iter().all(|r| r.kind == 0) => {
                            has_bay_edits = true;
                        }
                        Edit::Boxes(boxes) if crate::bay::on() && !boxes.is_empty() && boxes.iter().all(|b| b.kind == 0) => {
                            has_bay_edits = true;
                        }
                        _ => {
                            needs_full_fill = true;
                            break;
                        }
                    }
                }
            }

            // 2. Unedited or coarse-edited Bay sector: check span, then batch-sample Bay columns once.
            if !needs_full_fill {
                if key[1] > last {
                    continue;
                }
                if key[1] < first && !has_bay_edits {
                    for by in 0..B8 {
                        for bz in 0..B8 {
                            let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                            r.cells[to..to + B8].fill(EARTH as Kind);
                        }
                    }
                    continue;
                }
                if crate::bay::on() {
                    unedited_bay_mask |= 1u32 << dst_sy;
                    if has_bay_edits {
                        bay_edits_mask |= 1u32 << dst_sy;
                    }
                    continue;
                }
                if !has_bay_edits {
                    if let Some(&slot) = self.sectors.get(&key) {
                        match &self.slots[slot as usize] {
                            Sector::Air => {}
                            Sector::Solid => {
                                for by in 0..B8 {
                                    for bz in 0..B8 {
                                        let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                        r.cells[to..to + B8].fill(EARTH as Kind);
                                    }
                                }
                            }
                            Sector::Bits(_, _, coarse) => {
                                did_work = true;
                                for by in 0..B8 {
                                    for bz in 0..B8 {
                                        let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                        for bx in 0..B8 {
                                            let mut best: Kind = 0;
                                            let mut best_rk = 0u32;
                                            let mut built_cells = 0u32;
                                            for dy in 0..2 {
                                                for dz in 0..2 {
                                                    let base = ACROSS * (bz * 2 + dz + ACROSS * (by * 2 + dy));
                                                    for dx in 0..2 {
                                                        let cidx = base + bx * 2 + dx;
                                                        let k = coarse.kind[cidx];
                                                        if k != 0 {
                                                            let rk = support::rank(k);
                                                            if best == 0 || rk > best_rk {
                                                                best = k;
                                                                best_rk = rk;
                                                            }
                                                        }
                                                        built_cells += coarse.count[cidx] as u32;
                                                    }
                                                }
                                            }
                                            r.cells[to + bx] = best;
                                            count[to + bx] = (built_cells.div_ceil(8)).min(64) as u8;
                                        }
                                    }
                                }
                            }
                        }
                        continue;
                    }
                }
            }

            // 3. Structurally edited uncached (or uncached procedural city) sector: respect `budget_fills` strictly!
            if *budget_fills == 0 {
                next_sy = dst_sy;
                break;
            }
            *budget_fills -= 1;
            did_work = true;
            let edits = &self.edits;
            if let Some(indices) = self.sector_edits.get(&key) {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, indices.iter().map(|&i| &edits[i as usize]));
            } else {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
            }
            self.confirmed.project(key, &mut self.scratch.cells);
            Self::downsample_cells_to_coarse8(&self.scratch.cells, dst_sx, dst_sy, dst_sz, r, count);
        }

        // Batch-fill all unedited Bay `sy` layers in this column with fast 1-point center `bay::column_built`
        // (adding 2 extra diagonal corners only on ultra-tall >160 m sky spires so narrow tapered tips are never missed).
        if unedited_bay_mask != 0 {
            did_work = true;
            let spire_band = (base_sy + sy_n as i32) * s >= 1600 && last * s >= 1600;
            for bz in 0..B8 {
                let wz0 = base_sz * s + (bz as i32) * 8;
                for bx in 0..B8 {
                    let wx0 = base_sx * s + (bx as i32) * 8;
                    let (mut g, mut top, mut wall_kind) = crate::bay::column_built(wx0 + 4, wz0 + 4);
                    if spire_band {
                        for &(ox, oz) in &[(0i32, 0i32), (7, 7)] {
                            let (gi, ti, wk) = crate::bay::column_built(wx0 + ox, wz0 + oz);
                            g = g.min(gi);
                            if ti > top {
                                top = ti;
                            }
                            if wall_kind == 0 && wk != 0 {
                                wall_kind = wk;
                            }
                        }
                    }
                    let mut mask = unedited_bay_mask;
                    while mask != 0 {
                        let dst_sy = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        let y_lo = (base_sy + dst_sy as i32) * s;
                        for by in 0..B8 {
                            let by0 = y_lo + (by as i32) * 8;
                            let by1 = by0 + 8;
                            let to = r.at(dst_sx * B8 + bx, dst_sy * B8 + by, dst_sz * B8 + bz);
                            if by1 <= g + 2 {
                                r.cells[to] = EARTH as Kind;
                            } else if top > g && by0 <= top {
                                let built_layers = (top.min(by1 - 1) - by0.max(g + 2) + 1).max(0) as u32;
                                if built_layers > 0 {
                                    r.cells[to] = if wall_kind != 0 { wall_kind } else { crate::kinds::kind(CONCRETE, crate::kinds::OWN) };
                                    count[to] = (built_layers * 8).min(64) as u8;
                                } else if by0 <= g + 1 {
                                    r.cells[to] = EARTH as Kind;
                                }
                            } else if by0 <= g + 1 {
                                r.cells[to] = EARTH as Kind;
                            }
                        }
                    }
                }
            }
            // Apply blasts and air-clearing `Edit::Runs` directly at `8x8x8` block resolution (0 `fill_of` calls!).
            let mut emask = bay_edits_mask;
            while emask != 0 {
                let dst_sy = emask.trailing_zeros() as usize;
                emask &= emask - 1;
                let key = [base_sx, base_sy + dst_sy as i32, base_sz];
                let Some(indices) = self.sector_edits.get(&key) else { continue };
                let (x_lo, y_lo, z_lo) = (key[0] * s, key[1] * s, key[2] * s);
                let (x_hi, y_hi, z_hi) = (x_lo + s, y_lo + s, z_lo + s);
                for &ei in indices {
                    match &self.edits[ei as usize] {
                        Edit::Ball { centre, radius, kind: 0 } => {
                            let dx_s = if centre[0] < x_lo { (x_lo - centre[0]) as i64 } else if centre[0] >= x_hi { (centre[0] - x_hi + 1) as i64 } else { 0 };
                            let dy_s = if centre[1] < y_lo { (y_lo - centre[1]) as i64 } else if centre[1] >= y_hi { (centre[1] - y_hi + 1) as i64 } else { 0 };
                            let dz_s = if centre[2] < z_lo { (z_lo - centre[2]) as i64 } else if centre[2] >= z_hi { (centre[2] - z_hi + 1) as i64 } else { 0 };
                            let sr = (*radius as i64) * 24 / 16 + 4;
                            if dx_s * dx_s + dy_s * dy_s + dz_s * dz_s > sr * sr {
                                continue;
                            }
                            let seed = crate::hash::hash(centre[0], centre[2], centre[1] as u32);
                            let bb = crate::scratch::BlastBounds::new(*centre, *radius, seed);
                            for by in 0..B8 {
                                let wy0 = y_lo + (by as i32) * 8;
                                let dy = ((wy0 + 4) as i64 - bb.centre[1]).abs().saturating_sub(4);
                                if dy * dy > bb.max_reach2 {
                                    continue;
                                }
                                for bz in 0..B8 {
                                    let wz0 = z_lo + (bz as i32) * 8;
                                    let dz = ((wz0 + 4) as i64 - bb.centre[2]).abs().saturating_sub(4);
                                    if dy * dy + dz * dz > bb.max_reach2 {
                                        continue;
                                    }
                                    let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                    for bx in 0..B8 {
                                        let k = r.cells[to + bx];
                                        if k == 0 {
                                            continue;
                                        }
                                        let m = material(k) as usize;
                                        let wx0 = x_lo + (bx as i32) * 8;
                                        let dx = ((wx0 + 4) as i64 - bb.centre[0]).abs().saturating_sub(4);
                                        if dx * dx + dy * dy + dz * dz > bb.max_r2[m] {
                                            continue;
                                        }
                                        // Sample 8 sub-octant centers (`+2, +6`) for accurate partial block erosion.
                                        let mut kept_oct = 0u32;
                                        for &oy in &[2i32, 6] {
                                            let wy = (wy0 + oy) as i64;
                                            let ddy = wy - bb.centre[1];
                                            let ddy2 = ddy * ddy;
                                            for &oz in &[2i32, 6] {
                                                let wz = (wz0 + oz) as i64;
                                                let ddz = wz - bb.centre[2];
                                                let ddyz2 = ddy2 + ddz * ddz;
                                                for &ox in &[2i32, 6] {
                                                    let wx = (wx0 + ox) as i64;
                                                    let ddx = wx - bb.centre[0];
                                                    let d2 = ddyz2 + ddx * ddx;
                                                    if !bb.hits(wx, wy, wz, d2, k) {
                                                        kept_oct += 1;
                                                    }
                                                }
                                            }
                                        }
                                        if kept_oct == 0 {
                                            r.cells[to + bx] = 0;
                                            count[to + bx] = 0;
                                        } else if kept_oct < 8 {
                                            count[to + bx] = ((count[to + bx] as u32 * kept_oct) / 8) as u8;
                                        }
                                    }
                                }
                            }
                        }
                        Edit::Runs(runs) | Edit::Rows(runs) if !runs.is_empty() && runs.first().is_some_and(|r0| r0.kind == 0) => {
                            let first_i = runs.partition_point(|rr| rr.y < y_lo);
                            let last_i = runs.partition_point(|rr| rr.y < y_hi);
                            let slice = if first_i <= last_i { &runs[first_i..last_i] } else { runs.as_slice() };
                            let coarse_stride = runs.len() >= 64;
                            for rr in slice {
                                if rr.kind != 0 {
                                    continue;
                                }
                                if coarse_stride && ((rr.y & 7) != 4 || (rr.z & 7) != 4) {
                                    continue;
                                }
                                if rr.z < z_lo || rr.z >= z_hi || rr.x1 <= x_lo || rr.x0 >= x_hi {
                                    continue;
                                }
                                let by = ((rr.y - y_lo) >> 3) as usize;
                                let bz = ((rr.z - z_lo) >> 3) as usize;
                                let bx0 = ((rr.x0.max(x_lo) - x_lo) >> 3) as usize;
                                let bx1 = (((rr.x1.min(x_hi) - x_lo + 7) >> 3) as usize).min(B8);
                                let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                if coarse_stride {
                                    for bx in bx0..bx1 {
                                        r.cells[to + bx] = 0;
                                        count[to + bx] = 0;
                                    }
                                } else {
                                    for bx in bx0..bx1 {
                                        let rx0 = rr.x0.max(x_lo + (bx as i32) * 8);
                                        let rx1 = rr.x1.min(x_lo + (bx as i32) * 8 + 8);
                                        if rx0 < rx1 {
                                            let sub = (((rx1 - rx0) as u32) + 7) >> 3;
                                            let c = count[to + bx].saturating_sub(sub as u8);
                                            count[to + bx] = c;
                                            if c == 0 && !support::is_ground(r.cells[to + bx]) {
                                                r.cells[to + bx] = 0;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Edit::Boxes(boxes) => {
                            for b in boxes {
                                if b.kind != 0 || b.x1 <= x_lo || b.x0 >= x_hi || b.y1 <= y_lo || b.y0 >= y_hi || b.z1 <= z_lo || b.z0 >= z_hi {
                                    continue;
                                }
                                let bx0 = ((b.x0.max(x_lo) - x_lo) >> 3) as usize;
                                let bx1 = (((b.x1.min(x_hi) - x_lo + 7) >> 3) as usize).min(B8);
                                let by0 = ((b.y0.max(y_lo) - y_lo) >> 3) as usize;
                                let by1 = (((b.y1.min(y_hi) - y_lo + 7) >> 3) as usize).min(B8);
                                let bz0 = ((b.z0.max(z_lo) - z_lo) >> 3) as usize;
                                let bz1 = (((b.z1.min(z_hi) - z_lo + 7) >> 3) as usize).min(B8);
                                for by in by0..by1 {
                                    let block_y0 = y_lo + (by as i32) * 8;
                                    // Clear block when the box clears its upper portion (including ground-straddling boxes starting at `col_ground + 2`).
                                    if b.y1 < block_y0 + 6 {
                                        continue;
                                    }
                                    for bz in bz0..bz1 {
                                        let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                                        for bx in bx0..bx1 {
                                            r.cells[to + bx] = 0;
                                            count[to + bx] = 0;
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        (next_sy, did_work)
    }

    pub(super) fn downsample_cells_to_coarse8(
        cells: &[Kind],
        dst_sx: usize,
        dst_sy: usize,
        dst_sz: usize,
        r: &mut Region,
        count: &mut [u8],
    ) {
        const B8: usize = 8;
        for by in 0..B8 {
            for bz in 0..B8 {
                let to = r.at(dst_sx * B8, dst_sy * B8 + by, dst_sz * B8 + bz);
                for bx in 0..B8 {
                    let mut best: Kind = 0;
                    let mut best_rk = 0u32;
                    let mut built = 0u32;
                    // Every cell, not every second one: a floor or a wall one cell thick at an odd place was not seen,
                    // and was left standing in the air when the tower round it came down (#254). The count is the
                    // built cells over eight, as the blocks' own counts are added up (`count` 0..=64).
                    for dy in 0..8 {
                        for dz in 0..8 {
                            let row = at_cell(bx * 8, by * 8 + dy, bz * 8 + dz);
                            for dx in 0..8 {
                                let k = cells[row + dx];
                                if k == 0 {
                                    continue;
                                }
                                let rk = support::rank(k);
                                if best == 0 || rk > best_rk {
                                    best = k;
                                    best_rk = rk;
                                }
                                if !support::is_ground(k) && !rubble(k) {
                                    built += 1;
                                }
                            }
                        }
                    }
                    r.cells[to + bx] = best;
                    count[to + bx] = built.div_ceil(8).min(64) as u8;
                }
            }
        }
    }

    #[inline]
    pub(super) fn box_hits_col(&self, x: i32, z: i32, y0: i32, y1: i32) -> bool {
        if self.confirmed.touches([x, y0, z], [x, y1, z], false) { return true; }
        let Some(indices) = self.col_edits.get(&[x >> 6, z >> 6]) else {
            return false;
        };
        indices.iter().any(|&i| {
            let (a, b) = self.boxes[i as usize];
            if !(a[0] <= x && x < b[0] && a[2] <= z && z < b[2] && a[1] <= y1 && y0 < b[1]) {
                return false;
            }
            if let Edit::Ball { centre, radius, kind: 0 } = &self.edits[i as usize] {
                let reach = (*radius as i64) * 44 / 16 + 1;
                let dx = (x - centre[0]) as i64;
                let dz = (z - centre[2]) as i64;
                let dy = if centre[1] < y0 {
                    (y0 - centre[1]) as i64
                } else if centre[1] > y1 {
                    (centre[1] - y1) as i64
                } else {
                    0
                };
                if dx * dx + dy * dy + dz * dz > reach * reach {
                    return false;
                }
            }
            true
        })
    }

    #[inline]
    pub(crate) fn has_edit_in_box(&self, lo: [i32; 3], hi: [i32; 3]) -> bool {
        self.boxes.iter().any(|(a, b)| (0..3).all(|i| a[i] < hi[i] && b[i] > lo[i]))
    }

    /// Vertical reach of retained edits indexed in this sector column. Nav derives its scan bounds
    /// here even if no tile was cached when the edits arrived, or if the cached tile was evicted.
    pub(crate) fn column_edit_y(&self, sx: i32, sz: i32) -> Option<(i32, i32)> {
        self.col_edits.get(&[sx, sz])?.iter()
            .map(|&i| {
                let (lo, hi) = self.boxes[i as usize];
                (lo[1], hi[1])
            })
            .reduce(|(lo, hi), (y0, y1)| (lo.min(y0), hi.max(y1)))
    }

    #[cfg(test)]
    pub(crate) fn kept_count(&self) -> usize {
        self.kept.len()
    }

    pub(super) fn make(&mut self, key: [i32; 3]) -> Sector {
        // Far under the ground or over the roofs nothing needs making, unless an edit reached there.
        let (first, last) = city::span(key[0], key[2], 0);
        let has_edits = self.sector_edits.contains_key(&key) || self.confirmed.holds(&key);
        if (key[1] < first || key[1] > last) && !has_edits {
            return if key[1] < first { Sector::Solid } else { Sector::Air };
        }
        if let Some((kept, _)) = self.kept.get(&key) {
            match kept {
                Kept::Same(0) => return Sector::Air,
                Kept::Same(k) if burns(material(*k)).0 == 0 && support::is_ground(*k) => return Sector::Solid,
                Kept::Same(k) => {
                    self.scratch.start_raw(key[0], key[1], key[2], 0);
                    self.scratch.cells.fill(*k);
                }
                Kept::Cells(cells) => {
                    self.scratch.start_raw(key[0], key[1], key[2], 0);
                    self.scratch.cells.copy_from_slice(cells);
                }
            }
        } else {
            self.fills += 1;
            let edits = &self.edits;
            if let Some(indices) = self.sector_edits.get(&key) {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, indices.iter().map(|&i| &edits[i as usize]));
            } else {
                fill_of(&mut self.scratch, key[0], key[1], key[2], 0, std::iter::empty());
            }
            self.confirmed.project(key, &mut self.scratch.cells);
            self.note_charges();
        }
        // Fast pre-check: cleared skyscraper sectors are 100% air — avoid allocating 172 KB of Bits+Fuel+Coarse just to discard it.
        if !self.scratch.cells.iter().any(|&k| k != 0) {
            return Sector::Air;
        }
        if self.bits_pool.is_empty() {
            let limit = self.sector_bits_room();
            let bits_live = self.slots.iter().filter(|s| matches!(s, Sector::Bits(_, _, _))).count();
            if bits_live >= limit {
                self.evict_sectors_to(limit.saturating_sub(1), Some(key));
            }
        }
        let (mut bits, mut fuel, mut coarse) = self.take_bits_buf(0, 0);
        let (mut any, mut all, mut built) = (false, true, false);
        for (i, &kind) in self.scratch.cells.iter().enumerate() {
            if kind != 0 {
                bits[i >> 6] |= 1 << (i & 63);
                let b = Coarse::block(i);
                if coarse.kind[b] == 0 || support::rank(kind) > support::rank(coarse.kind[b]) {
                    coarse.kind[b] = kind;
                }
                if !support::is_ground(kind) {
                    coarse.built[i >> 6] |= 1 << (i & 63);
                    coarse.count[b] += 1;
                    built = true;
                }
                let mat = material(kind);
                if burns(mat).0 != 0 {
                    coarse.sorted(i, mat);
                    fuel[i >> 6] |= 1 << (i & 63);
                }
                any = true;
            } else {
                all = false;
            }
        }
        // A sector that is all ground is under the ground: nothing there burns. One solid with something built (the
        // inside of a big building filled to its walls) is kept as it is, or every question asked in blocks would take
        // it for earth, and a cut through the building would leave its top held by its own middle.
        if !any {
            self.recycle_sector(Sector::Bits(bits, fuel, coarse));
            Sector::Air
        } else if all && !built {
            self.recycle_sector(Sector::Bits(bits, fuel, coarse));
            Sector::Solid
        } else {
            Sector::Bits(bits, fuel, coarse)
        }
    }

    /// Where a sector is kept, made if it is not yet.
    #[inline]
    pub(super) fn slot(&mut self, key: [i32; 3]) -> usize {
        if key == self.last.0 {
            return self.last.1 as usize;
        }
        self.asked = self.asked.wrapping_add(1);
        let stamp = self.asked;
        let slot = match self.sectors.get(&key) {
            Some(&slot) => {
                self.sector_stamps[slot as usize] = stamp;
                slot
            }
            None => {
                let made = self.make(key);
                let is_bits = matches!(made, Sector::Bits(_, _, _));
                let slot = match self.spare.pop() {
                    Some(slot) => {
                        self.slots[slot as usize] = made;
                        self.sector_stamps[slot as usize] = stamp;
                        slot
                    }
                    None => {
                        self.slots.push(made);
                        self.sector_stamps.push(stamp);
                        self.slots.len() as u32 - 1
                    }
                };
                self.sectors.insert(key, slot);
                if is_bits || self.sectors.len() > self.sector_bits_limit().saturating_mul(8) {
                    self.evict_sectors(Some(key));
                }
                slot
            }
        };
        self.last = (key, slot);
        slot as usize
    }

    /// Drops `y` quickly through known `Sector::Air` sectors (64 cells at a time) while above `floor`.
    #[inline]
    pub(super) fn skip_air_down(&mut self, x: i32, mut y: i32, z: i32, floor: i32) -> i32 {
        while y > floor {
            let sy = (y - 1) >> 6;
            let key = [x >> 6, sy, z >> 6];
            if let Some(&slot) = self.sectors.get(&key) {
                if matches!(self.slots[slot as usize], Sector::Air) {
                    let bottom = sy << 6;
                    y = bottom.max(floor);
                    continue;
                }
            } else if crate::bay::on() && !self.box_hits_col(x, z, floor, y - 1) {
                let (_, last) = city::span(key[0], key[2], 0);
                if sy > last {
                    y = ((last + 1) << 6).max(floor);
                    continue;
                }
            }
            break;
        }
        y
    }

    /// Confirmed-world solidity ignoring speculative GPU-predicted openings (#1765).
    /// Used by irreversible structural checks (joint/cable world anchors, contraption sensors) so
    /// a later-rejected speculative blast can never permanently destroy a joint or cable.
    #[inline]
    pub fn solid_confirmed(&mut self, x: i32, y: i32, z: i32) -> bool {
        if let Some(k) = self.confirmed.get(x, y, z) { return k != 0; }
        if let Some(k) = self.blast_patch.as_ref().and_then(|p| p.get(x, y, z)) { return k != 0; }
        let key = [x >> 6, y >> 6, z >> 6];
        let slot = if key == self.last.0 {
            Some(self.last.1 as usize)
        } else if let Some(&s) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[s as usize] = self.asked;
            self.last = (key, s);
            Some(s as usize)
        } else if crate::bay::on() && !self.box_hits_col(x, z, y, y) {
            return crate::bay::solid_single(x, y, z);
        } else {
            None
        };
        let slot = slot.unwrap_or_else(|| self.slot(key));
        match &self.slots[slot] {
            Sector::Air => false,
            Sector::Solid => true,
            Sector::Bits(bits, _, _) => {
                let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                bits[i >> 6] >> (i & 63) & 1 != 0
            }
        }
    }

    #[inline]
    pub fn solid(&mut self, x: i32, y: i32, z: i32) -> bool {
        if self.predicted.may_hit(x, y, z) {
            return self.kind_no_alloc(x, y, z) != 0;
        }
        self.solid_confirmed(x, y, z)
    }

    /// A resident 64-cell row, with the same leaf exception as `stops`.
    /// Use scalar queries for cold sectors and overlays that can change a bit.
    pub(super) fn stopping_row(&self, x: i32, y: i32, z: i32) -> Option<u64> {
        let key = [x >> 6, y >> 6, z >> 6];
        if !self.predicted.is_empty() || self.confirmed.holds(&key) { return None; }
        let Some(&slot) = self.sectors.get(&key) else {
            // Support can keep a whole sector of materials without building
            // the contact bits. Read that same row directly during a large rest.
            let stops = |k: Kind| k != 0 && gives_way(material(k)) == 0.0;
            return Some(match &self.kept.get(&key)?.0 {
                Kept::Same(k) => if stops(*k) { u64::MAX } else { 0 },
                Kept::Cells(cells) => {
                    let at = at(0, (y & 63) as usize, (z & 63) as usize);
                    cells[at..at + 64].iter().enumerate().fold(0, |bits, (i, &k)| bits | ((stops(k) as u64) << i))
                }
            });
        };
        Some(match &self.slots[slot as usize] {
            Sector::Air => 0,
            Sector::Solid => u64::MAX,
            Sector::Bits(bits, fuel, coarse) => {
                let i = at(0, (y & 63) as usize, (z & 63) as usize) >> 6;
                // FUELS[0] is leaves. Other fuels stop a body.
                bits[i] & (!fuel[i] | coarse.sort[0][i] | coarse.sort[1][i])
            }
        })
    }

    /// Whether the cell is there and stops a body that goes into it: solid, and not of a stuff that gives way to it
    /// (kinds.rs `gives_way`: leaves). What a body touches, stands on and is pushed out of; `solid` is what is there.
    /// As quick as `solid`: a leaf is told by the sector's fuel bits, and an unedited Bay column asks the Bay.
    #[inline]
    pub fn stops(&mut self, x: i32, y: i32, z: i32) -> bool {
        // Solid first: in the open Bay it fills the column cache that `yields` then reads, and air asks no more.
        self.solid(x, y, z) && self.yields(x, y, z) == 0.0
    }

    /// Like [`Ground::stops`], but ignores speculative in-flight `predict_blast` spheres so
    /// `asleep_unsupported` never falsely flags sleepers before authoritative blast wakeups (#2855).
    #[inline]
    pub(crate) fn stops_unpredicted(&mut self, x: i32, y: i32, z: i32) -> bool {
        if self.predicted.is_empty() {
            return self.stops(x, y, z);
        }
        let k = self.kind_unpredicted_no_alloc(x, y, z);
        k != 0 && gives_way(material(k)) == 0.0
    }

    /// How the cell gives way to a body in it (kinds.rs `gives_way`): 0 for air and for what stops a body.
    #[inline]
    pub fn yields(&mut self, x: i32, y: i32, z: i32) -> f32 {
        if self.predicted.may_hit(x, y, z) {
            return gives_way(material(self.kind_no_alloc(x, y, z)));
        }
        if let Some(k) = self.confirmed.get(x, y, z) { return gives_way(material(k)); }
        if let Some(k) = self.blast_patch.as_ref().and_then(|p| p.get(x, y, z)) { return gives_way(material(k)); }
        let key = [x >> 6, y >> 6, z >> 6];
        let slot = if key == self.last.0 {
            self.last.1 as usize
        } else if let Some(&s) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[s as usize] = self.asked;
            self.last = (key, s);
            s as usize
        } else if crate::bay::on() && !self.box_hits_col(x, z, y, y) {
            return crate::bay::yields_single(x, y, z);
        } else {
            self.slot(key)
        };
        match &self.slots[slot] {
            Sector::Bits(_, fuel, coarse) => {
                let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                if fuel[i >> 6] >> (i & 63) & 1 == 0 {
                    return 0.0;
                }
                gives_way(FUELS[(coarse.sort[0][i >> 6] >> (i & 63) & 1 | (coarse.sort[1][i >> 6] >> (i & 63) & 1) << 1) as usize])
            }
            _ => 0.0,
        }
    }

    /// Samples a 3D strided grid of solidity flags (`0` air, `1` solid) at world cells
    /// `(ox + ix * step, oy + iy * step, oz + iz * step)` for `ix in 0..nx, iz in 0..nz, iy in 0..ny`,
    /// writing `out[ix + nx * (iz + nz * iy)]`.
    ///
    /// Iterates sector-by-sector (`64³`) so each overlapping sector is visited at most once and never
    /// touches the 512 KB `Ground::kept` cache. Unedited Bay sectors answer directly via `bay::solid_single`
    /// in column-major `(iz, ix, iy)` order to hit `SOLID_CACHE` without allocating `Sector::Bits` slots.
    pub fn sample_solid_box(
        &mut self,
        ox: i32,
        oy: i32,
        oz: i32,
        step: i32,
        nx: usize,
        ny: usize,
        nz: usize,
        out: &mut Vec<u8>,
    ) {
        out.clear();
        if step <= 0 || nx == 0 || ny == 0 || nz == 0 {
            return;
        }
        let Some(total) = nx.checked_mul(ny).and_then(|v| v.checked_mul(nz)) else {
            return;
        };
        if total > 262_144 {
            return;
        }
        if out.capacity() > 65_536 && total <= 32_768 {
            out.shrink_to(32_768);
        }
        out.resize(total, 0);

        let step64 = step as i64;
        let axis_range = |o: i32, n: usize, s: i32| -> Option<(usize, usize)> {
            let o64 = o as i64;
            let lo = (s as i64) << 6;
            let hi = lo + 63;
            if hi < o64 {
                return None;
            }
            let i0 = if lo <= o64 { 0 } else { ((lo - o64 + step64 - 1) / step64) as usize };
            let i1 = (((hi - o64) / step64) as usize).min(n - 1);
            (i0 <= i1).then_some((i0, i1))
        };

        let x_max = (ox as i64 + (nx as i64 - 1) * step64) as i32;
        let y_max = (oy as i64 + (ny as i64 - 1) * step64) as i32;
        let z_max = (oz as i64 + (nz as i64 - 1) * step64) as i32;
        let (sx0, sx1) = (ox >> 6, x_max >> 6);
        let (sy0, sy1) = (oy >> 6, y_max >> 6);
        let (sz0, sz1) = (oz >> 6, z_max >> 6);
        let plane = nx * nz;
        let bay_on = crate::bay::on();
        let mut span_cache = (i32::MIN, i32::MIN, 0i32, -1i32);

        for sy in sy0..=sy1 {
            let Some((iy0, iy1)) = axis_range(oy, ny, sy) else { continue };
            for sz in sz0..=sz1 {
                let Some((iz0, iz1)) = axis_range(oz, nz, sz) else { continue };
                for sx in sx0..=sx1 {
                    let Some((ix0, ix1)) = axis_range(ox, nx, sx) else { continue };
                    let key = [sx, sy, sz];
                    let existing = if key == self.last.0 {
                        Some(self.last.1 as usize)
                    } else if let Some(&s) = self.sectors.get(&key) {
                        self.asked = self.asked.wrapping_add(1);
                        self.sector_stamps[s as usize] = self.asked;
                        self.last = (key, s);
                        Some(s as usize)
                    } else {
                        None
                    };

                    if existing.is_none() && bay_on {
                        // A smoke grid takes only a few samples per sector. Baking a whole
                        // 64³ sector for every corner of a blast stalls the impact frame.
                        let edited = self.sector_edits.contains_key(&key)
                            || self.confirmed.holds(&key)
                            || self.blast_patch.is_some();
                        if !edited {
                            if span_cache.0 != sx || span_cache.1 != sz {
                                use crate::world_source::{StreamedPackSource, VoxelWorldSource};
                                let (first, last) = StreamedPackSource.span(sx, sz, 0);
                                span_cache = (sx, sz, first, last);
                            }
                            if sy > span_cache.3 {
                                continue;
                            }
                            if sy < span_cache.2 {
                                for iy in iy0..=iy1 {
                                    let y_off = iy * plane;
                                    for iz in iz0..=iz1 {
                                        let row = y_off + iz * nx;
                                        out[row + ix0..=row + ix1].fill(1);
                                    }
                                }
                                continue;
                            }
                            let x_lo = ox + (ix0 as i32) * step;
                            let x_hi = ox + (ix1 as i32) * step;
                            let z_lo = oz + (iz0 as i32) * step;
                            let z_hi = oz + (iz1 as i32) * step;
                            crate::bay::with_region(x_lo, z_lo, x_hi, z_hi, |region| {
                                for iz in iz0..=iz1 {
                                    let wz = oz + (iz as i32) * step;
                                    let z_off = iz * nx;
                                    for ix in ix0..=ix1 {
                                        let wx = ox + (ix as i32) * step;
                                        let col_off = z_off + ix;
                                        region.eval_column(wx, wz, |q| {
                                            for iy in iy0..=iy1 {
                                                let wy = oy + (iy as i32) * step;
                                                out[iy * plane + col_off] = (q.kind(wy) != 0) as u8;
                                            }
                                        });
                                    }
                                }
                            });
                            continue;
                        }
                        // Edited sector: column-major order keeps `bay::SOLID_CACHE` hot for every vertical sample.
                        for iz in iz0..=iz1 {
                            let wz = oz + (iz as i32) * step;
                            let z_off = iz * nx;
                            for ix in ix0..=ix1 {
                                let wx = ox + (ix as i32) * step;
                                let col_off = z_off + ix;
                                for iy in iy0..=iy1 {
                                    let wy = oy + (iy as i32) * step;
                                    out[iy * plane + col_off] = self.solid_no_alloc(wx, wy, wz) as u8;
                                }
                            }
                        }
                        continue;
                    }

                    let slot = existing.unwrap_or_else(|| self.slot(key));
                    match &self.slots[slot] {
                        Sector::Air => {}
                        Sector::Solid => {
                            for iy in iy0..=iy1 {
                                let y_off = iy * plane;
                                for iz in iz0..=iz1 {
                                    let row = y_off + iz * nx;
                                    out[row + ix0..=row + ix1].fill(1);
                                }
                            }
                        }
                        Sector::Bits(bits, _, _) => {
                            for iy in iy0..=iy1 {
                                let ly = ((oy + (iy as i32) * step) & 63) as usize;
                                let y_off = iy * plane;
                                for iz in iz0..=iz1 {
                                    let lz = ((oz + (iz as i32) * step) & 63) as usize;
                                    let row = y_off + iz * nx;
                                    for ix in ix0..=ix1 {
                                        let lx = ((ox + (ix as i32) * step) & 63) as usize;
                                        let i = at(lx, ly, lz);
                                        if (bits[i >> 6] >> (i & 63)) & 1 != 0 {
                                            out[row + ix] = 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// Whether the cell is there and is of something that burns. As quick as `solid`: a fire asks it of every neighbour.
    #[inline]
    pub fn fuel(&mut self, x: i32, y: i32, z: i32) -> bool {
        if let Some(k) = self.blast_patch.as_ref().and_then(|p| p.get(x, y, z)) { return burns(material(k)).0 != 0; }
        let slot = self.slot([x >> 6, y >> 6, z >> 6]);
        match &self.slots[slot] {
            Sector::Bits(_, fuel, _) => {
                let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                fuel[i >> 6] >> (i & 63) & 1 != 0
            }
            _ => false,
        }
    }

    /// What the cell is made of, if it is there and is of something that burns; nothing (0) if not. As quick as
    /// `fuel`. A fire asked `kind` of each neighbour that could burn, and a street on fire burns in more sectors than
    /// are kept whole: while it also came down, every such asking made a sector again from thousands of edits, and
    /// one call of the solver took 9 to 15 s.
    #[inline]
    pub fn fuel_stuff(&mut self, x: i32, y: i32, z: i32) -> u8 {
        if let Some(k) = self.blast_patch.as_ref().and_then(|p| p.get(x, y, z)) { return if burns(material(k)).0 != 0 { material(k) } else { 0 }; }
        if !self.fuel(x, y, z) {
            return 0;
        }
        let slot = self.slot([x >> 6, y >> 6, z >> 6]);
        let Sector::Bits(_, _, coarse) = &self.slots[slot] else { return 0 };
        let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
        FUELS[(coarse.sort[0][i >> 6] >> (i & 63) & 1 | (coarse.sort[1][i >> 6] >> (i & 63) & 1) << 1) as usize]
    }

    /// Scans `self.sector_edits[&key]` in reverse for the latest edit writing `(cx, cy, cz)`,
    /// returning `(Some((pos_in_indices, kind)), saw_later_blast)`, `(None, saw_any_blast)`, or
    /// `None` when an active `Edit::Fine` covers `(cx, cy, cz)` while `self.scratch.finer` is on
    /// and the caller must fall back to full-sector evaluation.
    #[inline]
    pub(super) fn eval_edits_at(&self, cx: i32, cy: i32, cz: i32, key: [i32; 3], respect_fine: bool) -> Option<(Option<(usize, Kind)>, bool)> {
        self.eval_edits_before(cx, cy, cz, key, usize::MAX, respect_fine)
    }

    /// As `eval_edits_at`, of the sector's first `before` edits only.
    #[inline]
    pub(super) fn eval_edits_before(&self, cx: i32, cy: i32, cz: i32, key: [i32; 3], before: usize, respect_fine: bool) -> Option<(Option<(usize, Kind)>, bool)> {
        let Some(indices) = self.sector_edits.get(&key) else {
            return Some((None, false));
        };
        let mut saw_blast = false;
        for (pos, &idx) in indices.iter().enumerate().take(before).rev() {
            let i = idx as usize;
            let (lo, hi) = self.boxes[i];
            if cx < lo[0] || cx >= hi[0] || cy < lo[1] || cy >= hi[1] || cz < lo[2] || cz >= hi[2] {
                continue;
            }
            match &self.edits[i] {
                Edit::Runs(runs) | Edit::Rows(runs) => {
                    if let Some(k) = self.run_index[i].find(runs, cx, cy, cz) {
                        return Some((Some((pos, k)), saw_blast));
                    }
                }
                Edit::Boxes(boxes) => {
                    if let Some(bx) = boxes.iter().rev().find(|b| {
                        b.x0 <= cx && cx < b.x1 && b.y0 <= cy && cy < b.y1 && b.z0 <= cz && cz < b.z1
                    }) {
                        return Some((Some((pos, crate::scratch::plain(bx.kind))), saw_blast));
                    }
                }
                Edit::Ball { centre, radius, kind: 0 } => {
                    if *radius > 0 {
                        let reach = (*radius as i64) * 44 / 16 + 1;
                        let dx = (cx as i64).saturating_sub(centre[0] as i64);
                        let dy = (cy as i64).saturating_sub(centre[1] as i64);
                        let dz = (cz as i64).saturating_sub(centre[2] as i64);
                        let d2 = dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy)).saturating_add(dz.saturating_mul(dz));
                        if d2 <= reach.saturating_mul(reach) {
                            saw_blast = true;
                        }
                    }
                }
                Edit::Ball { centre, radius, kind } => {
                    if *radius >= 0 {
                        let dx = (cx as i64).saturating_sub(centre[0] as i64);
                        let dy = (cy as i64).saturating_sub(centre[1] as i64);
                        let dz = (cz as i64).saturating_sub(centre[2] as i64);
                        let r = *radius as i64;
                        let d2 = dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy)).saturating_add(dz.saturating_mul(dz));
                        if d2 <= r.saturating_mul(r) {
                            return Some((Some((pos, crate::scratch::plain(*kind))), saw_blast));
                        }
                    }
                }
                Edit::Fine(..) => {
                    if respect_fine && self.scratch.finer {
                        return None;
                    }
                }
            }
        }
        Some((None, saw_blast))
    }

    /// Applies any blasts at `sector_edits[&key][start_pos..]` to a non-air cell `(cx, cy, cz)` of `kind`.
    #[inline]
    pub(super) fn apply_blasts_at(&self, cx: i32, cy: i32, cz: i32, key: [i32; 3], start_pos: usize, k: Kind) -> Kind {
        let Some(indices) = self.sector_edits.get(&key) else {
            return k;
        };
        for &idx in &indices[start_pos..] {
            let i = idx as usize;
            let (lo, hi) = self.boxes[i];
            if cx < lo[0] || cx >= hi[0] || cy < lo[1] || cy >= hi[1] || cz < lo[2] || cz >= hi[2] {
                continue;
            }
            if let Edit::Ball { centre, radius, kind: 0 } = &self.edits[i] {
                if *radius > 0 {
                    let bb = crate::scratch::BlastBounds::new(*centre, *radius, crate::scratch::lumps(centre));
                    let dx = (cx as i64).saturating_sub(centre[0] as i64);
                    let dy = (cy as i64).saturating_sub(centre[1] as i64);
                    let dz = (cz as i64).saturating_sub(centre[2] as i64);
                    let d2 = dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy)).saturating_add(dz.saturating_mul(dz));
                    if bb.hits(cx as i64, cy as i64, cz as i64, d2, k) {
                        return 0;
                    }
                }
            }
        }
        k
    }

    /// What the cell is made of, without allocating or evicting 512 KB `Ground::kept` sectors (#307).
    /// On unedited procedural town columns, treats the top surface and its unedited 1-cell street riser face (`cy == g - 1`
    /// while `y = g` above it is unedited) as `city::top` so tilted suspension rays never drop to subsurface `EARTH`, while
    /// crater floors exposed by clearing `y = g` read `EARTH` consistently whether `kept` is warm or cold.
    /// Otherwise reads warm `self.kept` when present, or evaluates edits in `sector_edits[key]` via `RunIndex`
    /// before falling back to the procedural surface.
    pub(crate) fn live_kind_no_alloc(&mut self, cx: i32, cy: i32, cz: i32) -> Kind {
        let bay = crate::bay::on();
        let key = [cx >> 6, cy >> 6, cz >> 6];
        if bay {
            return self.kind_no_alloc(cx, cy, cz);
        }
        if let Some(k) = self.confirmed.get(cx, cy, cz) {
            return if k != 0 && self.predicted.carves(cx, cy, cz, k) { 0 } else { k };
        }
        let has_col_edit = self.box_hits_col(cx, cz, cy, cy);
        if !has_col_edit {
            let g = crate::city::ground(cx, cz);
            if cy > g + 2 {
                return crate::kinds::kind(CONCRETE, crate::kinds::OWN);
            }
            if cy >= g {
                return crate::city::top(cx, cz);
            }
            // A 1-cell street riser face (`cy == g - 1`) counts as street surface only when the surface cell `(cx, g, cz)`
            // directly above it is still unedited; when an edit or blast clears `y = g`, the exposed crater floor is `EARTH`.
            if cy == g - 1 && !self.box_hits_col(cx, cz, g, g) {
                return crate::city::top(cx, cz);
            }
        }
        if let Some(kept) = self.kept.get_mut(&key) {
            self.asked = self.asked.wrapping_add(1);
            kept.1 = self.asked;
            return match &kept.0 {
                Kept::Same(kind) => *kind,
                Kept::Cells(cells) => cells[at((cx & 63) as usize, (cy & 63) as usize, (cz & 63) as usize)],
            };
        }
        let (base, saw_blast) = if has_col_edit {
            self.eval_edits_at(cx, cy, cz, key, false).unwrap_or((None, false))
        } else {
            (None, false)
        };
        let (start_pos, k) = match base {
            Some((pos, kind)) => (pos + 1, kind),
            None => {
                let g = crate::city::ground(cx, cz);
                let proc_kind = if cy > g + 2 {
                    crate::kinds::kind(CONCRETE, crate::kinds::OWN)
                } else if cy >= g {
                    crate::city::top(cx, cz)
                } else {
                    crate::kinds::kind(EARTH, crate::kinds::OWN)
                };
                (0, proc_kind)
            }
        };
        if saw_blast && k != 0 {
            self.apply_blasts_at(cx, cy, cz, key, start_pos, k)
        } else {
            k
        }
    }

    /// Read one kept brick with one sector lookup. Confirmations and predicted
    /// openings must still take precedence over the cached sector.
    pub(crate) fn structural_brick(&mut self, [x, y, z]: [i32; 3]) -> [Kind; 64] {
        let key = [x >> 6, y >> 6, z >> 6];
        if (x | y | z) & 3 == 0 && !self.confirmed.holds(&key) && self.predicted.is_empty()
            && let Some((sector, stamp)) = self.kept.get_mut(&key)
        {
            self.asked = self.asked.wrapping_add(1);
            *stamp = self.asked;
            return match sector {
                Kept::Same(kind) => [*kind; 64],
                Kept::Cells(cells) => {
                    let base = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                    std::array::from_fn(|i| cells[base + at(i & 3, i >> 4, (i >> 2) & 3)])
                }
            };
        }
        std::array::from_fn(|i| self.kind_no_alloc(x + (i & 3) as i32, y + (i >> 4) as i32, z + ((i >> 2) & 3) as i32))
    }

    /// Exact single-cell kind query that never builds or evicts 262,144-cell `Ground::kept` sectors in Bay mode.
    /// Used by main-thread FFI (`world_kind`) and perception/acoustics rays (`VoxelQuery`) so querying across
    /// many edited sectors (e.g. walk-in storefront shells on phones where `keep_limit == 8`) stays allocation-free
    /// and never thrashes `fill_of`. Falls back to `kind` in non-Bay procedural town mode.
    #[inline]
    pub fn kind_no_alloc(&mut self, x: i32, y: i32, z: i32) -> Kind {
        let k = self.kind_unpredicted_no_alloc(x, y, z);
        if k != 0 && self.predicted.carves(x, y, z, k) { 0 } else { k }
    }

    /// Distant (> 20 m) variant of `kind_no_alloc` that avoids synchronously building unbuilt Bay houses (#2855).
    #[inline]
    pub fn kind_no_alloc_distant(&mut self, x: i32, y: i32, z: i32) -> Kind {
        let k = self.kind_over_bay(x, y, z, || crate::bay::kind_single_distant(x, y, z));
        if k != 0 && self.predicted.carves(x, y, z, k) { 0 } else { k }
    }

    #[inline]
    pub(crate) fn kind_unpredicted_no_alloc(&mut self, x: i32, y: i32, z: i32) -> Kind {
        self.kind_over_bay(x, y, z, || crate::bay::kind_single(x, y, z))
    }

    /// `kind_unpredicted_no_alloc`, told what the unedited Bay has there by whoever read its column already.
    #[inline]
    fn kind_over_bay(&mut self, x: i32, y: i32, z: i32, bay: impl FnOnce() -> Kind) -> Kind {
        if let Some(k) = self.confirmed.get(x, y, z) { return k; }
        if let Some(k) = self.blast_patch.as_ref().and_then(|p| p.get(x, y, z)) { return k; }
        let key = [x >> 6, y >> 6, z >> 6];
        if let Some(kept) = self.kept.get_mut(&key) {
            self.asked = self.asked.wrapping_add(1);
            kept.1 = self.asked;
            return match &kept.0 {
                Kept::Same(kind) => *kind,
                Kept::Cells(cells) => cells[at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize)],
            };
        }
        let slot = if key == self.last.0 {
            Some(self.last.1 as usize)
        } else if let Some(&s) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[s as usize] = self.asked;
            self.last = (key, s);
            Some(s as usize)
        } else {
            None
        };
        if let Some(s) = slot {
            match &self.slots[s] {
                Sector::Air => return 0,
                Sector::Bits(bits, _, _) => {
                    let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                    if bits[i >> 6] >> (i & 63) & 1 == 0 {
                        return 0;
                    }
                }
                Sector::Solid => {}
            }
        }
        if !crate::bay::on() {
            return self.kind_unpredicted(x, y, z);
        }
        if !self.sector_edits.contains_key(&key) {
            return bay();
        }
        let Some((base, saw_blast)) = self.eval_edits_at(x, y, z, key, true) else {
            return self.kind_unpredicted(x, y, z);
        };
        let (start_pos, k) = match base {
            Some((pos, kind)) => (pos + 1, kind),
            None => (0, bay()),
        };
        if saw_blast && k != 0 {
            self.apply_blasts_at(x, y, z, key, start_pos, k)
        } else {
            k
        }
    }

    /// Exact single-cell solidity query that never builds 262,144-cell `Sector::Bits` slots in Bay mode.
    /// Reads warm `sectors`/`kept` first, then evaluates overlapping edits via `RunIndex` and falls back to
    /// `bay::solid_single` (only calling `bay::kind_single` when a blast covers the cell). Falls back to `solid`
    /// in non-Bay procedural town mode.
    #[inline]
    pub fn solid_no_alloc(&mut self, x: i32, y: i32, z: i32) -> bool {
        if self.predicted.may_hit(x, y, z) {
            return self.kind_no_alloc(x, y, z) != 0;
        }
        if let Some(k) = self.confirmed.get(x, y, z) { return k != 0; }
        let key = [x >> 6, y >> 6, z >> 6];
        let slot = if key == self.last.0 {
            Some(self.last.1 as usize)
        } else if let Some(&s) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[s as usize] = self.asked;
            self.last = (key, s);
            Some(s as usize)
        } else {
            None
        };
        if let Some(slot) = slot {
            return match &self.slots[slot] {
                Sector::Air => false,
                Sector::Solid => true,
                Sector::Bits(bits, _, _) => {
                    let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                    bits[i >> 6] >> (i & 63) & 1 != 0
                }
            };
        }
        if !crate::bay::on() {
            return self.solid(x, y, z);
        }
        if let Some(kept) = self.kept.get_mut(&key) {
            self.asked = self.asked.wrapping_add(1);
            kept.1 = self.asked;
            return match &kept.0 {
                Kept::Same(kind) => *kind != 0,
                Kept::Cells(cells) => cells[at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize)] != 0,
            };
        }
        if !self.sector_edits.contains_key(&key) {
            return crate::bay::solid_single(x, y, z);
        }
        let Some((base, saw_blast)) = self.eval_edits_at(x, y, z, key, true) else {
            return self.solid(x, y, z);
        };
        if !saw_blast {
            return match base {
                Some((_, kind)) => kind != 0,
                None => crate::bay::solid_single(x, y, z),
            };
        }
        let (start_pos, k) = match base {
            Some((pos, kind)) => (pos + 1, kind),
            None => (0, crate::bay::kind_single(x, y, z)),
        };
        k != 0 && self.apply_blasts_at(x, y, z, key, start_pos, k) != 0
    }

    #[inline]
    fn unedited_bay_span(&self, x: i32, z: i32, y0: i32, y1: i32) -> bool {
        if !crate::bay::on()
            || self.blast_patch.is_some()
            || self.predicted.touches_box([x, y0, z], [x, y1, z])
        {
            return false;
        }
        let sx = x >> 6;
        let sz = z >> 6;
        let sy0 = y0 >> 6;
        let sy1 = y1 >> 6;
        for sy in sy0..=sy1 {
            let key = [sx, sy, sz];
            if self.confirmed.holds(&key)
                || self.kept.contains_key(&key)
                || self.sector_edits.contains_key(&key)
            {
                return false;
            }
        }
        true
    }

    /// Exact ECMAScript `Math.round` (half toward `+Infinity`) without the `0.49999999999999994 + 0.5 == 1.0` drift.
    #[inline]
    pub(crate) fn js_round(v: f64) -> i32 {
        if !v.is_finite() {
            return 0;
        }
        let f = v.floor();
        let r = if v - f >= 0.5 { f + 1.0 } else { f };
        r as i32
    }

    /// Batched pedestrian clearance check matching `pedVoxelBlocked(px, fy, pz, pad)` bit-for-bit (#2120):
    /// checks the center column across `fy + 3..=fy + 17`, then the 4 cardinal `±pad` columns at
    /// `fy + 6, fy + 12, fy + 16`. Uses `bay::solid_column_range`/`solid_column_3` on unedited Bay columns
    /// and `kind_no_alloc` on edited or non-Bay columns without crossing JS↔Wasm 27 times per point.
    #[inline]
    pub fn ped_blocked(&mut self, px: f64, fy: i32, pz: f64, pad: f64) -> bool {
        let ix = Self::js_round(px);
        let iz = Self::js_round(pz);
        let y0 = fy.saturating_add(3);
        let y1 = fy.saturating_add(17);
        let center_blocked = if self.unedited_bay_span(ix, iz, y0, y1) {
            crate::bay::solid_column_range(ix, iz, y0, y1)
        } else {
            (y0..=y1).any(|y| self.kind_no_alloc(ix, y, iz) != 0)
        };
        if center_blocked {
            return true;
        }
        if pad > 0.0 && pad.is_finite() {
            let py0 = fy.saturating_add(6);
            let py1 = fy.saturating_add(12);
            let py2 = fy.saturating_add(16);
            for (ox, oz) in [(pad, 0.0), (-pad, 0.0), (0.0, pad), (0.0, -pad)] {
                let sx = Self::js_round(px + ox);
                let sz = Self::js_round(pz + oz);
                if sx == ix && sz == iz {
                    continue;
                }
                let side_blocked = if self.unedited_bay_span(sx, sz, py0, py2) {
                    crate::bay::solid_column_3(sx, sz, py0, py1, py2)
                } else {
                    self.kind_no_alloc(sx, py0, sz) != 0
                        || self.kind_no_alloc(sx, py1, sz) != 0
                        || self.kind_no_alloc(sx, py2, sz) != 0
                };
                if side_blocked {
                    return true;
                }
            }
        }
        false
    }

    /// What the cell is made of. Slower than `solid`: its sector is made whole, and the last few asked about are kept.
    /// In unedited Bay columns, answers directly from the single column without building a 262,144-cell sector (#73).
    pub fn kind(&mut self, x: i32, y: i32, z: i32) -> Kind {
        let k = self.kind_unpredicted(x, y, z);
        if k != 0 && self.predicted.carves(x, y, z, k) { 0 } else { k }
    }

    fn kind_unpredicted(&mut self, x: i32, y: i32, z: i32) -> Kind {
        if let Some(k) = self.confirmed.get(x, y, z) { return k; }
        if let Some(k) = self.blast_patch.as_ref().and_then(|p| p.get(x, y, z)) { return k; }
        let key = [x >> 6, y >> 6, z >> 6];
        let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
        if let Some(kept) = self.kept.get_mut(&key) {
            self.asked += 1;
            kept.1 = self.asked;
            return match &kept.0 {
                Kept::Same(kind) => *kind,
                Kept::Cells(cells) => cells[i],
            };
        }
        if crate::bay::on() && !self.box_hits_col(x, z, y, y) {
            return crate::bay::kind_single(x, y, z);
        }
        self.keep(key);
        match &self.kept[&key].0 {
            Kept::Same(kind) => *kind,
            Kept::Cells(cells) => cells[i],
        }
    }

    /// Top solid cell + 1 at or below `y` within `depth` cells (edits and all), or `i32::MIN` if none (#73).
    pub fn under(&mut self, x: i32, y: i32, z: i32, depth: i32) -> i32 {
        if crate::bay::on() && !self.box_hits_col(x, z, y - depth, y) {
            return crate::bay::under(x, y, z, depth);
        }
        let end = y - depth;
        let mut at = y;
        while at > end {
            if self.solid_no_alloc(x, at, z) {
                return at + 1;
            }
            at -= 1;
        }
        i32::MIN
    }

    /// Fast zero-allocation 3D Amanatides-Woo DDA line-of-sight check between world cell points `a` and `b`.
    /// Returns `true` when no opaque solid voxel lies strictly between `a` and `b`, treating air (`0`),
    /// water (`WATER`), glass (`GLASS`), and foliage (`LEAVES`) as transparent. Uses cached sector bitmasks
    /// and unedited column fast paths with zero heap allocations.
    pub fn world_los(&mut self, a: [f32; 3], b: [f32; 3]) -> bool {
        if !a[0].is_finite()
            || !a[1].is_finite()
            || !a[2].is_finite()
            || !b[0].is_finite()
            || !b[1].is_finite()
            || !b[2].is_finite()
        {
            return false;
        }
        let mut ix = a[0].floor() as i32;
        let mut iy = a[1].floor() as i32;
        let mut iz = a[2].floor() as i32;
        let ex = b[0].floor() as i32;
        let ey = b[1].floor() as i32;
        let ez = b[2].floor() as i32;
        if ix == ex && iy == ey && iz == ez {
            return true;
        }
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        let dz = b[2] - a[2];
        let axis = |origin: f32, delta: f32, cell: i32| -> (i32, f32, f32) {
            if delta.abs() < 1e-8 {
                return (0, f32::INFINITY, f32::INFINITY);
            }
            let inv = 1.0 / delta.abs();
            if delta > 0.0 {
                (1, inv, ((cell + 1) as f32 - origin) * inv)
            } else {
                (-1, inv, (origin - cell as f32) * inv)
            }
        };
        let (step_x, t_delta_x, mut t_max_x) = axis(a[0], dx, ix);
        let (step_y, t_delta_y, mut t_max_y) = axis(a[1], dy, iy);
        let (step_z, t_delta_z, mut t_max_z) = axis(a[2], dz, iz);

        let max_steps = ((ex - ix).abs() + (ey - iy).abs() + (ez - iz).abs()).clamp(1, 16_384);
        let bay_on = crate::bay::on();
        let mut steps = 0i32;
        // Cache the current sector column's conservative vertical span `(sx, sz, first, last)` so sky-bound
        // rays skip open-air sectors above roofs/landmarks/bridges without per-cell `bay::kind_single` calls.
        let mut col_span = (i32::MIN, i32::MIN, 0i32, -1i32);
        // Single-column local `air_above` cache so slanted & vertical sky rays stepping vertically within the
        // same unedited Bay `(ix, iz)` column skip repeated `bay::kind_single*` lookups (#2855).
        let mut last_air = (i32::MIN, i32::MIN, i32::MAX);

        #[inline(always)]
        #[allow(clippy::too_many_arguments)]
        fn step_dda(
            ix: &mut i32, iy: &mut i32, iz: &mut i32,
            ex: i32, ey: i32, ez: i32,
            step_x: i32, step_y: i32, step_z: i32,
            t_delta_x: f32, t_delta_y: f32, t_delta_z: f32,
            t_max_x: &mut f32, t_max_y: &mut f32, t_max_z: &mut f32,
        ) -> bool {
            let t_enter;
            if *t_max_x <= *t_max_y && *t_max_x <= *t_max_z {
                t_enter = *t_max_x;
                *ix += step_x;
                *t_max_x += t_delta_x;
            } else if *t_max_y <= *t_max_z {
                t_enter = *t_max_y;
                *iy += step_y;
                *t_max_y += t_delta_y;
            } else {
                t_enter = *t_max_z;
                *iz += step_z;
                *t_max_z += t_delta_z;
            }
            t_enter >= 1.0 || (*ix == ex && *iy == ey && *iz == ez)
        }

        if step_dda(
            &mut ix, &mut iy, &mut iz,
            ex, ey, ez,
            step_x, step_y, step_z,
            t_delta_x, t_delta_y, t_delta_z,
            &mut t_max_x, &mut t_max_y, &mut t_max_z,
        ) {
            return true;
        }
        steps += 1;

        while steps < max_steps {
            let key = [ix >> 6, iy >> 6, iz >> 6];
            let cached_slot = if key == self.last.0 {
                Some(self.last.1 as usize)
            } else if let Some(&s) = self.sectors.get(&key) {
                self.asked = self.asked.wrapping_add(1);
                self.sector_stamps[s as usize] = self.asked;
                self.last = (key, s);
                Some(s as usize)
            } else {
                None
            };

            if let Some(slot) = cached_slot {
                match &self.slots[slot] {
                    Sector::Air => {
                        if (ex >> 6) == key[0] && (ey >> 6) == key[1] && (ez >> 6) == key[2] {
                            return true;
                        }
                        while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                            if step_dda(
                                &mut ix, &mut iy, &mut iz,
                                ex, ey, ez,
                                step_x, step_y, step_z,
                                t_delta_x, t_delta_y, t_delta_z,
                                &mut t_max_x, &mut t_max_y, &mut t_max_z,
                            ) {
                                return true;
                            }
                            steps += 1;
                        }
                        continue;
                    }
                    Sector::Solid => return false,
                    Sector::Bits(..) => {
                        while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                            let is_solid = match &self.slots[slot] {
                                Sector::Bits(bits, _, _) => {
                                    let i = at((ix & 63) as usize, (iy & 63) as usize, (iz & 63) as usize);
                                    bits[i >> 6] >> (i & 63) & 1 != 0
                                }
                                _ => false,
                            };
                            if is_solid {
                                let k = self.kind_no_alloc(ix, iy, iz);
                                if !matches!(material(k), 0 | WATER | GLASS | LEAVES) {
                                    return false;
                                }
                            }
                            if step_dda(
                                &mut ix, &mut iy, &mut iz,
                                ex, ey, ez,
                                step_x, step_y, step_z,
                                t_delta_x, t_delta_y, t_delta_z,
                                &mut t_max_x, &mut t_max_y, &mut t_max_z,
                            ) {
                                return true;
                            }
                            steps += 1;
                        }
                        continue;
                    }
                }
            }

            if bay_on {
                if let Some(kept) = self.kept.get_mut(&key) {
                    self.asked = self.asked.wrapping_add(1);
                    kept.1 = self.asked;
                    match &kept.0 {
                        Kept::Same(k) => {
                            if !matches!(material(*k), 0 | WATER | GLASS | LEAVES) {
                                return false;
                            }
                            if (ex >> 6) == key[0] && (ey >> 6) == key[1] && (ez >> 6) == key[2] {
                                return true;
                            }
                            while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                                if step_dda(
                                    &mut ix, &mut iy, &mut iz,
                                    ex, ey, ez,
                                    step_x, step_y, step_z,
                                    t_delta_x, t_delta_y, t_delta_z,
                                    &mut t_max_x, &mut t_max_y, &mut t_max_z,
                                ) {
                                    return true;
                                }
                                steps += 1;
                            }
                            continue;
                        }
                        Kept::Cells(cells) => {
                            while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                                let k = cells[at((ix & 63) as usize, (iy & 63) as usize, (iz & 63) as usize)];
                                if !matches!(material(k), 0 | WATER | GLASS | LEAVES) {
                                    return false;
                                }
                                if step_dda(
                                    &mut ix, &mut iy, &mut iz,
                                    ex, ey, ez,
                                    step_x, step_y, step_z,
                                    t_delta_x, t_delta_y, t_delta_z,
                                    &mut t_max_x, &mut t_max_y, &mut t_max_z,
                                ) {
                                    return true;
                                }
                                steps += 1;
                            }
                            continue;
                        }
                    }
                }
                if !self.sector_edits.contains_key(&key) && !self.confirmed.holds(&key) {
                    if col_span.0 != key[0] || col_span.1 != key[2] {
                        use crate::world_source::{StreamedPackSource, VoxelWorldSource};
                        let (first, last) = StreamedPackSource.span(key[0], key[2], 0);
                        col_span = (key[0], key[2], first, last);
                    }
                    let (first, last) = (col_span.2, col_span.3);
                    if key[1] > last {
                        if (ex >> 6) == key[0] && (ey >> 6) == key[1] && (ez >> 6) == key[2] {
                            return true;
                        }
                        while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                            if step_dda(
                                &mut ix, &mut iy, &mut iz,
                                ex, ey, ez,
                                step_x, step_y, step_z,
                                t_delta_x, t_delta_y, t_delta_z,
                                &mut t_max_x, &mut t_max_y, &mut t_max_z,
                            ) {
                                return true;
                            }
                            steps += 1;
                        }
                        continue;
                    }
                    if key[1] < first {
                        return false;
                    }
                    while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                        let skip_col_air = step_y > 0 && ix == last_air.0 && iz == last_air.1 && iy > last_air.2;
                        if !skip_col_air {
                            // Never invoke synchronous `House::build` from visibility/sky-cover LOS rays; built houses
                            // and edited sectors remain exact while unbuilt lots resolve in O(1) (#2855).
                            let k = crate::bay::kind_single_distant(ix, iy, iz);
                            if !matches!(material(k), 0 | WATER | GLASS | LEAVES) {
                                return false;
                            }
                            if step_y > 0 && (ix != last_air.0 || iz != last_air.1) {
                                if let Some(air_above) = crate::bay::cached_air_above(ix, iz) {
                                    last_air = (ix, iz, air_above);
                                }
                            }
                        }
                        if step_x == 0 && step_z == 0 && step_y > 0 {
                            let air_above = if ix == last_air.0 && iz == last_air.1 {
                                Some(last_air.2)
                            } else {
                                crate::bay::cached_air_above(ix, iz)
                            };
                            if let Some(air_above) = air_above {
                                if iy > air_above {
                                    let sector_end = ((key[1] + 1) << 6) - 1;
                                    if ey <= sector_end && ex == ix && ez == iz {
                                        return true;
                                    }
                                    let jump = (sector_end + 1 - iy).max(1);
                                    iy += jump;
                                    t_max_y += t_delta_y * jump as f32;
                                    steps += jump;
                                    if t_max_y - t_delta_y >= 1.0 || (ix == ex && iy == ey && iz == ez) {
                                        return true;
                                    }
                                    break;
                                }
                            }
                        }
                        if step_dda(
                            &mut ix, &mut iy, &mut iz,
                            ex, ey, ez,
                            step_x, step_y, step_z,
                            t_delta_x, t_delta_y, t_delta_z,
                            &mut t_max_x, &mut t_max_y, &mut t_max_z,
                        ) {
                            return true;
                        }
                        steps += 1;
                    }
                    continue;
                }
            } else if !self.sector_edits.contains_key(&key) && !self.confirmed.holds(&key) {
                let (first, last) = city::span(key[0], key[2], 0);
                if key[1] > last {
                    if (ex >> 6) == key[0] && (ey >> 6) == key[1] && (ez >> 6) == key[2] {
                        return true;
                    }
                    while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                        if step_dda(
                            &mut ix, &mut iy, &mut iz,
                            ex, ey, ez,
                            step_x, step_y, step_z,
                            t_delta_x, t_delta_y, t_delta_z,
                            &mut t_max_x, &mut t_max_y, &mut t_max_z,
                        ) {
                            return true;
                        }
                        steps += 1;
                    }
                    continue;
                }
                if key[1] < first {
                    return false;
                }
            }

            while steps < max_steps && (ix >> 6) == key[0] && (iy >> 6) == key[1] && (iz >> 6) == key[2] {
                if bay_on {
                    let k = self.kind_no_alloc(ix, iy, iz);
                    if !matches!(material(k), 0 | WATER | GLASS | LEAVES) {
                        return false;
                    }
                } else if self.solid_no_alloc(ix, iy, iz) {
                    let k = self.kind_no_alloc(ix, iy, iz);
                    if !matches!(material(k), 0 | WATER | GLASS | LEAVES) {
                        return false;
                    }
                }
                if step_dda(
                    &mut ix, &mut iy, &mut iz,
                    ex, ey, ez,
                    step_x, step_y, step_z,
                    t_delta_x, t_delta_y, t_delta_z,
                    &mut t_max_x, &mut t_max_y, &mut t_max_z,
                ) {
                    return true;
                }
                steps += 1;
            }
        }
        true
    }

    /// Conservative O(1) check that an entire 64³ sector `key` is guaranteed air (`Kind == 0`) with no
    /// edits, confirmed cells, or active blast patches. Used by acoustic DDA rays to skip open-sky sectors.
    #[inline]
    pub(crate) fn is_sector_air(&mut self, key: [i32; 3], span_cache: &mut (i32, i32, i32, i32)) -> bool {
        if self.confirmed.holds(&key) || self.blast_patch.is_some() {
            return false;
        }
        let cached_slot = if key == self.last.0 {
            Some(self.last.1 as usize)
        } else if let Some(&s) = self.sectors.get(&key) {
            self.asked = self.asked.wrapping_add(1);
            self.sector_stamps[s as usize] = self.asked;
            self.last = (key, s);
            Some(s as usize)
        } else {
            None
        };
        if let Some(slot) = cached_slot {
            return matches!(self.slots[slot], Sector::Air);
        }
        if let Some(kept) = self.kept.get(&key) {
            return matches!(kept.0, Kept::Same(0));
        }
        if self.sector_edits.contains_key(&key) {
            return false;
        }
        if span_cache.0 != key[0] || span_cache.1 != key[2] {
            let (first, last) = if crate::bay::on() {
                use crate::world_source::{StreamedPackSource, VoxelWorldSource};
                StreamedPackSource.span(key[0], key[2], 0)
            } else {
                city::span(key[0], key[2], 0)
            };
            *span_cache = (key[0], key[2], first, last);
        }
        key[1] > span_cache.3
    }

    /// Returns the cached conservative `air_above` Y ceiling for `(x, z)` when `key` is an unedited,
    /// unmaterialized Bay sector with no active blast patch (#2855).
    #[inline]
    pub(crate) fn unedited_air_above(&self, key: [i32; 3], x: i32, z: i32) -> Option<i32> {
        if !crate::bay::on()
            || self.blast_patch.is_some()
            || self.confirmed.holds(&key)
            || self.sector_edits.contains_key(&key)
            || self.sectors.contains_key(&key)
            || self.kept.contains_key(&key)
        {
            return None;
        }
        crate::bay::cached_air_above(x, z)
    }

    #[inline]
    fn eye_stands(&mut self, x: i32, y: i32, z: i32) -> bool {
        let m = material(self.kind_no_alloc(x, y, z));
        m != 0 && m != WATER && m != LEAVES
    }

    /// Single-call camera clearance ray matching `engine/page/eye.ts` `clearWay`:
    /// marches from `head` along `off` (`CLEAR = 3`, step `0.85` cells, deduplicating integer cells),
    /// then pulls back until all 6 axis neighbors at ±2 cells are clear (treating air, water, and leaves as passable).
    pub fn world_clear_way(&mut self, head: [f64; 3], off: [f64; 3]) -> f64 {
        let [hx, hy, hz] = head;
        let [ox, oy, oz] = off;
        if !hx.is_finite()
            || !hy.is_finite()
            || !hz.is_finite()
            || !ox.is_finite()
            || !oy.is_finite()
            || !oz.is_finite()
        {
            return 1.0;
        }
        const CLEAR: f64 = 3.0;
        let far = (ox * ox + oy * oy + oz * oz).sqrt();
        let mut free = 1.0f64;
        if far > 0.0 {
            let inv_far = 1.0 / far;
            let (ux, uy, uz) = (ox * inv_far, oy * inv_far, oz * inv_far);
            let mut last_x = i32::MAX;
            let mut last_y = i32::MAX;
            let mut last_z = i32::MAX;
            let mut s = 1.0f64;
            let end = (far + CLEAR).min(4096.0);
            while s <= end {
                let ix = (hx + ux * s).floor() as i32;
                let iy = (hy + uy * s).floor() as i32;
                let iz = (hz + uz * s).floor() as i32;
                if ix != last_x || iy != last_y || iz != last_z {
                    last_x = ix;
                    last_y = iy;
                    last_z = iz;
                    if self.eye_stands(ix, iy, iz) {
                        free = (s - CLEAR).max(0.0) * inv_far;
                        break;
                    }
                }
                s += 0.85;
            }
            let mut guard = 0i32;
            while free > 0.0 && guard < 4096 {
                guard += 1;
                let x = hx + ox * free;
                let y = hy + oy * free;
                let z = hz + oz * free;
                let fx = x.floor() as i32;
                let fy = y.floor() as i32;
                let fz = z.floor() as i32;
                let blocked = self.eye_stands(fx + 2, fy, fz)
                    || self.eye_stands(fx - 2, fy, fz)
                    || self.eye_stands(fx, fy + 2, fz)
                    || self.eye_stands(fx, fy - 2, fz)
                    || self.eye_stands(fx, fy, fz + 2)
                    || self.eye_stands(fx, fy, fz - 2);
                if !blocked {
                    break;
                }
                free = (free - inv_far).max(0.0);
            }
        }
        free
    }

    /// What stands ahead of a body on foot (`engine/page/traverse.ts`, #2498): `lanes` rows of `steps` columns, a cell apart
    /// along the unit way `(dx, dz)` from `(x, z)`, the rows `gap` cells apart with the first the furthest to the left. Each
    /// column is three words, bit `n` set where the cell `y0 + n` stands: what the eye's ray takes for solid, so neither
    /// water nor leaves. Empty when more is asked for than one look needs, or for a place that is no number.
    pub fn world_columns(&mut self, from: [f64; 2], y0: i32, way: [f64; 2], steps: usize, lanes: usize, gap: f64, out: &mut Vec<u32>) {
        out.clear();
        let ([x, z], [dx, dz]) = (from, way);
        // (Nor for one at the end of all numbers, where a place and the next to it would be on two sides of the world.)
        if ![x, z].iter().all(|v| v.abs() < 1e9) || ![dx, dz, gap].iter().all(|v| v.abs() <= 64.0) || y0.checked_add(96).is_none() || steps.saturating_mul(lanes) > 1024 {
            return;
        }
        out.reserve(steps * lanes * 3);
        let place = |lane: usize, step: usize| {
            let aside = (lane as f64 - (lanes as f64 - 1.0) / 2.0) * gap;
            [(x + dx * step as f64 - dz * aside).floor() as i32, (z + dz * step as f64 + dx * aside).floor() as i32]
        };
        let mut read = |region: &mut Option<&mut crate::bay::BayRegion<'_>>| {
            let mut last = None;
            for lane in 0..lanes {
                for step in 0..steps {
                    let at = place(lane, step);
                    if last == Some(at) {
                        out.extend_from_within(out.len() - 3..);
                        continue;
                    }
                    last = Some(at);
                    let words = self.column_words(at[0], y0, at[1], region);
                    out.extend_from_slice(&words);
                }
            }
        };
        if !crate::bay::on() || steps == 0 || lanes == 0 {
            return read(&mut None);
        }
        let ends = [place(0, 0), place(0, steps - 1), place(lanes - 1, 0), place(lanes - 1, steps - 1)];
        let (lo, hi) = ends.iter().fold(([i32::MAX; 2], [i32::MIN; 2]), |(lo, hi), p| ([lo[0].min(p[0]), lo[1].min(p[1])], [hi[0].max(p[0]), hi[1].max(p[1])]));
        crate::bay::with_region(lo[0], lo[1], hi[0], hi[1], |region| read(&mut Some(region)));
    }

    /// The three words of one column of `world_columns`. In the Bay the column is built once and read all the way up: a cell
    /// at a time it cost 150 us beside a facade. One nobody has edited is remembered, for the next look asks most of them again.
    fn column_words(&mut self, x: i32, y0: i32, z: i32, region: &mut Option<&mut crate::bay::BayRegion<'_>>) -> [u32; 3] {
        let eye = |k: Kind| { let m = material(k); (m != 0 && m != WATER && m != LEAVES) as u32 };
        let mut words = [0u32; 3];
        let Some(region) = region else {
            for (n, word) in words.iter_mut().enumerate() {
                for bit in 0..32 {
                    *word |= (self.eye_stands(x, y0 + (n * 32) as i32 + bit, z) as u32) << bit;
                }
            }
            return words;
        };
        // Whole words from a multiple of 32, so that a body going up asks for the same ones.
        let low = y0 & !31;
        if !self.unedited_bay_span(x, z, y0, y0 + 95) {
            let mut bay = [0 as Kind; 96];
            region.eval_column(x, z, |q| for (n, k) in bay.iter_mut().enumerate() { *k = q.kind(y0 + n as i32) });
            for (n, &k) in bay.iter().enumerate() {
                let y = y0 + n as i32;
                let k = self.kind_over_bay(x, y, z, || k);
                let k = if k != 0 && self.predicted.carves(x, y, z, k) { 0 } else { k };
                words[n / 32] |= eye(k) << (n % 32);
            }
            return words;
        }
        let key = ColumnKey { x, z, low, packs: crate::bay::pack_gen(), origin: crate::world_source::origin().origin_cells };
        let slot = (x.wrapping_mul(73856093) ^ z.wrapping_mul(19349663) ^ (low >> 5).wrapping_mul(83492791)) as usize & (COLUMNS_KEPT - 1);
        if self.columns.is_empty() {
            self.columns.resize(COLUMNS_KEPT, (None, [0; 4]));
        }
        if self.columns[slot].0 != Some(key) {
            let mut four = [0u32; 4];
            region.eval_column(x, z, |q| for n in 0..128 { four[n / 32] |= eye(q.kind(low + n as i32)) << (n % 32) });
            self.columns[slot] = (Some(key), four);
        }
        let four = &self.columns[slot].1;
        let shift = (y0 - low) as u32;
        for (n, word) in words.iter_mut().enumerate() {
            *word = ((four[n] as u64 | (four[n + 1] as u64) << 32) >> shift) as u32;
        }
        words
    }

    /// Single-call axis-aligned voxel raycast for vehicle acoustics (`engine/page/sound/vehicle-probe.ts`).
    /// Marches from `(sx, sy, sz)` along `axis` (`0=x, 1=y, 2=z`) by `step` (`±1`) for `1..=max_cells` cells.
    /// Returns `(material << 16) | cell` for the first non-air cell (`material = kind & 15 != 0`), or `0` if clear.
    pub fn world_axis_hit(&mut self, sx: i32, sy: i32, sz: i32, axis: i32, step: i32, max_cells: i32) -> u32 {
        if (step != 1 && step != -1) || max_cells <= 0 || !(0..=2).contains(&axis) {
            return 0;
        }
        let max_cells = max_cells.min(512);
        let bay_on = crate::bay::on();
        let (mut x, mut y, mut z) = (sx, sy, sz);
        match axis {
            0 => x += step,
            1 => y += step,
            _ => z += step,
        }
        let mut cell = 1i32;
        while cell <= max_cells {
            let key = [x >> 6, y >> 6, z >> 6];
            let local = match axis {
                0 => x & 63,
                1 => y & 63,
                _ => z & 63,
            };
            let rem_in_sector = if step > 0 { 64 - local } else { local + 1 };
            let span = rem_in_sector.min(max_cells - cell + 1);
            let cached_slot = if key == self.last.0 {
                Some(self.last.1 as usize)
            } else if let Some(&s) = self.sectors.get(&key) {
                self.asked = self.asked.wrapping_add(1);
                self.sector_stamps[s as usize] = self.asked;
                self.last = (key, s);
                Some(s as usize)
            } else {
                None
            };
            if let Some(slot) = cached_slot {
                match &self.slots[slot] {
                    Sector::Air => {
                        cell += span;
                        match axis {
                            0 => x += step * span,
                            1 => y += step * span,
                            _ => z += step * span,
                        }
                        continue;
                    }
                    Sector::Solid => {
                        for _ in 0..span {
                            let m = material(self.kind_no_alloc(x, y, z));
                            if m != 0 {
                                return ((m as u32) << 16) | (cell as u32);
                            }
                            cell += 1;
                            match axis {
                                0 => x += step,
                                1 => y += step,
                                _ => z += step,
                            }
                        }
                        continue;
                    }
                    Sector::Bits(..) => {
                        for _ in 0..span {
                            let is_solid = match &self.slots[slot] {
                                Sector::Bits(bits, _, _) => {
                                    let i = at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize);
                                    bits[i >> 6] >> (i & 63) & 1 != 0
                                }
                                _ => false,
                            };
                            if is_solid {
                                let m = material(self.kind_no_alloc(x, y, z));
                                if m != 0 {
                                    return ((m as u32) << 16) | (cell as u32);
                                }
                            }
                            cell += 1;
                            match axis {
                                0 => x += step,
                                1 => y += step,
                                _ => z += step,
                            }
                        }
                        continue;
                    }
                }
            }
            if bay_on {
                if let Some(kept) = self.kept.get_mut(&key) {
                    self.asked = self.asked.wrapping_add(1);
                    kept.1 = self.asked;
                    match &kept.0 {
                        Kept::Same(k) => {
                            let m = material(*k);
                            if m != 0 {
                                return ((m as u32) << 16) | (cell as u32);
                            }
                            cell += span;
                            match axis {
                                0 => x += step * span,
                                1 => y += step * span,
                                _ => z += step * span,
                            }
                            continue;
                        }
                        Kept::Cells(cells) => {
                            for _ in 0..span {
                                let m = material(cells[at((x & 63) as usize, (y & 63) as usize, (z & 63) as usize)]);
                                if m != 0 {
                                    return ((m as u32) << 16) | (cell as u32);
                                }
                                cell += 1;
                                match axis {
                                    0 => x += step,
                                    1 => y += step,
                                    _ => z += step,
                                }
                            }
                            continue;
                        }
                    }
                }
                if !self.sector_edits.contains_key(&key) && !self.confirmed.holds(&key) {
                    for _ in 0..span {
                        let m = material(crate::bay::kind_single(x, y, z));
                        if m != 0 {
                            return ((m as u32) << 16) | (cell as u32);
                        }
                        cell += 1;
                        match axis {
                            0 => x += step,
                            1 => y += step,
                            _ => z += step,
                        }
                    }
                    continue;
                }
            }
            for _ in 0..span {
                let m = material(self.kind_no_alloc(x, y, z));
                if m != 0 {
                    return ((m as u32) << 16) | (cell as u32);
                }
                cell += 1;
                match axis {
                    0 => x += step,
                    1 => y += step,
                    _ => z += step,
                }
            }
        }
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kinds::{BRICK, CONCRETE, GLASS, LEAVES, OWN, WATER, kind};

    #[test]
    fn world_los_distinguishes_clear_transparent_and_opaque_walls() {
        let mut ground = Ground::new();
        let gy = city::ground(100, 100);
        let y = gy + 20;
        assert!(ground.world_los([100.5, y as f32 + 0.5, 100.5], [140.5, y as f32 + 0.5, 100.5]));
        // Transparent glass, water, and foliage do not block LOS.
        for (idx, mat) in [GLASS, WATER, LEAVES].into_iter().enumerate() {
            let x = 110 + idx as i32 * 4;
            ground.push(Edit::Runs(vec![Run { x0: x, x1: x + 1, y, z: 100, kind: kind(mat, OWN) }]), false, None);
        }
        assert!(
            ground.world_los([100.5, y as f32 + 0.5, 100.5], [140.5, y as f32 + 0.5, 100.5]),
            "glass, water, and leaves must remain transparent to world_los"
        );
        // Solid concrete wall blocks LOS.
        ground.push(Edit::Runs(vec![Run { x0: 125, x1: 126, y, z: 100, kind: kind(CONCRETE, OWN) }]), false, None);
        assert!(
            !ground.world_los([100.5, y as f32 + 0.5, 100.5], [140.5, y as f32 + 0.5, 100.5]),
            "concrete wall must block world_los"
        );
    }

    #[test]
    fn world_columns_says_what_stands_ahead() {
        let mut ground = Ground::new();
        // High over everything of the city's own: a slab to stand on.
        let floor = 5000;
        // A wall 9 high from 10 to 12 cells east, with a gap under its top, and nothing beside it to the right.
        let mut runs: Vec<Run> = (90..=110).map(|z| Run { x0: 90, x1: 130, y: floor - 1, z, kind: kind(BRICK, OWN) }).collect();
        for z in 96..=101 {
            for y in floor..floor + 9 {
                if y != floor + 5 {
                    runs.push(Run { x0: 110, x1: 112, y, z, kind: kind(BRICK, OWN) });
                }
            }
        }
        ground.push(Edit::Runs(runs), false, None);
        let mut out = Vec::new();
        ground.world_columns([100.5, 100.5], floor - 10, [1.0, 0.0], 16, 3, 2.0, &mut out);
        assert_eq!(out.len(), 3 * 16 * 3);
        let column = |lane: usize, step: usize| &out[(lane * 16 + step) * 3..][..3];
        let ground_only = column(1, 0)[0];
        assert_eq!(ground_only >> 10 & 1, 0, "nothing stands on the floor here");
        assert_eq!(ground_only >> 9 & 1, 1, "the floor stands");
        for step in 0..16 {
            let wall = if (10..12).contains(&step) { 0b1_1101_1111 << 10 } else { 0 };
            // Facing east the right hand is to the south: lanes at z 98.5, 100.5 and 102.5.
            assert_eq!(column(0, step)[0] & !0x3ff, wall, "left lane, step {step}");
            assert_eq!(column(1, step)[0] & !0x3ff, wall, "middle lane, step {step}");
            assert_eq!(column(2, step)[0] & !0x3ff, 0, "right lane, step {step}");
        }
        // Cells asked one at a time say the same.
        for (n, step) in [(0, 10), (15, 11), (19, 10), (40, 3)] {
            assert_eq!(column(1, step)[n / 32] >> (n % 32) & 1 == 1, ground.eye_stands(100 + step as i32, floor - 10 + n as i32, 100));
        }
        ground.world_columns([f64::NAN, 0.0], 0, [1.0, 0.0], 4, 1, 1.0, &mut out);
        assert!(out.is_empty());
        ground.world_columns([0.0, 0.0], 0, [1.0, 0.0], 1025, 1, 1.0, &mut out);
        assert!(out.is_empty());
        ground.world_columns([0.0, 0.0], i32::MAX - 5, [1.0, 0.0], 4, 1, 1.0, &mut out);
        assert!(out.is_empty());
        // The last place there is, asked for first.
        let far = f64::from(i32::MAX);
        ground.world_columns([far, far], 0, [0.0, 1.0], 1, 1, 1.0, &mut out);
        assert!(out.is_empty());
    }

    #[test]
    fn world_clear_way_matches_eye_clearance_rules() {
        let mut ground = Ground::new();
        let gy = city::ground(100, 100);
        let y = gy + 40;
        // Open sky: full clearance.
        assert_eq!(ground.world_clear_way([100.5, y as f64 + 0.5, 100.5], [40.0, 0.0, 0.0]), 1.0);
        // Water and leaves do not block the eye.
        ground.push(Edit::Runs(vec![Run { x0: 112, x1: 114, y, z: 100, kind: kind(WATER, OWN) }]), false, None);
        ground.push(Edit::Runs(vec![Run { x0: 118, x1: 120, y, z: 100, kind: kind(LEAVES, OWN) }]), false, None);
        assert_eq!(ground.world_clear_way([100.5, y as f64 + 0.5, 100.5], [40.0, 0.0, 0.0]), 1.0);
        // Solid concrete wall at x=120 pulls the eye back before x=118 (CLEAR=3 and ±2 neighbor clearance).
        ground.push(Edit::Runs(vec![Run { x0: 120, x1: 121, y, z: 100, kind: kind(CONCRETE, OWN) }]), false, None);
        let free = ground.world_clear_way([100.5, y as f64 + 0.5, 100.5], [40.0, 0.0, 0.0]);
        assert!(free > 0.35 && free < 0.46, "expected pullback before wall at x=120, got {free}");
        // Non-finite inputs return 1.0 cleanly.
        assert_eq!(ground.world_clear_way([f64::NAN, y as f64, 100.0], [40.0, 0.0, 0.0]), 1.0);
    }

    #[test]
    fn world_axis_hit_finds_first_non_air_material_and_distance() {
        let mut ground = Ground::new();
        let gy = city::ground(100, 100);
        let y = gy + 40;
        assert_eq!(ground.world_axis_hit(100, y, 100, 0, 1, 60), 0);
        ground.push(Edit::Runs(vec![Run { x0: 135, x1: 136, y, z: 100, kind: kind(BRICK, OWN) }]), false, None);
        let hit = ground.world_axis_hit(100, y, 100, 0, 1, 60);
        assert_eq!(hit >> 16, BRICK as u32);
        assert_eq!(hit & 0xffff, 35);
        // Negative axis direction also matches exact cell distance.
        let rev = ground.world_axis_hit(150, y, 100, 0, -1, 60);
        assert_eq!(rev >> 16, BRICK as u32);
        assert_eq!(rev & 0xffff, 15);
    }

    #[test]
    fn bay_mode_world_los_and_axis_hit_cover_kept_unedited_and_edited_sectors() {
        struct BayGuard;
        impl Drop for BayGuard {
            fn drop(&mut self) {
                crate::bay::clear();
            }
        }
        crate::bay::clear();
        let _guard = BayGuard;
        let mut bytes = Vec::new();
        for w in [
            0x3159_4142i32, 0, 0, 1000, 10, 101, 0, 0, 5, 201, 0, 0, 0, 0, 0, 0,
        ] {
            bytes.extend(w.to_le_bytes());
        }
        for size in [101usize, 201usize] {
            for _ in 0..size * size {
                bytes.extend(20i16.to_le_bytes());
            }
        }
        bytes.resize(bytes.len() + 2 * 201 * 201, 0);
        let ptr = crate::bay::room(bytes.len());
        // SAFETY: `bay::room` reserves `bytes.len()` writable bytes in the thread-local staging buffer.
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
        }
        assert!(crate::bay::load() > 0, "synthetic Bay pack must load");
        assert!(crate::bay::on());

        let mut ground = Ground::new();
        let y = 70; // sector y=1 (64..127), open air well above ground at y=20.

        // 1. Unedited Bay sectors (bay::kind_single path): open air is clear, downward ray hits ground at y=20.
        assert!(ground.world_los([10.5, y as f32 + 0.5, 10.5], [180.5, y as f32 + 0.5, 10.5]));
        assert_eq!(ground.world_axis_hit(10, y, 10, 0, 1, 170), 0);
        let hit_down = ground.world_axis_hit(10, 35, 10, 1, -1, 30);
        assert_eq!(hit_down & 0xffff, 15, "downward ray from y=35 hits Bay ground at y=20 (distance 15)");

        // 2. Kept::Same(0) sector ([0, 1, 0]) + Kept::Cells sector ([1, 1, 0] with glass) + unkept edited sector ([2, 1, 0] with brick).
        ground.keep([0, 1, 0]);
        ground.push(Edit::Runs(vec![Run { x0: 80, x1: 81, y, z: 10, kind: kind(GLASS, OWN) }]), false, None);
        ground.keep([1, 1, 0]);
        ground.push(Edit::Runs(vec![Run { x0: 150, x1: 151, y, z: 10, kind: kind(BRICK, OWN) }]), false, None);

        // LOS passes Kept::Same(0) -> Kept::Cells(glass) -> stops at unkept edited brick wall at x=150.
        assert!(ground.world_los([10.5, y as f32 + 0.5, 10.5], [140.5, y as f32 + 0.5, 10.5]));
        assert!(!ground.world_los([10.5, y as f32 + 0.5, 10.5], [160.5, y as f32 + 0.5, 10.5]));

        // world_axis_hit skips Kept::Same(0) and hits glass at x=80 (dist=70) going +x.
        let hit_glass = ground.world_axis_hit(10, y, 10, 0, 1, 120);
        assert_eq!(hit_glass >> 16, GLASS as u32);
        assert_eq!(hit_glass & 0xffff, 70);

        // Starting past glass at x=100, hits unkept edited brick at x=150 (dist=50), and from x=170 going -x hits at dist=20.
        let hit_brick = ground.world_axis_hit(100, y, 10, 0, 1, 80);
        assert_eq!(hit_brick >> 16, BRICK as u32);
        assert_eq!(hit_brick & 0xffff, 50);
        let hit_brick_rev = ground.world_axis_hit(170, y, 10, 0, -1, 80);
        assert_eq!(hit_brick_rev >> 16, BRICK as u32);
        assert_eq!(hit_brick_rev & 0xffff, 20);
    }
}
