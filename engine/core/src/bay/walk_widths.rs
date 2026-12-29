//! DataSF 4g86-grxu gives total sidewalk width, including the planting
//! strip. Use it as a boundary for repairing gaps in existing pavement.
//! The safe passage can be narrower. Never move the road or a frontage.
use super::{BUILT, CANOPY, GRASS_HERE, Kerbs, PAVEMENT, Pack, ROAD, STEPS, YARD};

impl Kerbs {
    /// Walk outward along a run of survey chords. The last point of an
    /// open line has no outgoing edge, even if its width byte is nonzero.
    pub(super) fn neighbours(
        &self,
        pi: usize,
        mut si: usize,
        forward: bool,
    ) -> impl Iterator<Item = usize> {
        let packed = self.polys[pi].1;
        let open = packed & super::KERB_POLY_CLOSED == 0;
        let n = (packed & !super::KERB_POLY_CLOSED) as usize - usize::from(open);
        let count = if !open {
            n - 1
        } else if forward {
            n - 1 - si
        } else {
            si
        };
        (0..count.min(24)).map(move |_| {
            if forward {
                si = if si + 1 == n { 0 } else { si + 1 };
            } else {
                si = if si == 0 { n - 1 } else { si - 1 };
            }
            si
        })
    }
}

// A gap through a turn can borrow the joint spacing only if both
// adjoining measured frontages agree. Also a width hint for a cut with
// its own evidence of a lane, bank and footway. Never fill on width alone.
pub(super) fn paving_width(k: &Kerbs, pi: usize, si: usize) -> u8 {
    let (first, packed) = k.polys[pi];
    let n = (packed & !super::KERB_POLY_CLOSED) as usize;
    let Some(w) = k.widths.get(first as usize..first as usize + n) else {
        return 0;
    };
    if w[si] != 0 {
        return w[si];
    }
    let next = |forward| {
        k.neighbours(pi, si, forward)
            .map(|i| w[i])
            .find(|&d| d != 0)
            .unwrap_or(0)
    };
    let prev = next(false);
    if prev != 0 && prev == next(true) {
        prev
    } else {
        0
    }
}

// The survey can arrive after a raw or cooked tile, or be replaced. Undo
// only our own changes and always measure the original, unextended walk.
pub(super) fn undo(p: &mut Pack) {
    p.walk_grade.clear();
    p.walk_back.clear();
    p.landings = Default::default();
    p.returns = Default::default();
    p.lot_edits.undo_reclaim();
    for (i, original) in p.walk_edits.drain(..) {
        p.class[i as usize] = original;
    }
}

pub(super) fn apply(p: &mut Pack, k: &Kerbs) {
    fit(p, k);
    super::driveways::place(p, k);
}

pub(super) fn fit(p: &mut Pack, k: &Kerbs) {
    undo(p);
    if (k.verts.is_empty() && k.openings.is_empty())
        || p.tstep != 5
        || p.gstep != 10
        || p.gx0.unsigned_abs().max(p.gz0.unsigned_abs()) > 10_000_000
    {
        return;
    }
    repair(p, k);
    p.landings = super::landings::Landings::new(p, k);
    p.returns = super::walk_returns::Returns::new(p, k);
    if !p.returns.runs.is_empty() {
        // Retrace against the finished carriageway where a wall or
        // pole has changed the approach.
        p.landings = super::landings::Landings::new(p, k);
    }
    super::walk_grade::fit(p, k);
}

/// How far from the kerb the front of a whole building is looked for, cells.
const LOT_FRONT: i32 = 140;

// The bake labels both bare lots and the private concrete up to the
// foundation as YARD. Only the latter continues an existing sidewalk,
// meets an actual wall and has room to carry that same grade. A strip
// of garden, a separate lane, or an open plaza terminates the search.
fn join_front(p: &Pack, fill: &mut Vec<(u32, u8)>, lots: &mut Vec<u32>, at: impl Fn(i32) -> (i32, i32)) {
    if p.buildings.is_empty() || p.pw == 0 {
        return;
    }
    let mut cells = [(0u32, 0u8); 24];
    let mut n = 0;
    let mut paved = 0;
    let mut street = 0;
    let mut last = 0;
    for d in (5..=LOT_FRONT).step_by(3) {
        let (x, z) = at(d);
        let Some(i) = p.cell(x, z) else { return };
        let c = p.class[i];
        if c & (7 | STEPS) == PAVEMENT && n == 0 {
            paved += 1;
            last = d;
            continue;
        }
        if paved < 3 {
            return;
        }
        // A whole building stands back from the outline the survey had of it, and its own paving comes out to meet
        // the walk. What the survey left bare between the two was a trench a cell deep along the shop fronts (#2580).
        if n > 0 && (c & 7 == PAVEMENT && p.lot_edits.uncovered(i) || super::query::on_house_lot(x, z)) {
            fill.extend_from_slice(&cells[..n]);
            lots.extend(cells[..n].iter().map(|c| c.0));
            return;
        }
        // A crown well overhead shades the ground and does not plant it.
        let bare = c == YARD || c == (YARD | CANOPY) && i32::from(p.top[i]) - p.ground(x, z) >= 28;
        if !bare {
            return;
        }
        if n > 0 && cells[n - 1].0 == i as u32 {
            continue;
        }
        if n == 0 {
            let (px, pz) = at(last);
            street = p.ground(px, pz);
        }
        if (p.ground(x, z) - street).abs() > 5 || n == cells.len() {
            return;
        }
        cells[n] = (i as u32, c);
        n += 1;
        if c != YARD || p.top[i] == super::NONE {
            continue;
        }
        // A building of the survey stands on its outline: the walk goes on to it over no more than 4.2 m.
        if d <= 75 && d - last <= 42 && cells[..n].iter().all(|c| c.1 == YARD)
            && p.outline_idx(x, z, false).is_some_and(|(_, q)| q.inside || q.far < 4.)
        {
            fill.extend_from_slice(&cells[..n]);
        }
        return;
    }
}

// Adjacent frontages do not always face the road at the same angle.
// Fill small recesses *between* finished apron edges. Look from both
// sides of one strip, and require the original street on a third side.
// Never propagate the result through another opening.
fn finish_fronts(p: &mut Pack, fronts: &[(u32, u8)]) {
    let side = p.tw as usize;
    let paved = |i: usize| p.class[i] & (7 | STEPS) == PAVEMENT;
    let mut close = Vec::new();
    for &(f, _) in fronts {
        let i = f as usize;
        if i / side < 12 || i % side < 12 || i / side + 12 >= side || i % side + 12 >= side {
            continue;
        }
        let x = p.tx0 + i as i32 % p.tw * 5 + 2;
        let z = p.tz0 + i as i32 / p.tw * 5 + 2;
        for (dx, dz) in [
            (1, 0),
            (0, 1),
            (1, 1),
            (1, -1),
            (-1, 0),
            (0, -1),
            (-1, -1),
            (-1, 1),
        ] {
            let step = (dx + dz * p.tw) as isize;
            let right = (dx * p.tw - dz) as isize;
            let limit = if dx * dz == 0 { 11 } else { 8 };
            let first = (i as isize + step) as usize;
            let eligible = |i: usize| p.class[i] == YARD && p.top[i] == super::NONE;
            if !eligible(first) {
                continue;
            }
            let mut end = 2;
            while end <= limit && eligible((i as isize + step * end) as usize) {
                end += 1;
            }
            if end > limit || !paved((i as isize + step * end) as usize) {
                continue;
            }
            let mid = i as isize + step * (end / 2);
            if ![-1, 1].iter().any(|d| {
                for n in 1..=limit {
                    let j = (mid + n * d * right) as usize;
                    if paved(j) {
                        return true;
                    }
                    if !eligible(j) {
                        break;
                    }
                }
                false
            }) {
                continue;
            }
            let height = p.ground(x, z);
            let finish = p.ground(x + dx * 5 * end as i32, z + dz * 5 * end as i32);
            let mut surface = true;
            for n in 1..end as i32 {
                let h = p.ground(x + dx * n * 5, z + dz * n * 5);
                if (h - height - (finish - height) * n / end as i32).abs() > 3 {
                    surface = false;
                    break;
                }
            }
            if surface {
                for n in 1..end {
                    close.push((i as isize + step * n) as usize);
                }
            }
        }
    }
    let mut tips = Vec::new();
    for i in close {
        if p.class[i] == YARD {
            p.walk_edits.push((i as u32, YARD));
            p.class[i] = PAVEMENT;
        }
    }
    // A crown can extend across the meeting line of two walks. Keep
    // the actual tree and its well, and finish the paving beneath the
    // projecting end, where paving surrounds it on three sides.
    for &(cell, _) in fronts {
        let i = cell as usize;
        if i / side < 2 || i % side < 2 || i / side + 2 >= side || i % side + 2 >= side {
            continue;
        }
        for j in [i + 1, i - 1, i + side, i - side] {
            if p.class[j] != (GRASS_HERE | CANOPY)
                || [j - 1, j + 1, j - side, j + side]
                    .iter()
                    .filter(|&&k| p.class[k] & (7 | STEPS) == PAVEMENT)
                    .count()
                    < 3
            {
                continue;
            }
            let x = p.tx0 + j as i32 % p.tw * 5 + 2;
            let z = p.tz0 + j as i32 / p.tw * 5 + 2;
            if !(4..28).contains(&(i32::from(p.top[j]) - p.ground(x, z)))
                && !p.trunk(x, z).is_some_and(|(r, _)| r < 9.)
            {
                tips.push(j);
            }
        }
    }
    for j in tips {
        if p.class[j] == (GRASS_HERE | CANOPY) {
            p.walk_edits.push((j as u32, GRASS_HERE | CANOPY));
            p.class[j] = PAVEMENT | CANOPY;
        }
    }
}

fn repair(p: &mut Pack, k: &Kerbs) {
    // Fine land cover is always a 50 cm raster. Bounds before the
    // constant divisors also handle the collar of an adjacent tile.
    let (tx, tz, width) = (p.tx0, p.tz0, p.tw as u32);
    let cell = |x: i32, z: i32| {
        let i = x.wrapping_sub(tx) as u32 / 5;
        let j = z.wrapping_sub(tz) as u32 / 5;
        (i < width && j < width).then(|| (j * width + i) as usize)
    };
    let mut banks = super::walk_banks::Banks::default();
    let mut fronts = Vec::new();
    let mut lots = Vec::new();
    let wide = (p.gw - 1) * p.gstep;
    for id in k.nearby_ids(p.gx0, p.gz0, p.gx0 + wide, p.gz0 + wide) {
        let (poly, seg) = ((id >> 15) as usize, (id & 0x7fff) as usize);
        let width = i32::from(
            k.widths
                .get(k.polys[poly].0 as usize + seg)
                .copied()
                .unwrap_or(0),
        );
        if width != 0 && width < 10 {
            continue;
        }
        let Some(e) = k.eval_of(poly, seg) else {
            continue;
        };
        // Sample the half-metre land cover across each matched frontage.
        // A long segment may span several tiles. Clip the station range.
        let centre_x = (p.gx0 + wide / 2) as f32 - e.ax;
        let centre_z = (p.gz0 + wide / 2) as f32 - e.az;
        let along = centre_x * e.nz - centre_z * e.nx;
        let reach = wide as f32 * 0.71 + 50.0;
        let first = ((along - reach) as i32).max(0) / 4;
        let end = (along + reach).min(e.len2.sqrt()) as i32 / 4;
        let hill = e.len2 > 60. * 60. || width >= 16 && e.len2 >= 20. * 20.;
        if hill && first < end {
            // Carry an existing bank through a return, but never
            // infer a new wall from the corner's width alone.
            if first == 0 {
                banks.endpoint(p, k, (poly, seg), &e, width, false);
            }
            if (4 * end + 4) as f32 >= e.len2.sqrt() {
                banks.endpoint(p, k, (poly, seg), &e, width, true);
            }
        }
        for s in first..end {
            let x = e.ax + (4 * s + 2) as f32 * e.nz;
            let z = e.az - (4 * s + 2) as f32 * e.nx;
            let at = |d: i32| {
                (
                    (x + d as f32 * e.nx).floor() as i32,
                    (z + d as f32 * e.nz).floor() as i32,
                )
            };
            if hill {
                banks.hillside(p, &e, width, (4 * s + 2) as f32);
                if width == 0 {
                    banks.divider(p, k, &e, at);
                }
            }
            let (rx, rz) = at(-8);
            if !cell(rx, rz).is_some_and(|i| p.class[i] & 7 == ROAD) {
                continue;
            }
            // Infer a minimum passage only where paving already starts
            // at this bank. Stop at another lane, a tree, wall or flight.
            // This also covers unmeasured narrow hillside frontages.
            let along = |d| {
                let (px, pz) = at(d);
                cell(px, pz).map_or(255, |k| p.class[k])
            };
            // The ends of a long, one-sample-wide bed on an island
            // each touch paving on three sides. Test the original row
            // before either curb gets to close what looks like a hole.
            let planting = |d| {
                if width != 0 || along(d + 5) & (7 | STEPS) != PAVEMENT
                    || ![34, 42].into_iter().any(|a| along(a) & (7 | STEPS) == ROAD)
                {
                    return false;
                }
                let (px, pz) = at(d);
                [-10., -5., 5., 10.].into_iter().filter(|&t| {
                    cell(px + (t * e.nz).round() as i32, pz - (t * e.nx).round() as i32)
                        .is_some_and(|i| p.class[i] & 7 == GRASS_HERE)
                }).count() >= 2
            };
            let first = along(4);
            if first & (7 | STEPS) == PAVEMENT {
                join_front(p, &mut fronts, &mut lots, at);
                if width == 0 {
                    banks.unmeasured(p, k, &e, at);
                }
            }
            if first & (7 | STEPS) == PAVEMENT
                && along(14) & 7 != PAVEMENT
                && (16..=25).step_by(4).all(|d| along(d) & 7 != ROAD)
            {
                let h = p.ground(rx, rz);
                for d in [8, 11, 14, 16] {
                    let (px, pz) = at(d);
                    let Some(i) = cell(px, pz) else { break };
                    let c = p.class[i];
                    if c & (BUILT | STEPS) != 0 {
                        break;
                    }
                    if c & 7 == PAVEMENT {
                        continue;
                    }
                    // A high crown may span the footway. Keep its stem
                    // and the low planting around it. A canopy bit with
                    // no elevation above ground is not a hedge.
                    if !matches!(c & 7, YARD | GRASS_HERE)
                        || c == GRASS_HERE && planting(d)
                        || c & CANOPY != 0
                            && ((4..28).contains(&(i32::from(p.top[i]) - p.ground(px, pz)))
                                || p.pw > 0 && p.trunk(px, pz).is_some_and(|(r, _)| r < 7.))
                        || p.in_building(px, pz, 1.)
                        || (p.ground(px, pz) - h).abs() > 3
                    {
                        break;
                    }
                    p.walk_edits.push((i as u32, c));
                }
            }
            // On an unmeasured bank a few 50 cm cells below a high
            // crown can separate two parts of the same pavement. Join
            // them only where concrete resumes before a change in grade,
            // use or planting. Also close the last yard cell by a wall.
            if width == 0 && first & (7 | STEPS) == PAVEMENT {
                let mut pending = [(0, 0); 4];
                let mut back = 4;
                let mut n = 0;
                for d in (8..=54).step_by(3) {
                    let (px, pz) = at(d);
                    let Some(i) = cell(px, pz) else { break };
                    let c = p.class[i];
                    if c & (7 | STEPS) == PAVEMENT {
                        if n > 0 && d - back <= 23 {
                            p.walk_edits.extend_from_slice(&pending[..n]);
                        }
                        n = 0;
                        back = d;
                        continue;
                    }
                    if n > 0 && pending[n - 1].0 == i as u32 {
                        continue;
                    }
                    // A single open cell enclosed on three sides is a
                    // hole. A continuous planted verge is not a hole.
                    if c == GRASS_HERE && n == 0 && along(d + 5) & (7 | STEPS) == PAVEMENT {
                        let near = [(5, 0), (-5, 0), (0, 5), (0, -5)]
                            .into_iter()
                            .filter(|&(dx, dz)| {
                                cell(px + dx, pz + dz)
                                    .is_some_and(|j| p.class[j] & (7 | STEPS) == PAVEMENT)
                            })
                            .count();
                        if near >= 3 && !planting(d)
                            && (p.ground(px, pz) - p.ground(rx, rz)).abs() <= 3
                            && (p.pw == 0 || !p.trunk(px, pz).is_some_and(|(r, _)| r < 7.))
                        {
                            p.walk_edits.push((i as u32, c));
                        }
                    }
                    if n == pending.len()
                        || c & (BUILT | STEPS) != 0
                        || !matches!(c & 7, YARD | GRASS_HERE)
                        || c & 7 == GRASS_HERE && c & CANOPY == 0
                        || c & CANOPY != 0
                            && (4..28).contains(&(i32::from(p.top[i]) - p.ground(px, pz)))
                        || p.pw > 0 && p.trunk(px, pz).is_some_and(|(r, _)| r < 7.)
                        || (p.ground(px, pz) - p.ground(rx, rz)).abs() > 4
                    {
                        break;
                    }
                    pending[n] = (i as u32, c);
                    n += 1;
                    // A cell crossed by the foundation can be visible
                    // on both sides of a diagonal lot edge. Do not
                    // extrapolate that fill through the rest of the lot.
                    if n == 1
                        && c & 7 == YARD
                        && p.outline_idx(px, pz, false)
                            .is_some_and(|(_, q)| q.inside || q.far <= 6.)
                    {
                        p.walk_edits.push((i as u32, c));
                        break;
                    }
                }
            }
            if width == 0 {
                continue;
            }
            let mut street = None;
            let mut paved = 0;
            let mut clear = 0;
            let mut widest = 0;
            let mut last_paved = 0;
            let mut gaps = [(0usize, 0i32); 12];
            let mut n = 0;
            // Keep a planting strip if the existing walk gets around it.
            // Don't convert a median or reach beyond a change in grade.
            for d in (3..=width.min(48)).step_by(4) {
                let (px, pz) = at(d);
                let Some(i) = cell(px, pz) else { break };
                let c = p.class[i];
                if c & 7 == ROAD {
                    n = 0;
                    break;
                }
                if c & (BUILT | STEPS) != 0 || !matches!(c & 7, PAVEMENT | GRASS_HERE) {
                    break;
                }
                // Ordinary, uninterrupted paving needs no height reads.
                let foliage =
                    c & CANOPY != 0 && (5..28).contains(&(i32::from(p.top[i]) - p.ground(px, pz)));
                if c & 7 == PAVEMENT {
                    paved += 1;
                    last_paved = d;
                    if !foliage {
                        clear += 4;
                        widest = widest.max(clear);
                        continue;
                    }
                }
                let height = *street.get_or_insert_with(|| p.ground(rx, rz));
                if (p.ground(px, pz) - height).abs() > 3 {
                    break;
                }
                clear = 0;
                if c & CANOPY != 0 && !foliage {
                    continue;
                }
                if n == 0 || gaps[n - 1].0 != i {
                    gaps[n] = (i, d);
                    n += 1;
                }
            }
            if n == 0 || paved < 2 {
                continue;
            }
            let Some(street) = street else { continue };
            for &(i, d) in &gaps[..n] {
                let c = p.class[i];
                // Repair a pinched walking lane, or finish a bare back
                // edge within one metre of the reported width. A broad
                // grass setback and existing high crowns stay intact.
                let pinched = widest < 16 && d <= 23 && n <= 3;
                let partial = c & CANOPY == 0 && d > last_paved && width - last_paved <= 10;
                if !pinched && !partial {
                    continue;
                }
                let (px, pz) = at(d);
                let cx = p.tx0 + ((px - p.tx0) / 5) * 5 + 2;
                let cz = p.tz0 + ((pz - p.tz0) / 5) * 5 + 2;
                let depth = (cx as f32 - x) * e.nx + (cz as f32 - z) * e.nz;
                if depth >= 2.0
                    && depth <= width as f32
                    && (p.ground(cx, cz) - street).abs() <= 3
                    && !p.in_building(cx, cz, 2.0)
                {
                    p.walk_edits.push((i as u32, c));
                }
            }
        }
    }
    p.walk_edits.append(&mut banks.paved);
    fronts.sort_unstable();
    fronts.dedup();
    p.walk_edits.extend_from_slice(&fronts);
    p.walk_edits.sort_unstable();
    p.walk_edits.dedup();
    for &(i, old) in &p.walk_edits {
        // The footprint can change without removing the crown over it.
        let j = i as usize;
        let keep = old & CANOPY != 0 && {
            let x = p.tx0 + (i as i32 % p.tw) * 5 + 2;
            let z = p.tz0 + (i as i32 / p.tw) * 5 + 2;
            i32::from(p.top[j]) - p.ground(x, z) >= 28
        };
        p.class[j] = if keep { PAVEMENT | CANOPY } else { PAVEMENT };
    }

    banks.restore_lane(p);
    // Oblique profiles can leave a single sample between two additions.
    // Close only those gaps adjacent to a repaired cell at the same level.
    // Collect before writing so this cannot grow across a courtyard.
    let mut close = Vec::new();
    for &(j, _) in &p.walk_edits {
        let x = p.tx0 + (j as i32 % p.tw) * 5 + 2;
        let z = p.tz0 + (j as i32 / p.tw) * 5 + 2;
        for (dx, dz) in [(5, 0), (-5, 0), (0, 5), (0, -5)] {
            let Some(i) = cell(x + dx, z + dz) else {
                continue;
            };
            if p.class[i] != YARD {
                continue;
            }
            let paved = |x, z| cell(x, z).is_some_and(|k| p.class[k] & (7 | STEPS) == PAVEMENT);
            let sill = p.building_inside(x + dx, z + dz).is_some()
                && (paved(x + dx - dz, z + dz + dx) || paved(x + dx + dz, z + dz - dx));
            if sill && (p.ground(x, z) - p.ground(x + dx, z + dz)).abs() <= 2 {
                close.push(i as u32);
            }
        }
    }
    for i in close {
        if p.class[i as usize] == YARD {
            p.walk_edits.push((i, YARD));
            p.class[i as usize] = PAVEMENT;
        }
    }

    // (Its own paving goes down to a door below the street, and this with it.)
    p.lot_edits.reclaim(&lots, p.class.len());
    finish_fronts(p, &fronts);
    banks.finish(p, k);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_terminal_width_byte_is_not_a_second_frontage() {
        let mut k = Kerbs {
            polys: vec![(0, 4)],
            widths: vec![24, 0, 0, 24],
            ..Kerbs::default()
        };
        assert_eq!(paving_width(&k, 0, 2), 0);
        assert_eq!(paving_width(&k, 0, 1), 0);
        k.polys[0].1 |= super::super::KERB_POLY_CLOSED;
        assert_eq!(paving_width(&k, 0, 2), 24);
        assert_eq!(paving_width(&k, 0, 1), 24);
        k.widths = vec![0, 24, 0, 30];
        assert_eq!(paving_width(&k, 0, 0), 0);
        assert_eq!(paving_width(&k, 0, 2), 0);
    }
}
