//! The exact planes behind the voxel walls near the eye (#1440). A wall on any
//! bearing but the grid's is a flight of 10 cm steps. The primary pass still
//! finds the cell, so holes, openings and collision stay the tree's own, and
//! then draws an intact outermost cell on the plane it was cut from.
use super::{STATE, is_style_c, street_faces, wall_paints};
use std::cell::RefCell;

/// Cells a bin, bins a side, and words a plane. The page's shader shares them
/// (`wall-surface.ts`); `engine/test/style-c-finish.mjs` holds the two together.
pub const BIN: i32 = 16;
pub const SIDE: i32 = 80;
pub const PLANE: usize = 10;
const HEAD: usize = 4;
/// A bin's list is packed as `offset * SLOTS + count`, exact in an f32.
const SLOTS: usize = 64;
pub const CAPACITY: usize = 81920;
const REACH: i32 = BIN * SIDE / 2;

/// One wall. `x` and `z` are its middle from the field's corner, `n` faces out.
#[derive(Clone, Copy, Debug)]
struct Plane {
    x: f32,
    z: f32,
    half: f32,
    n: [f32; 2],
    base: i32,
    eave: i32,
    /// Zero for an exact height interval with its trim in the cells. Otherwise
    /// storey height | first floor line that carries a belt << 8 | has a cornice << 16.
    trim: i32,
    /// Low 23 bits of building seed for deterministic `(buildingId, floor, bay)` upper-window parallax (#1562).
    seed: u32,
    /// `module (0..255) | (flip_tangent << 8)` so `cs_vis` matches `bay_window_layout` bay indexing exactly (#1562).
    /// Reconstruction plaster uses bits 10..11 for its face finish and 12+ for the local placement.
    mod_flip: i32,
}

#[cfg(test)]
thread_local! {
    /// How many placements `paints` has looked a pack up for.
    pub(super) static PAINT_LOOKUPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

thread_local! {
    static FINISHES: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static FIELD: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static FACES: RefCell<Vec<street_faces::StreetFace>> = const { RefCell::new(Vec::new()) };
}

/// Reconstructed fronts as far out as the paint field reaches: a street away they still show their walls.
fn paints(x: i32, z: i32, out: &mut Vec<f32>) {
    let mut field = wall_paints::Field::new(x, z);
    STATE.with(|s| if s.landmarks.get() {
        // Only painted buildings are listed, so a bundle without any costs nothing here.
        for h in s.painted.borrow().iter() {
            if !field.reaches(h.low, h.high) { continue; }
            #[cfg(test)]
            PAINT_LOOKUPS.set(PAINT_LOOKUPS.get() + 1);
            crate::landmarks::visit_walls(h.sort, |pack| field.add(h.at, pack));
        }
    });
    field.finish(out);
}

fn gather(x: i32, z: i32, finishes: &mut Vec<f32>) -> Vec<Plane> {
    let corner = [x - REACH, z - REACH];
    let mut planes = Vec::new();
    STATE.with(|s| {
        // One copy per placement, even where the lot straddles two tiles.
        // Keep the subcell offset until after subtracting the field origin.
        if s.landmarks.get() {
            for h in s.heroes.borrow().iter() {
                if h.along != [1., 0.] || h.low[0] > x + REACH || h.high[0] < x - REACH
                    || h.low[1] > z + REACH || h.high[1] < z - REACH { continue; }
                crate::landmarks::visit_walls(h.sort, |pack| {
                    let finish = &pack.finish;
                    if !finish.tags.is_empty() {
                        finishes[0] += 1.;
                        finishes.extend(h.at.map(|i| i as f32));
                        let [nx, ny, nz] = pack.finish_dimensions();
                        let columns = pack.finish_field_words() - 7 - finish.runs.len();
                        finishes.extend([nx as f32, ny as f32, nz as f32, finish.runs.len() as f32]);
                        let first = finishes.len();
                        finishes.resize(first + columns, 0.);
                        // One-based offsets, zero for an empty column. Bit 22
                        // ends its list, so a hit reads just the local runs.
                        for (j, &[key, span]) in finish.runs.iter().enumerate() {
                            if j == 0 || finish.runs[j - 1][0] != key {
                                let x = key as usize & 1023;
                                let z = (key >> 10) as usize & 1023;
                                let column = if key >> 20 == 0 { z * nx + x } else { nx * nz + z * (nx / 2) + x };
                                finishes[first + column] = (j + 1) as f32;
                            }
                            let end = j + 1 == finish.runs.len() || finish.runs[j + 1][0] != key;
                            finishes.push((span | (end as u32) << 22) as f32);
                        }
                    }
                    for (i, &[a, b, c, d, base, top]) in pack.walls.iter().enumerate() {
                        let (dx, dz) = (c - a, d - b);
                        let length = dx.hypot(dz);
                        planes.push(Plane {
                            x: (h.at[0] - corner[0]) as f32 + (a + c) * 0.5,
                            z: (h.at[2] - corner[1]) as f32 + (b + d) * 0.5,
                            half: length * 0.5, n: [-dz / length, dx / length],
                            base: h.at[1] + base as i32, eave: h.at[1] + top as i32,
                            trim: 0, seed: 0,
                            mod_flip: finish.tags.get(i).map_or(0, |&tag| i32::from(tag) << 10 | (finishes[0] as i32) << 12),
                        });
                    }
                });
            }
        }
        let packs = s.packs.borrow();
        FACES.with_borrow_mut(|faces| {
        for p in packs.iter().filter(|p| p.gstep <= 10) {
            for b in &p.buildings {
                if !b.stands() || b.special != 0
                    || x + REACH < b.low[0] - 12 || z + REACH < b.low[1] - 12
                    || x - REACH > b.high[0] + 12 || z - REACH > b.high[1] + 12
                { continue; }
                let family = p.segments_for(b.first, b.count).first().map(|s| s.family).unwrap_or_default();
                let mut start = b.first;
                for i in b.first..b.first + b.count {
                    let a = p.verts[i];
                    let last = a[2] & 4 != 0 || i + 1 == b.first + b.count;
                    let c = p.verts[if last { start } else { i + 1 }];
                    if last { start = i + 1; }
                    let long = p.edge_len[i];
                    if long < 1.0 { continue; }
                    let (dx, dz) = ((c[0] - a[0]) as f32 / long, (c[1] - a[1]) as f32 / long);
                    let mid = [(a[0] + c[0]) as f32 * 0.5, (a[1] + c[1]) as f32 * 0.5];
                    let inside = p.point_inside(b, (mid[0] + dz * 3.0).floor() as i32, (mid[1] - dx * 3.0).floor() as i32);
                    let n = if inside { [-dz, dx] } else { [dz, -dx] };
                    let eave = street_faces::edge_eave(a[2], b.eave_med);
                    let storey = b.storey.clamp(1, 255);
                    let street = a[2] & 2 != 0 && long <= 480.0 && (39..=260).contains(&(eave - b.base))
                        && (b.home || b.ground_floor == 1) && b.storey >= 20 && b.module >= 10;
                    let uphill = p.ground(a[0], a[1]).max(p.ground(c[0], c[1]));
                    let shop = p.segments_for(i, 1).iter().filter(|s| s.display.is_some()).map(|s| s.grade + 42).max();
                    let clear = (uphill + if b.ground_floor == 1 { 42 } else { 24 }).max(shop.unwrap_or(i32::MIN));
                    let first = if street && family.belted() { ((clear - b.base + storey - 1).div_euclid(storey)).clamp(1, 255) } else { 255 };
                    let cornice = street && family.bracketed() && long >= 10.0 && a[2] & 131 == 131;
                    let main_upper_host = long >= b.module as f32;
                    planes.push(Plane {
                        x: mid[0] - corner[0] as f32, z: mid[1] - corner[1] as f32, half: long * 0.5, n,
                        base: b.base, eave, trim: storey | first << 8 | (cornice as i32) << 16,
                        seed: if main_upper_host { b.seed & 0x007f_ffff } else { 0 },
                        mod_flip: b.module.clamp(1, 255) | ((!inside as i32) << 8) | (((!main_upper_host) as i32) << 9),
                    });
                }
                if b.home || b.ground_floor == 1 {
                    faces.clear();
                    street_faces::joinery(p, b, [x, z], faces);
                    // The three painted faces of each projecting bay.
                    planes.extend(faces.iter().filter(|f| f.form == 26.0).map(|f| {
                        let base = f.ground as i32;
                        let floor = (base - b.base).div_euclid(b.storey.max(1)) + 1;
                        Plane {
                            x: f.x + REACH as f32, z: f.z + REACH as f32, half: f.width * 0.5, n: [f.nx, f.nz],
                            base: b.base, eave: base + f.height as i32,
                            trim: b.storey.clamp(1, 255) | floor.clamp(1, 255) << 8 | 1 << 16,
                            seed: 0,
                            mod_flip: b.module.clamp(1, 255) | (1 << 9),
                        }
                    }));
                }
            }
        }
        });
    });
    planes
}

/// Every bin a wall's cells can fall in. A cell belongs to a plane when its
/// middle is within 1.6 cells of it, so the plane is filed with that margin.
fn bins(p: &Plane, mut visit: impl FnMut(usize)) {
    const ROOM: f32 = 2.5;
    let (tx, tz) = (p.n[1].abs() * p.half + ROOM, p.n[0].abs() * p.half + ROOM);
    let range = |mid: f32, reach: f32| {
        let bin = |v: f32| (v / BIN as f32).floor() as i32;
        bin(mid - reach).max(0)..=bin(mid + reach).min(SIDE - 1)
    };
    let half_bin = BIN as f32 * 0.5;
    let cover = half_bin * (p.n[0].abs() + p.n[1].abs()) + ROOM;
    for bz in range(p.z, tz) {
        for bx in range(p.x, tx) {
            let middle = [(bx * BIN) as f32 + half_bin - p.x, (bz * BIN) as f32 + half_bin - p.z];
            if (middle[0] * p.n[0] + middle[1] * p.n[1]).abs() <= cover { visit((bz * SIDE + bx) as usize); }
        }
    }
}

fn pack(x: i32, z: i32, planes: &[Plane], out: &mut Vec<f32>) {
    let cells = (SIDE * SIDE) as usize;
    let mut lists: Vec<Vec<u32>> = vec![Vec::new(); cells];
    let mut words = HEAD + cells;
    let mut kept = Vec::with_capacity(planes.len());
    // Nearest first, so a full field loses its far walls (they keep their steps).
    let mut order: Vec<usize> = (0..planes.len()).collect();
    let far = |p: &Plane| {
        let d = [p.x - REACH as f32, p.z - REACH as f32];
        (d[0] * d[0] + d[1] * d[1]).sqrt() - p.half
    };
    order.sort_by(|&a, &b| far(&planes[a]).total_cmp(&far(&planes[b])));
    for i in order {
        let mut uses = 0;
        bins(&planes[i], |_| uses += 1);
        if uses == 0 { continue; }
        if words + uses + PLANE > CAPACITY { break; }
        let id = kept.len() as u32;
        bins(&planes[i], |k| if lists[k].len() < SLOTS - 1 { lists[k].push(id); words += 1; });
        words += PLANE;
        kept.push(planes[i]);
    }
    out.clear();
    let first_plane = words - kept.len() * PLANE;
    out.extend([(x - REACH) as f32, (z - REACH) as f32, SIDE as f32, first_plane as f32]);
    let mut at = HEAD + cells;
    for list in &lists {
        out.push((at * SLOTS + list.len()) as f32);
        at += list.len();
    }
    out.extend(lists.iter().flatten().map(|&i| i as f32));
    for p in &kept {
        out.extend([p.x, p.z, p.half, p.n[0], p.n[1], p.base as f32, p.eave as f32, p.trim as f32, p.seed as f32, p.mod_flip as f32]);
    }
}

/// The walls within 64 m of a column, binned for the primary pass, then the
/// finishes and paints of reconstructed ones for the shade pass. Borrowed
/// through the next call.
#[unsafe(no_mangle)]
pub extern "C" fn bay_wall_field(x: i32, z: i32) -> *const f32 {
    FIELD.with_borrow_mut(|out| {
        FINISHES.with_borrow_mut(|finishes| {
            finishes.clear();
            finishes.push(0.);
            let planes = if is_style_c() { gather(x, z, finishes) } else { Vec::new() };
            pack(x, z, &planes, out);
            let survey = out.len();
            // In every style: a tint only names a paint, and near-equal greys have tints far apart.
            paints(x, z, out);
            let painted = out.split_off(survey);
            if finishes.len() > 1 || !painted.is_empty() {
                out.resize(CAPACITY, 0.);
                out.extend_from_slice(finishes);
                out.extend(painted);
            }
        });
        out.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_wall_field_words() -> usize { FIELD.with_borrow(Vec::len) }

#[cfg(test)]
mod tests {
    use super::*;

    fn wall(x: f32, z: f32, half: f32, degrees: f32) -> Plane {
        let (s, c) = degrees.to_radians().sin_cos();
        Plane { x, z, half, n: [s, c], base: 0, eave: 90, trim: 30 | 1 << 8, seed: 7, mod_flip: 30 }
    }

    fn at(field: &[f32], x: f32, z: f32) -> Vec<f32> {
        let bin = (z as usize / BIN as usize) * SIDE as usize + x as usize / BIN as usize;
        let code = field[HEAD + bin] as usize;
        field[code / SLOTS..code / SLOTS + code % SLOTS].iter()
            .map(|&i| field[field[3] as usize + i as usize * PLANE]).collect()
    }

    #[test]
    fn every_cell_beside_a_wall_finds_it() {
        for degrees in [0.0, 12.0, 45.0, 81.0, 170.0, 260.0] {
            let p = wall(640.3, 611.7, 97.0, degrees);
            let mut field = Vec::new();
            pack(5000, 6000, &[p], &mut field);
            assert_eq!(field[..3], [4360.0, 5360.0, SIDE as f32]);
            for step in -96..=96 {
                for depth in [-1.5f32, 0.0, 1.5] {
                    let u = step as f32;
                    let x = p.x + p.n[1] * u + p.n[0] * depth;
                    let z = p.z - p.n[0] * u + p.n[1] * depth;
                    assert_eq!(at(&field, x, z), [p.x], "{degrees} degrees, {u} along, {depth} out");
                }
            }
        }
    }

    #[test]
    fn a_crowded_field_keeps_the_near_walls_and_its_size() {
        let planes: Vec<_> = (0..30_000).map(|i| wall(20.0 + (i % 250) as f32 * 5.0, 20.0 + (i / 250) as f32 * 10.0, 9.0, i as f32)).collect();
        let mut field = Vec::new();
        pack(0, 0, &planes, &mut field);
        assert!(field.len() <= CAPACITY, "{} words", field.len());
        assert!(!at(&field, 640.0, 640.0).is_empty(), "the walls at the eye were dropped");
        let codes = &field[HEAD..HEAD + (SIDE * SIDE) as usize];
        assert!(codes.iter().all(|&c| c as usize / SLOTS + c as usize % SLOTS <= field[3] as usize));
    }
}
