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
    /// Bay columns worked out whole in the call (`bay::column_for_min_y`, for whatever asked): mostly single cells
    /// that neither column cache could answer, as a body's points pressed into an unedited building ask (#1924).
    pub bay_columns: u32,
    /// `sector_builds` by what asked for them (`Asker`), the innermost asking: the step itself (motors, contacts, solver), the support
    /// jobs and boxes judged at once, the wide boxes, the tall towers, breaking things up and making bodies of the
    /// pieces, and putting bodies to rest and laying rubble. What is left of `sector_builds` was asked by none of them
    /// (an edit, or what `advance` does outside its steps). The core has no clock: these say which stage a slow step's builds were for.
    pub contact_builds: u32,
    pub support_builds: u32,
    pub far_builds: u32,
    pub tall_builds: u32,
    pub break_builds: u32,
    pub rest_builds: u32,
    /// The coarse cells of the tall towers' solves, summed (`tall_solves` counts them).
    pub tall_cells: u32,
}

/// Who a sector is being built for (`StepStats::contact_builds` and the rest), set round the stages that build them.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Asker {
    None,
    Contacts,
    Support,
    Far,
    Tall,
    Break,
    Rest,
}

/// The stage asking until it is dropped, then the one before it again: a stage inside another asks for itself.
pub(crate) struct Asking(Asker);

pub(crate) fn asking(asker: Asker) -> Asking {
    Asking(ASKER.replace(asker))
}

impl Drop for Asking {
    fn drop(&mut self) {
        ASKER.set(self.0);
    }
}

thread_local! {
    /// What the call in hand is counting, and what the last `advance` published: whatever is counted between two of
    /// them is dropped, never added to the last one's.
    static TALLY: RefCell<StepStats> = RefCell::default();
    static TOLD: RefCell<StepStats> = RefCell::default();
    static BUILDS: Cell<u32> = const { Cell::new(0) };
    static COLUMNS: Cell<u32> = const { Cell::new(0) };
    static ASKER: Cell<Asker> = const { Cell::new(Asker::None) };
}

/// Counts a Bay column worked out whole (`bay::column_for_min_y`), for whatever asked.
pub(crate) fn built_a_column() {
    COLUMNS.set(COLUMNS.get().wrapping_add(1));
}

/// Bay columns counted in this instance since it opened, wrapping.
pub(crate) fn column_builds() -> u32 {
    COLUMNS.get()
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
#[cfg(any(test, feature = "offline-tools"))]
pub(crate) fn told() -> StepStats {
    TOLD.with_borrow(|t| *t)
}

/// Takes and zeroes the current un-published tally (e.g. counters accumulated during `Bodies::blast`
/// before the next `advance()` clears `TALLY`).
#[cfg(any(test, feature = "offline-tools"))]
pub(crate) fn take_tally() -> StepStats {
    TALLY.take()
}

/// Where what was published lies, for the page to read.
pub(crate) fn told_ptr() -> *const u32 {
    TOLD.with(|t| t.as_ptr().cast_const().cast::<u32>())
}

/// Counts a sector built by `fill_of` or the clipped Bay build, which is how the solver builds them. A renderer's
/// sectors, filled straight from encoded edits, are not counted.
pub(crate) fn built_a_sector() {
    BUILDS.set(BUILDS.get().wrapping_add(1));
    let asker = ASKER.get();
    if asker == Asker::None {
        return;
    }
    // A build never happens inside a count, but if one did it is not counted rather than a panic.
    TALLY.with(|t| {
        let Ok(mut t) = t.try_borrow_mut() else { return };
        let n = match asker {
            Asker::Contacts => &mut t.contact_builds,
            Asker::Support => &mut t.support_builds,
            Asker::Far => &mut t.far_builds,
            Asker::Tall => &mut t.tall_builds,
            Asker::Break => &mut t.break_builds,
            Asker::Rest => &mut t.rest_builds,
            Asker::None => return,
        };
        *n = n.saturating_add(1);
    });
}

/// Sectors counted in this instance since it opened, wrapping.
pub(crate) fn sector_builds() -> u32 {
    BUILDS.get()
}

/// A count as the wire holds it.
pub(crate) fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// A clock for the native checks: how long each stage of the solver's work took, each stage without the stages inside it
/// (a sector built for a support box is the sector's time, not the box's). Wasm has no clock, so it is not in the build.
#[cfg(test)]
pub(crate) mod stages {
    use std::cell::RefCell;
    use std::time::Instant;

    /// A stage, the one it was inside, and milliseconds.
    pub(crate) type Spent = (&'static str, &'static str, f64);

    #[derive(Default)]
    struct Clock {
        open: Vec<(&'static str, Instant)>,
        spent: Vec<Spent>,
    }

    impl Clock {
        fn charge(&mut self, now: Instant) {
            let outer = self.open.iter().rev().nth(1).map_or("", |o| o.0);
            if let Some((name, from)) = self.open.last_mut() {
                let ms = now.duration_since(*from).as_secs_f64() * 1e3;
                *from = now;
                match self.spent.iter_mut().find(|s| s.0 == *name && s.1 == outer) {
                    Some(s) => s.2 += ms,
                    None => self.spent.push((name, outer, ms)),
                }
            }
        }
    }

    thread_local! { static CLOCK: RefCell<Clock> = RefCell::default(); }

    /// Open until it is dropped.
    pub(crate) struct Stage;

    pub(crate) fn stage(name: &'static str) -> Stage {
        CLOCK.with_borrow_mut(|c| {
            let now = Instant::now();
            c.charge(now);
            c.open.push((name, now));
        });
        Stage
    }

    impl Drop for Stage {
        fn drop(&mut self) {
            CLOCK.with_borrow_mut(|c| {
                let now = Instant::now();
                c.charge(now);
                c.open.pop();
                if let Some(outer) = c.open.last_mut() {
                    outer.1 = now;
                }
            });
        }
    }

    /// What each stage has taken (ms) since this was last asked, the longest first.
    pub(crate) fn take() -> Vec<Spent> {
        let mut spent = CLOCK.with_borrow_mut(|c| std::mem::take(&mut c.spent));
        spent.sort_by(|a, b| b.2.total_cmp(&a.2));
        spent
    }
}
