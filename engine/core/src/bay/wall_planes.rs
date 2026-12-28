//! The exact planes behind the voxel walls near the eye (#1440). A wall on any
//! bearing but the grid's is a flight of 10 cm steps. The primary pass still
//! finds the cell, so holes, openings and collision stay the tree's own, and
//! then draws an intact outermost cell on the plane it was cut from.
use super::{RoofEdge, STATE, landmark_near, landmark_on_wall, street_faces, with_hero_index};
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
/// Words a grid of a whole building's quarter cells takes (`houses::Lattice`): they lie before the planes, how many there
/// are after them, so that word is the one before the first plane.
pub const GRID: usize = 12;
/// A field holds no more grids than this: the nearest houses'. (A tower of an uneven outline has a hundred.)
const GRIDS: usize = 1024;

/// One wall. `x` and `z` are its middle from the field's corner, `n` faces out.
#[derive(Clone, Copy, Debug)]
struct Plane {
    x: f32,
    z: f32,
    half: f32,
    n: [f32; 2],
    base: i32,
    eave: i32,
    /// Storey height | first floor line that carries a belt << 8 | has a cornice << 16.
    trim: i32,
    /// Low 23 bits of building seed for deterministic `(buildingId, floor, bay)` upper-window parallax (#1562).
    seed: u32,
    /// Bit 9: no whole wall, so no seeded windows. Bit 10: a wall that looks into a room (#2580).
    /// `module (0..255) | (flip_tangent << 8)` so `cs_vis` matches `bay_window_layout` bay indexing exactly (#1562).
    mod_flip: i32,
}

thread_local! {
    static FIELD: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static FACES: RefCell<Vec<street_faces::StreetFace>> = const { RefCell::new(Vec::new()) };
}

fn gather(x: i32, z: i32) -> Vec<Plane> {
    let corner = [x - REACH, z - REACH];
    let mut planes = Vec::new();
    STATE.with(|s| {
        let packs = s.packs.borrow();
        FACES.with_borrow_mut(|faces| {
        for p in packs.iter().filter(|p| p.gstep <= 10) {
            for b in &p.buildings {
                if !b.stands() || b.special != 0
                    || x + REACH < b.low[0] - 12 || z + REACH < b.low[1] - 12
                    || x - REACH > b.high[0] + 12 || z - REACH > b.high[1] + 12
                { continue; }
                let family = p.segments_for(b.first, b.count).first().map(|s| s.family).unwrap_or_default();
                let landmark = landmark_near(b);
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
                    let eave = b.facade_top(i, street_faces::edge_eave(a[2], b.eave_med));
                    if landmark && landmark_on_wall(p, mid, n, long, (b.base + eave) / 2) { continue; }
                    let storey = b.storey.clamp(1, 255);
                    let street = a[2] & 2 != 0 && long <= 480.0 && (39..=260).contains(&(eave - b.base))
                        && (b.home || b.ground_floor == 1 || b.traits.has_any()) && b.storey >= 20 && b.module >= 10;
                    let uphill = p.ground(a[0], a[1]).max(p.ground(c[0], c[1]));
                    let shop = p.segments_for(i, 1).iter().filter(|s| s.display.is_some()).map(|s| s.grade + 42).max();
                    let clear = (uphill + if b.ground_floor == 1 { 42 } else { 24 }).max(shop.unwrap_or(i32::MIN));
                    let plane_base = if b.traits.floors >= 2 && b.traits.upper_base > 0 {
                        b.base + i32::from(b.traits.upper_base) - storey
                    } else {
                        b.base
                    };
                    let belted = family.belted() && !super::suppresses_floor_belts(b);
                    let first = if street && belted { ((clear - plane_base + storey - 1).div_euclid(storey)).clamp(1, 255) } else { 255 };
                    let cornice = street
                        && long >= 10.0
                        && a[2] & 131 == 131
                        && match b.traits.roof_edge {
                            RoofEdge::Flat | RoofEdge::Parapet | RoofEdge::Gable | RoofEdge::Mansard => false,
                            RoofEdge::Cornice => true,
                            RoofEdge::Inherit => family.bracketed(),
                        };
                    let main_upper_host = long >= b.module as f32;
                    planes.push(Plane {
                        x: mid[0] - corner[0] as f32, z: mid[1] - corner[1] as f32, half: long * 0.5, n,
                        base: plane_base, eave, trim: storey | first << 8 | (cornice as i32) << 16,
                        seed: if main_upper_host { b.seed & 0x007f_ffff } else { 0 },
                        mod_flip: b.module.clamp(1, 255) | ((!inside as i32) << 8) | (((!main_upper_host) as i32) << 9),
                    });
                }
                if b.home || b.ground_floor == 1 {
                    faces.clear();
                    street_faces::joinery(p, b, [x, z], faces);
                    // The three painted faces of each projecting bay.
                    planes.extend(faces.iter().filter(|f| f.form == 26.0 && !(landmark && f.on_landmark(p, x, z))).map(|f| {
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
        // The walls of the buildings made whole from rules, inside and out.
        with_hero_index(|all, idx| {
            let mut matched = Vec::new();
            idx.collect_in_box(all, x - REACH, z - REACH, x + REACH, z + REACH, &mut matched);
            for hi in matched {
                let h = &all[hi as usize];
                if h.sort < crate::landmarks::HOUSES { continue; }
                let turned = |[u, w]: [f32; 2]| [u * h.along[0] - w * h.along[1], u * h.along[1] + w * h.along[0]];
                crate::landmarks::house_faces(h.sort, |from, to, n, y, indoors| {
                    let [a, c] = [from, to].map(turned);
                    planes.push(Plane {
                        x: (h.at[0] - corner[0]) as f32 + (a[0] + c[0]) * 5.0, z: (h.at[2] - corner[1]) as f32 + (a[1] + c[1]) * 5.0,
                        half: (c[0] - a[0]).hypot(c[1] - a[1]) * 5.0, n: turned(n),
                        base: h.at[1] + (y[0] * 10.0) as i32, eave: h.at[1] + (y[1] * 10.0) as i32,
                        // (No belt and no cornice of the page's own: they are the house's.)
                        trim: 255 | 255 << 8, seed: 0, mod_flip: 30 | 1 << 9 | i32::from(indoors) << 10,
                    });
                });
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

/// The grids of the whole buildings in reach, the nearest house first and each house's own grid before its slanted ones:
/// origin from the field's corner (cells), its way along (x, z), its box along and across (quarter cells) and in height
/// (cells of the world), and for a house's own how many slanted ones come after it.
fn grids(x: i32, z: i32) -> Vec<[f32; GRID]> {
    let mut houses: Vec<(i64, Vec<[f32; GRID]>)> = Vec::new();
    with_hero_index(|all, idx| {
        let mut matched = Vec::new();
        idx.collect_in_box(all, x - REACH, z - REACH, x + REACH, z + REACH, &mut matched);
        for hi in matched {
            let h = &all[hi as usize];
            if h.sort < crate::landmarks::HOUSES { continue; }
            let mut of = Vec::new();
            crate::landmarks::house_grids(h.sort, |g| {
                let (c, s) = (h.along[0], h.along[1]);
                let [cos, sin] = g.way;
                of.push([
                    (h.at[0] - x + REACH) as f32 + (g.at[0] * c - g.at[1] * s) * 10.0, (h.at[2] - z + REACH) as f32 + (g.at[0] * s + g.at[1] * c) * 10.0,
                    c * cos - s * sin, s * cos + c * sin,
                    f32::from(g.a[0]), f32::from(g.a[1]), f32::from(g.o[0]), f32::from(g.o[1]),
                    h.at[1] as f32 + f32::from(g.y[0]) * 0.25, h.at[1] as f32 + f32::from(g.y[1]) * 0.25, 0.0, 0.0,
                ]);
            });
            let n = of.len();
            if let Some(own) = of.first_mut() { own[10] = (n - 1) as f32; }
            let off = |i: usize, at: i32| i64::from((h.low[i] - at).max(at - h.high[i]).max(0));
            houses.push((off(0, x).pow(2) + off(1, z).pow(2), of));
        }
    });
    houses.sort_by_key(|(off, _)| *off);
    let mut out = Vec::new();
    for (_, of) in houses {
        if out.len() + of.len() > GRIDS { continue; }
        out.extend(of);
    }
    out
}

fn pack(x: i32, z: i32, planes: &[Plane], grids: &[[f32; GRID]], out: &mut Vec<f32>) {
    let cells = (SIDE * SIDE) as usize;
    let mut lists: Vec<Vec<u32>> = vec![Vec::new(); cells];
    let mut words = HEAD + cells + grids.len() * GRID + 1;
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
    out.extend(grids.iter().flatten());
    out.push(grids.len() as f32);
    for p in &kept {
        out.extend([p.x, p.z, p.half, p.n[0], p.n[1], p.base as f32, p.eave as f32, p.trim as f32, p.seed as f32, p.mod_flip as f32]);
    }
}

/// The walls within 64 m of a column, binned for the primary pass. Borrowed
/// through the next call.
#[unsafe(no_mangle)]
pub extern "C" fn bay_wall_field(x: i32, z: i32) -> *const f32 {
    FIELD.with_borrow_mut(|out| {
        let (planes, grids) = (gather(x, z), grids(x, z));
        pack(x, z, &planes, &grids, out);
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
            pack(5000, 6000, &[p], &[], &mut field);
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
        pack(0, 0, &planes, &[[1.5; GRID]; 14], &mut field);
        assert_eq!(field[field[3] as usize - 1], 14.0);
        assert_eq!(field[field[3] as usize - 2], 1.5);
        assert!(field.len() <= CAPACITY, "{} words", field.len());
        assert!(!at(&field, 640.0, 640.0).is_empty(), "the walls at the eye were dropped");
        let codes = &field[HEAD..HEAD + (SIDE * SIDE) as usize];
        assert!(codes.iter().all(|&c| c as usize / SLOTS + c as usize % SLOTS <= field[3] as usize));
    }
}
