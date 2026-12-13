//! Structural stress propagation, ductile yield vs brittle shear, and pancake crush (#601, #1499).

use super::*;

// ── Structural Stress Propagation, Ductile Yield vs Brittle Shear & Pancaking (#601) ───────

/// High-level structural class for material-weighted stress, yield bending, and shear failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StructuralMaterialClass {
    Steel,
    Concrete,
    Brick,
    Wood,
    Other,
}

/// Structural failure regime classified for a loaded cell or joint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StructuralFailureMode {
    #[default]
    Intact,
    /// Loaded past audible creak threshold but still structurally holding.
    Creaking,
    /// Ductile material (steel/wood) past its yield point: bends plastically rather than snapping immediately.
    PlasticYield,
    /// Brittle material (masonry/concrete/glass) overloaded in shear or cantilever tension: fractures cleanly.
    BrittleShear,
    /// Vertical bearing capacity exceeded: crushes / pancakes downward.
    CompressionCrush,
}

/// Material structural capacities in Voxelwright units (1 cell = 10 cm, mass in kg, moment in kg·cells).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StructuralProps {
    pub class: StructuralMaterialClass,
    pub density_kg: f32,
    /// Vertical compressive bearing limit per cell (kg).
    pub compressive_capacity_kg: f32,
    /// Transverse shear load limit per cell join (kg).
    pub shear_capacity_kg: f32,
    /// Cantilever bending moment limit per cell join (kg·cells).
    pub cantilever_moment_capacity: f32,
    /// Ductility in `0.0..=1.0` (`>= 0.25` yields plastically before rupture; `< 0.25` fails by brittle shear).
    pub ductility: f32,
    /// Normalized stress ratio (`0..1`) where ductile plastic yield begins.
    pub yield_ratio: f32,
    /// Normalized stress ratio (`0..1`) above which stress-creak events emit.
    pub creak_threshold: f32,
}

/// Returns structural stress and ductility properties for a `kinds.rs` material id.
pub fn structural_props(mat: u8) -> StructuralProps {
    let density_kg = weighs(mat).max(0.05);
    match mat {
        STEEL => StructuralProps {
            class: StructuralMaterialClass::Steel,
            density_kg,
            compressive_capacity_kg: 240_000.0,
            shear_capacity_kg: 18_000.0,
            cantilever_moment_capacity: 14_000.0,
            ductility: 0.85,
            yield_ratio: 0.60,
            creak_threshold: 0.50,
        },
        CONCRETE | ROCK => StructuralProps {
            class: StructuralMaterialClass::Concrete,
            density_kg,
            compressive_capacity_kg: 48_000.0,
            shear_capacity_kg: 1_100.0,
            cantilever_moment_capacity: 2_400.0,
            ductility: 0.05,
            yield_ratio: 0.96,
            creak_threshold: 0.65,
        },
        BRICK | PLASTER => StructuralProps {
            class: StructuralMaterialClass::Brick,
            density_kg,
            compressive_capacity_kg: 8_000.0,
            shear_capacity_kg: 220.0,
            cantilever_moment_capacity: 420.0,
            ductility: 0.0,
            yield_ratio: 0.98,
            creak_threshold: 0.62,
        },
        WOOD | ROOFING => StructuralProps {
            class: StructuralMaterialClass::Wood,
            density_kg,
            compressive_capacity_kg: 6_000.0,
            shear_capacity_kg: 260.0,
            cantilever_moment_capacity: 750.0,
            ductility: 0.32,
            yield_ratio: 0.72,
            creak_threshold: 0.45,
        },
        GLASS => StructuralProps {
            class: StructuralMaterialClass::Other,
            density_kg,
            compressive_capacity_kg: 2_400.0,
            shear_capacity_kg: 90.0,
            cantilever_moment_capacity: 140.0,
            ductility: 0.0,
            yield_ratio: 0.99,
            creak_threshold: 0.70,
        },
        _ => {
            let cap = (bears(mat).min(1_000_000) as f32) * density_kg * 0.5;
            let carry = (carries(mat).min(100_000) as f32) * density_kg * 0.5;
            StructuralProps {
                class: StructuralMaterialClass::Other,
                density_kg,
                compressive_capacity_kg: cap.max(500.0),
                shear_capacity_kg: carry.max(80.0),
                cantilever_moment_capacity: (carry * 2.0).max(160.0),
                ductility: 0.05,
                yield_ratio: 0.95,
                creak_threshold: 0.68,
            }
        }
    }
}

/// Audible / visual structural stress-creak or imminent-failure event at a world cell.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StressCreakEvent {
    /// World cell coordinates `[x, y, z]`.
    pub pos: [i32; 3],
    /// `kinds.rs` material id of the stressed cell.
    pub material: u8,
    /// Normalized stress ratio (`>= creak_threshold`; `>= 1.0` indicates failure).
    pub stress: f32,
    /// Horizontal/hanging overhang reach from nearest vertical support, in cells.
    pub cantilever_cells: u16,
    /// Classified failure regime (`Creaking`, `PlasticYield`, `BrittleShear`, `CompressionCrush`).
    pub failure_mode: StructuralFailureMode,
    /// Unit bending axis (`cantilever_dir x down`) for ductile steel plastic hinge orientation.
    pub bend_axis: [f32; 3],
}

/// Per-cell material-weighted vertical load, cantilever bending moment, and failure classification.
#[derive(Debug, Clone)]
pub struct StressField {
    pub low: [i32; 3],
    pub size: [usize; 3],
    /// Normalized stress ratio per cell (`0.0` for air/ground; `>= 1.0` overloaded).
    pub stress: Vec<f32>,
    /// Material-weighted downward vertical/carried mass through each cell (kg).
    pub vertical_load_kg: Vec<f32>,
    /// Accumulated cantilever bending moment carried through each cell (kg·cells).
    pub cantilever_moment: Vec<f32>,
    /// Per-cell failure mode classification.
    pub failure_modes: Vec<StructuralFailureMode>,
    /// Spatially clustered, deterministically sorted stress-creak & imminent-failure events.
    pub creaks: Vec<StressCreakEvent>,
    /// Peak normalized stress across the entire region.
    pub max_stress: f32,
}

impl StressField {
    #[inline]
    pub fn at(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.size[0] * (z + self.size[2] * y)
    }

    /// Reads the normalized stress at a world cell, or `0.0` if outside this region.
    pub fn stress_at_world(&self, cell: [i32; 3]) -> f32 {
        let rx = cell[0] - self.low[0];
        let ry = cell[1] - self.low[1];
        let rz = cell[2] - self.low[2];
        if rx < 0 || ry < 0 || rz < 0 {
            return 0.0;
        }
        let (x, y, z) = (rx as usize, ry as usize, rz as usize);
        if x >= self.size[0] || y >= self.size[1] || z >= self.size[2] {
            return 0.0;
        }
        self.stress[self.at(x, y, z)]
    }

    /// Returns all clustered events currently undergoing ductile plastic yield bending.
    pub fn yield_sites(&self) -> Vec<StressCreakEvent> {
        self.creaks
            .iter()
            .copied()
            .filter(|e| e.failure_mode == StructuralFailureMode::PlasticYield)
            .collect()
    }

    /// Returns all clustered events failing by brittle masonry shear.
    pub fn shear_sites(&self) -> Vec<StressCreakEvent> {
        self.creaks
            .iter()
            .copied()
            .filter(|e| e.failure_mode == StructuralFailureMode::BrittleShear)
            .collect()
    }

    /// Returns true if any cell in the field reached or exceeded `threshold`.
    #[inline]
    pub fn is_overstressed(&self, threshold: f32) -> bool {
        threshold.is_finite() && self.max_stress >= threshold
    }
}

/// Evaluates deterministic material-weighted vertical load, cantilever bending moment,
/// ductile steel yield vs brittle masonry shear classification, and clustered stress-creak events.
///
/// Uses pure arithmetic (no `libm` transcendentals inside the 3D grid loop) and deterministic
/// traversal order so identical voxel regions always yield identical stress fields and events.
pub fn analyze_stress(r: &Region) -> StressField {
    let [nx, ny, nz] = r.size;
    let layer = nx.saturating_mul(nz);
    let n = layer.saturating_mul(ny);
    if n == 0 || r.cells.len() < n {
        return StressField {
            low: r.low,
            size: r.size,
            stress: Vec::new(),
            vertical_load_kg: Vec::new(),
            cantilever_moment: Vec::new(),
            failure_modes: Vec::new(),
            creaks: Vec::new(),
            max_stress: 0.0,
        };
    }

    let mut cost = vec![UNREACHED; n];
    let mut join = vec![NONE; n];
    let mut waiting: Vec<std::collections::VecDeque<usize>> = (0..256)
        .map(|_| std::collections::VecDeque::new())
        .collect();

    // Seed grounded cells (bottom face, box borders, and natural ground materials) at cost 0.
    for y in 0..ny {
        let y_off = y * layer;
        for z in 0..nz {
            let row = y_off + z * nx;
            for x in 0..nx {
                let i = row + x;
                let k = r.cells[i];
                if k == 0 {
                    continue;
                }
                let on_edge = y == 0;
                if on_edge || is_ground(k) {
                    cost[i] = 0;
                    join[i] = GROUND;
                    waiting[0].push_back(i);
                }
            }
        }
    }

    // Multi-bucket Dijkstra identical to `support::loose`: vertical rest = +0, sideways = +1, hanging = +2.
    let mut order: Vec<usize> = Vec::with_capacity(n / 4 + 16);
    for c in 0..255usize {
        while let Some(i) = waiting[c].pop_front() {
            if cost[i] as usize != c || (join[i] & 128) != 0 {
                continue;
            }
            join[i] |= 128;
            order.push(i);
            let src_k = r.cells[i];
            let src_rubble = rubble(src_k);
            let src_leaves = material(src_k) == LEAVES;
            let x = i % nx;
            let y = i / layer;
            let z = (i % layer) / nx;

            let mut try_nb = |j: usize, more: usize, how: u8, w: &mut [std::collections::VecDeque<usize>]| {
                let nk = r.cells[j];
                if nk == 0 || is_ground(nk) {
                    return;
                }
                if more != 0 && (src_rubble || rubble(nk)) {
                    return;
                }
                if more != 0 && (material(nk) == LEAVES) != src_leaves {
                    return;
                }
                let to = c + more;
                if to >= cost[j] as usize || to > spans(material(nk)) as usize {
                    return;
                }
                cost[j] = to as u8;
                join[j] = how;
                w[to].push_back(j);
            };

            if y + 1 < ny {
                try_nb(i + layer, 0, RESTS, &mut waiting);
            }
            if x > 0 {
                try_nb(i - 1, 1, LEANS + 1, &mut waiting);
            }
            if x + 1 < nx {
                try_nb(i + 1, 1, LEANS, &mut waiting);
            }
            if z > 0 {
                try_nb(i - nx, 1, LEANS + 3, &mut waiting);
            }
            if z + 1 < nz {
                try_nb(i + nx, 1, LEANS + 2, &mut waiting);
            }
            if y > 0 {
                try_nb(i - layer, 2, HANGS, &mut waiting);
            }
        }
    }

    // Material-weighted back-propagation of vertical load (kg) and cantilever bending moment (kg·cells).
    let mut vertical_load_kg = vec![0.0f32; n];
    let mut cantilever_moment = vec![0.0f32; n];
    // Signed horizontal cantilever moment vector `(mx, mz)` for bending hinge axis calculation.
    let mut moment_x = vec![0.0f32; n];
    let mut moment_z = vec![0.0f32; n];
    let mut props_table = [structural_props(0); crate::kinds::MATERIALS as usize];
    for m in 0..crate::kinds::MATERIALS {
        props_table[m as usize] = structural_props(m);
    }

    for &i in order.iter().rev() {
        let k = r.cells[i];
        if k == 0 || is_ground(k) {
            continue;
        }
        let mat = material(k);
        let p = props_table[mat as usize];
        vertical_load_kg[i] += p.density_kg;
        let how = join[i] & 127;
        if how == GROUND || how == NONE {
            continue;
        }
        let h = holder_of(i, how, nx, layer);
        let carried_m = vertical_load_kg[i];
        vertical_load_kg[h] += carried_m;
        match how {
            // LEANS (3): child is at +x from holder (`h = i - 1`), lever arm = +X.
            3 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i] + carried_m;
                moment_z[h] += moment_z[i];
            }
            // LEANS+1 (4): child is at -x from holder (`h = i + 1`), lever arm = -X.
            4 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i] - carried_m;
                moment_z[h] += moment_z[i];
            }
            // LEANS+2 (5): child is at +z from holder (`h = i - nx`), lever arm = +Z.
            5 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i];
                moment_z[h] += moment_z[i] + carried_m;
            }
            // LEANS+3 (6): child is at -z from holder (`h = i + nx`), lever arm = -Z.
            6 => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m;
                moment_x[h] += moment_x[i];
                moment_z[h] += moment_z[i] - carried_m;
            }
            // HANGS (7): hanging tension carries a 1.5x tensile/bending penalty into the beam above.
            HANGS => {
                cantilever_moment[h] += cantilever_moment[i] + carried_m * 1.5;
                moment_x[h] += moment_x[i];
                moment_z[h] += moment_z[i];
            }
            // RESTS (2): vertical transfer passes accumulated cantilever moment into supporting column.
            _ => {
                cantilever_moment[h] += cantilever_moment[i] * 0.5;
                moment_x[h] += moment_x[i] * 0.5;
                moment_z[h] += moment_z[i] * 0.5;
            }
        }
    }

    let mut stress = vec![0.0f32; n];
    let mut failure_modes = vec![StructuralFailureMode::Intact; n];
    let mut max_stress = 0.0f32;
    // Cluster creak events into 4x4x4 cell buckets (deterministic BTreeMap) so a stressed beam emits
    // localized peak creaks rather than thousands of per-cell duplicates.
    let mut buckets: std::collections::BTreeMap<[i32; 3], StressCreakEvent> = std::collections::BTreeMap::new();

    for i in 0..n {
        let k = r.cells[i];
        if k == 0 || is_ground(k) {
            continue;
        }
        let mat = material(k);
        let p = props_table[mat as usize];
        let how = join[i] & 127;
        let v_load = vertical_load_kg[i];
        let m_load = cantilever_moment[i];

        // Unreached (floating / detached) cells have full shear/rupture stress.
        let (s_val, mode) = if cost[i] == UNREACHED {
            let mode = if p.ductility >= 0.25 {
                StructuralFailureMode::PlasticYield
            } else {
                StructuralFailureMode::BrittleShear
            };
            (1.5, mode)
        } else {
            let comp_ratio = v_load / p.compressive_capacity_kg.max(1.0);
            let is_lateral_join = matches!(how, 3..=6 | HANGS);
            let shear_ratio = if is_lateral_join {
                // Join shear strength is the stronger of the two joined materials' shear capacity.
                let h = holder_of(i, how, nx, layer);
                let h_mat = material(r.cells[h]);
                let shear_cap = p.shear_capacity_kg.max(props_table[h_mat as usize].shear_capacity_kg);
                v_load / shear_cap.max(1.0)
            } else {
                0.0
            };
            let bend_ratio = m_load / p.cantilever_moment_capacity.max(1.0);
            let lateral_ratio = shear_ratio.max(bend_ratio);
            let total = comp_ratio.max(lateral_ratio);

            let mode = if comp_ratio >= 1.0 && comp_ratio >= lateral_ratio {
                StructuralFailureMode::CompressionCrush
            } else if p.ductility >= 0.25 && lateral_ratio >= p.yield_ratio {
                StructuralFailureMode::PlasticYield
            } else if p.ductility < 0.25 && lateral_ratio >= 1.0 {
                StructuralFailureMode::BrittleShear
            } else if total >= p.creak_threshold {
                StructuralFailureMode::Creaking
            } else {
                StructuralFailureMode::Intact
            };
            (total, mode)
        };

        stress[i] = s_val;
        failure_modes[i] = mode;
        if s_val > max_stress {
            max_stress = s_val;
        }

        if mode != StructuralFailureMode::Intact {
            let x = i % nx;
            let y = i / layer;
            let z = (i % layer) / nx;
            let wpos = [r.low[0] + x as i32, r.low[1] + y as i32, r.low[2] + z as i32];
            let mx = moment_x[i];
            let mz = moment_z[i];
            let mlen = (mx * mx + mz * mz).sqrt();
            // Bend axis = normalize(cantilever_dir x [0, -1, 0]) = [-mz, 0, mx] / |m|
            let bend_axis = if mlen > 1e-5 {
                [-mz / mlen, 0.0, mx / mlen]
            } else {
                [0.0, 0.0, 1.0]
            };
            let ev = StressCreakEvent {
                pos: wpos,
                material: mat,
                stress: s_val,
                cantilever_cells: if cost[i] == UNREACHED { 0 } else { cost[i] as u16 },
                failure_mode: mode,
                bend_axis,
            };
            let bkey = [wpos[0] >> 2, wpos[1] >> 2, wpos[2] >> 2];
            match buckets.get_mut(&bkey) {
                Some(prev) => {
                    if ev.stress > prev.stress {
                        *prev = ev;
                    }
                }
                None => {
                    buckets.insert(bkey, ev);
                }
            }
        }
    }

    let mut creaks: Vec<StressCreakEvent> = buckets.into_values().collect();
    creaks.sort_unstable_by(|a, b| {
        b.stress
            .total_cmp(&a.stress)
            .then_with(|| (a.pos[1], a.pos[2], a.pos[0]).cmp(&(b.pos[1], b.pos[2], b.pos[0])))
    });
    if creaks.len() > 256 {
        creaks.truncate(256);
    }

    StressField {
        low: r.low,
        size: r.size,
        stress,
        vertical_load_kg,
        cantilever_moment,
        failure_modes,
        creaks,
        max_stress,
    }
}

/// One collapsed floor level recorded during upper-floor impact pancaking propagation.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PancakeStage {
    /// World Y coordinate of the crushed storey floor.
    pub floor_y: i32,
    /// Number of slab cells sheared/punched through at this level.
    pub crushed_cells: usize,
    /// Mass (kg) detached from this storey and added to the falling pancake column.
    pub detached_mass_kg: f32,
    /// Remaining downward kinetic energy (`kg·cells²/s²`) after crushing through this floor.
    pub remaining_energy: f32,
}

/// Outcome of propagating a heavy upper-floor impact downward through lower storeys in a [`Region`].
#[derive(Default)]
pub struct PancakeResult {
    pub stages: Vec<PancakeStage>,
    pub total_crushed_cells: usize,
    pub accumulated_mass_kg: f32,
    pub released_pieces: Vec<Loose>,
    pub dust_runs: Vec<Run>,
    pub creaks: Vec<StressCreakEvent>,
}

/// Evaluates progressive upper-floor pancaking when a heavy detached chunk (`impact_mass_kg` moving
/// downward at `impact_speed` cells/s) strikes a floor slab inside `r` at world cell `impact_cell`.
///
/// Punches through compromised floor slabs storey-by-storey as long as cumulative falling kinetic energy
/// exceeds each slab's material shear/compressive fracture energy, detaching newly unsupported floors
/// via [`release`] and stopping cleanly at natural ground/bedrock or energy exhaustion.
pub fn evaluate_pancake_crush(
    r: &mut Region,
    impact_cell: [i32; 3],
    impact_mass_kg: f32,
    impact_speed: f32,
    impact_radius: i32,
) -> PancakeResult {
    let mut out = PancakeResult::default();
    if !impact_mass_kg.is_finite()
        || !impact_speed.is_finite()
        || impact_mass_kg <= 0.0
        || impact_speed <= 0.0
        || impact_radius <= 0
    {
        return out;
    }
    let [nx, ny, nz] = r.size;
    if nx == 0 || ny == 0 || nz == 0 || r.cells.len() < nx * ny * nz {
        return out;
    }
    let cx = impact_cell[0] - r.low[0];
    let cy = impact_cell[1] - r.low[1];
    let cz = impact_cell[2] - r.low[2];
    if cx < 0 || cy < 0 || cz < 0 || cx >= nx as i32 || cy >= ny as i32 || cz >= nz as i32 {
        return out;
    }

    const G_CELLS: f32 = 98.0;
    let rad = impact_radius.clamp(1, 12);
    let r2 = rad * rad;
    let mut falling_mass = impact_mass_kg;
    let mut speed = impact_speed;
    let mut energy = 0.5 * falling_mass * speed * speed;
    let mut y = cy;
    let mut dropped_air = 0i32;

    while y >= 0 && energy > 0.0 {
        // Count built non-ground cells in the punch footprint at layer `y`, and check for bedrock/ground.
        let mut built_cells: Vec<(usize, usize, u8)> = Vec::new();
        let mut hit_bedrock = false;
        let x0 = (cx - rad).max(0) as usize;
        let x1 = (cx + rad + 1).min(nx as i32) as usize;
        let z0 = (cz - rad).max(0) as usize;
        let z1 = (cz + rad + 1).min(nz as i32) as usize;
        for lz in z0..z1 {
            let dz = lz as i32 - cz;
            for lx in x0..x1 {
                let dx = lx as i32 - cx;
                if dx * dx + dz * dz > r2 {
                    continue;
                }
                let k = r.cells[r.at(lx, y as usize, lz)];
                if k == 0 {
                    continue;
                }
                if is_ground(k) {
                    hit_bedrock = true;
                } else {
                    built_cells.push((lx, lz, material(k)));
                }
            }
        }

        if hit_bedrock {
            break;
        }
        if built_cells.is_empty() {
            dropped_air += 1;
            y -= 1;
            continue;
        }

        // Convert free-fall drop between storeys into additional kinetic energy before striking this floor.
        if dropped_air > 0 {
            let drop_e = falling_mass * G_CELLS * dropped_air as f32;
            energy += drop_e;
            speed = (2.0 * energy / falling_mass.max(0.1)).sqrt();
            dropped_air = 0;
        }

        // Compute fracture work required to shear through this storey's footprint cells.
        let mut slab_mass = 0.0f32;
        let mut fracture_energy = 0.0f32;
        let mut dominant_mat = BRICK;
        let mut max_mat_weight = 0.0f32;
        for &(_, _, mat) in &built_cells {
            let p = structural_props(mat);
            slab_mass += p.density_kg;
            // Energy per punched cell scales with material shear toughness and mass.
            let cell_work = p.shear_capacity_kg * if p.class == StructuralMaterialClass::Steel { 16.0 } else { 4.5 };
            fracture_energy += cell_work;
            if p.density_kg > max_mat_weight {
                max_mat_weight = p.density_kg;
                dominant_mat = mat;
            }
        }

        let stress_ratio = energy / fracture_energy.max(1.0);
        if stress_ratio >= 0.5 {
            out.creaks.push(StressCreakEvent {
                pos: [r.low[0] + cx, r.low[1] + y, r.low[2] + cz],
                material: dominant_mat,
                stress: stress_ratio,
                cantilever_cells: 0,
                failure_mode: if energy >= fracture_energy {
                    StructuralFailureMode::CompressionCrush
                } else {
                    StructuralFailureMode::Creaking
                },
                bend_axis: [1.0, 0.0, 0.0],
            });
        }

        if energy < fracture_energy {
            break;
        }

        // Floor slab yields/punches through! Remove punched cells, add detached mass, and lose crushing work.
        let mut crushed_here = 0usize;
        for &(lx, lz, _) in &built_cells {
            let idx = r.at(lx, y as usize, lz);
            if r.cells[idx] != 0 {
                r.cells[idx] = 0;
                crushed_here += 1;
            }
        }
        // Inelastic momentum transfer + fracture work dissipation.
        let p_down = falling_mass * speed;
        falling_mass += slab_mass;
        let v_after = p_down / falling_mass.max(0.1);
        let e_inelastic = 0.5 * falling_mass * v_after * v_after;
        energy = (e_inelastic - fracture_energy * 0.45).max(0.0);
        speed = if energy > 0.0 {
            (2.0 * energy / falling_mass.max(0.1)).sqrt()
        } else {
            0.0
        };

        out.total_crushed_cells += crushed_here;
        out.stages.push(PancakeStage {
            floor_y: r.low[1] + y,
            crushed_cells: crushed_here,
            detached_mass_kg: slab_mass,
            remaining_energy: energy,
        });
        y -= 1;
    }

    if out.total_crushed_cells > 0 {
        let (pieces, dust) = release(r, Some((impact_cell, rad)));
        for piece in &pieces {
            out.accumulated_mass_kg += piece.cells as f32 * 1.9;
        }
        out.released_pieces = pieces;
        out.dust_runs = dust;
    }
    out.accumulated_mass_kg += falling_mass;
    out
}

/// Decision produced when a heavy upper detached chunk impacts a lower detached chunk vertically.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChunkCrushDecision {
    /// Whether the lower chunk should crush/shatter under the upper chunk's downward impact.
    pub should_crush: bool,
    /// Equivalent knock delta-V boost (`cells/s`) applied to the lower chunk to trigger pancaking shatter.
    pub knock_boost: f32,
    /// Severity ratio (`impact_energy / crush_threshold`, `>= 1.0` when crushing).
    pub severity: f32,
    /// Failure mode of the lower chunk (`CompressionCrush` / `BrittleShear` / `PlasticYield` / `Intact`).
    pub failure_mode: StructuralFailureMode,
}

/// Evaluates whether a heavy falling upper detached chunk (`upper_mass_kg`, downward speed `closing_speed > 0`)
/// crushes a colliding lower detached chunk (`lower_mass_kg`, `lower_stuff`, `lower_count`).
pub fn evaluate_chunk_pancake(
    upper_mass_kg: f32,
    closing_speed: f32,
    lower_mass_kg: f32,
    lower_stuff: u8,
    lower_count: usize,
) -> ChunkCrushDecision {
    if !upper_mass_kg.is_finite()
        || !closing_speed.is_finite()
        || !lower_mass_kg.is_finite()
        || upper_mass_kg <= 0.0
        || closing_speed <= 0.0
        || lower_mass_kg <= 0.0
        || lower_count < 12
    {
        return ChunkCrushDecision {
            should_crush: false,
            knock_boost: 0.0,
            severity: 0.0,
            failure_mode: StructuralFailureMode::Intact,
        };
    }
    let lower_props = structural_props(lower_stuff);
    // Relative kinetic energy of the upper chunk bearing down on the lower chunk.
    let impact_energy = 0.5 * upper_mass_kg * closing_speed * closing_speed;
    // Resistance scales with lower chunk footprint (`count^(2/3)`) and material shear/compressive toughness.
    let footprint = (lower_count as f32).cbrt().powi(2).max(4.0);
    let crush_threshold = footprint
        * lower_props.shear_capacity_kg
        * if lower_props.class == StructuralMaterialClass::Steel { 14.0 } else { 3.2 };
    let severity = impact_energy / crush_threshold.max(1.0);
    let mass_ratio = upper_mass_kg / lower_mass_kg.max(1.0);
    let should_crush = severity >= 1.0 && closing_speed >= 18.0 && mass_ratio >= 0.35;
    let failure_mode = if should_crush {
        if lower_props.ductility >= 0.25 {
            StructuralFailureMode::PlasticYield
        } else {
            StructuralFailureMode::CompressionCrush
        }
    } else if severity >= lower_props.creak_threshold {
        StructuralFailureMode::Creaking
    } else {
        StructuralFailureMode::Intact
    };
    let knock_boost = if should_crush {
        // Provide sufficient equivalent delta-V to cleanly trigger `breaks_at(lower_stuff)` shatter on brittle chunks.
        let base_break = crate::kinds::breaks_at(lower_stuff);
        if lower_props.class == StructuralMaterialClass::Steel {
            // Ductile steel resists instant shatter unless hit at extreme energy (> 3x threshold).
            if severity >= 3.0 { base_break * 1.15 } else { 0.0 }
        } else {
            (base_break * (1.05 + 0.25 * (severity - 1.0).min(2.0))).max(closing_speed)
        }
    } else {
        0.0
    };
    ChunkCrushDecision {
        should_crush: should_crush && knock_boost > 0.0,
        knock_boost,
        severity,
        failure_mode,
    }
}

