//! The exact planes behind the voxel walls near the eye (#1440). A wall on any
//! bearing but the grid's is a flight of 10 cm steps. The primary pass still
//! finds the cell, so holes, openings and collision stay the tree's own, and
//! then draws an intact outermost cell on the plane it was cut from.
use crate::houses::{FarWall, HEAD_WORDS, HeadSort, LINES};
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

/// Far-wall + roof field for levels 1..5 (#2580): 64 cells (6.4 m) a bin, 160 bins a side, as far as the city is cells at
/// all (512 m each way), 11 words a plane, and before the planes the lines of the fronts that have some (`houses::general::Lines`).
/// The last two of a plane are the box at its top, or the machine it is (`houses::heads::Head`), 0 where there is none.
/// The page's shader shares these constants (`wall-surface.ts`); `engine/test/style-c-finish.mjs` holds them together.
pub const FAR_BIN: i32 = 64;
pub const FAR_SIDE: i32 = 160;
pub const FAR_PLANE: usize = 11;
const FAR_SLOTS: usize = 32;
/// (A bin's list is packed as an f32, exact to 524,288 words.)
pub const FAR_CAPACITY: usize = 294912;
const FAR_REACH: i32 = FAR_BIN * FAR_SIDE / 2;
/// Skip short trim facets under 1.5 m (15 cells).
const FAR_MIN_LEN: f32 = 15.0;
/// How far off a machine on a roof is still told (10 cm): there its cells are 80 cm wide, and it is two or three pixels high.
const MACHINE_REACH: f32 = 2600.0;

/// One far outer wall or pitched roof slope: `x` and `z` from the field's corner.
type FarPlane = FarWall;

#[derive(Default)]
struct FarScratch {
    ids: Vec<u32>,
    planes: Vec<FarPlane>,
    order: Vec<(f32, u32)>,
    counts: Vec<u16>,
    offsets: Vec<u32>,
    pairs: Vec<(u16, u16)>,
    kept: Vec<(FarPlane, u32)>,
    /// The lines of the fronts kept, a building's once.
    lines: Vec<[f32; LINES]>,
    /// Active time-sliced far-wall build state (`bay_far_wall_begin` / `bay_far_wall_step`).
    job_x: i32,
    job_z: i32,
    job_cursor: usize,
    job_active: bool,
}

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
    static FAR_FIELD: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
    static FAR_SCRATCH: RefCell<FarScratch> = RefCell::new(FarScratch::default());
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
                    let eave = street_faces::edge_eave(a[2], b.eave_med);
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
                crate::landmarks::house_faces(h.sort, |from, to, n, y, indoors, boards| {
                    let [a, c] = [from, to].map(turned);
                    planes.push(Plane {
                        x: (h.at[0] - corner[0]) as f32 + (a[0] + c[0]) * 5.0, z: (h.at[2] - corner[1]) as f32 + (a[1] + c[1]) * 5.0,
                        half: (c[0] - a[0]).hypot(c[1] - a[1]) * 5.0, n: turned(n),
                        base: h.at[1] + (y[0] * 10.0) as i32, eave: h.at[1] + (y[1] * 10.0) as i32,
                        // (No belt and no cornice of the page's own: they are the house's.)
                        trim: 255 | 255 << 8, seed: 0, mod_flip: 30 | 1 << 9 | i32::from(indoors) << 10 | i32::from(boards) << 11,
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
/// (cells of the world), for a house's own how many slanted ones come after it, and the paint of the house's boards.
fn grids(x: i32, z: i32) -> Vec<[f32; GRID]> {
    let mut houses: Vec<(i64, Vec<[f32; GRID]>)> = Vec::new();
    with_hero_index(|all, idx| {
        let mut matched = Vec::new();
        idx.collect_in_box(all, x - REACH, z - REACH, x + REACH, z + REACH, &mut matched);
        for hi in matched {
            let h = &all[hi as usize];
            if h.sort < crate::landmarks::HOUSES { continue; }
            let mut of = Vec::new();
            crate::landmarks::house_grids(h.sort, |g, boards| {
                let (c, s) = (h.along[0], h.along[1]);
                let [cos, sin] = g.way;
                of.push([
                    (h.at[0] - x + REACH) as f32 + (g.at[0] * c - g.at[1] * s) * 10.0, (h.at[2] - z + REACH) as f32 + (g.at[0] * s + g.at[1] * c) * 10.0,
                    c * cos - s * sin, s * cos + c * sin,
                    f32::from(g.a[0]), f32::from(g.a[1]), f32::from(g.o[0]), f32::from(g.o[1]),
                    h.at[1] as f32 + f32::from(g.y[0]) * 0.25, h.at[1] as f32 + f32::from(g.y[1]) * 0.25, 0.0, f32::from(boards),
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

fn slope_run(p: &FarPlane) -> f32 {
    if p.slope <= 0.0 {
        return 0.0;
    }
    let m = if p.slope >= 100.0 { p.slope - 100.0 } else { p.slope };
    ((p.top - p.base) / m.max(0.01)).clamp(0.0, 400.0)
}

fn bins_far(p: &FarPlane, mut visit: impl FnMut(usize)) {
    // (A look asks the bin where it met a cell, up to 1.15 cells from the wall: 3.2 m cells.)
    const ROOM: f32 = 38.0;
    const DIAG_ROOM: f32 = ROOM * 1.42;
    let half_bin = FAR_BIN as f32 * 0.5;
    let range = |lo: f32, hi: f32| {
        let bin = |v: f32| (v / FAR_BIN as f32).floor() as i32;
        bin(lo).max(0)..=bin(hi).min(FAR_SIDE - 1)
    };
    if p.slope > 0.0 {
        let half_r = slope_run(p) * 0.5;
        let cx = p.x - p.n[0] * half_r;
        let cz = p.z - p.n[1] * half_r;
        let rx = p.n[1].abs() * p.half + p.n[0].abs() * half_r + DIAG_ROOM;
        let rz = p.n[0].abs() * p.half + p.n[1].abs() * half_r + DIAG_ROOM;
        let bin_pad = half_bin * (p.n[0].abs() + p.n[1].abs()) + ROOM;
        let cover_n = bin_pad + half_r;
        let cover_t = bin_pad + p.half;
        for bz in range(cz - rz, cz + rz) {
            for bx in range(cx - rx, cx + rx) {
                let mx = (bx * FAR_BIN) as f32 + half_bin - cx;
                let mz = (bz * FAR_BIN) as f32 + half_bin - cz;
                if (mx * p.n[0] + mz * p.n[1]).abs() <= cover_n
                    && (mx * p.n[1] - mz * p.n[0]).abs() <= cover_t
                {
                    visit((bz * FAR_SIDE + bx) as usize);
                }
            }
        }
        return;
    }
    let (tx, tz) = (p.n[1].abs() * p.half + DIAG_ROOM, p.n[0].abs() * p.half + DIAG_ROOM);
    let cover = half_bin * (p.n[0].abs() + p.n[1].abs()) + ROOM;
    for bz in range(p.z - tz, p.z + tz) {
        for bx in range(p.x - tx, p.x + tx) {
            let middle = [(bx * FAR_BIN) as f32 + half_bin - p.x, (bz * FAR_BIN) as f32 + half_bin - p.z];
            if (middle[0] * p.n[0] + middle[1] * p.n[1]).abs() <= cover {
                visit((bz * FAR_SIDE + bx) as usize);
            }
        }
    }
}

fn gather_far_ids(x: i32, z: i32, ids: &mut Vec<u32>, planes: &mut Vec<FarPlane>) {
    planes.clear();
    with_hero_index(|all, idx| {
        idx.collect_house_ids_in_box_fast(all, x - FAR_REACH, z - FAR_REACH, x + FAR_REACH, z + FAR_REACH, ids);
    });
}

fn gather_far_slice(x: i32, z: i32, ids: &[u32], planes: &mut Vec<FarPlane>) {
    let corner = [x - FAR_REACH, z - FAR_REACH];
    let span = (FAR_BIN * FAR_SIDE) as f32;
    let reach = FAR_REACH as f32;
    crate::landmarks::for_each_house_far_walls(ids, corner, FAR_MIN_LEN, |p| {
        let pad = p.half + slope_run(&p) + 18.0;
        if p.x + pad < 0.0 || p.z + pad < 0.0 || p.x - pad > span || p.z - pad > span {
            return;
        }
        if p.head.is_some_and(|h| h.sort == HeadSort::Machine) && (p.x - reach).hypot(p.z - reach) > MACHINE_REACH {
            return;
        }
        planes.push(p);
    });
}

fn gather_far(x: i32, z: i32, ids: &mut Vec<u32>, planes: &mut Vec<FarPlane>) {
    gather_far_ids(x, z, ids, planes);
    gather_far_slice(x, z, ids, planes);
}

fn pack_far(x: i32, z: i32, scratch: &mut FarScratch, out: &mut Vec<f32>) {
    let cells = (FAR_SIDE * FAR_SIDE) as usize;
    let planes = &scratch.planes;
    scratch.counts.resize(cells, 0);
    scratch.counts.fill(0);
    scratch.offsets.resize(cells, 0);
    scratch.pairs.clear();
    scratch.kept.clear();
    scratch.lines.clear();
    scratch.order.clear();
    scratch.order.reserve(planes.len());
    let reach_f = FAR_REACH as f32;
    for (i, p) in planes.iter().enumerate() {
        let half_r = slope_run(p) * 0.5;
        let dx = p.x - p.n[0] * half_r - reach_f;
        let dz = p.z - p.n[1] * half_r - reach_f;
        let dist = (dx * dx + dz * dz).sqrt() - (p.half + half_r);
        scratch.order.push((dist, i as u32));
    }
    scratch.order.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));

    let mut words = HEAD + cells;
    let max_bin = (FAR_SLOTS - 1) as u16;
    for &(_, idx) in &scratch.order {
        let p = planes[idx as usize];
        let mut uses = 0usize;
        bins_far(&p, |k| {
            if scratch.counts[k] < max_bin {
                uses += 1;
            }
        });
        if uses == 0 {
            continue;
        }
        // (A building's walls lie near each other: its lines are looked for among the last told, or told again.)
        let told = p.lines.map(|l| scratch.lines.iter().rev().take(32).position(|t| *t == l).map(|back| scratch.lines.len() - 1 - back));
        if words + uses + FAR_PLANE + LINES > FAR_CAPACITY {
            break;
        }
        let lines = match (told, p.lines) {
            (Some(Some(at)), _) => at as u32 + 1,
            (Some(None), Some(l)) => {
                scratch.lines.push(l);
                words += LINES;
                scratch.lines.len() as u32
            }
            _ => 0,
        };
        let id = scratch.kept.len() as u16;
        bins_far(&p, |k| {
            if scratch.counts[k] < max_bin {
                scratch.counts[k] += 1;
                scratch.pairs.push((k as u16, id));
                words += 1;
            }
        });
        words += FAR_PLANE;
        scratch.kept.push((p, lines));
    }

    let first_plane = words - scratch.kept.len() * FAR_PLANE;
    out.clear();
    out.resize(words, 0.0);
    out[0] = (x - FAR_REACH) as f32;
    out[1] = (z - FAR_REACH) as f32;
    out[2] = FAR_SIDE as f32;
    out[3] = first_plane as f32;

    let mut at = HEAD + cells;
    for k in 0..cells {
        let c = usize::from(scratch.counts[k]);
        out[HEAD + k] = (at * FAR_SLOTS + c) as f32;
        scratch.offsets[k] = at as u32;
        at += c;
    }
    for &(bin, id) in &scratch.pairs {
        let dst = scratch.offsets[usize::from(bin)] as usize;
        out[dst] = f32::from(id);
        scratch.offsets[usize::from(bin)] = (dst + 1) as u32;
    }
    // (Where a front's lines are is told from the start of the field: 0 for none.)
    let first_lines = first_plane - scratch.lines.len() * LINES;
    for (to, l) in out[first_lines..].chunks_exact_mut(LINES).zip(&scratch.lines) {
        to.copy_from_slice(l);
    }
    let mut pw = first_plane;
    for (p, lines) in &scratch.kept {
        out[pw] = p.x;
        out[pw + 1] = p.z;
        out[pw + 2] = p.half;
        out[pw + 3] = p.n[0];
        out[pw + 4] = p.n[1];
        out[pw + 5] = p.base;
        out[pw + 6] = p.top;
        out[pw + 7] = p.slope;
        out[pw + 8] = if *lines > 0 { (first_lines + (*lines as usize - 1) * LINES) as f32 } else { 0.0 };
        if let Some(head) = p.head {
            out[pw + 9..pw + 9 + HEAD_WORDS].copy_from_slice(&head.told());
        }
        pw += FAR_PLANE;
    }
}

/// The outer walls of generated houses within ~512 m of a column, binned for the walls of levels 1..5 (#2580).
/// Reads raw records directly without building any house. Borrowed through the next call.
#[unsafe(no_mangle)]
pub extern "C" fn bay_far_wall_field(x: i32, z: i32) -> *const f32 {
    FAR_FIELD.with_borrow_mut(|out| {
        FAR_SCRATCH.with_borrow_mut(|scratch| {
            scratch.job_active = false;
            gather_far(x, z, &mut scratch.ids, &mut scratch.planes);
            pack_far(x, z, scratch, out);
        });
        out.as_ptr()
    })
}

/// Begins a time-sliced far-wall field build for `(x, z)` so live driving never stalls between frames (#2855).
/// Call [`bay_far_wall_step`] until it returns `1`, then read [`bay_far_wall_field_ptr`] / [`bay_far_wall_field_words`].
#[unsafe(no_mangle)]
pub extern "C" fn bay_far_wall_begin(x: i32, z: i32) -> i32 {
    FAR_SCRATCH.with_borrow_mut(|scratch| {
        gather_far_ids(x, z, &mut scratch.ids, &mut scratch.planes);
        scratch.job_x = x;
        scratch.job_z = z;
        scratch.job_cursor = 0;
        scratch.job_active = true;
        scratch.ids.len().min(i32::MAX as usize) as i32
    })
}

/// Advances an active far-wall field build by up to `budget` houses, or packs the final field once all houses are
/// gathered. Returns `1` when `FAR_FIELD` is complete and ready to read, `0` while more slices remain.
#[unsafe(no_mangle)]
pub extern "C" fn bay_far_wall_step(budget: u32) -> i32 {
    FAR_SCRATCH.with_borrow_mut(|scratch| {
        if !scratch.job_active {
            return 1;
        }
        let total = scratch.ids.len();
        if scratch.job_cursor < total {
            let take = (budget.max(1) as usize).min(total - scratch.job_cursor);
            let start = scratch.job_cursor;
            let end = start + take;
            let (x, z) = (scratch.job_x, scratch.job_z);
            let ids = &scratch.ids[start..end];
            gather_far_slice(x, z, ids, &mut scratch.planes);
            scratch.job_cursor = end;
            // Always yield between the last gather slice and `pack_far` when work was done so sorting/binning
            // runs in its own clean post-frame slice.
            if total > 0 {
                return 0;
            }
        }
        let (x, z) = (scratch.job_x, scratch.job_z);
        FAR_FIELD.with_borrow_mut(|out| pack_far(x, z, scratch, out));
        scratch.job_active = false;
        1
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_far_wall_field_ptr() -> *const f32 { FAR_FIELD.with_borrow(Vec::as_ptr) }

#[unsafe(no_mangle)]
pub extern "C" fn bay_far_wall_field_words() -> usize { FAR_FIELD.with_borrow(Vec::len) }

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

    fn far_wall(x: f32, z: f32, half: f32, degrees: f32) -> FarPlane {
        let (s, c) = degrees.to_radians().sin_cos();
        FarPlane::new(x, z, half, [s, c], 0.0, 240.0, 0.0)
    }

    fn far_at(field: &[f32], x: f32, z: f32) -> Vec<[f32; FAR_PLANE]> {
        let bin = (z as usize / FAR_BIN as usize) * FAR_SIDE as usize + x as usize / FAR_BIN as usize;
        let code = field[HEAD + bin] as usize;
        let first_plane = field[3] as usize;
        field[code / FAR_SLOTS..code / FAR_SLOTS + code % FAR_SLOTS]
            .iter()
            .map(|&i| {
                let k = first_plane + i as usize * FAR_PLANE;
                std::array::from_fn(|w| field[k + w])
            })
            .collect()
    }

    #[test]
    fn every_far_cell_beside_a_wall_finds_it_at_levels_1_to_5() {
        for degrees in [0.0, 12.0, 30.0, 45.0, 81.0, 170.0, 260.0] {
            let p = far_wall(2560.3, 2511.7, 180.0, degrees);
            let mut scratch = FarScratch::default();
            scratch.planes.push(p);
            let mut field = Vec::new();
            pack_far(50000, 60000, &mut scratch, &mut field);
            assert_eq!(field[..3], [(50000 - FAR_REACH) as f32, (60000 - FAR_REACH) as f32, FAR_SIDE as f32]);
            for level in [1u32, 2, 3, 4, 5] {
                let s = (1u32 << level) as f32;
                let mut u = -178.0f32;
                while u <= 178.0 {
                    for depth in [-1.15 * s, 0.0, 0.7 * s] {
                        let x = p.x + p.n[1] * u + p.n[0] * depth;
                        let z = p.z - p.n[0] * u + p.n[1] * depth;
                        let got = far_at(&field, x, z);
                        assert_eq!(got.len(), 1, "{degrees} deg, L{level}, u={u}, depth={depth}");
                        assert!((got[0][0] - p.x).abs() < 1e-3);
                    }
                    u += s;
                }
            }
        }
    }

    #[test]
    fn a_crowded_far_field_keeps_the_near_walls_and_its_size() {
        let planes = (0..30_000)
            .map(|i| far_wall((i % 250) as f32 * (FAR_REACH as f32 / 125.0), (i / 250) as f32 * (FAR_REACH as f32 / 60.0), 40.0, i as f32))
            .collect();
        let mut scratch = FarScratch { planes, ..FarScratch::default() };
        let mut field = Vec::new();
        pack_far(0, 0, &mut scratch, &mut field);
        assert!(field.len() <= FAR_CAPACITY, "{} words", field.len());
        assert!(!far_at(&field, FAR_REACH as f32, FAR_REACH as f32).is_empty(), "the walls at the eye were dropped");
        let codes = &field[HEAD..HEAD + (FAR_SIDE * FAR_SIDE) as usize];
        assert!(codes.iter().all(|&c| c as usize / FAR_SLOTS + c as usize % FAR_SLOTS <= field[3] as usize));
    }

    #[test]
    fn far_planes_from_raw_records_match_lot_lines_and_setback_without_building() {
        use crate::houses::{Corner, Form, Look, Ring, Use, Volume};
        use crate::houses::record::{HouseStyle, Site};
        use std::sync::Arc;

        let mut sites = Vec::new();
        // Plain lots across styles at non-zero turns.
        for (i, style) in [
            HouseStyle::Edwardian,
            HouseStyle::BrickCommercial,
            HouseStyle::StuccoApartment,
            HouseStyle::VictorianFlat,
            HouseStyle::ModernFlat,
            HouseStyle::SteppedMasonry,
            HouseStyle::PostwarGrid,
            HouseStyle::DarkOffice,
            HouseStyle::PostmodernStone,
            HouseStyle::GlassCurtain,
            HouseStyle::ResidentialSlab,
            HouseStyle::Works,
        ]
        .into_iter()
        .enumerate()
        {
            let mut s = Site::level([20_000 + i as i32 * 4_000, 30_000], 523_599 + i as i32 * 70_000, 120);
            s.key = 100 + i as u64;
            s.style = style.as_u8();
            sites.push(s);
        }

        // An outlined tower with a podium ring (0..180 dm), a set-back shaft ring (180..720 dm),
        // a rooftop plant room (720..780 dm), and a mast (must be skipped).
        let corner = |a: i16, o: i16| Corner { at: [a, o], ground: 0, blind: 0, street: true };
        let podium = Ring::new(vec![vec![corner(0, 0), corner(1200, 0), corner(1200, 1000), corner(0, 1000)]]).unwrap();
        let shaft = Ring::new(vec![vec![corner(200, 200), corner(1000, 200), corner(1000, 800), corner(200, 800)]]).unwrap();
        let plant = Ring::new(vec![vec![corner(400, 350), corner(800, 350), corner(800, 650), corner(400, 650)]]).unwrap();
        let mast = Ring::new(vec![vec![corner(580, 480), corner(620, 480), corner(620, 520), corner(580, 520)]]).unwrap();
        let form = Form::new(
            Look::default(),
            vec![podium.clone(), shaft.clone(), plant.clone(), mast],
            vec![
                Volume { ring: 0, usage: Use::Rooms, top: 180 },
                Volume { ring: 1, usage: Use::Rooms, top: 720 },
                Volume { ring: 2, usage: Use::Plant, top: 780 },
                Volume { ring: 3, usage: Use::Mast, top: 920 },
            ],
        )
        .unwrap();
        let mut tower = Site::level([24_000, 34_000], 523_599, 100);
        tower.key = 999;
        tower.style = HouseStyle::GlassCurtain.as_u8();
        tower.width = 1200;
        tower.depth = 1000;
        tower.form = Some(Arc::new(form));
        sites.push(tower.clone());

        let raw = crate::houses::store::RawHouses::from_sites(&sites);
        let field_corner = [1000, 2000];
        let mut raw_planes = Vec::new();
        for i in 0..raw.len() {
            let rec = raw.record(i).unwrap();
            crate::houses::record::raw_far_walls(
                rec,
                raw.hsx_body(),
                raw.hsx_stride,
                i,
                raw.hsv_section(),
                raw.form_offset(i),
                field_corner,
                FAR_MIN_LEN,
                None,
                None,
                |p| raw_planes.push(p),
            );
        }

        // Every plain lot's 4 lot_lines and the tower's podium + shaft + plant walls must appear, with zero mast walls.
        for site in &sites {
            for line in site.lot_lines() {
                if line.long < FAR_MIN_LEN {
                    continue;
                }
                let mx = line.from[0] + line.way[0] * (line.long * 0.5) - field_corner[0] as f32;
                let mz = line.from[1] + line.way[1] * (line.long * 0.5) - field_corner[1] as f32;
                let n = [-line.inward[0], -line.inward[1]];
                let found = raw_planes.iter().any(|p| {
                    p.slope <= 0.0
                        && (p.x - mx).abs() < 0.05
                        && (p.z - mz).abs() < 0.05
                        && (p.half - line.long * 0.5).abs() < 0.05
                        && (p.n[0] - n[0]).abs() < 1e-4
                        && (p.n[1] - n[1]).abs() < 1e-4
                });
                assert!(found, "missing lot line for style {} key {}", site.style, site.key);
            }
        }
        // Check set-back shaft (ring 1, foot = 280, exact Screen(110) parapet top = 820 + 27.5 = 847.5, flag = 0.0)
        // and plant (foot = 820, exact plant parapet top = 880 + 2.0 = 882.0, flag = 0.0).
        let (s, c) = (tower.turn as f32 * 1e-6).sin_cos();
        let (along, back) = ([c, s], [-s, c]);
        let ox = (tower.corner[0] - field_corner[0] * 10) as f32 * 0.1;
        let oz = (tower.corner[1] - field_corner[1] * 10) as f32 * 0.1;
        for (ring, want_foot, want_top) in [(&shaft, 280.0f32, 847.5f32), (&plant, 820.0f32, 882.0f32)] {
            for e in ring.edges() {
                let mx = ox + along[0] * (e.from[0] + e.way[0] * e.long * 0.5) * 0.25 + back[0] * (e.from[1] + e.way[1] * e.long * 0.5) * 0.25;
                let mz = oz + along[1] * (e.from[0] + e.way[0] * e.long * 0.5) * 0.25 + back[1] * (e.from[1] + e.way[1] * e.long * 0.5) * 0.25;
                let n = [
                    -(along[0] * e.inward[0] + back[0] * e.inward[1]),
                    -(along[1] * e.inward[0] + back[1] * e.inward[1]),
                ];
                let found = raw_planes.iter().any(|p| {
                    p.slope == 0.0
                        && (p.x - mx).abs() < 0.05
                        && (p.z - mz).abs() < 0.05
                        && (p.half - e.long * 0.125).abs() < 0.05
                        && (p.n[0] - n[0]).abs() < 1e-4
                        && (p.n[1] - n[1]).abs() < 1e-4
                        && (p.base - want_foot).abs() < 0.05
                        && (p.top - want_top).abs() < 0.05
                });
                assert!(found, "missing volume edge foot={want_foot} top={want_top}");
            }
        }
        // Verify wall count: 12 plain lots * 4 + tower (podium 4 + shaft 4 + plant 4, 0 mast) = 60 wall planes.
        let wall_count = raw_planes.iter().filter(|p| p.slope <= 0.0).count();
        assert_eq!(wall_count, 12 * 4 + 12);

        // Verify bay_far_wall_field runs without building a single House in HouseStore.
        let mut store = crate::houses::store::HouseStore::default();
        store.raise(&sites, None);
        assert_eq!(store.total_builds(), 0);
        let ids: Vec<u32> = (0..sites.len() as u32).map(|i| crate::landmarks::HOUSES + i).collect();
        let mut count = 0usize;
        // (Machines are told from the plan of the whole building, which the raw record alone has not.)
        store.for_each_far_walls(&ids, field_corner, FAR_MIN_LEN, |p| count += usize::from(!p.head.is_some_and(|h| h.sort == HeadSort::Machine)));
        assert_eq!(count, raw_planes.len());
        assert_eq!(store.total_builds(), 0, "far wall extraction must never build any house");

        // Verify time-sliced `gather_far_slice` + `pack_far` is bit-exact with single-shot `pack_far` (#2855).
        let (fx, fz) = (field_corner[0] + FAR_REACH, field_corner[1] + FAR_REACH);
        let mut whole_scratch = FarScratch::default();
        whole_scratch.ids = ids.clone();
        store.for_each_far_walls(&whole_scratch.ids, field_corner, FAR_MIN_LEN, |p| whole_scratch.planes.push(p));
        let mut whole_out = Vec::new();
        pack_far(fx, fz, &mut whole_scratch, &mut whole_out);

        let mut sliced_scratch = FarScratch::default();
        sliced_scratch.ids = ids;
        for chunk in sliced_scratch.ids.chunks(3) {
            store.for_each_far_walls(chunk, field_corner, FAR_MIN_LEN, |p| sliced_scratch.planes.push(p));
        }
        let mut sliced_out = Vec::new();
        pack_far(fx, fz, &mut sliced_scratch, &mut sliced_out);
        assert_eq!(sliced_out, whole_out, "sliced far-wall build must match whole build word-for-word");
    }

    #[test]
    fn far_parapet_flags_and_pitched_roof_slopes_cover_every_roof_kind() {
        use crate::houses::record::{HouseStyle, RoofExtra, Site};

        // 1. Flat-coping ModernFlat: all 4 walls get flat parapet flag == 0.0, 0 slopes.
        let mut flat = Site::level([20_000, 30_000], 523_599, 100);
        flat.key = 201;
        flat.style = HouseStyle::ModernFlat.as_u8();
        flat.streets = 0b0001; // front street only
        flat.eave_2dm = 60; // 12.0 m roof

        // 2. Peaked gable VictorianFlat: all 4 walls get flag == -1.0 (no flat parapet clip) + 2 pitched roof slopes.
        let mut gable = Site::level([22_000, 30_000], 523_599, 100);
        gable.key = 202;
        gable.style = HouseStyle::VictorianFlat.as_u8();
        gable.extras.roof_extra = RoofExtra::GablePeak as u8;

        // 3. Mansard Edwardian on a corner: street front & left get flag == -1.0 + 2 steep mansard slopes,
        //    non-street right & back party walls keep flat parapet flag == 0.0.
        let mut mansard = Site::level([24_000, 30_000], 523_599, 100);
        mansard.key = 203;
        mansard.style = HouseStyle::Edwardian.as_u8();
        mansard.streets = 0b0011; // front + left street
        mansard.extras.roof_extra = RoofExtra::Mansard as u8;

        // 4. TileEave StuccoApartment: front gets flag == -1.0 + terracotta slope (>100), non-street sides flag == 0.0.
        let mut tile = Site::level([26_000, 30_000], 523_599, 100);
        tile.key = 204;
        tile.style = HouseStyle::StuccoApartment.as_u8();
        tile.streets = 0b0001;
        tile.extras.roof_extra = RoofExtra::TileEave as u8;

        let sites = [flat, gable, mansard, tile];
        let raw = crate::houses::store::RawHouses::from_sites(&sites);
        let fc = [1000, 2000];
        let extract = |i: usize| {
            let mut out = Vec::new();
            crate::houses::record::raw_far_walls(
                raw.record(i).unwrap(), raw.hsx_body(), raw.hsx_stride, i, raw.hsv_section(), raw.form_offset(i),
                fc, FAR_MIN_LEN, None, None, |p| out.push(p),
            );
            out
        };

        let p_flat = extract(0);
        assert_eq!(p_flat.len(), 4);
        assert!(p_flat.iter().all(|p| p.slope == 0.0), "flat coping walls must all have flat parapet flag 0.0");

        let p_gable = extract(1);
        let g_walls: Vec<_> = p_gable.iter().filter(|p| p.slope <= 0.0).collect();
        let g_slopes: Vec<_> = p_gable.iter().filter(|p| p.slope > 0.0 && p.slope < 100.0).collect();
        assert_eq!(g_walls.len(), 4);
        assert!(g_walls.iter().all(|p| p.slope == -1.0), "gable walls must not clip parapet");
        assert_eq!(g_slopes.len(), 2, "gable must emit 2 pitched roof slopes");

        // Verify 2D roof slope binning covers every cell from eave to ridge.
        let mut scratch = FarScratch { planes: g_slopes.iter().map(|&&p| p).collect(), ..FarScratch::default() };
        let mut field = Vec::new();
        pack_far(fc[0] + FAR_REACH, fc[1] + FAR_REACH, &mut scratch, &mut field);
        for &sp in &g_slopes {
            let run = slope_run(sp);
            for frac in [0.05f32, 0.5, 0.95] {
                let qx = sp.x - sp.n[0] * (run * frac);
                let qz = sp.z - sp.n[1] * (run * frac);
                let got = far_at(&field, qx, qz);
                assert!(got.iter().any(|g| g[7] > 0.0 && (g[0] - sp.x).abs() < 0.05), "missing slope bin at frac={frac}");
            }
        }

        let p_mansard = extract(2);
        let m_flat = p_mansard.iter().filter(|p| p.slope == 0.0).count();
        let m_cornice = p_mansard.iter().filter(|p| p.slope == -1.0).count();
        let m_slopes = p_mansard.iter().filter(|p| p.slope > 1.5 && p.slope < 100.0).count();
        assert_eq!((m_flat, m_cornice, m_slopes), (2, 2, 2), "corner mansard: 2 party flat, 2 street no-clip, 2 slopes");

        let p_tile = extract(3);
        let t_flat = p_tile.iter().filter(|p| p.slope == 0.0).count();
        let t_no_clip = p_tile.iter().filter(|p| p.slope == -1.0).count();
        let t_brick_slopes = p_tile.iter().filter(|p| p.slope >= 100.0).count();
        assert_eq!((t_flat, t_no_clip, t_brick_slopes), (3, 1, 1), "tile eave: 3 party flat, 1 street no-clip, 1 brick slope");
    }
}
