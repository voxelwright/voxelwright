//! How much work the last `advance` did, stage by stage (#1924), so that a slow step can say what it was slow at.
//! The core has no clock (it imports nothing), so these are counts of work, not times: the page times the calls round
//! them (`page/step-stats.ts`). Counting is all they are for: nothing that decides the world reads them.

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

/// A count as the wire holds it.
pub(crate) fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}
