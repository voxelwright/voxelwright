//! Shared Dynamic Sparse Brick Volume (SBV) descriptors and O(1) `RegionHandle` detach registry (#1777).
//!
//! `DynamicSbvDesc` is a 64-byte (`16 × u32`, 16-byte aligned, `#[repr(C)]`) layout pinned
//! identically across Rust (`engine/core`), `abi_check.rs`, `engine/test/ffi-abi.mjs`, and the
//! WebGPU tile-binning pipeline (`#1776` / `#1778`).
//!
//! `RegionHandle` pre-groups authored brick structures and environment traps ahead of time
//! (computing mass, center of mass, inertia tensor, and contact points once at registration) so
//! detaching a structure on the next physics tick is strict `O(1)` with zero brick scans.

use crate::bodies::Body;
use core::mem::{align_of, offset_of, size_of};

/// Cell size in metres for L0 bricks (10 cm = 0.1 m).
pub const L0_VOXEL_SCALE_M: f32 = 0.1;

/// Default bounded active Dynamic SBV limits by device tier (#1777).
pub const DEFAULT_SBV_LIMIT_DESKTOP: usize = 64;
pub const DEFAULT_SBV_LIMIT_TABLET: usize = 48;
pub const DEFAULT_SBV_LIMIT_PHONE: usize = 24;

/// Paged movers keep tighter bounds for live descriptors and rubble transfers.
/// Other solvers use the ordinary body defaults.
pub(crate) fn tier_limit(tier: crate::bodies::Tier, paged: bool) -> usize {
    use crate::bodies::Tier;
    match (tier, paged) {
        (Tier::Phone, true) => 8,
        (Tier::Desktop | Tier::Tablet, true) => 32,
        (Tier::Phone, false) => DEFAULT_SBV_LIMIT_PHONE,
        (Tier::Tablet, false) => DEFAULT_SBV_LIMIT_TABLET,
        (Tier::Desktop, false) => DEFAULT_SBV_LIMIT_DESKTOP,
    }
}

/// Low 4 bits of `DynamicSbvDesc::flags_lod` hold the brick LOD (`0..=15`).
pub const SBV_LOD_MASK: u32 = 0x0f;
/// Bit 4: Dynamic SBV is active and visible (matches `engine/page/dynamic-sbv-desc.ts`).
pub const SBV_FLAG_ACTIVE: u32 = 1 << 4;
/// Bit 5: Volume casts moving raytraced shadows into `sun.ts` sun maps (matches 4A).
pub const SBV_FLAG_CAST_SHADOW: u32 = 1 << 5;
/// Bit 6: Coarse visual proxy fallback requested under GPU pool pressure (matches 4A).
pub const SBV_FLAG_COARSE_PRESSURE: u32 = 1 << 6;
/// Bit 7: Volume teleported or spawned this frame; emit TAA velocity sentinel (matches 4A).
pub const SBV_FLAG_TELEPORTED: u32 = 1 << 7;
/// Bit 8: Volume contains translucent/glass voxels (matches 4A).
pub const SBV_FLAG_TRANSLUCENT: u32 = 1 << 8;
/// Bit 9: Rigid body is currently sleeping at rest.
pub const SBV_FLAG_SLEEPING: u32 = 1 << 9;
/// Bit 10: Originated from an `O(1)` `RegionHandle` detach.
pub const SBV_FLAG_REGION_DETACHED: u32 = 1 << 10;
/// Bit 11: Currently settling / queued for batched rubble re-stamp.
pub const SBV_FLAG_SETTLING: u32 = 1 << 11;

/// Shared 64-byte (`16 × u32`, 16-byte aligned) GPU/host Dynamic SBV descriptor (#1777, #1776).
///
/// Field layout (bytes / words):
/// - Word 0  (offset  0): `body_id: u32`
/// - Word 1  (offset  4): `region_handle: u32`
/// - Word 2  (offset  8): `pool_root: u32` (paged brick-pool root/slice offset)
/// - Word 3  (offset 12): `flags_lod: u32` (bits 0..3 = LOD, bits 4..31 = flags)
/// - Words 4..6 (offsets 16, 20, 24): `pos_x, pos_y, pos_z: f32` (world position in metres)
/// - Word 7  (offset 28): `voxel_scale: f32` (cell size in metres, e.g. `0.1` for 10 cm)
/// - Words 8..11 (offsets 32, 36, 40, 44): `quat_x, quat_y, quat_z, quat_w: f32` (unit quaternion)
/// - Words 12..14 (offsets 48, 52, 56): `local_origin_x, local_origin_y, local_origin_z: i32` (local brick-grid origin)
/// - Word 15 (offset 60): `extents_packed: u32` (`(ext_x & 0x3ff) | ((ext_y & 0x3ff) << 10) | ((ext_z & 0x3ff) << 20)`)
#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C, align(16))]
pub struct DynamicSbvDesc {
    pub body_id: u32,
    pub region_handle: u32,
    pub pool_root: u32,
    pub flags_lod: u32,
    pub pos_x: f32,
    pub pos_y: f32,
    pub pos_z: f32,
    pub voxel_scale: f32,
    pub quat_x: f32,
    pub quat_y: f32,
    pub quat_z: f32,
    pub quat_w: f32,
    pub local_origin_x: i32,
    pub local_origin_y: i32,
    pub local_origin_z: i32,
    pub extents_packed: u32,
}

const _: () = assert!(size_of::<DynamicSbvDesc>() == 64);
const _: () = assert!(align_of::<DynamicSbvDesc>() == 16);
const _: () = assert!(offset_of!(DynamicSbvDesc, body_id) == 0);
const _: () = assert!(offset_of!(DynamicSbvDesc, region_handle) == 4);
const _: () = assert!(offset_of!(DynamicSbvDesc, pool_root) == 8);
const _: () = assert!(offset_of!(DynamicSbvDesc, flags_lod) == 12);
const _: () = assert!(offset_of!(DynamicSbvDesc, pos_x) == 16);
const _: () = assert!(offset_of!(DynamicSbvDesc, pos_y) == 20);
const _: () = assert!(offset_of!(DynamicSbvDesc, pos_z) == 24);
const _: () = assert!(offset_of!(DynamicSbvDesc, voxel_scale) == 28);
const _: () = assert!(offset_of!(DynamicSbvDesc, quat_x) == 32);
const _: () = assert!(offset_of!(DynamicSbvDesc, quat_y) == 36);
const _: () = assert!(offset_of!(DynamicSbvDesc, quat_z) == 40);
const _: () = assert!(offset_of!(DynamicSbvDesc, quat_w) == 44);
const _: () = assert!(offset_of!(DynamicSbvDesc, local_origin_x) == 48);
const _: () = assert!(offset_of!(DynamicSbvDesc, local_origin_y) == 52);
const _: () = assert!(offset_of!(DynamicSbvDesc, local_origin_z) == 56);
const _: () = assert!(offset_of!(DynamicSbvDesc, extents_packed) == 60);

/// Packs LOD (`0..=15`) and flags (bits `4..31`) into `DynamicSbvDesc::flags_lod`.
#[inline]
pub const fn pack_flags_lod(lod: u32, flags: u32) -> u32 {
    (lod & SBV_LOD_MASK) | (flags & !SBV_LOD_MASK)
}

/// Packs 3D grid extents (each clamped to `0..=1023`) into `DynamicSbvDesc::extents_packed`.
#[inline]
pub const fn pack_extents(ext: [u32; 3]) -> u32 {
    let x = if ext[0] > 0x3ff { 0x3ff } else { ext[0] };
    let y = if ext[1] > 0x3ff { 0x3ff } else { ext[1] };
    let z = if ext[2] > 0x3ff { 0x3ff } else { ext[2] };
    x | (y << 10) | (z << 20)
}

/// Unpacks `[ext_x, ext_y, ext_z]` from `DynamicSbvDesc::extents_packed`.
#[inline]
pub const fn unpack_extents(packed: u32) -> [u32; 3] {
    [packed & 0x3ff, (packed >> 10) & 0x3ff, (packed >> 20) & 0x3ff]
}

/// Generational handle identifying a pre-grouped brick region for `O(1)` detach into a Dynamic SBV.
///
/// Encoding: bits `0..20` = 1-based slot index (`1..=1_048_575`), bits `20..32` = non-zero generation (`1..=4095`).
/// `0` is always invalid (`RegionHandle::NONE`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
#[repr(transparent)]
pub struct RegionHandle(pub u32);

impl RegionHandle {
    pub const NONE: Self = Self(0);
    const SLOT_MASK: u32 = (1 << 20) - 1;
    const GEN_SHIFT: u32 = 20;
    /// Maximum 12-bit generation before a slot is permanently retired (zero wraparound reuse).
    /// With 1,048,575 slots × 4,095 generations, a registry issues up to ~4.29 billion strictly
    /// unique handles without ever colliding with a stale handle.
    pub const MAX_GEN: u16 = 4095;

    #[inline]
    pub const fn raw(self) -> u32 {
        self.0
    }

    #[inline]
    pub const fn is_valid(self) -> bool {
        (self.0 & Self::SLOT_MASK) != 0 && (self.0 >> Self::GEN_SHIFT) != 0
    }

    #[inline]
    fn pack(slot_idx: usize, generation: u16) -> Option<Self> {
        let slot = u32::try_from(slot_idx + 1).ok()?;
        let gen_u32 = u32::from(generation) & 0x0fff;
        if slot == 0 || slot > Self::SLOT_MASK || gen_u32 == 0 {
            return None;
        }
        Some(Self(slot | (gen_u32 << Self::GEN_SHIFT)))
    }

    #[inline]
    fn unpack(self) -> Option<(usize, u16)> {
        let slot = self.0 & Self::SLOT_MASK;
        let generation = (self.0 >> Self::GEN_SHIFT) as u16;
        if slot == 0 || generation == 0 {
            return None;
        }
        Some(((slot - 1) as usize, generation))
    }
}

/// Lifecycle state of a registered pre-grouped brick region.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RegionState {
    /// Intact and attached to the static world; ready for `O(1)` detach.
    Attached,
    /// Queued for `O(1)` detach on the next physics tick.
    QueuedDetach,
    /// Detached and currently simulated as Dynamic SBV rigid body `body_id`.
    Detached { body_id: u32 },
    /// Came to rest and re-stamped / retired; handle is spent.
    Settled,
}

/// Queued `O(1)` detach request applied at the start of the next physics tick.
#[derive(Clone, Copy, Debug)]
pub struct PendingDetach {
    pub handle: RegionHandle,
    pub vel: [f32; 3],
    pub spin: [f32; 3],
}

/// Pre-built Dynamic SBV payload ready to move out of a `RegionEntry` in `O(1)`.
pub(crate) struct DetachedPayload {
    pub body: Body,
    pub pool_root: u32,
    pub lod: u8,
    /// Precomputed clearing boxes (built once at registration) to transfer static `Ground` ownership.
    pub clear_boxes: Vec<crate::scratch::BoxRun>,
    /// Pre-encoded `EDIT_BOXES` wire record (`[tag, len, lo.., hi.., boxes..]`) built once at registration.
    pub clear_edit_words: Vec<u32>,
    pub clear_bounds: ([i32; 3], [i32; 3]),
}

struct RegionEntry {
    generation: u16,
    state: RegionState,
    pool_root: u32,
    lod: u8,
    /// Pre-built `Body` template (mass, CoM, inertia, contact points computed once at registration).
    /// Moved out via `Option::take()` in `O(1)` on detach without touching its voxel/brick array.
    template: Option<Body>,
    clear_boxes: Vec<crate::scratch::BoxRun>,
    clear_edit_words: Vec<u32>,
    clear_bounds: ([i32; 3], [i32; 3]),
}

/// Slot-indexed registry of pre-grouped brick regions supporting strict `O(1)` detach into Dynamic SBVs.
#[derive(Default)]
pub struct RegionRegistry {
    entries: Vec<RegionEntry>,
    free_slots: Vec<usize>,
    pending: Vec<PendingDetach>,
    /// Cumulative count of `O(1)` detaches performed.
    pub detach_count: u64,
    /// Cumulative brick scans performed during detaches (invariant: always `0`).
    pub detach_brick_scans: u64,
}

impl RegionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a pre-built rigid-body brick region and returns its generational [`RegionHandle`].
    ///
    /// Returns `None` if the region has zero solid cells or exceeds handle capacity.
    /// Exhausted slots (generation == [`RegionHandle::MAX_GEN`]) are permanently retired rather than
    /// wrapped, so stale handles can never match a newly registered region.
    pub(crate) fn register(
        &mut self,
        template: Body,
        pool_root: u32,
        lod: u8,
        clear_boxes: Vec<crate::scratch::BoxRun>,
        clear_edit_words: Vec<u32>,
        clear_bounds: ([i32; 3], [i32; 3]),
    ) -> Option<RegionHandle> {
        if template.count == 0 || template.inv_mass <= 0.0 || !template.inv_mass.is_finite() {
            return None;
        }
        let slot_idx = loop {
            if let Some(idx) = self.free_slots.pop() {
                let entry = &mut self.entries[idx];
                if entry.generation >= RegionHandle::MAX_GEN {
                    // Permanently retire exhausted slot so generation never wraps back to 1.
                    continue;
                }
                entry.generation += 1;
                entry.state = RegionState::Attached;
                entry.pool_root = pool_root;
                entry.lod = lod & (SBV_LOD_MASK as u8);
                entry.template = Some(template);
                entry.clear_boxes = clear_boxes;
                entry.clear_edit_words = clear_edit_words;
                entry.clear_bounds = clear_bounds;
                break idx;
            } else {
                if self.entries.len() >= RegionHandle::SLOT_MASK as usize {
                    return None;
                }
                let idx = self.entries.len();
                self.entries.push(RegionEntry {
                    generation: 1,
                    state: RegionState::Attached,
                    pool_root,
                    lod: lod & (SBV_LOD_MASK as u8),
                    template: Some(template),
                    clear_boxes,
                    clear_edit_words,
                    clear_bounds,
                });
                break idx;
            }
        };
        RegionHandle::pack(slot_idx, self.entries[slot_idx].generation)
    }

    /// Returns `true` if `handle` is currently valid and ready for `O(1)` detach.
    #[inline]
    pub(crate) fn can_detach(&self, handle: RegionHandle) -> bool {
        let Some((idx, gen_id)) = handle.unpack() else {
            return false;
        };
        let Some(entry) = self.entries.get(idx) else {
            return false;
        };
        entry.generation == gen_id
            && matches!(entry.state, RegionState::Attached | RegionState::QueuedDetach)
            && entry.template.is_some()
    }

    /// Returns the lifecycle state of `handle`, or `None` if invalid/stale.
    #[inline]
    pub fn state(&self, handle: RegionHandle) -> Option<RegionState> {
        let (idx, gen_id) = handle.unpack()?;
        let entry = self.entries.get(idx)?;
        (entry.generation == gen_id).then_some(entry.state)
    }

    /// Queues an attached region for `O(1)` detach on the next physics tick.
    pub fn queue_detach(&mut self, handle: RegionHandle, vel: [f32; 3], spin: [f32; 3]) -> bool {
        if !vel.iter().all(|v| v.is_finite()) || !spin.iter().all(|v| v.is_finite()) {
            return false;
        }
        let Some((idx, gen_id)) = handle.unpack() else {
            return false;
        };
        let Some(entry) = self.entries.get_mut(idx) else {
            return false;
        };
        if entry.generation != gen_id || entry.state != RegionState::Attached {
            return false;
        }
        entry.state = RegionState::QueuedDetach;
        self.pending.push(PendingDetach { handle, vel, spin });
        true
    }

    /// Drains all pending detach requests in registration order.
    #[inline]
    pub(crate) fn drain_pending(&mut self) -> Vec<PendingDetach> {
        std::mem::take(&mut self.pending)
    }

    /// Re-queues a pending detach that was deferred (for example when every active SBV is jointed).
    #[inline]
    pub(crate) fn requeue_pending(&mut self, req: PendingDetach) {
        self.pending.push(req);
    }

    /// True `O(1)` detach: verifies handle + generation, moves the pre-built `Body` template out via
    /// `Option::take()` (zero brick scans, zero mass/inertia recomputation), and marks the slot `Detached`.
    pub(crate) fn take_for_detach(&mut self, handle: RegionHandle, body_id: u32) -> Option<DetachedPayload> {
        let (idx, gen_id) = handle.unpack()?;
        let entry = self.entries.get_mut(idx)?;
        if entry.generation != gen_id
            || !matches!(entry.state, RegionState::Attached | RegionState::QueuedDetach)
        {
            return None;
        }
        let mut body = entry.template.take()?;
        let clear_boxes = std::mem::take(&mut entry.clear_boxes);
        let clear_edit_words = std::mem::take(&mut entry.clear_edit_words);
        let clear_bounds = entry.clear_bounds;
        body.id = body_id;
        entry.state = RegionState::Detached { body_id };
        self.detach_count = self.detach_count.saturating_add(1);
        Some(DetachedPayload {
            body,
            pool_root: entry.pool_root,
            lod: entry.lod,
            clear_boxes,
            clear_edit_words,
            clear_bounds,
        })
    }

    /// Marks a detached region settled and recycles its slot (unless generation reached `MAX_GEN`,
    /// in which case the slot is permanently retired so stale handles never collide).
    pub fn mark_settled(&mut self, handle: RegionHandle) -> bool {
        let Some((idx, gen_id)) = handle.unpack() else {
            return false;
        };
        let Some(entry) = self.entries.get_mut(idx) else {
            return false;
        };
        if entry.generation != gen_id {
            return false;
        }
        if matches!(entry.state, RegionState::Settled) {
            return false;
        }
        entry.state = RegionState::Settled;
        entry.template = None;
        entry.clear_boxes.clear();
        entry.clear_edit_words.clear();
        if entry.generation < RegionHandle::MAX_GEN {
            self.free_slots.push(idx);
        }
        true
    }

    #[inline]
    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }
}
