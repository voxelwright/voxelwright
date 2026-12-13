//! Offline San Francisco landmark pack baker (#1505).
//!
//! Compiles SF's procedural landmark definitions (`heroes.rs`, moved out of `engine/core`)
//! into place-agnostic streamed `LND1` / `LNDB` binary packs loaded by `core.wasm` via
//! `world_landmark_load` (`VoxelWorldSource`).
//!
//! Usage:
//!   cargo run --release --manifest-path engine/sf/landmark-baker/Cargo.toml -- \
//!     --out engine/sf/landmarks/landmarks.bin

pub(crate) use village_core::{arch, bay, hash, kinds, tree};

#[allow(dead_code, clippy::all)]
mod heroes;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

use village_core::landmarks::{
    self, DeckKnot, DeckStrip, Grid2D, LandmarkPack, LandmarkVolume, OwnsCell,
    FLAG_HAS_NIGHT, FLAG_OVER_GROUND_Y, FLAG_OWNS_ALL, FLAG_OWNS_OVER_GROUND,
    MASK_DRAPED_ROAD, MASK_ERASE_TREE, OWNS_ABOVE, OWNS_ALL, OWNS_NONE, OWNS_OUTSIDE_GAP,
};
use village_core::tree::Kind;

struct LandmarkJob {
    id: u32,
    name: &'static str,
    /// Primary voxel bake step in decimetres (matching `engine/sf/heroes.json` `step ?? 8`).
    step_dm: u16,
    /// Night-only landmarks (e.g. Transamerica Pyramid) emit metadata + night glow, 0 voxels.
    night_only: bool,
    /// Ownership grid step in decimetres (0 = use `FLAG_OWNS_ALL` or none).
    owns_step_dm: i32,
    /// Surface override grid step in decimetres (0 = none).
    surface_step_dm: i32,
}

const SF_JOBS: &[LandmarkJob] = &[
    LandmarkJob { id: heroes::SALESFORCE, name: "Salesforce Tower", step_dm: 8, night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::GOLDEN_GATE, name: "Golden Gate Bridge", step_dm: 16, night_only: false, owns_step_dm: 20, surface_step_dm: 20 },
    LandmarkJob { id: heroes::TRANSAMERICA, name: "Transamerica Pyramid", step_dm: 8, night_only: true, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::BAY_BRIDGE, name: "Bay Bridge, western span", step_dm: 8, night_only: false, owns_step_dm: 20, surface_step_dm: 0 },
    LandmarkJob { id: heroes::FERRY_BUILDING, name: "Ferry Building", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::SUTRO_TOWER, name: "Sutro Tower", step_dm: 8, night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::CITY_HALL, name: "City Hall", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::FINE_ARTS, name: "Palace of Fine Arts", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::FORT_POINT, name: "Fort Point", step_dm: 4, night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::ACADEMY_SCIENCES, name: "California Academy of Sciences", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::JAPANESE_TEA_GARDEN, name: "Japanese Tea Garden", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::BOTANICAL_GARDEN, name: "San Francisco Botanical Garden", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::CONSERVATORY, name: "Conservatory of Flowers", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 10 },
    LandmarkJob { id: heroes::PAINTED_LADIES, name: "Painted Ladies", step_dm: 4, night_only: false, owns_step_dm: 5, surface_step_dm: 0 },
    LandmarkJob { id: heroes::DE_YOUNG, name: "de Young Museum", step_dm: 4, night_only: false, owns_step_dm: 0, surface_step_dm: 0 },
    LandmarkJob { id: heroes::PIER_1_HALF, name: "Pier 1 1/2 Bulkhead", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
    LandmarkJob { id: heroes::PIER_3, name: "Pier 3 Bulkhead", step_dm: 4, night_only: false, owns_step_dm: 10, surface_step_dm: 0 },
];

fn bake_volume(id: u32, reach: [f32; 6], step_dm: u16) -> LandmarkVolume {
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
                let k = heroes::kind_at(id, u, y, w, s);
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
    LandmarkVolume::from_bricks(step_dm, bricks)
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
            let k = heroes::surface_at(id, u, w, 0.0, s).unwrap_or(0);
            if k != 0 {
                any = true;
            }
            data.push(k);
        }
    }
    any.then_some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
}

fn bake_tread_grid(id: u32) -> Option<Grid2D<i16>> {
    if id != heroes::CONSERVATORY {
        return None;
    }
    let (u0_dm, w0_dm, step_dm) = (-80, 410, 2);
    let (nu, nw) = (90u32, 50u32);
    let mut data = Vec::with_capacity((nu as usize) * (nw as usize));
    for iw in 0..nw {
        let w = (w0_dm as f32 + (iw as f32 + 0.5) * step_dm as f32) * 0.1;
        for iu in 0..nu {
            let u = (u0_dm as f32 + (iu as f32 + 0.5) * step_dm as f32) * 0.1;
            let cm = heroes::conservatory_stairs(u, w)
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
                    let m = if heroes::valley_palm_stem(u, w) || heroes::valley_palm_return(u, w) {
                        MASK_ERASE_TREE
                    } else {
                        0
                    };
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
                    let m = if heroes::draped_north_highway(u, w, 0.0) {
                        MASK_DRAPED_ROAD
                    } else {
                        0
                    };
                    data.push(m);
                }
            }
            Some(Grid2D { u0_dm, w0_dm, step_dm, nu, nw, data })
        }
        _ => None,
    }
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
                let half_w = 15.0 * (1.0 + slope * slope).sqrt();
                let y_m = heroes::gg_road_at(u, 0.0);
                knots.push(DeckKnot { center_w, half_w, y_m });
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
                upper.push(DeckKnot { center_w: 0.0, half_w, y_m: y_up });
                lower.push(DeckKnot { center_w: 0.0, half_w, y_m: y_up - 7.6 });
            }
            vec![
                DeckStrip { layer: 2, layer0_u_max: f32::NEG_INFINITY, u0, du, knots: upper },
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
    ) {
        flags |= FLAG_OWNS_ALL;
    }
    if matches!(
        job.id,
        heroes::JAPANESE_TEA_GARDEN
            | heroes::BOTANICAL_GARDEN
            | heroes::ACADEMY_SCIENCES
            | heroes::DE_YOUNG
            | heroes::PAINTED_LADIES
            | heroes::FORT_POINT
            | heroes::CONSERVATORY
    ) {
        flags |= FLAG_OWNS_OVER_GROUND;
    }
    if matches!(job.id, heroes::JAPANESE_TEA_GARDEN | heroes::BOTANICAL_GARDEN) {
        flags |= FLAG_OVER_GROUND_Y;
    }

    let volumes = if job.night_only {
        Vec::new()
    } else {
        vec![bake_volume(job.id, reach, job.step_dm)]
    };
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
    }
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mut out_path = PathBuf::from("engine/sf/landmarks/landmarks.bin");
    let mut i = 1;
    while i < args.len() {
        if args[i] == "--out" && i + 1 < args.len() {
            out_path = PathBuf::from(&args[i + 1]);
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
        let bricks: usize = pack.volumes.iter().map(|v| v.bricks.len()).sum();
        let pool_words: usize = pack.volumes.iter().map(|v| v.pool.len()).sum();
        let encoded_len = pack.encode_lnd1().len();
        eprintln!(
            "  [{:2}] {:32} step={:2}dm bricks={:6} pool={:6}w lnd1={:7}B ({:.2}s)",
            job.id,
            job.name,
            job.step_dm,
            bricks,
            pool_words,
            encoded_len,
            jt.elapsed().as_secs_f64()
        );
        packs.push(pack);
    }

    let bundle = landmarks::encode_bundle(&packs);
    // Self-check decode round-trip before writing to disk
    let decoded = landmarks::decode_any(&bundle).expect("LNDB bundle round-trip must decode");
    assert_eq!(decoded.len(), packs.len());

    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent).expect("create landmark output directory");
    }
    fs::write(&out_path, &bundle).expect("write LNDB bundle");
    eprintln!(
        "sf-landmark-baker: wrote {} ({} landmarks, {} bytes raw) in {:.2}s",
        out_path.display(),
        packs.len(),
        bundle.len(),
        t0.elapsed().as_secs_f64()
    );
}
