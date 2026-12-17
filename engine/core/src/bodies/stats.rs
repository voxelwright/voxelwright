//! How much work the last `advance` did, stage by stage (#1924), so that a slow step can say what it was slow at.
//! The core has no clock (it imports nothing), so these are counts of work, not times: the page times the calls round
//! them (`page/step-stats.ts`). Counting is all they are for: nothing that decides the world reads them.
//!
//! The counts are kept beside the heap, in statics of the instance, which holds one solver: a field in `Bodies` moved
//! its allocations about enough to fail `test/mover-memory-soak.mjs`.

use std::cell::{Cell, RefCell};

/// One `u32` a field, in this order, at `bodies_step_stats` (`STEP_STATS_FIELDS` in `page/step-stats.ts`, held to it
/// by `test/ffi-abi.mjs`). Each `advance` counts from zero and publishes as it ends.
#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct StepStats {
    /// Rigid-body substeps taken, and 60 Hz queue slices run.
    pub substeps: u32,
    pub slices: u32,
    /// At the end of the call: bodies kept, how many of them awake, ragdolls.
    pub bodies: u32,
    pub awake: u32,
    pub ragdolls: u32,
    /// Shots, shock waves and shrapnel in flight as the ballistics were stepped, the charges the shots set off, and
    /// the hits of all of them that were answered.
    pub projectiles: u32,
    pub shock_waves: u32,
    pub shrapnel: u32,
    pub detonations: u32,
    pub ballistic_events: u32,
    /// Bodies made (broken off, shattered or born of a collapse) and put to rest.
    pub born: u32,
    pub rested: u32,
    /// Bodies told broken apart, or gone (`BROKE`). The pieces are in `born`.
    pub fractures: u32,
    /// Touches solved, summed over the substeps.
    pub contacts: u32,
    /// Body points asked of the world, and body-against-body points tried.
    pub voxel_queries: u32,
    pub pair_points: u32,
    /// Sectors built in this call, kept or not, for whatever asked (contacts, support, the wide queues, a rest).
    pub sector_builds: u32,
    /// Edits the solver made to the world.
    pub edits: u32,
    /// The time-sliced support jobs: waiting as the call began and ended, finished, slices of gathering and of
    /// solving, sectors the gathering had to build, and the cells of the largest job solved.
    pub support_jobs: u32,
    pub support_left: u32,
    pub support_done: u32,
    pub gather_slices: u32,
    pub solve_slices: u32,
    pub cold_sectors: u32,
    pub solve_cells: u32,
    /// Support judged all at once rather than in slices: boxes, and their cells. And queued jobs finished at once
    /// because the queue was full (their gathering is in `cold_sectors`), and their cells.
    pub sync_releases: u32,
    pub sync_cells: u32,
    pub forced_jobs: u32,
    pub forced_cells: u32,
    /// The wide boxes. `far`: sectors sampled, coarse solves, sectors gathered at fine grain, releases, and the cells
    /// of the largest released. `tall_far_step`: columns sampled and solves. Then the charges set off by their fuses,
    /// and what waits in both queues.
    pub far_sectors: u32,
    pub far_solves: u32,
    pub far_gathered: u32,
    pub far_releases: u32,
    pub far_cells: u32,
    pub tall_columns: u32,
    pub tall_solves: u32,
    pub fuses_fired: u32,
    pub far_left: u32,
    /// Rubble: cells heaped, and cells and pours still waiting.
    pub rubble_cells: u32,
    pub rubble_left: u32,
    /// At the end of the call: cells alight, flames on bodies, and columns of the water that are wet.
    pub fire_cells: u32,
    pub body_flames: u32,
    pub water_cells: u32,
}

thread_local! {
    /// What the call in hand is counting, and what the last `advance` published: whatever is counted between two of
    /// them is dropped, never added to the last one's.
    static TALLY: RefCell<StepStats> = RefCell::default();
    static TOLD: RefCell<StepStats> = RefCell::default();
    static BUILDS: Cell<u32> = const { Cell::new(0) };
}

/// Counts in the tally. `count` must not count again from inside itself.
pub(crate) fn tally(count: impl FnOnce(&mut StepStats)) {
    TALLY.with_borrow_mut(count);
}

/// Zeroes the tally and what was published: `advance` begins, or the world is forgotten.
pub(crate) fn begin() {
    TALLY.take();
    TOLD.take();
}

/// Publishes the tally: `advance` ends.
pub(crate) fn publish() {
    TOLD.set(TALLY.with_borrow(|t| *t));
}

/// What the last `advance` published.
#[cfg(test)]
pub(crate) fn told() -> StepStats {
    TOLD.with_borrow(|t| *t)
}

/// Where what was published lies, for the page to read.
pub(crate) fn told_ptr() -> *const u32 {
    TOLD.with(|t| t.as_ptr().cast_const().cast::<u32>())
}

/// Counts a sector built by `fill_of` or the clipped Bay build, which is how the solver builds them. A renderer's
/// sectors, filled straight from encoded edits, are not counted.
pub(crate) fn built_a_sector() {
    BUILDS.set(BUILDS.get().wrapping_add(1));
}

/// Sectors counted in this instance since it opened, wrapping.
pub(crate) fn sector_builds() -> u32 {
    BUILDS.get()
}

/// A count as the wire holds it.
pub(crate) fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}
