//! Per-subsystem `extern "C"` Wasm FFI modules and shared per-instance state (#1499).
//!
//! Preserves all symbol names, signatures, and #1489 Cargo feature gates (`offline-tools`,
//! `test-ffi`) while keeping `lib.rs` focused on crate-root world/sector synthesis.

use crate::{Edit, RubbleCol, scratch::{self, Scratch}, tree};
use std::cell::RefCell;

mod acoustics;
mod ai;
#[cfg(feature = "offline-tools")]
mod bake;
mod bodies;
mod fine;
mod fold;
mod living;
mod mend;
mod nav;
mod pillars;
mod systemic;
mod world;

pub use self::acoustics::*;
pub use self::ai::*;
#[cfg(feature = "offline-tools")]
pub use self::bake::*;
pub use self::bodies::*;
pub(crate) use self::bodies::rubble_tile_base;
pub use self::fine::*;
pub use self::fold::*;
pub use self::living::*;
pub use self::mend::*;
pub use self::nav::*;
pub use self::pillars::*;
#[cfg(test)]
pub(crate) use self::pillars::LiveBodiesWorld;
pub use self::systemic::*;
pub use self::world::*;


pub(super) struct Instance {
    pub(super) scratch: Scratch,
    pub(super) tree: Vec<u32>,
    /// Edits for the next calls, as `read_edits` reads them.
    pub(super) edits: Vec<i32>,
    pub(super) out: [i32; 6],
    /// What `merge_rows` made, as `read_edits` reads it.
    pub(super) merged: Vec<i32>,
    /// What `world_mend_rows` made.
    pub(super) mended: Vec<i32>,
    /// What has come loose and moves, in the one instance that is asked to move it.
    pub(super) bodies: Option<Box<crate::bodies::Bodies>>,
    /// For `make_finer`: the finer sector's cells, and which sector of the world's own cells the scratch now holds.
    pub(super) finer: Vec<tree::Kind>,
    pub(super) finer_of: Option<[i32; 3]>,
    /// Reusable scratch for fine-voxel meshing, RLE, coarsening and procedural vehicle sculpts (#139).
    pub(super) fine_buf: crate::fine::FineBuf,
    /// Reusable scratch for true-surface mesh baking and 5-view rasterization (#262).
    #[cfg(feature = "offline-tools")]
    pub(super) bake_buf: crate::bake::BakeBuf,
    /// Destructible tiled navmesh, HPA* portals, panic flow fields and ORCA/RVO2 crowd avoidance (#164).
    pub(super) nav: crate::nav::NavWorld,
    /// Optional override for how many 512 KB `Ground::kept` sectors this core holds (`world_memory_budget`).
    pub(super) keep_limit: Option<usize>,
    /// Explicit tier and play caps set by `world_budget` (`(tier, keeps, max_bodies, max_fires)`, #255).
    pub(super) budget: Option<(crate::bodies::Tier, usize, usize, usize)>,
    /// Reusable output & column scratch for `rubble_tile` (#332).
    pub(super) rubble_heights: Vec<f32>,
    pub(super) rubble_cols: Vec<RubbleCol>,
    /// Reusable solidity output buffer for `world_solid_box` (32 KB for a 32³ smoke grid).
    pub(super) solid_box: Vec<u8>,
    /// What stands ahead of a body on foot, as `world_columns` last said it.
    pub(super) columns: Vec<u32>,
    /// True when `bodies_hang_tick` emitted `EDIT`/`BORN`/`DUST` records into `bodies.out` waiting for the
    /// following `bodies_advance`/`bodies_flush` response to deliver them (#334).
    pub(super) out_pending: bool,
    /// Reused bounded chunk scratch for streaming `make_sector` / `merge_rows` without `Vec<Edit>` copies (#544).
    pub(super) run_buf: Vec<scratch::Run>,
    pub(super) box_buf: Vec<scratch::BoxRun>,
    /// Most recent world `(x, z)` focus seen by this core (for phone distant `Ground::edits` pruning, #544).
    pub(super) last_focus_xz: Option<[i32; 2]>,
    /// The page or mover supplies active focus. Pack loads and blast targets are only fallbacks.
    pub(super) explicit_focus: bool,
    pub(super) last_pruned_edit_gen: u64,
    /// Focus `(x, z)` when `prune_phone_ground_edits` last checked capacity so driving away re-prunes even with no new edits (#544).
    pub(super) last_pruned_focus_xz: Option<[i32; 2]>,
    /// Living figure `(x, z)` when `prune_phone_ground_edits` last ran so walking out of a protected walk-in invalidates the cache (#1705).
    pub(super) last_pruned_figure_xz: Option<[i32; 2]>,
    /// True if the previous phone prune pass exempted an occupied walk-in shell so small movement out of a room re-checks without waiting 64 m (#1705).
    pub(super) had_protected_walk_in: bool,
    /// The local phone mover waits for the page to retire solver edits by serial.
    pub(super) page_retires_edits: bool,
    /// Monotonic world epoch incremented on `world_forget` / `world_podium` so staged rubble cannot cross worlds (#1777).
    pub(crate) world_epoch: u64,
    /// Epoch that owns `rubble_stamp_runs` / `rubble_stamp_words` (#1777).
    pub(crate) rubble_stamp_epoch: u64,
    /// Staged settled Dynamic SBV rubble `Run`s preserved across repeated drains and failed stamp retries (#1777).
    pub(crate) rubble_stamp_runs: Vec<scratch::Run>,
    /// Wire-encoded `Edit::Runs` words drained from settled Dynamic SBV rubble for `paged_stamp_rubble` (#1777).
    pub(crate) rubble_stamp_words: Vec<i32>,
    /// Active cross-worker rubble stamp batch identifier (`0` when no batch is staged) (#1778).
    pub(crate) rubble_stamp_batch_id: u32,
    /// Number of leading runs in `rubble_stamp_runs` belonging to the active `rubble_stamp_batch_id` (#1778).
    pub(crate) rubble_stamp_batch_len: usize,
    /// Monotonic counter issuing non-zero rubble stamp batch IDs (#1778).
    pub(crate) rubble_stamp_next_batch: u32,
    /// Persistent `sbv_rubble_batched` setting re-applied whenever `moving(i)` recreates `Bodies` (#1778).
    pub(crate) sbv_rubble_batched: bool,
    /// Persistent active Dynamic SBV cap re-applied whenever `moving(i)` recreates `Bodies` (#1778).
    pub(crate) sbv_budget: Option<usize>,
}

thread_local! {
    pub(crate) static INSTANCE: RefCell<Instance> = RefCell::new(Instance {
        scratch: Scratch::new(),
        tree: Vec::new(),
        edits: Vec::new(),
        out: [0; 6],
        merged: Vec::new(),
        mended: Vec::new(),
        bodies: None,
        finer: Vec::new(),
        finer_of: None,
        fine_buf: crate::fine::FineBuf::new(),
        #[cfg(feature = "offline-tools")]
        bake_buf: crate::bake::BakeBuf::new(),
        nav: crate::nav::NavWorld::new(),
        keep_limit: None,
        budget: None,
        rubble_heights: Vec::new(),
        rubble_cols: Vec::new(),
        solid_box: Vec::new(),
        columns: Vec::new(),
        out_pending: false,
        run_buf: Vec::new(),
        box_buf: Vec::new(),
        last_focus_xz: None,
        explicit_focus: false,
        last_pruned_edit_gen: 0,
        last_pruned_focus_xz: None,
        last_pruned_figure_xz: None,
        had_protected_walk_in: false,
        page_retires_edits: false,
        world_epoch: 1,
        rubble_stamp_epoch: 1,
        rubble_stamp_runs: Vec::new(),
        rubble_stamp_words: Vec::new(),
        rubble_stamp_batch_id: 0,
        rubble_stamp_batch_len: 0,
        rubble_stamp_next_batch: 1,
        sbv_rubble_batched: false,
        sbv_budget: None,
    });
}

/// Clears staged rubble batches and edit scratch and advances `world_epoch` whenever a world is
/// forgotten or switched (#1777).
pub(super) fn reset_world_rubble_stamp(i: &mut Instance) {
    i.rubble_stamp_runs.clear();
    i.rubble_stamp_words.clear();
    i.rubble_stamp_batch_id = 0;
    i.rubble_stamp_batch_len = 0;
    reclaim_edits_scratch(&mut i.edits);
    i.world_epoch = i.world_epoch.wrapping_add(1).max(1);
    i.rubble_stamp_epoch = i.world_epoch;
}

/// Phone-tier `Ground::edits` heap payload caps (#544): keeps `wasmPage` and `wasmMover` bounded during multi-km
/// downtown drives with rockets/crashes while preserving all `Edit::Ball` craters, `Edit::Boxes`, and nearby rubble.
pub(super) const PHONE_GROUND_EDITS_CAP: usize = 1 << 20;
pub(super) const PHONE_GROUND_EDITS_TARGET: usize = 512 << 10;
pub(super) const PHONE_GROUND_EDITS_HARD_CAP: usize = 1536 << 10;
/// Maximum payload bytes of occupied `WalkIn` shells exempt from phone hard-cap pruning so protected memory stays strictly bounded (#1705).
pub(super) const PHONE_PROTECTED_WALK_IN_BYTES_CAP: usize = 512 << 10;
pub(super) const PHONE_GROUND_PROTECT_RADIUS: i64 = 1600; // 160 m
pub(super) const PHONE_GROUND_MOVE_REPRUNE_SQ: i64 = 640 * 640; // 64 m
pub(super) const PHONE_GROUND_TRANSIENT_COUNT_CAP: usize = 512;
/// Phone-tier spatial edit index bounds (#541): prune distant `Runs`/`Rows` even when small payloads
/// stay under `PHONE_GROUND_EDITS_CAP` so `sector_edits`/`col_edits` cannot grow linearly over multi-km drives.
pub(super) const PHONE_GROUND_INDEX_KEYS_CAP: usize = 384;
pub(super) const PHONE_GROUND_INDEX_KEYS_TARGET: usize = 192;
/// Phone-tier cached nav tile bounds (#544): phone warms radius 2 (5×5 = 25 tiles), so capping `NavWorld::cache`
/// at 40 -> 28 tiles (protecting radius 2, dist² <= 5) bounds `wasmPage` nav memory under ~1.2 MB across multi-km drives.
pub(super) const PHONE_NAV_TILES_CAP: usize = 40;
pub(super) const PHONE_NAV_TILES_TARGET: usize = 28;

#[inline]
pub(super) fn reclaim_edits_scratch(edits: &mut Vec<i32>) {
    edits.clear();
    if edits.capacity() > 16_384 {
        edits.shrink_to(0);
    }
}

#[inline]
pub(super) fn edit_payload_bytes(e: &Edit) -> usize {
    match e {
        Edit::Runs(r) | Edit::Rows(r) | Edit::Fine(r, _) => r.capacity() * std::mem::size_of::<scratch::Run>(),
        Edit::Boxes(b) => b.capacity() * std::mem::size_of::<scratch::BoxRun>(),
        Edit::Ball { .. } => 0,
    }
}

pub(super) fn edit_far((lo, hi): ([i32; 3], [i32; 3]), [x, z]: [i32; 2]) -> bool {
    let dx = (lo[0] as i64 - x as i64).max(x as i64 - hi[0] as i64).max(0);
    let dz = (lo[2] as i64 - z as i64).max(z as i64 - hi[2] as i64).max(0);
    dx.saturating_mul(dx).saturating_add(dz.saturating_mul(dz)) > PHONE_GROUND_PROTECT_RADIUS.pow(2)
}

/// Evicts distant navmesh tiles on `Tier::Phone` past `PHONE_NAV_TILES_CAP` so `wasmPage` does not grow toward the
/// desktop 512-tile ceiling while driving across SF (#544). Preserves cardinal neighbor portal consistency.
pub(super) fn trim_phone_nav_tiles(i: &mut Instance, fx: f32, fz: f32) {
    if !i.budget.is_some_and(|(tier, ..)| tier == crate::bodies::Tier::Phone) {
        return;
    }
    let tx = crate::nav::heightfield::world_to_tile(fx.floor() as i32);
    let tz = crate::nav::heightfield::world_to_tile(fz.floor() as i32);
    i.nav.cache.trim_to(tx, tz, PHONE_NAV_TILES_CAP, PHONE_NAV_TILES_TARGET, 5);
}

/// Retires transient destruction beyond the active phone window and enforces the existing rubble byte budget.
pub(super) fn prune_phone_ground_edits(i: &mut Instance) {
    let Some(b) = i.bodies.as_mut() else { return };
    if b.tier != crate::bodies::Tier::Phone {
        return;
    }
    let len = b.ground.edits.len();
    let origin = b.origin;
    let first_figure_xz = b.list.iter().find_map(|body| {
        if body.live.as_ref().is_some_and(|l| l.figure && !l.ghost) {
            let c = origin.cell(body.pos);
            Some([c[0], c[2]])
        } else {
            None
        }
    });
    let moved_far = |cur: Option<[i32; 2]>, prev: Option<[i32; 2]>| match (cur, prev) {
        (Some(c), Some(p)) => {
            let dx = c[0] as i64 - p[0] as i64;
            let dz = c[1] as i64 - p[1] as i64;
            dx.saturating_mul(dx).saturating_add(dz.saturating_mul(dz)) >= PHONE_GROUND_MOVE_REPRUNE_SQ
        }
        (Some(_), None) | (None, Some(_)) => true,
        (None, None) => false,
    };
    let focus_moved = moved_far(i.last_focus_xz, i.last_pruned_focus_xz);
    let figure_moved = moved_far(first_figure_xz, i.last_pruned_figure_xz)
        || (i.had_protected_walk_in && first_figure_xz != i.last_pruned_figure_xz);
    if b.ground.edit_gen == i.last_pruned_edit_gen && !focus_moved && !figure_moved {
        return;
    }
    if focus_moved {
        i.last_pruned_focus_xz = i.last_focus_xz;
    }
    if figure_moved {
        i.last_pruned_figure_xz = first_figure_xz;
    }
    let managed = |ground: &crate::bodies::Ground, at| {
        ground.edit_group(at).is_some() || (i.page_retires_edits && ground.edit_is_transient(at))
    };
    let mut payload_bytes = 0;
    let mut transient = 0;
    for at in (0..len).filter(|&at| !managed(&b.ground, at)) {
        payload_bytes += edit_payload_bytes(&b.ground.edits[at]);
        transient += usize::from(b.ground.edit_is_transient(at));
    }
    let over_budget = payload_bytes > PHONE_GROUND_EDITS_CAP
        || b.ground.edit_index_keys() > PHONE_GROUND_INDEX_KEYS_CAP;
    if transient == 0 && !over_budget {
        i.last_pruned_edit_gen = b.ground.edit_gen;
        return;
    }
    // Narrow protection strictly to occupied `WalkIn` shells (never unbounded rubble/crater edits) and bound
    // total protected bytes, favoring the newest occupied shells first (#1705).
    let mut protected_walk_in = vec![false; len];
    let mut protected_bytes = 0usize;
    for at in (0..len).rev() {
        if managed(&b.ground, at) || !b.ground.edit_is_walk_in(at) {
            continue;
        }
        let (lo, hi) = b.ground.edit_box(at);
        let holds_figure = b.list.iter().any(|body| {
            if !body.live.as_ref().is_some_and(|l| l.figure && !l.ghost) {
                return false;
            }
            let c = origin.cell(body.pos);
            c[0] >= lo[0].saturating_sub(20) && c[0] <= hi[0].saturating_add(20)
                && c[1] >= lo[1].saturating_sub(20) && c[1] <= hi[1].saturating_add(20)
                && c[2] >= lo[2].saturating_sub(20) && c[2] <= hi[2].saturating_add(20)
        });
        let holds_focus = i.last_focus_xz.is_some_and(|[fx, fz]| {
            fx >= lo[0].saturating_sub(20) && fx <= hi[0].saturating_add(20)
                && fz >= lo[2].saturating_sub(20) && fz <= hi[2].saturating_add(20)
        });
        if !holds_figure && !holds_focus {
            continue;
        }
        let bytes = edit_payload_bytes(&b.ground.edits[at]);
        if protected_bytes.saturating_add(bytes) <= PHONE_PROTECTED_WALK_IN_BYTES_CAP {
            protected_walk_in[at] = true;
            protected_bytes = protected_bytes.saturating_add(bytes);
        }
    }
    i.had_protected_walk_in = protected_bytes > 0;
    let mut pruned = false;
    let mut back = Vec::new();
    for at in 0..len {
        if managed(&b.ground, at) || protected_walk_in[at] {
            continue;
        }
        let (lo, hi) = b.ground.edit_box(at);
        let far = i.last_focus_xz.is_some_and(|f| edit_far((lo, hi), f));
        let is_transient = b.ground.edit_is_transient(at);
        let can_trim_runs = over_budget && (payload_bytes > PHONE_GROUND_EDITS_TARGET
            || b.ground.edit_index_keys() > PHONE_GROUND_INDEX_KEYS_TARGET)
            && matches!(&b.ground.edits[at], Edit::Runs(r) | Edit::Rows(r) if !r.is_empty());
        let can_limit_transient = is_transient && transient > PHONE_GROUND_TRANSIENT_COUNT_CAP;
        let can_trim_bytes = payload_bytes > PHONE_GROUND_EDITS_HARD_CAP
            && matches!(&b.ground.edits[at], Edit::Runs(r) | Edit::Rows(r) if !r.is_empty());
        if !(far && (is_transient && i.explicit_focus || can_trim_runs)
            || at < len.saturating_sub(16) && (can_limit_transient || can_trim_bytes))
        {
            continue;
        }
        if !pruned {
            i.nav.sync_edits(&b.ground);
            pruned = true;
        }
        payload_bytes = payload_bytes.saturating_sub(edit_payload_bytes(&b.ground.edits[at]));
        transient -= usize::from(is_transient);
        if let Some((lo, hi)) = b.ground.clear_edit(at) {
            b.wake_in_cells(lo, hi, 2);
            i.nav.mark_dirty_box(lo, hi);
            back.push((lo, hi));
        }
    }
    if pruned {
        b.ground.compact_edits();
        i.nav.seen_edits = b.ground.edits.len();
        b.invalidate_joint_world_anchors();
        b.gave_back(back);
    }
    i.last_pruned_edit_gen = b.ground.edit_gen;
}


#[derive(Clone, Copy)]
pub(super) struct BodiesConfig {
    pub(super) finer: bool,
    pub(super) keep_limit: Option<usize>,
    pub(super) budget: Option<(crate::bodies::Tier, usize, usize, usize)>,
    pub(super) sbv_rubble_batched: bool,
    pub(super) sbv_budget: Option<usize>,
}

impl Instance {
    #[inline]
    pub(super) fn bodies_config(&self) -> BodiesConfig {
        BodiesConfig {
            finer: self.scratch.finer,
            keep_limit: self.keep_limit,
            budget: self.budget,
            sbv_rubble_batched: self.sbv_rubble_batched,
            sbv_budget: self.sbv_budget,
        }
    }
}

pub(super) fn make_bodies(cfg: BodiesConfig) -> Box<crate::bodies::Bodies> {
    let mut b = Box::new(crate::bodies::Bodies::new());
    b.ground.scratch.finer = cfg.finer;
    if let Some((tier, keeps, max_bodies, max_fires)) = cfg.budget {
        b.set_budget(tier, keeps, max_bodies, max_fires);
    } else if let Some(limit) = cfg.keep_limit {
        b.ground.set_keep_limit(limit);
    }
    b.sbv_rubble_batched = cfg.sbv_rubble_batched;
    if let Some(cap) = cfg.sbv_budget {
        b.set_sbv_budget(cap);
    }
    b
}

/// The shared instance, or `fallback` while another call has it: a second borrow would trap.
pub(crate) fn instance<T>(fallback: T, f: impl FnOnce(&mut Instance) -> T) -> T {
    INSTANCE.with(|i| match i.try_borrow_mut() {
        Ok(mut i) => f(&mut i),
        Err(_) => fallback,
    })
}

pub(super) fn moving(i: &mut Instance) -> &mut crate::bodies::Bodies {
    // A solver made anew (after `world_forget` / `world_podium`) inherits finer mode, device tier /
    // sector cache / play cap, and paged SBV rubble batching + budget settings (#1778).
    let cfg = i.bodies_config();
    i.bodies.get_or_insert_with(|| make_bodies(cfg))
}

/// Runs a call that answers with something else than its records (`EDIT`, `BORN`), and keeps those it writes for the next
/// delivery. Where it writes none, what was there is left for whoever has yet to read it: a thing just made is given its
/// motor before its `BORN` is read.
pub(super) fn keeping<T>(i: &mut Instance, f: impl FnOnce(&mut crate::bodies::Bodies) -> T) -> T {
    let pending = i.out_pending;
    let b = moving(i);
    let before = b.out.len();
    let answer = f(b);
    if b.out.len() > before {
        if !pending {
            b.out.drain(..before);
        }
        i.out_pending = true;
    }
    answer
}

/// Returns the solver for a call whose return value is `b.out.len()`, clearing `b.out` unless a preceding
/// `bodies_hang_tick` left `EDIT`/`BORN`/`DUST` records waiting to ride out with this response (#334).
pub(super) fn begin_out(i: &mut Instance) -> &mut crate::bodies::Bodies {
    let pending = std::mem::take(&mut i.out_pending);
    let b = moving(i);
    if !pending {
        b.out.clear();
        if b.out.capacity() > 65_536 {
            b.out.shrink_to(16_384);
        }
    }
    b
}

