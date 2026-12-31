//! Why the queues that a hit has to wait for opened again (#2883): an opt-in ring that names the cause of each support
//! box, wide box, forced finish and unsupported sleeper, where `StepStats` only counts them.
//!
//! Off unless `set_enabled(true)`, and nothing that decides the world reads it: off, each place that would tell looks
//! at one `Cell<bool>`, and nothing is allocated. Like the counts (`stats.rs`), it is kept beside the heap, in statics
//! of the instance: a field in `Bodies` moved its allocations about enough to fail `test/mover-memory-soak.mjs`.
//!
//! The numbers are the wire's: `page/anomalies.ts` holds the same ones, and `test/ffi-abi.mjs` holds the two together.

use std::cell::{Cell, RefCell};

/// The queue of support jobs was empty and is not now.
pub const EVENT_SUPPORT_REOPENED: u32 = 1;
/// A support box of more than `LARGE_SOLVE_CELLS` was queued, widened in the queue, or judged at once.
pub const EVENT_SOLVE_CELLS_LARGE: u32 = 2;
/// The front support job was finished in one go because the queue was full.
pub const EVENT_FORCED_FLUSH: u32 = 3;
/// A look under the sleepers found one with nothing under it. Every look that finds it tells it again.
pub const EVENT_ASLEEP_UNSUPPORTED: u32 = 4;
/// A wide box (`far`) or a tower's (`tall_far`) was queued, or one that waited was started over.
pub const EVENT_FAR_ENQUEUED: u32 = 5;

/// Nothing in scope said why: a queued job's own follow-up, or a check replayed for a replaced worker.
pub const CAUSE_UNKNOWN: u32 = 0;
/// A charge, a rocket, or a fuse that ran out.
pub const CAUSE_BLAST: u32 = 1;
/// A small intact piece that landed hard (`crush`, radius 3 or less).
pub const CAUSE_BLAST_CHIP: u32 = 2;
/// A body that broke what it struck: `crush`, or a car through something thin (`open_breaches`).
pub const CAUSE_POST_SOLVE_CRUSH: u32 = 3;
/// Fuel that burnt out from under something.
pub const CAUSE_FIRE_BURN: u32 = 4;
/// A tree whose stem was cut.
pub const CAUSE_RELEASE_TREE: u32 = 5;
/// What a wide box let go, or handed on to a tower's.
pub const CAUSE_FAR_RELEASE: u32 = 6;
/// A tower's collapse, going on up.
pub const CAUSE_TALL_FAR: u32 = 7;
/// The look for what sleeps unsupported.
pub const CAUSE_SLEEP_CHECK: u32 = 8;
/// Asked for from outside by name (`enqueue_support_job`, `release`), with no cause in scope.
pub const CAUSE_EXPLICIT_ENQUEUE: u32 = 9;

/// The name of an `EVENT_*`, as `page/anomalies.ts` has it, for the offline reports (`perf/sim-lab.test.ts` holds the two together).
#[cfg(any(test, feature = "offline-tools"))]
pub const fn event_name(event_kind: u32) -> &'static str {
    match event_kind {
        EVENT_SUPPORT_REOPENED => "SUPPORT_REOPENED",
        EVENT_SOLVE_CELLS_LARGE => "SOLVE_CELLS_LARGE",
        EVENT_FORCED_FLUSH => "FORCED_FLUSH",
        EVENT_ASLEEP_UNSUPPORTED => "ASLEEP_UNSUPPORTED",
        EVENT_FAR_ENQUEUED => "FAR_ENQUEUED",
        _ => "UNNAMED_EVENT",
    }
}

/// The name of a `CAUSE_*`, likewise.
#[cfg(any(test, feature = "offline-tools"))]
pub const fn cause_name(cause_tag: u32) -> &'static str {
    match cause_tag {
        CAUSE_UNKNOWN => "UNKNOWN",
        CAUSE_BLAST => "BLAST",
        CAUSE_BLAST_CHIP => "BLAST_CHIP",
        CAUSE_POST_SOLVE_CRUSH => "POST_SOLVE_CRUSH",
        CAUSE_FIRE_BURN => "FIRE_BURN",
        CAUSE_RELEASE_TREE => "RELEASE_TREE",
        CAUSE_FAR_RELEASE => "FAR_RELEASE",
        CAUSE_TALL_FAR => "TALL_FAR",
        CAUSE_SLEEP_CHECK => "SLEEP_CHECK",
        CAUSE_EXPLICIT_ENQUEUE => "EXPLICIT_ENQUEUE",
        _ => "UNNAMED_CAUSE",
    }
}

/// A support box of more cells than this is told as `EVENT_SOLVE_CELLS_LARGE`.
pub const LARGE_SOLVE_CELLS: u32 = 50_000;
/// Records kept until `clear`. The first are kept and the later ones counted (`dropped`), since what opened a queue
/// first is what is looked for.
pub const MAX_ANOMALIES: usize = 256;

/// One thing told: six `u32`s at `bodies_anomalies_ptr`, in this order (`ANOMALY_RECORD_FIELDS`).
#[repr(C)]
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct AnomalyRecord {
    /// `EVENT_*`.
    pub event_kind: u32,
    /// `CAUSE_*`, the innermost in scope.
    pub cause_tag: u32,
    /// The body behind it, 0 for none.
    pub body_id: u32,
    /// The material (`kinds::material`) behind it, 0 for none.
    pub material_kind: u32,
    /// Cells of the box, or of the body for `EVENT_ASLEEP_UNSUPPORTED`.
    pub box_cells: u32,
    /// `advance` calls begun since the ring was switched on.
    pub tick: u32,
}

#[derive(Clone, Copy)]
struct Cause {
    tag: u32,
    body_id: u32,
    material_kind: u32,
}

#[derive(Default)]
struct AnomalyRing {
    records: Vec<AnomalyRecord>,
    dropped: u32,
    /// The last fuel burnt out under a load in each 64³ of the fire's buckets, which do not hold it themselves.
    burnt: Vec<([i32; 3], u32)>,
}

thread_local! {
    static ENABLED: Cell<bool> = const { Cell::new(false) };
    static TICK: Cell<u32> = const { Cell::new(0) };
    static CAUSE: Cell<Cause> = const { Cell::new(Cause { tag: CAUSE_UNKNOWN, body_id: 0, material_kind: 0 }) };
    static RING: RefCell<AnomalyRing> = RefCell::default();
}

/// The cause in scope until it is dropped, then the one before it again. Does nothing if the ring was off when made.
#[must_use = "the cause is in scope only while the guard lives"]
pub struct CauseGuard(Option<Cause>);

impl Drop for CauseGuard {
    fn drop(&mut self) {
        if let Some(before) = self.0 {
            CAUSE.set(before);
        }
    }
}

/// Switches the ring on or off. Either way it is emptied, its memory given back and the ticks counted from zero.
pub fn set_enabled(on: bool) {
    ENABLED.set(on);
    TICK.set(0);
    RING.take();
}

#[inline]
pub fn enabled() -> bool {
    ENABLED.get()
}

/// `advance` begins.
pub fn bump_tick() {
    TICK.set(TICK.get().wrapping_add(1));
}

pub fn current_tick() -> u32 {
    TICK.get()
}

/// Puts a cause in scope, in place of the one round it.
#[inline]
pub fn scope_cause(cause_tag: u32, body_id: u32, material_kind: u32) -> CauseGuard {
    if !enabled() {
        return CauseGuard(None);
    }
    CauseGuard(Some(CAUSE.replace(Cause { tag: cause_tag, body_id, material_kind })))
}

/// The same, for the body of the cause round it.
#[inline]
pub(crate) fn scope_cause_within(cause_tag: u32, material_kind: u32) -> CauseGuard {
    if !enabled() {
        return CauseGuard(None);
    }
    scope_cause(cause_tag, CAUSE.get().body_id, material_kind)
}

/// `CAUSE_EXPLICIT_ENQUEUE`, unless a cause is in scope already.
#[inline]
pub(crate) fn scope_explicit() -> CauseGuard {
    if !enabled() || CAUSE.get().tag != CAUSE_UNKNOWN {
        return CauseGuard(None);
    }
    scope_cause(CAUSE_EXPLICIT_ENQUEUE, 0, 0)
}

/// Tells of something, by the cause in scope. A body or a material that is not 0 stands in for the cause's own.
pub fn record(event_kind: u32, body_id_override: u32, material_override: u32, box_cells: u32) {
    if !enabled() {
        return;
    }
    let cause = CAUSE.get();
    let or = |own: u32, inherited: u32| if own != 0 { own } else { inherited };
    let told = AnomalyRecord {
        event_kind,
        cause_tag: cause.tag,
        body_id: or(body_id_override, cause.body_id),
        material_kind: or(material_override, cause.material_kind),
        box_cells,
        tick: TICK.get(),
    };
    RING.with_borrow_mut(|ring| {
        if ring.records.len() >= MAX_ANOMALIES {
            ring.dropped = ring.dropped.saturating_add(1);
            return;
        }
        if ring.records.capacity() == 0 {
            // All at once, so that where they lie does not move while they are read.
            ring.records.reserve_exact(MAX_ANOMALIES);
        }
        ring.records.push(told);
    });
}

/// Fuel burnt out under a load in this one of the fire's buckets.
pub(crate) fn burnt_out(bucket: [i32; 3], material_kind: u32) {
    RING.with_borrow_mut(|ring| match ring.burnt.iter_mut().find(|b| b.0 == bucket) {
        Some(b) => b.1 = material_kind,
        None => ring.burnt.push((bucket, material_kind)),
    });
}

/// What `burnt_out` last heard for a bucket the fire lets go, 0 for nothing (it burnt before the ring was on).
pub(crate) fn take_burnt(bucket: [i32; 3]) -> u32 {
    RING.with_borrow_mut(|ring| ring.burnt.iter().position(|b| b.0 == bucket).map_or(0, |i| ring.burnt.swap_remove(i).1))
}

/// The fire has let go of all its buckets, or the world is forgotten.
pub(crate) fn forget_burnt() {
    RING.with_borrow_mut(|ring| ring.burnt.clear());
}

/// What is kept, the oldest first, and how many came after it was full.
pub fn snapshot() -> (Vec<AnomalyRecord>, u32) {
    RING.with_borrow(|ring| (ring.records.clone(), ring.dropped))
}

/// Empties the ring, on or off as it was. The ticks go on.
pub fn clear() {
    RING.with_borrow_mut(|ring| {
        ring.records.clear();
        ring.dropped = 0;
    });
}

/// Where the records lie, null while none has been told. Good until the ring is switched on or off.
pub fn ptr() -> *const u32 {
    RING.with_borrow(|ring| if ring.records.is_empty() { std::ptr::null() } else { ring.records.as_ptr().cast::<u32>() })
}

pub fn len() -> u32 {
    RING.with_borrow(|ring| super::stats::count(ring.records.len()))
}

pub fn dropped() -> u32 {
    RING.with_borrow(|ring| ring.dropped)
}
