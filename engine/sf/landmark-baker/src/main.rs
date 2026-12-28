//! Offline San Francisco landmark pack baker (#1505).
//!
//! Compiles SF's procedural landmark definitions (`heroes.rs`, moved out of `engine/core`)
//! into place-agnostic streamed `LND1` / `LNDB` binary packs loaded by `core.wasm` via
//! `world_landmark_load` (`VoxelWorldSource`), plus the single-source Golden Gate probe
//! lookup table (`golden-gate-table.json`) consumed by `engine/test/golden-gate.mjs`.
//!
//! Usage:
//!   cargo run --release --manifest-path engine/sf/landmark-baker/Cargo.toml -- \
//!     --out engine/sf/landmarks/landmarks.bin \
//!     --gg-table engine/sf/landmarks/golden-gate-table.json

pub(crate) use village_core::{arch, hash, kinds, tree};

mod astra;
mod bridge;
mod google_campus;
mod green;
#[allow(dead_code, clippy::all)]
mod heroes;
mod hq;
mod letters;
mod pier;
mod seat;
mod spark;

use std::collections::{HashMap, HashSet};
use std::env;
use std::fmt::Write as FmtWrite;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

use village_core::landmarks::{
    self, DeckKnot, DeckStrip, Grid2D, LandmarkPack, LandmarkVolume, OwnsCell,
    FLAG_COATED_GLASS, FLAG_HAS_NIGHT, FLAG_OVER_GROUND_Y, FLAG_OWNS_ALL, FLAG_OWNS_OVER_GROUND,
    MASK_DRAPED_ROAD, MASK_ERASE_TREE_RETURN, MASK_ERASE_TREE_STEM,
    OWNS_ABOVE, OWNS_ALL, OWNS_NONE, OWNS_OUTSIDE_GAP,
};
use village_core::tree::Kind;

/// Bay Bridge western span heading cosine/sine max from `engine/sf/heroes.json` (~40° NE -> 0.77) for painted lane width (#712).
const BAY_BRIDGE_SLANT: f32 = 0.77;

struct LandmarkJob {
    id: u32,
    name: &'static str,
    /// Multi-LOD voxel steps in decimetres, ordered coarsest → finest (finer levels refine occupied coarse bricks +1 halo).
    steps: &'static [u16],
    /// Night-only landmarks (e.g. Transamerica Pyramid) emit metadata + night glow, 0 voxels.
    night_only: bool,
    /// Ownership grid step in decimetres (0 = use `FLAG_OWNS_ALL` or none).
    owns_step_dm: i32,
    /// Surface override grid step in decimetres (0 = none).
    surface_step_dm: i32,
}

const SF_JOBS: &[LandmarkJob] = &[
    LandmarkJob { id: heroes::SALESFORCE, name: "Salesforce Tower", steps: &[16, 8], night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::GOLDEN_GATE, name: "Golden Gate Bridge", steps: &[], night_only: false, owns_step_dm: 20, surface_step_dm: 20 },
    LandmarkJob { id: heroes::TRANSAMERICA, name: "Transamerica Pyramid", steps: &[8], night_only: true, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::BAY_BRIDGE, name: "Bay Bridge, western span", steps: &[8, 4], night_only: false, owns_step_dm: 20, surface_step_dm: 0 },
    LandmarkJob { id: heroes::FERRY_BUILDING, name: "Ferry Building", steps: &[4], night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::SUTRO_TOWER, name: "Sutro Tower", steps: &[8, 4], night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::CITY_HALL, name: "City Hall", steps: &[4], night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::FINE_ARTS, name: "Palace of Fine Arts", steps: &[4], night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::FORT_POINT, name: "Fort Point", steps: &[4], night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::ACADEMY_SCIENCES, name: "California Academy of Sciences", steps: &[4], night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::JAPANESE_TEA_GARDEN, name: "Japanese Tea Garden", steps: &[4], night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::BOTANICAL_GARDEN, name: "San Francisco Botanical Garden", steps: &[4], night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::CONSERVATORY, name: "Conservatory of Flowers", steps: &[4, 2], night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::PAINTED_LADIES, name: "Painted Ladies", steps: &[4, 2], night_only: false, owns_step_dm: 5, surface_step_dm: 0 },
    LandmarkJob { id: heroes::DE_YOUNG, name: "de Young Museum", steps: &[4], night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::PIER_1_HALF, name: "Pier 1 1/2 Bulkhead", steps: &[4, 2], night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::PIER_3, name: "Pier 3 Bulkhead", steps: &[4, 2], night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::OPENAI_HQ, name: "OpenAI HQ", steps: &[4, 2], night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: google_campus::GOOGLE_BAYFRONT, name: "Google Bayfront", steps: &[8, 4, 2], night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: google_campus::GEMINI_MONUMENT, name: "Gemini Neon Monument", steps: &[8, 4, 2], night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::ANTHROPIC_HQ, name: "Anthropic HQ", steps: &[], night_only: false, owns_step_dm: 5, surface_step_dm: 2 },
    LandmarkJob { id: heroes::THE_SPARK, name: "The Spark", steps: &[], night_only: false, owns_step_dm: 5, surface_step_dm: 2 },
    LandmarkJob { id: heroes::THE_SAVED_SEAT, name: "The Saved Seat", steps: &[], night_only: false, owns_step_dm: 0, surface_step_dm: 2 },
];

#[inline]
fn sample_landmark(id: u32, u: f32, y: f32, w: f32, s: f32) -> Kind {
    match id {
        heroes::BAY_BRIDGE => heroes::bay_bridge_on(u, y, w, s, BAY_BRIDGE_SLANT),
        _ => heroes::kind_at(id, u, y, w, s),
    }
}

fn bake_coarse_bricks(id: u32, reach: [f32; 6], step_dm: u16) -> HashMap<[i32; 3], [Kind; 64]> {
    let s = f32::from(step_dm) * 0.1;
    let u0 = (reach[0] / s).floor() as i32;
    let u1 = (reach[3] / s).ceil() as i32;
    let y0 = (reach[1] / s).floor() as i32;
    let y1 = (reach[4] / s).ceil() as i32;
    let w0 = (reach[2] / s).floor() as i32;
    let w1 = (reach[5] / s).ceil() as i32;

    let mut bricks: HashMap<[i32; 3], [Kind; 64]> = HashMap::new();
    for vy in y0..y1 {
        let y = (vy as f32 + 0.5) * s;
        for vw in w0..w1 {
            let w = (vw as f32 + 0.5) * s;
            for vu in u0..u1 {
                let u = (vu as f32 + 0.5) * s;
                let k = sample_landmark(id, u, y, w, s);
                if k == 0 {
                    continue;
                }
                let bkey = [vu.div_euclid(4), vy.div_euclid(4), vw.div_euclid(4)];
                let lx = vu.rem_euclid(4) as usize;
                let ly = vy.rem_euclid(4) as usize;
                let lz = vw.rem_euclid(4) as usize;
                bricks.entry(bkey).or_insert([0; 64])[lx + 4 * lz + 16 * ly] = k;
            }
        }
    }
    bricks
}

/// Refines a finer LOD volume strictly inside occupied coarse bricks (expanded by ±1 coarse brick halo)
/// so huge sparse spans like Golden Gate and Bay Bridge bake at 4 dm in < 1 s without missing thin cables/rails.
fn refine_fine_bricks(
    id: u32,
    reach: [f32; 6],
    coarse_dm: u16,
    coarse_keys: &[[i32; 3]],
    fine_dm: u16,
) -> HashMap<[i32; 3], [Kind; 64]> {
    let ratio = i32::from(coarse_dm / fine_dm);
    debug_assert!(coarse_dm % fine_dm == 0 && ratio >= 2);
    let s = f32::from(fine_dm) * 0.1;
    let u0 = (reach[0] / s).floor() as i32;
    let u1 = (reach[3] / s).ceil() as i32;
    let y0 = (reach[1] / s).floor() as i32;
    let y1 = (reach[4] / s).ceil() as i32;
    let w0 = (reach[2] / s).floor() as i32;
    let w1 = (reach[5] / s).ceil() as i32;

    // Collect unique coarse brick coordinates with ±1 brick halo.
    let mut active_coarse: HashSet<[i32; 3]> = HashSet::with_capacity(coarse_keys.len() * 4);
    for &[cx, cy, cz] in coarse_keys {
        for dy in -1..=1 {
            for dz in -1..=1 {
                for dx in -1..=1 {
                    active_coarse.insert([cx + dx, cy + dy, cz + dz]);
                }
            }
        }
    }

    let mut bricks: HashMap<[i32; 3], [Kind; 64]> = HashMap::new();
    for [cx, cy, cz] in active_coarse {
        let fbx0 = cx * ratio;
        let fby0 = cy * ratio;
        let fbz0 = cz * ratio;
        for fby in fby0..(fby0 + ratio) {
            let vy0 = (fby * 4).max(y0);
            let vy1 = (fby * 4 + 4).min(y1);
            if vy0 >= vy1 {
                continue;
            }
            for fbz in fbz0..(fbz0 + ratio) {
                let vw0 = (fbz * 4).max(w0);
                let vw1 = (fbz * 4 + 4).min(w1);
                if vw0 >= vw1 {
                    continue;
                }
                for fbx in fbx0..(fbx0 + ratio) {
                    let vu0 = (fbx * 4).max(u0);
                    let vu1 = (fbx * 4 + 4).min(u1);
                    if vu0 >= vu1 {
                        continue;
                    }
                    let mut cells = [0u16; 64];
                    let mut any = false;
                    for vy in vy0..vy1 {
                        let y = (vy as f32 + 0.5) * s;
                        let ly = (vy - fby * 4) as usize;
                        for vw in vw0..vw1 {
                            let w = (vw as f32 + 0.5) * s;
                            let lz = (vw - fbz * 4) as usize;
                            for vu in vu0..vu1 {
                                let u = (vu as f32 + 0.5) * s;
                                let k = sample_landmark(id, u, y, w, s);
                                if k != 0 {
                                    let lx = (vu - fbx * 4) as usize;
                                    cells[lx + 4 * lz + 16 * ly] = k;
                                    any = true;
                                }
                            }
                        }
                    }
                    if any {
                        bricks.insert([fbx, fby, fbz], cells);
                    }
                }
            }
        }
    }
    bricks
}

fn bake_conservatory_valley_planting(reach: [f32; 6], step_dm: u16) -> LandmarkVolume {
    let s = f32::from(step_dm) * 0.1;
    let u0 = (reach[0] / s).floor() as i32;
    let u1 = (reach[3] / s).ceil() as i32;
    let y0 = 0i32;
    let y1 = (24.0 / s).ceil() as i32;
    let w0 = (33.0 / s).floor() as i32;
    let w1 = (reach[5] / s).ceil() as i32;

    let mut bricks: HashMap<[i32; 3], [Kind; 64]> = HashMap::new();
    for vy in y0..y1 {
        let y = (vy as f32 + 0.5) * s;
        for vw in w0..w1 {
            let w = (vw as f32 + 0.5) * s;
            if w <= 33.0 {
                continue;
            }
            for vu in u0..u1 {
                let u = (vu as f32 + 0.5) * s;
                let Some(k) = heroes::valley_planting(u, y, w, s) else {
                    continue;
                };
                if k == 0 {
                    continue;
                }
                let bkey = [vu.div_euclid(4), vy.div_euclid(4), vw.div_euclid(4)];
                let lx = vu.rem_euclid(4) as usize;
                let ly = vy.rem_euclid(4) as usize;
                let lz = vw.rem_euclid(4) as usize;
                bricks.entry(bkey).or_insert([0; 64])[lx + 4 * lz + 16 * ly] = k;
            }
        }
    }
    LandmarkVolume::from_bricks_with_mode(step_dm, true, bricks)
}

fn bake_owns_grid(id: u32, reach: [f32; 6], step_dm: i32) -> Grid2D<u32> {
    let u0_dm = (reach[0] * 10.0).floor() as i32 - step_dm;
    let u1_dm = (reach[3] * 10.0).ceil() as i32 + step_dm;
    let w0_dm = (reach[2] * 10.0).floor() as i32 - step_dm;
    let w1_dm = (reach[5] * 10.0).ceil() as i32 + step_dm;
    let nu = ((u1_dm - u0_dm + step_dm - 1) / step_dm).max(1) as u32;
    let nw = ((w1_dm - w0_dm + step_dm - 1) / step_dm).max(1) as u32;
    let mut data = Vec::with_capacity((nu as usize) * (nw as usize));
    for iw in 0..nw {
        let w = (w0_dm as f32 + (iw as f32 + 0.5) * step_dm as f32) * 0.1;
        for iu in 0..nu {
            let u = (u0_dm as f32 + (iu as f32 + 0.5) * step_dm as f32) * 0.1;
            let cell = match id {
                heroes::GOLDEN_GATE => {
                    let o_neg = heroes::owns(id, u, -1.0, w);
                    let o_low = heroes::owns(id, u, 10.0, w);
                    let o_hi = heroes::owns(id, u, 30.0, w);
                    match (o_neg, o_low, o_hi) {
                        (true, true, true) => OwnsCell { mode: OWNS_ALL, a_dm: 0, b_dm: 0 },
                        (false, true, true) => OwnsCell { mode: OWNS_ABOVE, a_dm: 0, b_dm: 0 },
                        (true, false, true) => OwnsCell { mode: OWNS_OUTSIDE_GAP, a_dm: 0, b_dm: 220 },
                        (false, false, true) => OwnsCell { mode: OWNS_ABOVE, a_dm: 220, b_dm: 0 },
                        _ => OwnsCell { mode: OWNS_NONE, a_dm: 0, b_dm: 0 },
                    }
                }
                heroes::BAY_BRIDGE => {
                    let o_neg = heroes::owns(id, u, -1.0, w);
                    let o_hi = heroes::owns(id, u, 30.0, w);
                    if o_neg && o_hi {
                        OwnsCell { mode: OWNS_OUTSIDE_GAP, a_dm: 0, b_dm: 240 }
                    } else {
                        OwnsCell { mode: OWNS_NONE, a_dm: 0, b_dm: 0 }
                    }
                }
                _ => {
                    if heroes::owns(id, u, 1.0, w) {
                        OwnsCell { mode: OWNS_ALL, a_dm: 0, b_dm: 0 }
                    } else {
                        OwnsCell { mode: OWNS_NONE, a_dm: 0, b_dm: 0 }
                    }
                }
            };
            data.push(cell.pack());
        }
    }
    Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data }
}

fn bake_surface_grid(id: u32, reach: [f32; 6], step_dm: i32) -> Option<Grid2D<u16>> {
    let u0_dm = (reach[0] * 10.0).floor() as i32;
    let u1_dm = (reach[3] * 10.0).ceil() as i32;
    let w0_dm = (reach[2] * 10.0).floor() as i32;
    let w1_dm = (reach[5] * 10.0).ceil() as i32;
    let nu = ((u1_dm - u0_dm + step_dm - 1) / step_dm).max(1) as u32;
    let nw = ((w1_dm - w0_dm + step_dm - 1) / step_dm).max(1) as u32;
    let s = step_dm as f32 * 0.1;
    let mut data = Vec::with_capacity((nu as usize) * (nw as usize));
    let mut any = false;
    for iw in 0..nw {
        let w = (w0_dm as f32 + (iw as f32 + 0.5) * step_dm as f32) * 0.1;
        for iu in 0..nu {
            let u = (u0_dm as f32 + (iu as f32 + 0.5) * step_dm as f32) * 0.1;
            // Runtime `surface_at_world` suppresses the bridge-approach override where terrain meets the deck.
            let k = heroes::surface_at(id, u, w, -100.0, s).unwrap_or(0);
            if k != 0 {
                any = true;
            }
            data.push(k);
        }
    }
    any.then_some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
}

/// The ground's height where a landmark lays its own: a stair's treads, or a whole deck.
fn bake_tread_grid(id: u32) -> Option<Grid2D<i16>> {
    type Height = fn(f32, f32) -> Option<f32>;
    let over = |reach: [f32; 6]| [reach[0], reach[2], reach[3], reach[5]].map(|m| (m * 10.0) as i32);
    let ([u0_dm, w0_dm, u1_dm, w1_dm], step_dm, height): ([i32; 4], i32, Height) = match id {
        heroes::CONSERVATORY => ([-80, 410, 100, 510], 2, heroes::conservatory_stairs),
        heroes::ANTHROPIC_HQ => (over(hq::REACH), 5, pier::deck),
        heroes::THE_SPARK => (over(spark::REACH), 5, spark::deck_top),
        heroes::THE_SAVED_SEAT => (over(seat::REACH), 2, seat::lay),
        _ => return None,
    };
    let (nu, nw) = (((u1_dm - u0_dm) / step_dm) as u32, ((w1_dm - w0_dm) / step_dm) as u32);
    let mut data = Vec::with_capacity((nu as usize) * (nw as usize));
    for iw in 0..nw {
        let w = (w0_dm as f32 + (iw as f32 + 0.5) * step_dm as f32) * 0.1;
        for iu in 0..nu {
            let u = (u0_dm as f32 + (iu as f32 + 0.5) * step_dm as f32) * 0.1;
            let cm = height(u, w)
                .map(|m| (m * 100.0).round().clamp(f32::from(i16::MIN + 1), f32::from(i16::MAX)) as i16)
                .unwrap_or(i16::MIN);
            data.push(cm);
        }
    }
    Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
}

fn bake_mask_grid(id: u32, reach: [f32; 6]) -> Option<Grid2D<u8>> {
    match id {
        heroes::CONSERVATORY => {
            let (u0_dm, w0_dm, step_dm) = (-250, 240, 5);
            let (nu, nw) = (100u32, 60u32);
            let mut data = Vec::with_capacity((nu as usize) * (nw as usize));
            for iw in 0..nw {
                let w = (w0_dm as f32 + (iw as f32 + 0.5) * step_dm as f32) * 0.1;
                for iu in 0..nu {
                    let u = (u0_dm as f32 + (iu as f32 + 0.5) * step_dm as f32) * 0.1;
                    let mut m = 0u8;
                    if heroes::valley_palm_stem(u, w) {
                        m |= MASK_ERASE_TREE_STEM;
                    }
                    if heroes::valley_palm_return(u, w) {
                        m |= MASK_ERASE_TREE_RETURN;
                    }
                    data.push(m);
                }
            }
            Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
        }
        heroes::GOLDEN_GATE => {
            let step_dm = 20;
            let u0_dm = (reach[0] * 10.0).floor() as i32;
            let u1_dm = (reach[3] * 10.0).ceil() as i32;
            let w0_dm = (reach[2] * 10.0).floor() as i32;
            let w1_dm = (reach[5] * 10.0).ceil() as i32;
            let nu = ((u1_dm - u0_dm + step_dm - 1) / step_dm).max(1) as u32;
            let nw = ((w1_dm - w0_dm + step_dm - 1) / step_dm).max(1) as u32;
            let mut data = Vec::with_capacity((nu as usize) * (nw as usize));
            for iw in 0..nw {
                let w = (w0_dm as f32 + (iw as f32 + 0.5) * step_dm as f32) * 0.1;
                for iu in 0..nu {
                    let u = (u0_dm as f32 + (iu as f32 + 0.5) * step_dm as f32) * 0.1;
                    // Runtime `draped_road` checks `ground_m < deck - 3.0`; bake the full horizontal corridor footprint here.
                    let m = if heroes::draped_north_highway(u, w, -1000.0) {
                        MASK_DRAPED_ROAD
                    } else {
                        0
                    };
                    data.push(m);
                }
            }
            Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
        }
        google_campus::GOOGLE_BAYFRONT | google_campus::GEMINI_MONUMENT => {
            let step_dm = 10;
            let u0_dm = (reach[0] * 10.0).floor() as i32;
            let u1_dm = (reach[3] * 10.0).ceil() as i32;
            let w0_dm = (reach[2] * 10.0).floor() as i32;
            let w1_dm = (reach[5] * 10.0).ceil() as i32;
            let nu = ((u1_dm - u0_dm + step_dm - 1) / step_dm).max(1) as u32;
            let nw = ((w1_dm - w0_dm + step_dm - 1) / step_dm).max(1) as u32;
            let mut data = Vec::with_capacity((nu as usize) * (nw as usize));
            for iw in 0..nw {
                let w = (w0_dm as f32 + (iw as f32 + 0.5) * step_dm as f32) * 0.1;
                for iu in 0..nu {
                    let u = (u0_dm as f32 + (iu as f32 + 0.5) * step_dm as f32) * 0.1;
                    let erase = if id == google_campus::GOOGLE_BAYFRONT {
                        google_campus::google_bayfront_erase_poles(u, w)
                    } else {
                        google_campus::gemini_monument_erase_poles(u, w)
                    };
                    data.push(if erase { MASK_ERASE_TREE_STEM | MASK_ERASE_TREE_RETURN } else { 0 });
                }
            }
            Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
        }
        _ => None,
    }
}

fn smooth01(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn bake_decks(id: u32) -> Vec<DeckStrip> {
    match id {
        heroes::GOLDEN_GATE => {
            let u0 = heroes::GG_SOUTH;
            let u1 = heroes::GG_NORTH;
            let du = 2.0f32;
            let n = ((u1 - u0) / du).ceil() as usize + 1;
            let mut knots = Vec::with_capacity(n);
            for i in 0..n {
                let u = u0 + i as f32 * du;
                let (center_w, slope) = heroes::gg_line(u);
                let norm = (1.0 + slope * slope).sqrt();
                let half_w = 15.0 * norm;
                let y_m = heroes::gg_road_at(u, 0.0);
                // Preserve exact Toll Plaza lateral cross-fall `dy/dw = -GG_PLAZA_FALL * (1 - smooth01(...)) / hypot(1, slope)`.
                let slope_w = -heroes::GG_PLAZA_FALL
                    * (1.0 - smooth01((u - heroes::GG_SOUTH) / heroes::GG_PLAZA_FALL_RUN))
                    / norm;
                knots.push(DeckKnot { center_w, half_w, y_m, slope_w });
            }
            vec![DeckStrip {
                layer: -1,
                layer0_u_max: -1285.0,
                u0,
                du,
                knots,
            }]
        }
        heroes::BAY_BRIDGE => {
            let u0 = heroes::BB_WEST - heroes::BB_WEST_REACH;
            let u1 = heroes::BB_EAST;
            let du = 2.0f32;
            let n = ((u1 - u0) / du).ceil() as usize + 1;
            let half_w = heroes::BB_PLANE + 2.5;
            let mut upper = Vec::with_capacity(n);
            let mut lower = Vec::with_capacity(n);
            for i in 0..n {
                let u = u0 + i as f32 * du;
                let y_up = heroes::bb_road(u);
                upper.push(DeckKnot { center_w: 0.0, half_w, y_m: y_up, slope_w: 0.0 });
                lower.push(DeckKnot { center_w: 0.0, half_w, y_m: y_up - 7.6, slope_w: 0.0 });
            }
            vec![
                // `-2` matches any layer >= 2, preserving multi-level ramp matching.
                DeckStrip { layer: -2, layer0_u_max: f32::NEG_INFINITY, u0, du, knots: upper },
                DeckStrip { layer: 1, layer0_u_max: f32::NEG_INFINITY, u0, du, knots: lower },
            ]
        }
        _ => Vec::new(),
    }
}

fn bake_landmark(job: &LandmarkJob) -> LandmarkPack {
    let reach = heroes::reach(job.id).expect("known SF landmark reach");
    let night_opt = heroes::night(job.id);
    let mut flags = 0u32;
    let night = if let Some(n) = night_opt {
        flags |= FLAG_HAS_NIGHT;
        n
    } else {
        [0.0; 12]
    };
    if matches!(
        job.id,
        heroes::SALESFORCE
            | heroes::TRANSAMERICA
            | heroes::SUTRO_TOWER
            | heroes::FORT_POINT
            | heroes::DE_YOUNG
            | heroes::OPENAI_HQ
    ) {
        flags |= FLAG_OWNS_ALL;
    }
    if matches!(
        job.id,
        heroes::JAPANESE_TEA_GARDEN
            | heroes::BOTANICAL_GARDEN
            | heroes::ACADEMY_SCIENCES
            | heroes::DE_YOUNG
            | heroes::OPENAI_HQ
            | heroes::PAINTED_LADIES
            | heroes::FORT_POINT
            | heroes::CONSERVATORY
            | google_campus::GOOGLE_BAYFRONT
            | google_campus::GEMINI_MONUMENT
    ) {
        flags |= FLAG_OWNS_OVER_GROUND;
    }
    if matches!(job.id, heroes::JAPANESE_TEA_GARDEN | heroes::BOTANICAL_GARDEN) {
        flags |= FLAG_OVER_GROUND_Y;
    }
    if job.id == heroes::SALESFORCE {
        flags |= FLAG_COATED_GLASS;
    }

    let mut volumes = Vec::new();
    if !job.night_only && !job.steps.is_empty() {
        let mut prev_dm = job.steps[0];
        let mut prev_bricks = bake_coarse_bricks(job.id, reach, prev_dm);
        let mut prev_keys: Vec<[i32; 3]> = prev_bricks.keys().copied().collect();
        volumes.push(LandmarkVolume::from_bricks(prev_dm, prev_bricks));
        for &fine_dm in &job.steps[1..] {
            prev_bricks = refine_fine_bricks(job.id, reach, prev_dm, &prev_keys, fine_dm);
            prev_keys = prev_bricks.keys().copied().collect();
            prev_dm = fine_dm;
            volumes.push(LandmarkVolume::from_bricks(fine_dm, prev_bricks));
        }
        if job.id == heroes::CONSERVATORY {
            volumes.push(bake_conservatory_valley_planting(reach, 4));
        }
        volumes.sort_by_key(|v| (v.over_ground, v.step_dm));
    }
    match job.id {
        heroes::ANTHROPIC_HQ => volumes.extend(hq::green()),
        heroes::THE_SPARK => volumes.extend(spark::green()),
        heroes::THE_SAVED_SEAT => volumes.extend(seat::green()),
        _ => {}
    }
    let owns_grid = if job.owns_step_dm > 0 {
        Some(bake_owns_grid(job.id, reach, job.owns_step_dm))
    } else {
        None
    };
    let surface_grid = if job.surface_step_dm > 0 {
        bake_surface_grid(job.id, reach, job.surface_step_dm)
    } else {
        None
    };
    let tread_grid = bake_tread_grid(job.id);
    let mask_grid = bake_mask_grid(job.id, reach);
    let decks = bake_decks(job.id);

    LandmarkPack {
        id: job.id,
        flags,
        reach,
        night,
        volumes,
        owns_grid,
        surface_grid,
        tread_grid,
        mask_grid,
        decks,
        shapes: match job.id {
            heroes::GOLDEN_GATE => Some(bridge::golden_gate().clone()),
            heroes::ANTHROPIC_HQ => Some(hq::shapes().clone()),
            heroes::THE_SPARK => Some(spark::shapes().clone()),
            heroes::THE_SAVED_SEAT => Some(seat::shapes().clone()),
            _ => None,
        },
        house: None,
    }
}

/// Emits the single-source Golden Gate probe table directly from `heroes::gg_probe` so
/// `engine/test/golden-gate.mjs` never duplicates geometry formulas in JavaScript (#1505).
fn build_golden_gate_table_json() -> String {
    let south = heroes::gg_probe(8, 0.0, 0.0);
    let north = heroes::gg_probe(9, 0.0, 0.0);
    let mouth_u = heroes::gg_probe(17, 0.0, 0.0);
    let (mouth_w0, mouth_turn) = heroes::gg_line(mouth_u);

    let u0 = (south - 40.0).floor() as i32;
    let u1 = (north + 260.0).ceil() as i32;
    let mut s = String::with_capacity(64 * 1024);
    let _ = writeln!(s, "{{");
    let _ = writeln!(s, "  \"version\": 1,");
    let _ = writeln!(s, "  \"source\": \"engine/sf/landmark-baker/src/heroes.rs\",");
    let _ = writeln!(s, "  \"scalars\": {{");
    let names = [
        (8u32, "SOUTH"), (9, "NORTH"), (10, "PLANE"), (11, "BAY_D"), (12, "BAY_RO"),
        (13, "BAY_RI"), (14, "BAR_TOP"), (15, "MOUTH_OUT"), (16, "ABUT"), (17, "MOUTH_U"),
        (18, "TOWER"), (19, "BALCONY_LONG"), (20, "BALCONY_OUT"),
    ];
    for (idx, (k, name)) in names.iter().enumerate() {
        let comma = if idx + 1 < names.len() { "," } else { "" };
        let _ = writeln!(s, "    \"{}\": {}{}", name, heroes::gg_probe(*k, 0.0, 0.0), comma);
    }
    let _ = writeln!(s, "  }},");
    let _ = writeln!(s, "  \"gtP0w\": {},", heroes::GT_P0W);
    let _ = writeln!(s, "  \"gtDir\": [{}, {}],", heroes::GT_DIR.0, heroes::GT_DIR.1);
    let _ = writeln!(s, "  \"mouthW0\": {},", mouth_w0);
    let _ = writeln!(s, "  \"mouthTurn\": {},", mouth_turn);
    let _ = writeln!(s, "  \"u0\": {},", u0);
    let _ = writeln!(s, "  \"du\": 1,");
    let _ = writeln!(s, "  \"samples\": [");
    for u_i in u0..=u1 {
        let u = u_i as f32;
        let (lw, slope) = heroes::gg_line(u);
        let road_center = heroes::gg_probe(0, u, lw);
        let norm = (1.0 + slope * slope).sqrt();
        let plaza_slope_w = if u < north - 1.0 {
            -heroes::GG_PLAZA_FALL * (1.0 - smooth01((u - south) / heroes::GG_PLAZA_FALL_RUN)) / norm
        } else {
            0.0
        };
        let comma = if u_i < u1 { "," } else { "" };
        let _ = writeln!(s, "    [{:.5}, {:.6}, {:.5}, {:.6}]{}", lw, slope, road_center, plaza_slope_w, comma);
    }
    let _ = writeln!(s, "  ]");
    let _ = writeln!(s, "}}");
    s
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut out_path = PathBuf::from("engine/sf/landmarks/landmarks.bin");
    let mut gg_table_path = PathBuf::from("engine/sf/landmarks/golden-gate-table.json");
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--out" && i + 1 < args.len() {
            out_path = PathBuf::from(&args[i + 1]);
            i += 2;
        } else if args[i] == "--gg-table" && i + 1 < args.len() {
            gg_table_path = PathBuf::from(&args[i + 1]);
            i += 2;
        } else {
            i += 1;
        }
    }

    let t0 = Instant::now();
    let mut packs = Vec::with_capacity(SF_JOBS.len());
    for job in SF_JOBS {
        let jt = Instant::now();
        let pack = bake_landmark(job);
        let bricks: usize = pack.volumes.iter().map(LandmarkVolume::brick_count).sum();
        let pool_words: usize = pack.volumes.iter().map(|v| v.pool.len()).sum();
        let encoded_len = pack.encode_lnd1().len();
        eprintln!(
            "  [{:2}] {:32} vols={} bricks={:6} pool={:6}w shapes={:4} lnd1={:8}B ({:.2}s)",
            job.id,
            job.name,
            pack.volumes.len(),
            bricks,
            pool_words,
            pack.shapes.as_ref().map_or(0, |s| s.shapes().len()),
            encoded_len,
            jt.elapsed().as_secs_f64()
        );
        packs.push(pack);
    }

    let bundle = landmarks::encode_bundle(&packs);
    let decoded = landmarks::decode_any(&bundle).expect("LNDB bundle round-trip must decode");
    assert_eq!(decoded.len(), packs.len());

    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent).expect("create landmark output directory");
    }
    fs::write(&out_path, &bundle).expect("write LNDB bundle");

    let gg_json = build_golden_gate_table_json();
    if let Some(parent) = gg_table_path.parent() {
        fs::create_dir_all(parent).expect("create golden-gate-table output directory");
    }
    fs::write(&gg_table_path, &gg_json).expect("write golden-gate-table.json");

    eprintln!(
        "sf-landmark-baker: wrote {} ({} landmarks, {} bytes raw) + {} ({} bytes) in {:.2}s",
        out_path.display(),
        packs.len(),
        bundle.len(),
        gg_table_path.display(),
        gg_json.len(),
        t0.elapsed().as_secs_f64()
    );
}
