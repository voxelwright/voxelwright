//! Shared native SF Bay demolition scenario builder and runner (`sim-lab`, #2883).
//!
//! Provides a single source of truth for synthetic SF Bay (`BAY1`) pack construction used by both
//! `bodies::tests::streaming` and the native CPU `sim-lab` binary, plus optional disk-loaded
//! cooked (`BAYC`) or raw (`BAY1`) Bay packs. Gated behind `#[cfg(any(test, feature = "offline-tools"))]`
//! so slim browser Wasm (`--no-default-features --lib`) stays completely untouched.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::bodies::anomalies;
use crate::bodies::{Bodies, Tier};
use crate::kinds::{BRICK, CONCRETE, OWN, PLASTER, WOOD, kind, material_name};
use crate::tree::Kind;

/// Maximum allowed rocket count per run so pathological CLI inputs fail cleanly instead of OOM-aborting.
pub const MAX_ROCKETS: usize = 10_000;

/// `BAY1` wire magic (`"BAY1"` little-endian).
const BAY1_MAGIC: i32 = 0x3159_4142;
/// `BAY1` class flags (mirrors `bay/pack.rs`: `PAVEMENT = 1`, `CANOPY = 8`).
const CLASS_PAVEMENT: u8 = 1;
const CLASS_CANOPY: u8 = 8;

/// RAII guard that clears thread-local Bay pack state on drop so scenarios never leak packs.
pub struct ClearBay;

impl Drop for ClearBay {
    fn drop(&mut self) {
        crate::bay::clear();
    }
}

/// One synthetic mapped building footprint inside a generated `BAY1` pack.
#[derive(Clone, Debug)]
pub struct SyntheticBuilding {
    /// Ring vertices `[x, z, edge_flags]` in 10 cm world cells.
    pub verts: Vec<[i32; 3]>,
    /// Roof top height in 10 cm cells.
    pub roof: i32,
    pub wall: Kind,
    pub trim: Kind,
    pub style: u32,
    pub base: i32,
}

/// One synthetic broadleaf street tree trunk + canopy crown inside a generated `BAY1` pack.
#[derive(Clone, Copy, Debug)]
pub struct SyntheticTree {
    pub x: i32,
    pub z: i32,
    pub top_y: i32,
    pub trunk_radius: i32,
    pub crown_radius: i32,
}

/// Specification for a synthetic `BAY1` pack loaded directly into `crate::bay`.
///
/// Native offline runs do not load external `LND1` landmark packs, so tall SF landmarks are
/// modeled directly as mapped high-rise `BAY1` building footprints.
#[derive(Clone, Debug)]
pub struct SyntheticBaySpec {
    pub span: i32,
    pub gstep: i32,
    pub gw: i32,
    pub tstep: i32,
    pub tw: i32,
    pub ground_y: i16,
    pub buildings: Vec<SyntheticBuilding>,
    pub trees: Vec<SyntheticTree>,
}

impl SyntheticBaySpec {
    /// Standard 128 m × 128 m (`1280 × 1280` cells) fine Bay tile sampled at 1 m (`10` cells).
    pub fn fine_128m(ground_y: i16) -> Self {
        Self {
            span: 1280,
            gstep: 10,
            gw: 129,
            tstep: 10,
            tw: 129,
            ground_y,
            buildings: Vec::new(),
            trees: Vec::new(),
        }
    }
}

/// Stepped-L 6-vertex footprint mirroring real SF lot geometry used by `bay::make`.
pub fn stepped_l_verts(x0: i32, z0: i32, w: i32, d: i32) -> Vec<[i32; 3]> {
    let notch_w = (w * 3) / 4;
    let notch_d = (d * 11) / 24;
    let flags = 3 | 4;
    vec![
        [x0, z0, flags],
        [x0 + w, z0, flags],
        [x0 + w, z0 + notch_d, flags],
        [x0 + notch_w, z0 + notch_d, flags],
        [x0 + notch_w, z0 + d, flags],
        [x0, z0 + d, flags],
    ]
}

/// Axis-aligned rectangle 4-vertex footprint for dense tower cores and corner storefronts.
pub fn rect_verts(x0: i32, z0: i32, w: i32, d: i32) -> Vec<[i32; 3]> {
    let flags = 3 | 4;
    vec![
        [x0, z0, flags],
        [x0 + w, z0, flags],
        [x0 + w, z0 + d, flags],
        [x0, z0 + d, flags],
    ]
}

fn building_bbox(verts: &[[i32; 3]]) -> ([i32; 2], [i32; 2]) {
    let (mut min_x, mut max_x) = (i32::MAX, i32::MIN);
    let (mut min_z, mut max_z) = (i32::MAX, i32::MIN);
    for v in verts {
        min_x = min_x.min(v[0]);
        max_x = max_x.max(v[0]);
        min_z = min_z.min(v[1]);
        max_z = max_z.max(v[1]);
    }
    ([min_x, min_z], [max_x, max_z])
}

/// Encodes a [`SyntheticBaySpec`] into raw `BAY1` bytes understood by [`crate::bay::load`].
pub fn build_bay1_bytes(spec: &SyntheticBaySpec) -> Vec<u8> {
    let nb = i32::try_from(spec.buildings.len()).unwrap_or(i32::MAX);
    let nv: i32 = spec
        .buildings
        .iter()
        .map(|b| i32::try_from(b.verts.len()).unwrap_or(0))
        .sum();
    let nt = i32::try_from(spec.trees.len()).unwrap_or(i32::MAX);

    let gw_n = usize::try_from(spec.gw.max(0)).unwrap_or(0);
    let tw_n = usize::try_from(spec.tw.max(0)).unwrap_or(0);
    let top_samples = tw_n.saturating_mul(tw_n);

    let mut bytes: Vec<u8> = Vec::with_capacity(
        64 + gw_n * gw_n * 2 + top_samples * 4 + spec.buildings.len() * 24 + (nv.max(0) as usize) * 12 + spec.trees.len() * 16,
    );
    for w in [
        BAY1_MAGIC, 0, 0, spec.span, spec.gstep, spec.gw, 0, 0, spec.tstep, spec.tw, 0, 0, nb, nv, nt, 0,
    ] {
        bytes.extend(w.to_le_bytes());
    }
    for _ in 0..(gw_n * gw_n) {
        bytes.extend(spec.ground_y.to_le_bytes());
    }

    let bboxes: Vec<([i32; 2], [i32; 2], i16)> = spec
        .buildings
        .iter()
        .map(|b| {
            let (lo, hi) = building_bbox(&b.verts);
            let roof_i16 = i16::try_from(b.roof.clamp(i32::from(i16::MIN), i32::from(i16::MAX))).unwrap_or(i16::MAX);
            (lo, hi, roof_i16)
        })
        .collect();

    let mut class = vec![CLASS_PAVEMENT; top_samples];
    for r in 0..spec.tw {
        for c in 0..spec.tw {
            let (wx, wz) = (c * spec.tstep, r * spec.tstep);
            let idx = (r as usize) * tw_n + (c as usize);
            let mut top = spec.ground_y;
            for &(lo, hi, roof) in &bboxes {
                if wx >= lo[0] && wx <= hi[0] && wz >= lo[1] && wz <= hi[1] {
                    top = top.max(roof);
                    break;
                }
            }
            if top == spec.ground_y {
                for tree in &spec.trees {
                    let dx = wx - tree.x;
                    let dz = wz - tree.z;
                    let cr = tree.crown_radius.max(1);
                    if dx * dx + dz * dz <= cr * cr {
                        let tree_top = i16::try_from(tree.top_y.clamp(i32::from(i16::MIN), i32::from(i16::MAX)))
                            .unwrap_or(i16::MAX);
                        if tree_top > top {
                            top = tree_top;
                            class[idx] = CLASS_PAVEMENT | CLASS_CANOPY;
                        }
                    }
                }
            }
            bytes.extend(top.to_le_bytes());
        }
    }
    bytes.extend(&class);
    bytes.extend(std::iter::repeat_n(1u8, top_samples));

    let mut off = 0i32;
    for b in &spec.buildings {
        let len = i32::try_from(b.verts.len()).unwrap_or(0);
        for w in [off, len, i32::from(b.wall), i32::from(b.trim), b.style as i32, b.base] {
            bytes.extend(w.to_le_bytes());
        }
        off = off.saturating_add(len);
    }
    for b in &spec.buildings {
        for v in &b.verts {
            for coord in v {
                bytes.extend(coord.to_le_bytes());
            }
        }
    }
    for tree in &spec.trees {
        let r_trunk = tree.trunk_radius.clamp(1, 255);
        let r_crown = tree.crown_radius.clamp(1, 255);
        let flags = r_trunk | (r_crown << 8);
        for w in [tree.x, tree.z, tree.top_y, flags] {
            bytes.extend(w.to_le_bytes());
        }
    }
    bytes
}

/// Loads raw `BAY1` or cooked `BAYC` bytes into `crate::bay`, returning the number of held packs.
pub fn load_bay_bytes(bytes: &[u8]) -> Result<i32, String> {
    if bytes.is_empty() {
        return Err("bay pack file is empty".to_owned());
    }
    crate::bay::begin();
    let ptr = crate::bay::room(bytes.len());
    // SAFETY: `crate::bay::room(bytes.len())` resizes the staging `Vec<u8>` to exactly `bytes.len()`
    // writable bytes and returns a valid non-overlapping pointer for the full slice length.
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
    let loaded = crate::bay::load();
    if loaded <= 0 || !crate::bay::on() {
        return Err(format!("crate::bay::load rejected pack ({} bytes, code {loaded})", bytes.len()));
    }
    Ok(loaded)
}

/// Clears `crate::bay` and encodes + loads a [`SyntheticBaySpec`].
/// Returns a [`ClearBay`] RAII guard that clears Bay state on drop.
pub fn load_synthetic_bay(spec: &SyntheticBaySpec) -> Result<ClearBay, String> {
    crate::bay::clear();
    let guard = ClearBay;
    let bytes = build_bay1_bytes(spec);
    load_bay_bytes(&bytes)?;
    Ok(guard)
}

/// Exact synthetic SF Bay pack and 48-rocket target sequence shared with
/// `bodies::tests::streaming::sf_like_bay_barrage_profile_and_worst_step`.
pub fn streaming_bench_spec() -> (SyntheticBaySpec, Vec<[i32; 3]>) {
    let mut spec = SyntheticBaySpec::fine_128m(20);
    let wall = kind(CONCRETE, OWN);
    let trim = kind(PLASTER, OWN);
    let style = 30u32 | (30u32 << 8);

    for gz in 0..4i32 {
        for gx in 0..4i32 {
            if (gx <= 1 && gz <= 1) || (gx >= 2 && gz == 0) {
                continue; // Reserve (0..640, 0..640) for Salesforce Tower and (640..1280, 0..380) for Transamerica.
            }
            let x0 = 40 + gx * 300;
            let z0 = 40 + gz * 300;
            let roof = match (gx + gz * 3) % 4 {
                0 => 300,
                1 => 340,
                2 => 480,
                _ => 580,
            };
            spec.buildings.push(SyntheticBuilding {
                verts: stepped_l_verts(x0, z0, 240, 240),
                roof,
                wall,
                trim,
                style,
                base: 20,
            });
        }
    }
    let mut targets: Vec<[i32; 3]> = Vec::with_capacity(48);
    for i in 0..20usize {
        let s = ((i as f32) * 0.618) % 1.0;
        let row = ((i as f32) * 0.381) % 1.0;
        let x = 320 + ((s - 0.5) * 480.0) as i32;
        let y = 35 + (row * 20.0) as i32;
        let z = 110 + ((i % 3) as i32) * 35;
        targets.push([x, y, z]);
    }
    for i in 0..12usize {
        let s = ((i as f32) * 0.618) % 1.0;
        let row = ((i as f32) * 0.381) % 1.0;
        let x = 960 + ((s - 0.5) * 380.0) as i32;
        let y = 35 + (row * 20.0) as i32;
        let z = 90 + ((i % 3) as i32) * 35;
        targets.push([x, y, z]);
    }
    for i in 0..16usize {
        let b_idx = i % spec.buildings.len();
        let v0 = spec.buildings[b_idx].verts[0];
        let s = ((i as f32) * 0.618) % 1.0;
        let x = v0[0] + 20 + (s * 180.0) as i32;
        let y = 40 + ((i % 3) as i32) * 20;
        let z = v0[1] + 20 + (((i / 2) % 3) as i32) * 60;
        targets.push([x, y, z]);
    }
    (spec, targets)
}

/// Named deterministic SF demolition scenarios matching `#2855` profiles.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScenarioKind {
    /// Clay St drive barrage: mixed medium & tall street-corridor buildings + street trees + flanking landmarks.
    Clay,
    /// Salesforce Tower & surrounding dense tall foot: stresses `TallFar`, `Far`, and multi-story collapse.
    Tower,
    /// Dense 28–34 m storefront blocks below the 36 m `TallFar` cutoff: stresses `160×224×160` release boxes, fire, and debris.
    Shops,
}

impl ScenarioKind {
    pub const ALL: [ScenarioKind; 3] = [ScenarioKind::Clay, ScenarioKind::Tower, ScenarioKind::Shops];

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "clay" => Some(Self::Clay),
            "tower" => Some(Self::Tower),
            "shops" => Some(Self::Shops),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Clay => "clay",
            Self::Tower => "tower",
            Self::Shops => "shops",
        }
    }
}

/// Builds the synthetic SF Bay geometry for a named `sim-lab` scenario.
pub fn scenario_bay_spec(kind_id: ScenarioKind) -> SyntheticBaySpec {
    let concrete = kind(CONCRETE, OWN);
    let plaster = kind(PLASTER, OWN);
    let brick = kind(BRICK, OWN);
    let wood = kind(WOOD, OWN);
    let style = 30u32 | (30u32 << 8);

    match kind_id {
        ScenarioKind::Clay => {
            // Street corridor along z = 540..740 lined by medium (28-34 m) and tall (48-62 m) buildings,
            // broadleaf street trees on both sidewalks, and two tall landmark towers flanking the corridor.
            let mut spec = SyntheticBaySpec::fine_128m(20);
            for gx in 0..4i32 {
                let x0 = 40 + gx * 300;
                // North row (z = 260..500)
                let north_roof = match gx {
                    0 => 320,
                    1 => 540,
                    2 => 300,
                    _ => 600,
                };
                let north_wall = if gx % 2 == 0 { brick } else { concrete };
                spec.buildings.push(SyntheticBuilding {
                    verts: stepped_l_verts(x0, 260, 240, 240),
                    roof: north_roof,
                    wall: north_wall,
                    trim: plaster,
                    style,
                    base: 20,
                });
                // South row (z = 780..1020)
                let south_roof = match gx {
                    0 => 480,
                    1 => 340,
                    2 => 580,
                    _ => 320,
                };
                let south_wall = if gx == 1 { wood } else { concrete };
                spec.buildings.push(SyntheticBuilding {
                    verts: stepped_l_verts(x0, 780, 240, 240),
                    roof: south_roof,
                    wall: south_wall,
                    trim: plaster,
                    style,
                    base: 20,
                });
            }
            // Flanking tall landmark towers on the far north & south lots.
            spec.buildings.push(SyntheticBuilding {
                verts: rect_verts(160, 40, 220, 180),
                roof: 1200,
                wall: concrete,
                trim: plaster,
                style,
                base: 20,
            });
            spec.buildings.push(SyntheticBuilding {
                verts: rect_verts(840, 40, 220, 180),
                roof: 1050,
                wall: concrete,
                trim: plaster,
                style,
                base: 20,
            });
            // Street trees along both sidewalks of the Clay St corridor (wood trunks + combustible leaf crowns).
            for i in 0..6i32 {
                let tx = 110 + i * 200;
                spec.trees.push(SyntheticTree {
                    x: tx,
                    z: 525,
                    top_y: 125 + (i % 3) * 10,
                    trunk_radius: 2,
                    crown_radius: 26,
                });
                spec.trees.push(SyntheticTree {
                    x: tx + 70,
                    z: 755,
                    top_y: 120 + ((i + 1) % 3) * 10,
                    trunk_radius: 2,
                    crown_radius: 26,
                });
            }
            spec
        }
        ScenarioKind::Tower => {
            // Central Salesforce-scale tower (180 m mapped skyscraper footprint, well above 36 m TallFar cutoff)
            // ringed by 8 dense 52-84 m towers to stress TallFar / Far / multi-story collapse.
            let mut spec = SyntheticBaySpec::fine_128m(20);
            spec.buildings.push(SyntheticBuilding {
                verts: rect_verts(440, 440, 360, 360),
                roof: 1800,
                wall: concrete,
                trim: plaster,
                style,
                base: 20,
            });
            let ring_coords: [(i32, i32, i32); 8] = [
                (80, 80, 620),
                (480, 80, 740),
                (880, 80, 560),
                (80, 480, 680),
                (880, 480, 820),
                (80, 880, 540),
                (480, 880, 700),
                (880, 880, 600),
            ];
            for (x0, z0, roof) in ring_coords {
                spec.buildings.push(SyntheticBuilding {
                    verts: stepped_l_verts(x0, z0, 260, 260),
                    roof,
                    wall: concrete,
                    trim: plaster,
                    style,
                    base: 20,
                });
            }
            spec
        }
        ScenarioKind::Shops => {
            // Dense 4x4 grid of 28-34 m storefront blocks (strictly below the 36 m TallFar cutoff ->
            // full 160x224x160 release boxes) with brick/wood/plaster walls + street trees for fire and debris.
            let mut spec = SyntheticBaySpec::fine_128m(20);
            for gz in 0..4i32 {
                for gx in 0..4i32 {
                    let x0 = 40 + gx * 300;
                    let z0 = 40 + gz * 300;
                    let roof = match (gx + gz * 3) % 4 {
                        0 => 280,
                        1 => 300,
                        2 => 320,
                        _ => 340,
                    };
                    let wall = match (gx + gz) % 3 {
                        0 => brick,
                        1 => wood,
                        _ => plaster,
                    };
                    spec.buildings.push(SyntheticBuilding {
                        verts: stepped_l_verts(x0, z0, 230, 230),
                        roof,
                        wall,
                        trim: wood,
                        style,
                        base: 20,
                    });
                }
            }
            for gz in 0..3i32 {
                for gx in 0..4i32 {
                    spec.trees.push(SyntheticTree {
                        x: 150 + gx * 300,
                        z: 305 + gz * 300,
                        top_y: 115 + ((gx + gz) % 3) * 10,
                        trunk_radius: 2,
                        crown_radius: 24,
                    });
                }
            }
            spec
        }
    }
}

/// Generates `rockets` deterministic target coordinates for a synthetic scenario.
pub fn scenario_targets(kind_id: ScenarioKind, spec: &SyntheticBaySpec, rockets: usize) -> Vec<[i32; 3]> {
    let mut targets = Vec::with_capacity(rockets);
    match kind_id {
        ScenarioKind::Clay => {
            for i in 0..rockets {
                let s = ((i as f32) * 0.618_034) % 1.0;
                let row = ((i as f32) * 0.381_966) % 1.0;
                let lane = i % 5;
                let target = match lane {
                    0 | 1 => {
                        // North corridor frontage + sidewalk trees
                        let x = 80 + (s * 1100.0) as i32;
                        let y = 36 + (row * 28.0) as i32;
                        let z = 490 + ((i % 3) as i32) * 18;
                        [x, y, z]
                    }
                    2 | 3 => {
                        // South corridor frontage + sidewalk trees
                        let x = 100 + (s * 1080.0) as i32;
                        let y = 36 + (row * 28.0) as i32;
                        let z = 785 - ((i % 3) as i32) * 18;
                        [x, y, z]
                    }
                    _ => {
                        // Flanking tall landmark tower feet
                        let base_x = if (i / 5) % 2 == 0 { 180 } else { 860 };
                        let x = base_x + (s * 180.0) as i32;
                        let y = 38 + (row * 24.0) as i32;
                        let z = 195 + ((i % 2) as i32) * 20;
                        [x, y, z]
                    }
                };
                targets.push(target);
            }
        }
        ScenarioKind::Tower => {
            for i in 0..rockets {
                let s = ((i as f32) * 0.618_034) % 1.0;
                let row = ((i as f32) * 0.381_966) % 1.0;
                if i % 10 < 7 {
                    // Concentrate 70% of rockets around the central skyscraper's four lower facade faces.
                    let face = i % 4;
                    let span = (s * 320.0) as i32;
                    let y = 35 + (row * 30.0) as i32;
                    let target = match face {
                        0 => [460 + span, y, 450],
                        1 => [460 + span, y, 790],
                        2 => [450, y, 460 + span],
                        _ => [790, y, 460 + span],
                    };
                    targets.push(target);
                } else {
                    // Remaining 30% sweep the surrounding ring of dense tall towers.
                    let ring_n = spec.buildings.len().saturating_sub(1).max(1);
                    let b = &spec.buildings[1 + (i % ring_n)];
                    let v0 = b.verts[0];
                    let x = v0[0] + 20 + (s * 200.0) as i32;
                    let y = 38 + (row * 24.0) as i32;
                    let z = v0[1] + 20 + (((i / 2) % 3) as i32) * 70;
                    targets.push([x, y, z]);
                }
            }
        }
        ScenarioKind::Shops => {
            let n_b = spec.buildings.len().max(1);
            for i in 0..rockets {
                let b = &spec.buildings[i % n_b];
                let v0 = b.verts[0];
                let s = ((i as f32) * 0.618_034) % 1.0;
                let row = ((i as f32) * 0.381_966) % 1.0;
                let x = v0[0] + 15 + (s * 190.0) as i32;
                let y = 35 + (row * 24.0) as i32;
                let z = v0[1] + 15 + (((i / 3) % 3) as i32) * 80;
                targets.push([x, y, z]);
            }
        }
    }
    targets
}

/// Discovers deterministic blast targets against real buildings inside a loaded disk Bay pack.
fn targets_from_loaded_bay(kind_id: ScenarioKind, bounds: ([i32; 2], [i32; 2]), rockets: usize) -> Vec<[i32; 3]> {
    let ([x0, z0], [x1, z1]) = bounds;
    let pad = 64.min((x1 - x0) / 8).min((z1 - z0) / 8).max(0);
    let (lo_x, hi_x) = (x0 + pad, (x1 - pad).max(x0 + pad + 1));
    let (lo_z, hi_z) = (z0 + pad, (z1 - pad).max(z0 + pad + 1));
    let stride = (((hi_x - lo_x).max(hi_z - lo_z)) / 40).clamp(16, 80);

    let mut tall: Vec<[i32; 3]> = Vec::new();
    let mut medium: Vec<[i32; 3]> = Vec::new();
    let mut any_built: Vec<[i32; 3]> = Vec::new();

    let mut z = lo_z;
    while z <= hi_z {
        let mut x = lo_x;
        while x <= hi_x {
            let g = crate::bay::ground(x, z);
            let (_, top, built) = crate::bay::column_built(x, z);
            let h = top.saturating_sub(g);
            if built != 0 && h >= 80 {
                let p = [x, g.saturating_add(16), z];
                any_built.push(p);
                if h > 360 {
                    tall.push(p);
                } else if h >= 120 {
                    medium.push(p);
                }
            }
            x = x.saturating_add(stride);
        }
        z = z.saturating_add(stride);
    }

    let pool: &[[i32; 3]] = match kind_id {
        ScenarioKind::Tower if !tall.is_empty() => &tall,
        ScenarioKind::Shops if !medium.is_empty() => &medium,
        _ if !any_built.is_empty() => &any_built,
        _ => &[],
    };

    let mut out = Vec::with_capacity(rockets);
    if pool.is_empty() {
        let cx = x0 + (x1 - x0) / 2;
        let cz = z0 + (z1 - z0) / 2;
        let g = crate::bay::ground(cx, cz);
        for i in 0..rockets {
            let dx = ((i % 7) as i32 - 3) * 24;
            let dz = (((i / 7) % 7) as i32 - 3) * 24;
            out.push([cx + dx, g + 16 + ((i % 3) as i32) * 8, cz + dz]);
        }
        return out;
    }

    // Golden-ratio permutation across discovered building columns so rockets spread evenly and deterministically.
    let n = pool.len();
    for i in 0..rockets {
        let frac = ((i as f64) * 0.618_033_988_75) % 1.0;
        let idx = ((frac * (n as f64)) as usize).min(n - 1);
        let base = pool[idx];
        out.push([base[0], base[1].saturating_add(((i % 3) as i32) * 10), base[2]]);
    }
    out
}

/// Everything the ring of causes (`anomalies.rs`) told with one event, cause and material.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CauseGroup {
    pub event: &'static str,
    pub cause: &'static str,
    pub material: &'static str,
    pub count: u64,
    /// Cells of the boxes (of the body, for a sleeper), added up over the group: one box told twice counts twice.
    pub total_cells: u64,
    pub max_cells: u32,
    /// Ticks (`advance` calls begun since the scenario started) of the first and last record.
    pub first_tick: u32,
    pub last_tick: u32,
    /// The first body named in the group, 0 when none was.
    pub sample_body_id: u32,
}

/// What brought about a scenario's anomalies, largest group first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CauseReport {
    /// Records in `groups`. Those in `dropped` are not among them.
    pub total: u64,
    /// Records the ring had no room for.
    pub dropped: u64,
    pub groups: Vec<CauseGroup>,
}

/// The ring on while a scenario runs. Dropping it switches the ring off again, on an error or a panic too.
struct CauseTally {
    /// By event, cause and material, as the wire numbers them.
    groups: BTreeMap<(u32, u32, u32), CauseGroup>,
    dropped: u64,
}

impl CauseTally {
    fn start() -> Self {
        anomalies::set_enabled(true);
        Self { groups: BTreeMap::new(), dropped: 0 }
    }

    /// Takes what the ring holds. It keeps only the first `MAX_ANOMALIES`, so it is emptied after every call into the
    /// solver: a barrage tells of more than that, and the recovery's would be the ones lost.
    fn drain(&mut self) {
        if anomalies::len() == 0 {
            return;
        }
        let (records, dropped) = anomalies::snapshot();
        anomalies::clear();
        self.dropped += u64::from(dropped);
        for r in records {
            let group = self.groups.entry((r.event_kind, r.cause_tag, r.material_kind)).or_insert(CauseGroup {
                event: anomalies::event_name(r.event_kind),
                cause: anomalies::cause_name(r.cause_tag),
                material: material_name(r.material_kind),
                count: 0,
                total_cells: 0,
                max_cells: 0,
                first_tick: r.tick,
                last_tick: r.tick,
                sample_body_id: 0,
            });
            group.count += 1;
            group.total_cells += u64::from(r.box_cells);
            group.max_cells = group.max_cells.max(r.box_cells);
            group.last_tick = r.tick;
            if group.sample_body_id == 0 {
                group.sample_body_id = r.body_id;
            }
        }
    }

    fn report(mut self) -> CauseReport {
        self.drain();
        let mut groups: Vec<CauseGroup> = std::mem::take(&mut self.groups).into_values().collect();
        // (Stable: groups alike in both stay in the order of their numbers.)
        groups.sort_by(|a, b| b.count.cmp(&a.count).then(b.total_cells.cmp(&a.total_cells)));
        CauseReport { total: groups.iter().map(|g| g.count).sum(), dropped: self.dropped, groups }
    }
}

impl Drop for CauseTally {
    fn drop(&mut self) {
        anomalies::set_enabled(false);
    }
}

/// Pass/fail thresholds checked at the end of [`run_scenario`].
#[derive(Clone, Copy, Debug)]
pub struct ScenarioThresholds {
    pub max_recovery_ms: f64,
    pub min_realtime: f64,
    pub max_step_ms: Option<f64>,
    pub max_reopenings: usize,
    pub max_forced_flushes: u64,
    pub max_asleep_unsupported: usize,
}

impl Default for ScenarioThresholds {
    fn default() -> Self {
        Self {
            max_recovery_ms: 2000.0,
            min_realtime: 1.0,
            max_step_ms: None,
            max_reopenings: 0,
            max_forced_flushes: 0,
            max_asleep_unsupported: 0,
        }
    }
}

/// Configuration for a single native CPU `sim-lab` scenario run.
#[derive(Clone, Debug)]
pub struct ScenarioConfig {
    pub scenario: ScenarioKind,
    pub rockets: usize,
    pub recovery_s: f64,
    pub hz: u32,
    pub tier: Tier,
    pub fire_rate_hz: f64,
    pub blast_radius: i32,
    pub spark: bool,
    pub bay_path: Option<PathBuf>,
    pub thresholds: ScenarioThresholds,
    /// Say what brought about each reopening, forced flush, large solve, wide box and unsupported sleeper.
    pub causes: bool,
}

impl ScenarioConfig {
    pub fn new(scenario: ScenarioKind) -> Self {
        Self {
            scenario,
            rockets: 50,
            recovery_s: 30.0,
            hz: 60,
            tier: Tier::Desktop,
            fire_rate_hz: 4.0,
            blast_radius: 40,
            spark: true,
            bay_path: None,
            thresholds: ScenarioThresholds::default(),
            causes: false,
        }
    }
}

/// Distribution stats (milliseconds) for per-blast timing.
#[derive(Clone, Copy, Debug, Default)]
pub struct TimingSummary {
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
    pub total: f64,
}

/// Distribution stats (milliseconds) for per-`advance()` step timing.
#[derive(Clone, Copy, Debug, Default)]
pub struct StepTimingSummary {
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
    pub total: f64,
    pub steps: usize,
}

/// Complete telemetry & invariant verdict produced by [`run_scenario`].
#[derive(Clone, Debug)]
pub struct ScenarioReport {
    pub scenario: ScenarioKind,
    pub tier: Tier,
    pub hz: u32,
    pub rockets: usize,
    pub recovery_s: f64,
    pub bay: Option<String>,
    pub wall_ms: f64,
    pub sim_s: f64,
    pub sim_realtime_ratio: f64,
    pub blast_ms: TimingSummary,
    pub step_ms: StepTimingSummary,
    pub recovery_ms: Option<f64>,
    pub first_drain_ms: Option<f64>,
    pub reopenings: usize,
    pub forced_flushes: u64,
    pub max_support_depth: usize,
    pub max_solve_cells: u32,
    pub asleep_unsupported: usize,
    pub asleep_unsupported_peak: usize,
    pub final_bodies: usize,
    pub peak_bodies: usize,
    pub burning_peak: u32,
    pub burning_end: u32,
    pub pass: bool,
    pub failures: Vec<String>,
    /// `Some` when the run was asked for causes.
    pub causes: Option<CauseReport>,
}

fn percentile(xs: &[f64], frac: f64) -> f64 {
    if xs.is_empty() {
        return 0.0;
    }
    let mut sorted = xs.to_vec();
    sorted.sort_by(f64::total_cmp);
    let idx = (((sorted.len() - 1) as f64) * frac.clamp(0.0, 1.0)).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn summarize_timings(xs: &[f64]) -> TimingSummary {
    TimingSummary {
        p50: percentile(xs, 0.50),
        p95: percentile(xs, 0.95),
        max: xs.iter().copied().fold(0.0f64, f64::max),
        total: xs.iter().sum(),
    }
}

fn summarize_steps(xs: &[f64]) -> StepTimingSummary {
    let base = summarize_timings(xs);
    StepTimingSummary {
        p50: base.p50,
        p95: base.p95,
        max: base.max,
        total: base.total,
        steps: xs.len(),
    }
}

/// Evaluates threshold invariants against measured report metrics and returns failure messages.
pub fn evaluate_thresholds(report: &ScenarioReport, thresholds: &ScenarioThresholds) -> Vec<String> {
    let mut failures = Vec::new();
    if !report.sim_realtime_ratio.is_finite() || report.sim_realtime_ratio < thresholds.min_realtime {
        failures.push(format!(
            "sim_realtime_ratio {:.2}x < {:.2}x",
            report.sim_realtime_ratio, thresholds.min_realtime
        ));
    }
    match report.recovery_ms {
        None => failures.push("recovery_ms is null (support_jobs still open at end of recovery tail)".to_owned()),
        Some(ms) if ms > thresholds.max_recovery_ms => {
            failures.push(format!("recovery_ms {:.1} > {:.1}", ms, thresholds.max_recovery_ms));
        }
        _ => {}
    }
    if report.reopenings > thresholds.max_reopenings {
        failures.push(format!(
            "reopenings {} > {}",
            report.reopenings, thresholds.max_reopenings
        ));
    }
    if report.forced_flushes > thresholds.max_forced_flushes {
        failures.push(format!(
            "forced_flushes {} > {}",
            report.forced_flushes, thresholds.max_forced_flushes
        ));
    }
    if report.asleep_unsupported_peak > thresholds.max_asleep_unsupported {
        failures.push(format!(
            "asleep_unsupported {} (peak {}) > {}",
            report.asleep_unsupported, report.asleep_unsupported_peak, thresholds.max_asleep_unsupported
        ));
    }
    if let Some(max_step_ms) = thresholds.max_step_ms {
        if report.step_ms.max > max_step_ms {
            failures.push(format!(
                "worst_step_ms {:.2} > {:.2}",
                report.step_ms.max, max_step_ms
            ));
        }
    }
    failures
}

fn load_disk_bay(path: &Path) -> Result<(ClearBay, ([i32; 2], [i32; 2])), String> {
    let bytes = std::fs::read(path).map_err(|e| format!("failed to read bay pack {}: {e}", path.display()))?;
    crate::bay::clear();
    let guard = ClearBay;
    load_bay_bytes(&bytes)?;
    let bounds = crate::bay::came()
        .map(|(lo, hi, _)| (lo, hi))
        .unwrap_or(([0, 0], [1280, 1280]));
    Ok((guard, bounds))
}

/// Pure state tracker for post-barrage support queue drain, reopenings, and recovery latency.
#[derive(Clone, Copy, Debug)]
pub struct RecoveryTracker {
    was_empty: bool,
    first_drain_ms: Option<f64>,
    last_drain_ms: Option<f64>,
    reopenings: usize,
}

impl RecoveryTracker {
    pub fn new(initially_empty: bool) -> Self {
        let initial = if initially_empty { Some(0.0) } else { None };
        Self {
            was_empty: initially_empty,
            first_drain_ms: initial,
            last_drain_ms: initial,
            reopenings: 0,
        }
    }

    pub fn record(&mut self, tail_sim_ms: f64, is_empty: bool) {
        if is_empty {
            if self.first_drain_ms.is_none() {
                self.first_drain_ms = Some(tail_sim_ms);
            }
            if !self.was_empty {
                self.last_drain_ms = Some(tail_sim_ms);
            }
        } else {
            if self.was_empty && self.first_drain_ms.is_some() {
                self.reopenings += 1;
            }
            self.last_drain_ms = None;
        }
        self.was_empty = is_empty;
    }

    /// Returns `(recovery_ms, first_drain_ms, reopenings)` at the end of the recovery tail.
    pub fn finish(self, end_is_empty: bool) -> (Option<f64>, Option<f64>, usize) {
        let recovery_ms = if end_is_empty {
            self.last_drain_ms.or(self.first_drain_ms)
        } else {
            None
        };
        (recovery_ms, self.first_drain_ms, self.reopenings)
    }
}

/// Runs one full native CPU SF Bay demolition scenario through the real `Bodies` + `Ground` + `Fire` +
/// `Support` + `Far` loop and returns the measured telemetry and invariant verdict.
pub fn run_scenario(cfg: &ScenarioConfig) -> Result<ScenarioReport, String> {
    if cfg.hz == 0 {
        return Err("hz must be > 0".to_owned());
    }
    if cfg.rockets > MAX_ROCKETS {
        return Err(format!("rockets {} exceeds maximum {MAX_ROCKETS}", cfg.rockets));
    }
    if !cfg.recovery_s.is_finite() || cfg.recovery_s < 0.0 {
        return Err("recovery_s must be finite and >= 0".to_owned());
    }
    if !cfg.fire_rate_hz.is_finite() || cfg.fire_rate_hz <= 0.0 {
        return Err("fire_rate_hz must be finite and > 0".to_owned());
    }

    let mut causes = cfg.causes.then(CauseTally::start);

    let (_bay_guard, targets, bay_label) = match &cfg.bay_path {
        Some(path) => {
            let (guard, bounds) = load_disk_bay(path)?;
            let targets = targets_from_loaded_bay(cfg.scenario, bounds, cfg.rockets);
            (guard, targets, Some(path.display().to_string()))
        }
        None => {
            let spec = scenario_bay_spec(cfg.scenario);
            let guard = load_synthetic_bay(&spec)?;
            let targets = scenario_targets(cfg.scenario, &spec, cfg.rockets);
            (guard, targets, None)
        }
    };

    let mut bodies = Bodies::new();
    match cfg.tier {
        Tier::Phone => bodies.set_budget(Tier::Phone, 48, 48, 1_200),
        Tier::Tablet => bodies.set_budget(Tier::Tablet, 64, 240, 2_000),
        Tier::Desktop => bodies.set_budget(Tier::Desktop, 64, 320, 2_000),
    }

    let dt = 1.0f32 / (cfg.hz as f32);
    let dt_f64 = f64::from(dt);
    let frames_per_rocket = ((1.0 / cfg.fire_rate_hz) / dt_f64).round().max(1.0) as usize;
    let recovery_frames = (cfg.recovery_s / dt_f64).round().max(0.0) as usize;
    let total_est_steps = cfg.rockets.saturating_sub(1) * frames_per_rocket + recovery_frames;

    struct RunAcc {
        step_times_ms: Vec<f64>,
        sim_s: f64,
        forced_flushes: u64,
        max_support_depth: usize,
        max_solve_cells: u32,
        peak_bodies: usize,
        burning_peak: u32,
        burning_end: u32,
    }

    fn step_once(b: &mut Bodies, dt: f32, dt_f64: f64, acc: &mut RunAcc) {
        b.out.clear();
        b.draw_moves.clear();
        let t0 = Instant::now();
        b.advance(dt);
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1e3;
        acc.step_times_ms.push(elapsed_ms);

        let st = crate::bodies::stats::told();
        acc.forced_flushes = acc.forced_flushes.saturating_add(u64::from(st.forced_jobs));
        acc.max_solve_cells = acc.max_solve_cells.max(st.solve_cells).max(st.forced_cells);
        acc.max_support_depth = acc.max_support_depth.max(b.support_jobs.len());
        acc.peak_bodies = acc.peak_bodies.max(b.list.len());
        acc.burning_peak = acc.burning_peak.max(st.fire_cells);
        acc.burning_end = st.fire_cells;
        acc.sim_s += dt_f64;
    }

    let mut blast_times_ms: Vec<f64> = Vec::with_capacity(cfg.rockets);
    let mut acc = RunAcc {
        step_times_ms: Vec::with_capacity(total_est_steps),
        sim_s: 0.0,
        forced_flushes: 0,
        max_support_depth: 0,
        max_solve_cells: 0,
        peak_bodies: 0,
        burning_peak: 0,
        burning_end: 0,
    };

    let wall_start = Instant::now();
    let mut diag_s = 0.0f64;

    // Phase 1: Rocket barrage at `fire_rate_hz`.
    for (idx, &at) in targets.iter().enumerate() {
        let _ = crate::bodies::stats::take_tally();
        let tb = Instant::now();
        bodies.blast(at, cfg.blast_radius, None, cfg.spark);
        blast_times_ms.push(tb.elapsed().as_secs_f64() * 1e3);
        if let Some(tally) = &mut causes {
            tally.drain();
        }
        let blast_st = crate::bodies::stats::take_tally();
        acc.forced_flushes = acc.forced_flushes.saturating_add(u64::from(blast_st.forced_jobs));
        acc.max_solve_cells = acc.max_solve_cells.max(blast_st.solve_cells).max(blast_st.forced_cells);
        acc.max_support_depth = acc.max_support_depth.max(bodies.support_jobs.len());
        acc.peak_bodies = acc.peak_bodies.max(bodies.list.len());

        // Step between rockets; after the final rocket we enter the recovery tail immediately so
        // `recovery_ms` measures simulated time from the last rocket impact.
        if idx + 1 < targets.len() {
            for _ in 0..frames_per_rocket {
                step_once(&mut bodies, dt, dt_f64, &mut acc);
                if let Some(tally) = &mut causes {
                    tally.drain();
                }
            }
        }
    }

    // Phase 2: Recovery tail tracking drain, reopenings, and periodic unsupported-sleeper checks.
    let mut tracker = RecoveryTracker::new(bodies.support_jobs.is_empty());
    let mut asleep_unsupported_peak = 0usize;
    let check_every = (cfg.hz as usize).max(1);

    for frame_idx in 0..recovery_frames {
        step_once(&mut bodies, dt, dt_f64, &mut acc);
        let tail_sim_ms = ((frame_idx + 1) as f64) * dt_f64 * 1000.0;
        tracker.record(tail_sim_ms, bodies.support_jobs.is_empty());

        if (frame_idx + 1) % check_every == 0 {
            let td = Instant::now();
            let unsup = bodies.asleep_unsupported();
            diag_s += td.elapsed().as_secs_f64();
            asleep_unsupported_peak = asleep_unsupported_peak.max(unsup);
        }
        if let Some(tally) = &mut causes {
            tally.drain();
        }
    }

    // Exclude diagnostic `asleep_unsupported()` scan time from simulation wall time & realtime ratio.
    let wall_ms = (wall_start.elapsed().as_secs_f64() - diag_s).max(0.0) * 1e3;
    let asleep_unsupported = bodies.asleep_unsupported();
    asleep_unsupported_peak = asleep_unsupported_peak.max(asleep_unsupported);

    let (recovery_ms, first_drain_ms, reopenings) = tracker.finish(bodies.support_jobs.is_empty());

    let sim_realtime_ratio = if wall_ms > 1e-6 {
        (acc.sim_s * 1000.0) / wall_ms
    } else {
        0.0
    };

    let mut report = ScenarioReport {
        scenario: cfg.scenario,
        tier: cfg.tier,
        hz: cfg.hz,
        rockets: cfg.rockets,
        recovery_s: cfg.recovery_s,
        bay: bay_label,
        wall_ms,
        sim_s: acc.sim_s,
        sim_realtime_ratio,
        blast_ms: summarize_timings(&blast_times_ms),
        step_ms: summarize_steps(&acc.step_times_ms),
        recovery_ms,
        first_drain_ms,
        reopenings,
        forced_flushes: acc.forced_flushes,
        max_support_depth: acc.max_support_depth,
        max_solve_cells: acc.max_solve_cells,
        asleep_unsupported,
        asleep_unsupported_peak,
        final_bodies: bodies.list.len(),
        peak_bodies: acc.peak_bodies,
        burning_peak: acc.burning_peak,
        burning_end: acc.burning_end,
        pass: true,
        failures: Vec::new(),
        causes: causes.map(CauseTally::report),
    };
    report.failures = evaluate_thresholds(&report, &cfg.thresholds);
    report.pass = report.failures.is_empty();
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sim_scenarios_streaming_bench_spec_loads_and_cleans_up() {
        let (spec, targets) = streaming_bench_spec();
        assert_eq!(targets.len(), 48);
        assert_eq!(spec.buildings.len(), 10);
        {
            let _guard = load_synthetic_bay(&spec).expect("synthetic streaming bay must load");
            assert!(crate::bay::on(), "bay must be active while guard is held");
        }
        assert!(!crate::bay::on(), "ClearBay guard must clear bay state on drop");
    }

    #[test]
    fn sim_scenarios_smoke_all_three_and_threshold_checks() {
        for kind_id in ScenarioKind::ALL {
            let mut cfg = ScenarioConfig::new(kind_id);
            cfg.rockets = 2;
            cfg.recovery_s = 1.0;
            cfg.hz = 60;
            let report = run_scenario(&cfg).expect("smoke scenario must execute");
            assert_eq!(report.scenario, kind_id);
            assert!(report.wall_ms > 0.0);
            assert!(report.sim_s >= 1.0);
            assert!(report.step_ms.steps >= 60);
            assert!(!crate::bay::on(), "bay state must be cleared after run_scenario");

            // Verify threshold evaluation rejects tight bounds deterministically.
            let impossible = ScenarioThresholds {
                min_realtime: 1e9,
                max_step_ms: Some(0.0),
                ..ScenarioThresholds::default()
            };
            let fails = evaluate_thresholds(&report, &impossible);
            assert!(
                fails.len() >= 2,
                "impossible thresholds must flag realtime and step violations: {fails:?}"
            );
        }
    }

    #[test]
    fn sim_scenarios_threshold_flags_open_recovery_reopenings_flushes_and_floating() {
        let base = ScenarioReport {
            scenario: ScenarioKind::Clay,
            tier: Tier::Desktop,
            hz: 60,
            rockets: 10,
            recovery_s: 5.0,
            bay: None,
            wall_ms: 100.0,
            sim_s: 10.0,
            sim_realtime_ratio: 100.0,
            blast_ms: TimingSummary::default(),
            step_ms: StepTimingSummary { p50: 0.1, p95: 0.2, max: 5.0, total: 90.0, steps: 600 },
            recovery_ms: None,
            first_drain_ms: Some(250.0),
            reopenings: 2,
            forced_flushes: 1,
            max_support_depth: 5,
            max_solve_cells: 1000,
            asleep_unsupported: 1,
            asleep_unsupported_peak: 2,
            final_bodies: 4,
            peak_bodies: 20,
            burning_peak: 10,
            burning_end: 0,
            pass: false,
            failures: Vec::new(),
            causes: None,
        };
        let fails = evaluate_thresholds(&base, &ScenarioThresholds::default());
        assert_eq!(fails.len(), 4, "expected 4 invariant failures, got {fails:?}");
        assert!(fails.iter().any(|f| f.contains("recovery_ms is null")));
        assert!(fails.iter().any(|f| f.contains("reopenings 2 > 0")));
        assert!(fails.iter().any(|f| f.contains("forced_flushes 1 > 0")));
        assert!(fails.iter().any(|f| f.contains("asleep_unsupported 1")));
    }

    #[test]
    fn sim_scenarios_recovery_tracker_covers_all_four_sequences() {
        // 1. Already empty at start of tail and stays empty.
        let mut t1 = RecoveryTracker::new(true);
        t1.record(16.7, true);
        t1.record(33.3, true);
        assert_eq!(t1.finish(true), (Some(0.0), Some(0.0), 0));

        // 2. Non-empty, drains once, stays empty.
        let mut t2 = RecoveryTracker::new(false);
        t2.record(16.7, false);
        t2.record(33.3, true);
        t2.record(50.0, true);
        assert_eq!(t2.finish(true), (Some(33.3), Some(33.3), 0));

        // 3a. Drains, reopens, and drains again.
        let mut t3 = RecoveryTracker::new(false);
        t3.record(50.0, true);
        t3.record(100.0, false);
        t3.record(150.0, false);
        t3.record(200.0, true);
        assert_eq!(t3.finish(true), (Some(200.0), Some(50.0), 1));

        // 3b. Drains, reopens, and stays open at end of tail.
        let mut t3b = RecoveryTracker::new(false);
        t3b.record(50.0, true);
        t3b.record(100.0, false);
        assert_eq!(t3b.finish(false), (None, Some(50.0), 1));

        // 4. Never drains.
        let mut t4 = RecoveryTracker::new(false);
        t4.record(16.7, false);
        t4.record(33.3, false);
        assert_eq!(t4.finish(false), (None, None, 0));
    }

    #[test]
    fn sim_scenarios_counts_forced_flushes_triggered_inside_blast() {
        // High fire rate on Phone tier (support_jobs cap = 4) saturates the queue directly inside
        // `Bodies::blast()` -> `finish_front_support_job`, before `advance()` runs.
        let mut cfg = ScenarioConfig::new(ScenarioKind::Shops);
        cfg.tier = Tier::Phone;
        cfg.rockets = 12;
        cfg.fire_rate_hz = 60.0;
        cfg.recovery_s = 1.0;
        cfg.hz = 60;
        let report = run_scenario(&cfg).expect("high-rate phone scenario must run");
        assert!(
            report.forced_flushes > 0,
            "forced flushes triggered inside blast() must be captured (got {})",
            report.forced_flushes
        );
        assert!(!report.pass, "nonzero forced_flushes must fail default invariants");
        assert!(
            report.failures.iter().any(|f| f.contains("forced_flushes")),
            "failures must cite forced_flushes: {:?}",
            report.failures
        );
    }
    /// A stressed barrage that fills the phone's queue of four, for a run that has every kind of thing to tell.
    fn saturating(causes: bool) -> ScenarioConfig {
        let mut cfg = ScenarioConfig::new(ScenarioKind::Shops);
        cfg.tier = Tier::Phone;
        cfg.rockets = 12;
        cfg.fire_rate_hz = 60.0;
        cfg.recovery_s = 1.0;
        cfg.hz = 25;
        cfg.causes = causes;
        cfg
    }

    #[test]
    fn sim_scenarios_causes_name_what_saturated_the_queue_and_change_nothing() {
        let plain = run_scenario(&saturating(false)).expect("plain run");
        assert_eq!(plain.causes, None, "causes are told only when asked for");
        let told = run_scenario(&saturating(true)).expect("run with causes");
        assert!(!anomalies::enabled(), "the ring must be off again after the run");
        assert_eq!((anomalies::len(), anomalies::dropped()), (0, 0));

        let causes = told.causes.as_ref().expect("a run asked for causes has them");
        assert_eq!(causes.total, causes.groups.iter().map(|g| g.count).sum::<u64>());
        assert_eq!(causes.dropped, 0, "emptied after every step, the ring never fills");
        let flushes: Vec<_> = causes.groups.iter().filter(|g| g.event == "FORCED_FLUSH").collect();
        assert_eq!(flushes.iter().map(|g| g.count).sum::<u64>(), told.forced_flushes, "each flush counted is a flush told: {flushes:?}");
        assert!(flushes.iter().any(|g| g.cause == "BLAST" && g.total_cells > 0), "{flushes:?}");
        for pair in causes.groups.windows(2) {
            assert!((pair[0].count, pair[0].total_cells) >= (pair[1].count, pair[1].total_cells), "largest first: {pair:?}");
        }
        for g in &causes.groups {
            assert!(g.first_tick <= g.last_tick && u64::from(g.max_cells) <= g.total_cells, "{g:?}");
            assert!(!g.event.starts_with("UNNAMED") && !g.cause.starts_with("UNNAMED") && g.material != "unnamed", "{g:?}");
        }

        // The world goes the same way with the ring on.
        let world = |r: &ScenarioReport| (r.forced_flushes, r.reopenings, r.max_solve_cells, r.peak_bodies, r.final_bodies, r.burning_peak, r.recovery_ms);
        assert_eq!(world(&plain), world(&told));
    }

    #[test]
    fn sim_scenarios_causes_leave_the_ring_off_after_an_error_or_a_panic() {
        let mut cfg = saturating(true);
        cfg.bay_path = Some(PathBuf::from("/nonexistent/tile.bayc"));
        assert!(run_scenario(&cfg).is_err());
        assert!(!anomalies::enabled(), "an error must not leave the ring on");

        let panicked = std::panic::catch_unwind(|| {
            let _tally = CauseTally::start();
            anomalies::record(anomalies::EVENT_FORCED_FLUSH, 0, 0, 1);
            panic!("a scenario that dies half way (expected by this test)");
        });
        assert!(panicked.is_err());
        assert_eq!((anomalies::enabled(), anomalies::len()), (false, 0), "a panic must not leave the ring on");
    }

    #[test]
    fn sim_scenarios_cause_tally_groups_sorts_and_counts_what_was_dropped() {
        use anomalies::*;
        let mut tally = CauseTally::start();
        record(EVENT_FORCED_FLUSH, 0, 0, 500);
        {
            let _fire = scope_cause(CAUSE_FIRE_BURN, 0, u32::from(WOOD));
            record(EVENT_SUPPORT_REOPENED, 0, 0, 10);
        }
        tally.drain();
        bump_tick();
        bump_tick();
        {
            let _fire = scope_cause(CAUSE_FIRE_BURN, 31, u32::from(WOOD));
            record(EVENT_SUPPORT_REOPENED, 0, 0, 30);
            let _crush = scope_cause(CAUSE_POST_SOLVE_CRUSH, 7, u32::from(BRICK));
            for _ in 0..MAX_ANOMALIES + 4 {
                record(EVENT_SOLVE_CELLS_LARGE, 0, 0, 60_000);
            }
        }
        let report = tally.report();
        assert!(!enabled());
        assert_eq!((report.total, report.dropped), (2 + MAX_ANOMALIES as u64, 5));
        let group = |event, cause, material, count, total_cells, max_cells, ticks: (u32, u32), sample_body_id| CauseGroup {
            event, cause, material, count, total_cells, max_cells, first_tick: ticks.0, last_tick: ticks.1, sample_body_id,
        };
        let large = MAX_ANOMALIES as u64 - 1;
        assert_eq!(report.groups, [
            group("SOLVE_CELLS_LARGE", "POST_SOLVE_CRUSH", "brick", large, large * 60_000, 60_000, (2, 2), 7),
            group("SUPPORT_REOPENED", "FIRE_BURN", "wood", 2, 40, 30, (0, 2), 31),
            group("FORCED_FLUSH", "UNKNOWN", "none", 1, 500, 500, (0, 0), 0),
        ]);
    }
}
