//! The ring of causes (`anomalies.rs`, #2883): silent until it is switched on, and then each thing told with what
//! really brought it about, through the same calls the game makes.
use super::*;
use crate::bodies::anomalies::*;
use crate::kinds::{LEAVES, STEEL, WOOD};

/// The ring on while it lives: tests may share a thread, and the next begins with it off.
pub(crate) struct On;

impl On {
    pub(crate) fn new() -> On {
        set_enabled(true);
        On
    }
}

impl Drop for On {
    fn drop(&mut self) {
        set_enabled(false);
    }
}

fn told(event: u32) -> Vec<AnomalyRecord> {
    snapshot().0.into_iter().filter(|r| r.event_kind == event).collect()
}

const HIGH: i32 = 2400;

/// A brick block 6 m square and 4 m high, its foot at `HIGH` on a slab that reaches past it.
fn blockhouse(b: &mut Bodies) {
    b.ground.push(Edit::Boxes(vec![
        BoxRun { x0: X - 60, x1: X + 60, y0: HIGH - 4, y1: HIGH, z0: Z - 60, z1: Z + 60, kind: kind(CONCRETE, OWN) },
        BoxRun { x0: X - 30, x1: X + 30, y0: HIGH, y1: HIGH + 40, z0: Z - 30, z1: Z + 30, kind: kind(BRICK, OWN) },
    ]), false, None);
}

/// A tree 13 m high with a stem of three cells.
fn street_tree(b: &mut Bodies) {
    let mut rows: Vec<Run> = (Z - 24..=Z + 24).map(|z| Run { x0: X - 24, x1: X + 25, y: HIGH, z, kind: kind(CONCRETE, OWN) }).collect();
    for y in HIGH + 1..=HIGH + 100 {
        rows.extend((Z - 1..=Z + 1).map(|z| Run { x0: X - 1, x1: X + 2, y, z, kind: kind(WOOD, OWN) }));
    }
    for y in HIGH + 101..=HIGH + 130 {
        rows.extend((Z - 12..=Z + 12).map(|z| Run { x0: X - 12, x1: X + 13, y, z, kind: kind(LEAVES, OWN) }));
    }
    b.ground.push(Edit::Runs(rows), false, None);
}

/// A steel slab `wide` cells square falls on the blockhouse at `speed` (cells a second) for a second. Its id.
fn drop_slab(b: &mut Bodies, wide: usize, speed: f32) -> u32 {
    let size = [wide, 8, wide];
    let id = b.spawn(vec![kind(STEEL, OWN); size.iter().product()], size, [X - wide as i32 / 2, HIGH + 44, Z - wide as i32 / 2], false);
    b.kick(id, [0.0, -speed, 0.0]);
    for _ in 0..60 {
        b.advance(1.0 / 60.0);
    }
    id
}

/// Everything the solver told of a blast, a fallen slab and the collapse after it.
fn havoc() -> Vec<u32> {
    let mut b = Bodies::new();
    blockhouse(&mut b);
    b.blast([X, HIGH + 6, Z - 28], 16, None, true);
    drop_slab(&mut b, 24, 300.0);
    b.asleep_unsupported();
    b.out
}

#[test]
fn off_it_tells_nothing_and_on_it_changes_nothing() {
    assert!(!enabled());
    let off = havoc();
    assert_eq!((len(), dropped(), current_tick()), (0, 0, 0));
    assert!(ptr().is_null());
    let _on = On::new();
    let on = havoc();
    assert!(len() > 0);
    assert_eq!(off.len(), on.len());
    assert!(off == on, "the world went otherwise with the ring on");
}

#[test]
fn a_blast_reopens_an_idle_queue() {
    let mut b = Bodies::new();
    blockhouse(&mut b);
    let _on = On::new();
    b.advance(1.0 / 60.0);
    b.blast([X, HIGH + 10, Z], 12, None, false);
    let cells = count_of(b.support_jobs[0].size());
    let reopened = AnomalyRecord { event_kind: EVENT_SUPPORT_REOPENED, cause_tag: CAUSE_BLAST, body_id: 0, material_kind: 0, box_cells: cells, tick: 1 };
    assert_eq!(told(EVENT_SUPPORT_REOPENED), [reopened]);
    assert!(cells > LARGE_SOLVE_CELLS);
    assert_eq!(told(EVENT_SOLVE_CELLS_LARGE), [AnomalyRecord { event_kind: EVENT_SOLVE_CELLS_LARGE, ..reopened }]);
    // Big enough to be asked about in a wide box or a tower's as well.
    b.blast([X, HIGH + 10, Z], FAR_FROM.max(16), None, false);
    let far = told(EVENT_FAR_ENQUEUED);
    assert!(!far.is_empty() && far.iter().all(|r| r.cause_tag == CAUSE_BLAST), "{far:?}");
    // The queue was not empty this time.
    assert_eq!(told(EVENT_SUPPORT_REOPENED).len(), 1);
}

fn count_of(size: [usize; 3]) -> u32 {
    stats::count(size.iter().product())
}

#[test]
fn a_fuse_that_runs_out_is_a_blast() {
    let mut b = Bodies::new();
    blockhouse(&mut b);
    let _on = On::new();
    b.fuses.push(([X, HIGH + 10, Z], 6, 0.0));
    b.advance(1.0 / 60.0);
    assert_eq!(told(EVENT_SUPPORT_REOPENED).iter().map(|r| (r.cause_tag, r.tick)).collect::<Vec<_>>(), [(CAUSE_BLAST, 1)]);
}

#[test]
fn a_heavy_landing_names_the_body_that_fell() {
    let mut b = Bodies::new();
    blockhouse(&mut b);
    let _on = On::new();
    let id = drop_slab(&mut b, 24, 300.0);
    let reopened = told(EVENT_SUPPORT_REOPENED);
    assert!(reopened.iter().any(|r| r.cause_tag == CAUSE_POST_SOLVE_CRUSH && r.body_id == id && r.material_kind == u32::from(BRICK)), "body {id}: {:?}", snapshot());
}

#[test]
fn a_small_dent_is_a_chip_of_the_body_round_it() {
    let mut b = Bodies::new();
    blockhouse(&mut b);
    let _on = On::new();
    {
        let _cause = scope_cause(CAUSE_POST_SOLVE_CRUSH, 77, 0);
        b.crush([X, HIGH + 39, Z], 9_000.0, false);
    }
    let first = told(EVENT_SUPPORT_REOPENED)[0];
    assert_eq!((first.cause_tag, first.body_id, first.material_kind), (CAUSE_BLAST_CHIP, 77, u32::from(BRICK)));
}

#[test]
fn a_cut_tree_names_its_wood_and_what_cut_it() {
    let mut b = Bodies::new();
    street_tree(&mut b);
    let _on = On::new();
    {
        let _cause = scope_cause(CAUSE_POST_SOLVE_CRUSH, 42, 0);
        b.crush([X, HIGH + 10, Z], 120_000.0, true);
    }
    for event in [EVENT_SUPPORT_REOPENED, EVENT_FAR_ENQUEUED] {
        let of = told(event);
        assert_eq!(of.iter().map(|r| (r.cause_tag, r.body_id, r.material_kind)).collect::<Vec<_>>(), [(CAUSE_RELEASE_TREE, 42, u32::from(WOOD))], "event {event}");
    }
}

#[test]
fn a_queue_forced_through_names_the_blast_that_filled_it() {
    let mut b = Bodies::new();
    blockhouse(&mut b);
    let _on = On::new();
    for i in 0..b.support_job_limit() {
        b.enqueue_support_job([X + 500 + 200 * i as i32, HIGH, Z], SETTLE, None);
    }
    assert_eq!(told(EVENT_SUPPORT_REOPENED).iter().map(|r| r.cause_tag).collect::<Vec<_>>(), [CAUSE_EXPLICIT_ENQUEUE]);
    assert!(told(EVENT_FORCED_FLUSH).is_empty());
    b.blast([X, HIGH + 10, Z], 12, None, false);
    assert_eq!(told(EVENT_FORCED_FLUSH).iter().map(|r| (r.cause_tag, r.box_cells)).collect::<Vec<_>>(), [(CAUSE_BLAST, count_of(SETTLE))]);
}

#[test]
fn only_a_box_over_the_line_is_large_queued_widened_or_at_once() {
    let mut b = Bodies::new();
    let _on = On::new();
    b.enqueue_support_job([X, HIGH, Z], [50, 20, 50], None);
    assert_eq!(told(EVENT_SOLVE_CELLS_LARGE), [], "50 000 cells are not over 50 000");
    b.enqueue_support_job([X + 400, HIGH, Z], [50, 21, 50], None);
    assert_eq!(told(EVENT_SOLVE_CELLS_LARGE).iter().map(|r| r.box_cells).collect::<Vec<_>>(), [52_500]);
    clear();
    b.release([X, HIGH, Z], 4);
    let at_once = told(EVENT_SOLVE_CELLS_LARGE);
    assert_eq!(at_once.iter().map(|r| r.cause_tag).collect::<Vec<_>>(), [CAUSE_EXPLICIT_ENQUEUE]);
    // One that waits takes in another that overlaps it, and is told as wide as it has become.
    let mut b = Bodies::new();
    let at = [X, HIGH, Z];
    b.release_box_below(at, 4, [48, 96, 48], 48, 4);
    clear();
    b.release_box_below([at[0] + 8, at[1], at[2]], 4, [48, 96, 48], 48, 4);
    assert_eq!(b.support_jobs.len(), 1);
    assert_eq!(told(EVENT_SOLVE_CELLS_LARGE).iter().map(|r| r.box_cells).collect::<Vec<_>>(), [56 * 96 * 48]);
    assert_eq!(told(EVENT_SUPPORT_REOPENED), []);
}

#[test]
fn a_collapse_that_goes_on_is_told_as_the_box_that_let_go() {
    let _on = On::new();
    let queued = || told(EVENT_FAR_ENQUEUED).iter().map(|r| (r.cause_tag, r.box_cells)).collect::<Vec<_>>();
    // A wide box, decided, whose collapse goes on over it.
    let mut b = Bodies::new();
    let low = [X.div_euclid(64) * 64, HIGH, Z.div_euclid(64) * 64];
    let mut far = Far::new(low, 0.0, false);
    far.solved = Some(Solved { pieces: Vec::new(), dust: Vec::new(), waves: vec![[X, HIGH + 200, Z]], over: i32::MIN, hung: Vec::new(), edge: Vec::new(), low, size: [8; 3], reach: (low, low), edits_gen_at: b.ground.edit_gen });
    b.far.push(far);
    b.far(1);
    assert_eq!(queued(), [(CAUSE_FAR_RELEASE, count_of(WIDE))]);
    // A tower's, struck again while it was looked at: nothing of it is loose, and it is asked once more.
    clear();
    let mut b = Bodies::new();
    b.queue_tall_far(TallFar { low, wait: 0.0, blocks: None, next_col: 0, next_sy: 0, recheck: true, recheck_low: None, cascade: false, cleave: None });
    clear();
    for _ in 0..400 {
        b.tall_far_step(1);
    }
    assert_eq!(queued(), [(CAUSE_TALL_FAR, count_of(TALL_WIDE))]);
}

#[test]
fn an_unsupported_sleeper_is_named() {
    let mut b = Bodies::new();
    let id = b.spawn(vec![kind(STEEL, OWN); 64], [4, 4, 4], [X, HIGH, Z], false);
    b.list.iter_mut().find(|body| body.id == id).unwrap().asleep = true;
    let _on = On::new();
    let want = AnomalyRecord { event_kind: EVENT_ASLEEP_UNSUPPORTED, cause_tag: CAUSE_SLEEP_CHECK, body_id: id, material_kind: 0, box_cells: 64, tick: 0 };
    assert_eq!(b.asleep_unsupported(), 1);
    assert_eq!(snapshot(), (vec![want], 0));
    clear();
    assert_eq!(b.asleep_unsupported_some(1), 1);
    assert_eq!(snapshot(), (vec![want], 0));
}

#[test]
fn a_full_ring_keeps_the_first_and_counts_the_rest() {
    let _on = On::new();
    for i in 0..MAX_ANOMALIES as u32 + 10 {
        record(EVENT_FORCED_FLUSH, 0, 0, i);
    }
    let (records, over) = snapshot();
    assert_eq!((records.len(), over), (MAX_ANOMALIES, 10));
    assert_eq!((records[0].box_cells, records[MAX_ANOMALIES - 1].box_cells), (0, MAX_ANOMALIES as u32 - 1));
    let at = ptr();
    clear();
    assert_eq!((len(), dropped(), enabled()), (0, 0, true));
    record(EVENT_FORCED_FLUSH, 0, 0, 7);
    assert_eq!((len(), ptr()), (1, at), "the records do not move while the ring is on");
    record(EVENT_FORCED_FLUSH, 0, 0, 8);
    set_enabled(true);
    assert_eq!((len(), dropped()), (0, 0), "switching it on empties it");
}

#[test]
fn a_forgotten_world_leaves_nothing_in_the_ring() {
    let _on = On::new();
    record(EVENT_FORCED_FLUSH, 0, 0, 1);
    burnt_out([1, 2, 3], u32::from(WOOD));
    crate::world_forget();
    assert_eq!((len(), dropped(), enabled()), (0, 0, true));
    assert_eq!(take_burnt([1, 2, 3]), 0, "the next world's fire is not told this one's fuel");
}

#[test]
fn a_cause_within_another_gives_it_back() {
    let _on = On::new();
    let cause = || {
        clear();
        record(EVENT_FORCED_FLUSH, 0, 0, 1);
        let r = snapshot().0[0];
        (r.cause_tag, r.body_id, r.material_kind)
    };
    {
        let _outer = scope_cause(CAUSE_POST_SOLVE_CRUSH, 5, 2);
        {
            let _inner = scope_cause_within(CAUSE_RELEASE_TREE, 9);
            assert_eq!(cause(), (CAUSE_RELEASE_TREE, 5, 9));
            {
                let _far = scope_cause(CAUSE_FAR_RELEASE, 0, 0);
                assert_eq!(cause(), (CAUSE_FAR_RELEASE, 0, 0));
                let _explicit = scope_explicit();
                assert_eq!(cause(), (CAUSE_FAR_RELEASE, 0, 0), "a cause in scope is not taken for an explicit one");
            }
            assert_eq!(cause(), (CAUSE_RELEASE_TREE, 5, 9));
        }
        assert_eq!(cause(), (CAUSE_POST_SOLVE_CRUSH, 5, 2));
        clear();
        record(EVENT_FORCED_FLUSH, 8, 3, 1);
        let own = snapshot().0[0];
        assert_eq!((own.body_id, own.material_kind), (8, 3), "what is told outright stands in for the cause's");
    }
    assert_eq!(cause(), (CAUSE_UNKNOWN, 0, 0));
    set_enabled(false);
    let _off = scope_cause(CAUSE_BLAST, 1, 1);
    set_enabled(true);
    assert_eq!(cause(), (CAUSE_UNKNOWN, 0, 0), "off, a scope is not even kept");
}
