//! DataSF 4g86-grxu gives total sidewalk width, including the planting
//! strip. Use it as a boundary for repairing gaps in existing pavement.
//! The safe passage can be narrower. Never move the road or a frontage.
use super::{BUILT, CANOPY, GRASS_HERE, Kerbs, PAVEMENT, Pack, ROAD, STEPS};

// The survey can arrive after a raw or cooked tile, or be replaced. Undo
// only our own changes and always measure the original, unextended walk.
pub(super) fn undo(p: &mut Pack) {
    for (i, original) in p.walk_edits.drain(..) {
        p.class[i as usize] = original;
    }
}

pub(super) fn apply(p: &mut Pack, k: &Kerbs) {
    undo(p);
    if k.widths.is_empty()
        || p.tstep != 5
        || p.gstep != 10
        || p.gx0.unsigned_abs().max(p.gz0.unsigned_abs()) > 10_000_000
    {
        return;
    }
    // Fine land cover is always a 50 cm raster. Bounds before the
    // constant divisors also handle the collar of an adjacent tile.
    let cell = |x: i32, z: i32| {
        let i = x.wrapping_sub(p.tx0) as u32 / 5;
        let j = z.wrapping_sub(p.tz0) as u32 / 5;
        let width = p.tw as u32;
        (i < width && j < width).then(|| (j * width + i) as usize)
    };
    let wide = (p.gw - 1) * p.gstep;
    for id in k.nearby_ids(p.gx0, p.gz0, p.gx0 + wide, p.gz0 + wide) {
        let (poly, seg) = ((id >> 15) as usize, (id & 0x7fff) as usize);
        let width = k.widths[k.polys[poly].0 as usize + seg] as i32;
        if width < 10 {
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
        for s in first..end {
            let x = e.ax + (4 * s + 2) as f32 * e.nz;
            let z = e.az - (4 * s + 2) as f32 * e.nx;
            let at = |d: i32| {
                (
                    (x + d as f32 * e.nx).floor() as i32,
                    (z + d as f32 * e.nz).floor() as i32,
                )
            };
            let (rx, rz) = at(-8);
            if !cell(rx, rz).is_some_and(|i| p.class[i] & 7 == ROAD) {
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
    p.walk_edits.sort_unstable();
    p.walk_edits.dedup();
    for &(i, _) in &p.walk_edits {
        p.class[i as usize] = PAVEMENT;
    }
}
