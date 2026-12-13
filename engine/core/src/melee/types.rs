//! Dynamic melee targets, cut planes, plasma cooling glow map, events, and configuration.

use super::math::*;

// ── Dynamic Targets ──────────────────────────────────────────────────────────

/// Geometric & semantic classification of a dynamic melee target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetKind {
    /// Analytical capsule spanning `pos ± axis * half_len` with radius `radius`.
    Capsule,
    /// Axis-aligned bounding box centered at `pos` with half-extents `radius + |axis| * half_len`.
    Aabb,
    /// Ragdoll / flesh limb capsule (always penetrable & severable by edged blades).
    Ragdoll,
}

/// Dynamic target capsule or AABB that weapons can strike, slice, stab, or parry against.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeleeTarget {
    pub id: u32,
    pub kind: TargetKind,
    pub pos: [f32; 3],
    pub vel: [f32; 3],
    /// Mass in kg (`<= 0.0` marks a static/kinematic target with zero inverse mass).
    pub mass: f32,
    /// Material ID from `kinds.rs` (e.g., `WOOD`, `STEEL`, `PLASTER`).
    pub material: u8,
    /// Capsule radius or base half-width in cells.
    pub radius: f32,
    /// Half-length along `axis` in cells.
    pub half_len: f32,
    /// Unit axis vector for capsules / elongation axis for AABBs.
    pub axis: [f32; 3],
}

impl MeleeTarget {
    #[inline]
    pub fn inv_mass(&self) -> f32 {
        if self.mass > 1e-6 { 1.0 / self.mass } else { 0.0 }
    }

    #[inline]
    pub fn aabb_half_extents(&self) -> [f32; 3] {
        let ax = unit_or(self.axis, [0.0, 1.0, 0.0]);
        [
            self.radius + ax[0].abs() * self.half_len,
            self.radius + ax[1].abs() * self.half_len,
            self.radius + ax[2].abs() * self.half_len,
        ]
    }

    #[inline]
    pub(super) fn capsule_endpoints_at(&self, center: V) -> (V, V) {
        let ax = unit_or(self.axis, [0.0, 1.0, 0.0]);
        let off = scale(ax, self.half_len);
        (sub(center, off), add(center, off))
    }

    #[inline]
    pub(super) fn swept_aabb(&self, prev_pos: V, curr_pos: V) -> (V, V) {
        let ext = self.aabb_half_extents();
        let lo = [
            prev_pos[0].min(curr_pos[0]) - ext[0],
            prev_pos[1].min(curr_pos[1]) - ext[1],
            prev_pos[2].min(curr_pos[2]) - ext[2],
        ];
        let hi = [
            prev_pos[0].max(curr_pos[0]) + ext[0],
            prev_pos[1].max(curr_pos[1]) + ext[1],
            prev_pos[2].max(curr_pos[2]) + ext[2],
        ];
        (lo, hi)
    }
}

// ── Cooling Glow Map & Events ────────────────────────────────────────────────

/// Planar cut geometry emitted by edged severing and lightsaber kerf cuts.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CutPlane {
    pub point: [f32; 3],
    pub normal: [f32; 3],
}

/// Cooling thermal glow record for a voxel face newly exposed by a plasma blade.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GlowCell {
    /// Normalized incandescence cooling from `1.0` down to `0.0` over `COOLING_DURATION` (4.0 s).
    pub heat: f32,
    /// Bitmask of heated faces (`0..6` = `+X, -X, +Y, -Y, +Z, -Z`).
    pub face_mask: u8,
    /// Plasma tint RGB.
    pub color: [f32; 3],
}

/// Tracks incandescent voxel faces cut by lightsabers as they cool from `1.0` to `0.0` over `4.0 s`.
#[derive(Debug, Clone, Default)]
pub struct CoolingGlowMap {
    cells: CellMap<GlowCell>,
}

impl CoolingGlowMap {
    pub fn new() -> Self {
        Self {
            cells: CellMap::default(),
        }
    }

    /// Marks `cell` as incandescent (`heat = 1.0`) on the faces in `face_mask`.
    pub fn heat_cell(&mut self, cell: [i32; 3], face_mask: u8, color: [f32; 3]) {
        if let Some(entry) = self.cells.get_mut(&cell) {
            entry.heat = 1.0;
            entry.face_mask |= face_mask;
            entry.color = color;
            return;
        }
        if self.cells.len() >= MAX_GLOW_CELLS {
            // Evict the coolest cell if full so the map stays bounded.
            if let Some((&coolest_k, _)) = self
                .cells
                .iter()
                .min_by(|a, b| a.1.heat.total_cmp(&b.1.heat))
            {
                self.cells.remove(&coolest_k);
            }
        }
        self.cells.insert(
            cell,
            GlowCell {
                heat: 1.0,
                face_mask,
                color,
            },
        );
    }

    /// Cools all glowing cells linearly over `duration` seconds, removing entries once `heat <= 0.0`.
    pub fn tick_with_duration(&mut self, dt: f32, duration: f32) {
        if dt <= 0.0 || self.cells.is_empty() {
            return;
        }
        let drop = dt / duration.max(1e-4);
        self.cells.retain(|_, g| {
            g.heat -= drop;
            g.heat > 1e-5
        });
    }

    /// Cools all glowing cells over the standard `COOLING_DURATION` (`4.0 s`).
    #[inline]
    pub fn tick(&mut self, dt: f32) {
        self.tick_with_duration(dt, COOLING_DURATION);
    }

    /// Current incandescent temperature (`0.0..=1.0`) at `cell`, or `0.0` if cool.
    #[inline]
    pub fn heat_at(&self, cell: [i32; 3]) -> f32 {
        self.cells.get(&cell).map_or(0.0, |g| g.heat)
    }

    #[inline]
    pub fn get(&self, cell: [i32; 3]) -> Option<&GlowCell> {
        self.cells.get(&cell)
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.cells.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.cells.is_empty()
    }

    #[inline]
    pub fn clear(&mut self) {
        self.cells.clear();
    }

    pub fn iter(&self) -> impl Iterator<Item = (&[i32; 3], &GlowCell)> {
        self.cells.iter()
    }
}

/// Output events emitted by the melee & lightsaber solver for carving, ragdolls, fire, VFX, and audio.
#[derive(Debug, Clone, PartialEq)]
pub enum MeleeEvent {
    /// Rigid blunt strike against a target or voxel surface.
    BluntImpact {
        weapon_id: u32,
        target_id: Option<u32>,
        pos: [f32; 3],
        normal: [f32; 3],
        impulse: f32,
        shock_impulse: f32,
    },
    /// Voxel cell crushed by an impact exceeding `kinds::breaks_at`.
    CrushVoxel {
        cell: [i32; 3],
        push: [f32; 3],
    },
    /// Steel-on-steel or shield parry deflection with sparks and modal steel-ring impulse.
    ParryClash {
        pos: [f32; 3],
        normal: [f32; 3],
        impulse: f32,
        spark_count: u32,
    },
    /// Edged or plasma planar sever feeding `bodies/carve.rs` and `ragdoll.rs`.
    SliceCut {
        target_id: Option<u32>,
        plane_point: [f32; 3],
        plane_normal: [f32; 3],
        cut_energy: f32,
        is_plasma: bool,
    },
    /// Edged blade pierced penetrable material and entered a 1-DOF `StabBind` slider.
    StabEntered {
        weapon_id: u32,
        target_id: Option<u32>,
        entry_pos: [f32; 3],
        axis: [f32; 3],
        depth: f32,
    },
    /// Previously bound blade smoothly extracted (`depth <= 0.0`).
    StabReleased {
        weapon_id: u32,
        target_id: Option<u32>,
    },
    /// Continuous 1–2 cell plasma kerf carved by a lightsaber across non-energy voxel matter.
    PlasmaKerf {
        cells: Vec<[i32; 3]>,
        cut_plane: CutPlane,
        cut_energy: f32,
        heat_cells: Vec<[i32; 3]>,
    },
    /// Flammable neighbor ignited by an adjacent plasma kerf cut.
    IgniteCell {
        cell: [i32; 3],
    },
    /// Opposing lightsabers locked in high-friction magnetic-repulsion clash.
    PlasmaClash {
        pos: [f32; 3],
        intensity: f32,
        hum_pitch_shift: f32,
    },
}

/// Global tuning knobs for [`MeleeWorld`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MeleeConfig {
    pub gravity: [f32; 3],
    pub substeps_per_tick: usize,
    pub cooling_duration: f32,
    pub plasma_drag_scale: f32,
}

impl Default for MeleeConfig {
    fn default() -> Self {
        Self {
            gravity: DEFAULT_GRAVITY,
            substeps_per_tick: SUBSTEPS_PER_TICK,
            cooling_duration: COOLING_DURATION,
            plasma_drag_scale: 1.0,
        }
    }
}

