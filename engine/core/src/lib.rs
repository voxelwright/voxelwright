//! The engine's core (#140): cells, sectors and the generated city, and later what simulates
//! them. Built once as wasm for the page and the world process, so both get the same answers
//! from the same code; built natively for its own checks.
//!
//! What the outside calls is at the bottom: plain functions over the instance's own memory,
//! no generated glue. An instance does one thing at a time; a page runs one in each worker.

#[cfg(feature = "test-ffi")]
pub mod abi_check;
pub mod acoustics;
pub mod arch;
#[cfg(feature = "offline-tools")]
pub mod bake;
#[cfg(feature = "offline-tools")]
mod car_normals;
pub mod ballistics;
pub mod bay;
pub mod beams;
mod brick_attr;
pub mod paged;
pub mod bridges;
pub mod landmark_shapes;
pub mod landmarks;
pub mod place_rules;
pub mod tunnels;
pub mod world_source;
/// Minimal test-only landmark ID constants for untouched `bodies/tests/streaming.rs` (#1505).
/// Never compiled into `core.wasm` or release `rlib`.
#[cfg(test)]
pub mod heroes {
    pub const SALESFORCE: u32 = 1;
    pub const TRANSAMERICA: u32 = 3;
}
#[cfg(feature = "offline-tools")]
mod hero_topology;
#[cfg(feature = "offline-tools")]
mod hero_qem;
#[cfg(feature = "offline-tools")]
mod hero_surface;
#[cfg(feature = "offline-tools")]
mod hero_format;
pub mod bodies;
pub mod broadphase;
pub mod city;
pub mod crash_field;
pub mod eqs;
pub mod ffi;
pub mod fine;
pub mod fire;
pub mod fittings;
pub mod fold;
pub mod hash;
pub mod houses;
pub mod joints;
pub mod kinds;
pub mod land;
pub(crate) mod math;
pub mod melee;
mod melee_ffi;
pub mod nav;
pub mod perception;
pub mod podium;
pub mod ragdoll;
mod roofs;
pub mod sbv;
pub mod scratch;
pub mod simd;
pub mod solver;
#[cfg(feature = "offline-tools")]
mod source_gate;
pub mod subsurface;
pub mod support;
pub mod tree;
pub mod water;
#[cfg(feature = "test-ffi")]
mod water_ffi;

use scratch::Scratch;
use tree::Whole;

/// Something done to the world, in the finest cells: a ball filled with one kind; a blast (a ball of kind 0),
/// which empties each material as far as that material gives; or rows of cells set or emptied, which is how
/// a piece that fell is taken from where it was and put where it landed.
#[derive(Clone)]
pub enum Edit {
    Ball { centre: [i32; 3], radius: i32, kind: tree::Kind },
    Runs(Vec<scratch::Run>),
    /// Rows of cells set or emptied, each by itself in every copy however coarse: what many edits of rows come to
    /// (`merged`).
    Rows(Vec<scratch::Run>),
    /// Rows of cells finer than the world's (#259, an experiment): x0, x1, y, z count cells of which 4 (the second
    /// number is 2) or 8 (it is 3) lie along one of the world's.
    Fine(Vec<scratch::Run>, u32),
    /// Axis-aligned 3D boxes of cells set or emptied (wire tag `5`: 7 words per box). Used for compact large-scale
    /// clearing waves (e.g. skyscraper collapse), 64-500x smaller than 1-cell `Runs`.
    Boxes(Vec<scratch::BoxRun>),
}

/// A boundary row can affect the surface one sector away. Follow these
/// dependencies backwards in edit order. All rows of a single stroke see
/// the same pre-stroke surface, so only an earlier stroke can extend a chain.
#[derive(Default)]
struct FineOwners {
    // Record index, owner sector Y, sector Y that reads this plane.
    planes: Vec<(usize, i32, i32)>,
}

impl FineOwners {
    fn row(&mut self, step: usize, low: [i32; 3], shift: u32, [x0, x1, y, z]: [i32; 4]) {
        if !(2..=3).contains(&shift) || x0 >= x1 { return; }
        let side = tree::SIDE as i32;
        let y = y >> shift;
        let delta = match y.rem_euclid(side) {
            0 => -1,
            cy if cy >= side - 2 => 1,
            _ => return,
        };
        if !(0..side).contains(&(z >> shift).wrapping_sub(low[2]))
            || (x1 - 1) >> shift < low[0] || (x0 >> shift) as i64 >= low[0] as i64 + side as i64 { return; }
        let owner = y.div_euclid(side);
        let plane = (step, owner, owner + delta);
        if self.planes.last() != Some(&plane) { self.planes.push(plane); }
    }

    fn jobs(self, sy: i32) -> Vec<(usize, i32)> {
        let (mut first, mut last) = (sy, sy);
        let mut jobs = Vec::new();
        for group in self.planes.chunk_by(|a, b| a.0 == b.0).rev() {
            let needed = first..=last;
            for &(step, owner, neighbour) in group {
                if !needed.contains(&neighbour) { continue; }
                jobs.push((step, owner));
                first = first.min(owner);
                last = last.max(owner);
            }
        }
        jobs.sort_unstable();
        jobs.dedup();
        jobs
    }

    /// One scratch sector regardless of chain length. Keep only committed
    /// boundary changes between passes, batching consecutive jobs of the
    /// same owner. Refused strokes never add entries. Ordinary cuts take
    /// just the final pass, without any journal or extra sector builds.
    fn replay(self, s: &mut Scratch, mut run: impl FnMut(&mut Scratch, &mut GradeReplay) -> bool) {
        let [sx, sy, sz] = s.low.map(|v| v / tree::SIDE as i32);
        let jobs = self.jobs(sy);
        let mut replay = GradeReplay::default();
        for group in jobs.chunk_by(|a, b| a.1 == b.1) {
            s.start(sx, group[0].1, sz, 0);
            bay::make_base(s);
            replay.edge = bay::EditBoundary::new();
            replay.read = 0;
            replay.publish.extend(group.iter().rev().map(|&(step, _)| step));
            run(s, &mut replay);
            debug_assert!(replay.publish.is_empty());
        }
        if !jobs.is_empty() {
            s.start(sx, sy, sz, 0);
            replay.edge = bay::EditBoundary::new();
            replay.read = 0;
        }
        bay::make_base(s);
        let edited = run(s, &mut replay);
        bay::apply_fine(s, edited.then_some(&replay.edge));
    }
}

#[derive(Default)]
struct GradeReplay {
    edge: bay::EditBoundary,
    publish: Vec<usize>,
    // Record index, local X, world Y, local Z and committed material.
    changes: Vec<(usize, u8, i32, u8, tree::Kind)>,
    read: usize,
}

impl GradeReplay {
    fn ball(&mut self, s: &mut Scratch, centre: [i32; 3], radius: i32, kind: tree::Kind) {
        let seed = if kind == 0 { scratch::lumps(&centre) } else { 0 };
        self.edge.mark_ball(s.low, 0, centre, radius, kind, seed);
        if kind == 0 { s.blast(centre, radius, seed); }
        else { s.ball(centre, radius, scratch::plain(kind), 0, 0, None); }
    }

    fn runs(&mut self, s: &mut Scratch, runs: &[scratch::Run]) {
        for r in runs { self.edge.mark_run(s.low, 0, r); }
        s.run_slice(runs);
    }

    // Returns true when the last requested result of a peer is available.
    fn fine(&mut self, s: &mut Scratch, step: usize, runs: &[scratch::Run], shift: u32, edited: &mut bool) -> bool {
        let publish = self.publish.last() == Some(&step);
        *edited |= self.edge.fine_stroke(s, runs, shift, |x, y, z, kind| {
            if publish { self.changes.push((step, x as u8, y as i32, z as u8, kind)); }
        });
        // Apply other owners' results only after evaluating our portion,
        // including when it has no local rows or exceeded its budget.
        while let Some(&(record, x, y, z, kind)) = self.changes.get(self.read) {
            if record > step { break; }
            let dy = y as i64 - s.low[1] as i64;
            if matches!(dy, -2 | -1) || dy == tree::SIDE as i64 {
                self.edge.committed_neighbour(x as usize, dy, z as usize, kind);
                *edited = true;
            }
            self.read += 1;
        }
        if publish { self.publish.pop(); }
        publish && self.publish.is_empty()
    }
}

/// Apply one edit to the cells already in scratch. The paged authority
/// gives this only the new intent, over the affected live bricks.
fn apply_l0(s: &mut Scratch, e: &Edit) {
    match e {
        Edit::Ball { centre, radius, kind: 0 } => s.blast(*centre, *radius, scratch::lumps(centre)),
        Edit::Ball { centre, radius, kind } => s.ball(*centre, *radius, scratch::plain(*kind), 0, 0, None),
        Edit::Runs(runs) | Edit::Rows(runs) => s.runs(runs),
        Edit::Boxes(boxes) => s.boxes(boxes),
        // A sector that does not take them says so itself (`Scratch::refused`).
        Edit::Fine(runs, shift) => drop(s.fine_runs(runs, *shift)),
    }
}

/// One sector's cells as the world stands: the city's rules, then the edits, in order.
pub fn fill(s: &mut Scratch, sx: i32, sy: i32, sz: i32, lod: u32, edits: &[Edit]) {
    fill_of(s, sx, sy, sz, lod, edits.iter());
}

/// As `fill`, of edits picked out by whoever knows which can reach the sector: the order is still theirs.
pub fn fill_of<'a>(s: &mut Scratch, sx: i32, sy: i32, sz: i32, lod: u32, edits: impl Iterator<Item = &'a Edit>) {
    #[cfg(test)]
    let _stage = crate::bodies::stats::stages::stage("sector builds");
    s.start(sx, sy, sz, lod);
    bodies::stats::built_a_sector();
    let lumps = scratch::lumps;
    let defer_bay_fine = bay::on() && !podium::on() && s.finer && s.fine_detail && lod <= 1;
    if lod == 0 {
        if defer_bay_fine {
            let edits: Vec<_> = edits.collect();
            let mut owners = FineOwners::default();
            for (step, e) in edits.iter().enumerate() {
                if let Edit::Fine(runs, shift) = e {
                    for r in runs { owners.row(step, s.low, *shift, [r.x0, r.x1, r.y, r.z]); }
                }
            }
            owners.replay(s, |s, replay| {
                let mut any_edit = false;
                for (step, e) in edits.iter().enumerate() {
                    match e {
                        Edit::Ball { centre, radius, kind } => replay.ball(s, *centre, *radius, *kind),
                        Edit::Runs(runs) | Edit::Rows(runs) => replay.runs(s, runs),
                        Edit::Boxes(boxes) => replay.edge.boxes(s, boxes),
                        Edit::Fine(runs, shift) => {
                            if replay.fine(s, step, runs, *shift, &mut any_edit) { break; }
                            continue;
                        }
                    }
                    any_edit = true;
                }
                any_edit
            });
        } else {
            city::make(s);
            for e in edits {
                apply_l0(s, e);
            }
            s.prune_stale_fine();
        }
        return;
    }
    // A coarser copy: balls and blasts meet its own cells in order, and the rows are laid in the finest cells, a
    // later over an earlier, each ball and blast told to them as it comes; what they came to is put in last
    // (`Scratch::rows`). So a coarse cell shows what the finest copy holds wherever a row has been. Where there are
    // rows, what the town's shapes put in each coarse cell is kept as it is made (`Scratch::track`), so that rows
    // taking a thing away leave no corner of it standing; a sector with none (nearly all) keeps nothing.
    let edits: Vec<&Edit> = edits.collect();
    if edits.iter().any(|e| matches!(e, Edit::Runs(_) | Edit::Rows(_))) {
        s.track();
    }
    if defer_bay_fine {
        bay::make_base(s);
    } else {
        city::make(s);
    }
    let mut boundary = bay::EditBoundary::new();
    let mut any_edit = false;
    let mut laid = scratch::Laid::of(s);
    for e in edits {
        match e {
            Edit::Ball { centre, radius, kind: 0 } => {
                let seed = lumps(centre);
                if defer_bay_fine {
                    boundary.mark_ball(s.low, lod, *centre, *radius, 0, seed);
                    any_edit = true;
                }
                s.blast(*centre, *radius, seed);
                laid.blast(*centre, *radius, seed);
            }
            Edit::Ball { centre, radius, kind } => {
                if defer_bay_fine {
                    boundary.mark_ball(s.low, lod, *centre, *radius, *kind, 0);
                    any_edit = true;
                }
                s.ball(*centre, *radius, scratch::plain(*kind), 0, 0, None);
                laid.ball(*centre, *radius);
            }
            Edit::Boxes(boxes) => {
                if defer_bay_fine {
                    boundary.boxes(s, boxes);
                    any_edit = true;
                } else {
                    s.boxes(boxes);
                }
                laid.boxes(boxes);
            }
            Edit::Runs(runs) => {
                if defer_bay_fine {
                    for r in runs {
                        boundary.mark_run(s.low, lod, r);
                    }
                    any_edit = true;
                }
                laid.take(runs, lod >= 2);
            }
            Edit::Rows(runs) => {
                if defer_bay_fine {
                    for r in runs {
                        boundary.mark_run(s.low, lod, r);
                    }
                    any_edit = true;
                }
                laid.take(runs, false);
            }
            Edit::Fine(runs, shift) => {
                if defer_bay_fine {
                    boundary.coarse_stroke(s, runs, *shift);
                    any_edit = true;
                } else {
                    s.fine_runs(runs, *shift);
                }
            }
        }
    }
    s.rows(&laid.rows());
    if defer_bay_fine {
        bay::apply_fine(s, any_edit.then_some(&boundary));
    } else {
        s.drop_thin();
        s.prune_stale_fine();
    }
    s.release_coarse_scratch();
}

/// One sector of the world as it stands, as a tree.
pub fn sector(s: &mut Scratch, sx: i32, sy: i32, sz: i32, lod: u32, edits: &[Edit], out: &mut Vec<u32>) -> Whole {
    fill(s, sx, sy, sz, lod, edits);
    tree::encode_fine(&s.cells, &s.fine_of, &s.fine, out)
}

fn replay_encoded_l0(
    s: &mut Scratch, words: &[i32], run_buf: &mut Vec<scratch::Run>, box_buf: &mut Vec<scratch::BoxRun>,
    defer_bay_fine: bool, replay: &mut GradeReplay,
) -> bool {
    const RUN_CHUNK: usize = 1024;
    const BOX_CHUNK: usize = 512;
    let lo = s.low.map(i64::from);
    let hi = lo.map(|v| v + tree::SIDE as i64);
    let (y0, y1) = if defer_bay_fine { (lo[1] - 2, hi[1] + 1) } else { (lo[1], hi[1]) };
    let mut any_edit = false;
    for (step, (tag, w)) in edit_records(words).enumerate() {
        if tag == 0 {
            let centre = [w[0], w[1], w[2]];
            let radius = w[3];
            let kind = scratch::plain(w[4] as tree::Kind);
            if defer_bay_fine {
                replay.ball(s, centre, radius, kind);
                any_edit = true;
            } else if kind == 0 {
                s.blast(centre, radius, scratch::lumps(&centre));
            } else {
                s.ball(centre, radius, kind, 0, 0, None);
            }
        } else if tag == 5 {
            box_buf.clear();
            for b in w.as_chunks::<7>().0 {
                if (b[1] as i64) <= lo[0] || (b[0] as i64) >= hi[0] || (b[5] as i64) <= lo[2] || (b[4] as i64) >= hi[2] {
                    continue;
                }
                let box_run = scratch::BoxRun { x0: b[0], x1: b[1], y0: b[2], y1: b[3], z0: b[4], z1: b[5], kind: scratch::plain(b[6] as tree::Kind) };
                if (b[3] as i64) <= y0 || (b[2] as i64) >= y1 { continue; }
                any_edit = true;
                box_buf.push(box_run);
                if box_buf.len() >= BOX_CHUNK {
                    if defer_bay_fine { replay.edge.boxes(s, box_buf); } else { s.boxes(box_buf); }
                    box_buf.clear();
                }
            }
            if !box_buf.is_empty() {
                if defer_bay_fine { replay.edge.boxes(s, box_buf); } else { s.boxes(box_buf); }
                box_buf.clear();
            }
        } else {
            if tag == 3 || tag == 4 {
                let shift = if tag == 3 { 2u32 } else { 3u32 };
                if !s.finer {
                    let _ = s.fine_runs(&[], shift);
                } else {
                    let flo = lo.map(|v| v << shift);
                    let fhi = hi.map(|v| v << shift);
                    run_buf.clear();
                    for r in w.as_chunks::<5>().0 {
                        if (r[2] as i64) < flo[1]
                            || (r[2] as i64) >= fhi[1]
                            || (r[3] as i64) < flo[2]
                            || (r[3] as i64) >= fhi[2]
                            || (r[1] as i64) <= flo[0]
                            || (r[0] as i64) >= fhi[0]
                        {
                            continue;
                        }
                        run_buf.push(scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) });
                    }
                    if defer_bay_fine {
                        if replay.fine(s, step, run_buf, shift, &mut any_edit) {
                            run_buf.clear();
                            break;
                        }
                    } else {
                        s.fine_runs(run_buf, shift);
                    }
                    run_buf.clear();
                }
            } else {
                run_buf.clear();
                for r in w.as_chunks::<5>().0 {
                    if (r[3] as i64) < lo[2] || (r[3] as i64) >= hi[2] || (r[1] as i64) <= lo[0] || (r[0] as i64) >= hi[0] {
                        continue;
                    }
                    let run = scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) };
                    if (r[2] as i64) < y0 || (r[2] as i64) >= y1 {
                        continue;
                    }
                    any_edit = true;
                    run_buf.push(run);
                    if run_buf.len() >= RUN_CHUNK {
                        if defer_bay_fine { replay.runs(s, run_buf); } else { s.runs(run_buf); }
                        run_buf.clear();
                    }
                }
                if !run_buf.is_empty() {
                    if defer_bay_fine { replay.runs(s, run_buf); } else { s.runs(run_buf); }
                    run_buf.clear();
                }
            }
        }
    }
    any_edit
}

/// Streams wire-encoded edits (`read_edits` format) directly into `Scratch` without allocating a full-column
/// `Vec<Edit>` / `Vec<Run>` duplicate in WASM linear memory (#544). Produces bit-identical output to `sector` + `read_edits`.
fn fill_encoded(
    s: &mut Scratch,
    sx: i32,
    sy: i32,
    sz: i32,
    lod: u32,
    words: &[i32],
    run_buf: &mut Vec<scratch::Run>,
    box_buf: &mut Vec<scratch::BoxRun>,
) {
    const RUN_CHUNK: usize = 1024;
    s.start(sx, sy, sz, lod);
    if words.is_empty() {
        city::make(s);
        return;
    }
    let sh = lod.min(31);
    let side = tree::SIDE as i64;
    let lo = s.low.map(|v| (v as i64) << sh);
    let hi = s.low.map(|v| (v as i64 + side) << sh);
    let lumps = scratch::lumps;
    let defer_bay_fine = bay::on() && !podium::on() && s.finer && s.fine_detail && lod <= 1;

    if lod == 0 {
        if defer_bay_fine {
            let mut owners = FineOwners::default();
            for (step, (tag, w)) in edit_records(words).enumerate() {
                if tag == 3 || tag == 4 {
                    for r in w.as_chunks::<5>().0 {
                        owners.row(step, s.low, (tag - 1) as u32, [r[0], r[1], r[2], r[3]]);
                    }
                }
            }
            owners.replay(s, |s, replay| replay_encoded_l0(s, words, run_buf, box_buf, true, replay));
        } else {
            city::make(s);
            replay_encoded_l0(s, words, run_buf, box_buf, false, &mut GradeReplay::default());
            s.prune_stale_fine();
        }
        return;
    }

    // Coarser copy (`lod > 0`): check first whether any `Runs`/`Rows` edit actually hits this sector's `(y, z)` span
    // so untouched sectors never allocate `Scratch::occ/cleared/emptied` (~7 MB) via `s.track()` (#544).
    let mut has_rows = false;
    {
        let mut i = 0usize;
        while i < words.len() {
            let tag = words[i];
            if tag == 0 {
                if words.get(i + 1..i + 6).is_none() {
                    break;
                }
                i += 6;
            } else if tag == 5 {
                let Some(n) = words.get(i + 1).and_then(|&n| usize::try_from(n).ok()) else { break };
                if n > (words.len() - i - 2) / 7 {
                    break;
                }
                i += 2 + n * 7;
            } else {
                let Some(n) = words.get(i + 1).and_then(|&n| usize::try_from(n).ok()) else { break };
                let Some(w) = (n <= (words.len() - i - 2) / 5).then(|| &words[i + 2..i + 2 + n * 5]) else { break };
                i += 2 + n * 5;
                if tag != 3 && tag != 4 && !has_rows {
                    let whole = lod >= 2 && tag != 2;
                    for r in w.as_chunks::<5>().0 {
                        if (r[2] as i64) >= lo[1]
                            && (r[2] as i64) < hi[1]
                            && (r[3] as i64) >= lo[2]
                            && (r[3] as i64) < hi[2]
                            && (whole || ((r[1] as i64) > lo[0] && (r[0] as i64) < hi[0]))
                        {
                            has_rows = true;
                            break;
                        }
                    }
                }
            }
        }
    }
    if has_rows {
        s.track();
    }
    if defer_bay_fine {
        bay::make_base(s);
    } else {
        city::make(s);
    }
    let mut boundary = bay::EditBoundary::new();
    let mut any_edit = false;
    let mut laid = scratch::Laid::of(s);
    let mut i = 0usize;
    while i < words.len() {
        let tag = words[i];
        if tag == 0 {
            let Some(w) = words.get(i + 1..i + 6) else { break };
            let centre = [w[0], w[1], w[2]];
            let radius = w[3];
            let kind = scratch::plain(w[4] as tree::Kind);
            if kind == 0 {
                let seed = lumps(&centre);
                if defer_bay_fine {
                    boundary.mark_ball(s.low, lod, centre, radius, 0, seed);
                    any_edit = true;
                }
                s.blast(centre, radius, seed);
                laid.blast(centre, radius, seed);
            } else {
                if defer_bay_fine {
                    boundary.mark_ball(s.low, lod, centre, radius, kind, 0);
                    any_edit = true;
                }
                s.ball(centre, radius, kind, 0, 0, None);
                laid.ball(centre, radius);
            }
            i += 6;
        } else if tag == 5 {
            let Some(n) = words.get(i + 1).and_then(|&n| usize::try_from(n).ok()) else { break };
            let Some(w) = (n <= (words.len() - i - 2) / 7).then(|| &words[i + 2..i + 2 + n * 7]) else { break };
            i += 2 + n * 7;
            // At `lod > 0`, `Scratch::boxes` accumulates partial-clear volumes across the full slice before
            // evaluating the >= 50% clear threshold at the end, so pass all sector-overlapping boxes of one
            // `Edit::Boxes` together (capacity is trimmed back to <= 1024 right after `make_sector`).
            box_buf.clear();
            for b in w.as_chunks::<7>().0 {
                if (b[1] as i64) <= lo[0] || (b[0] as i64) >= hi[0] || (b[5] as i64) <= lo[2] || (b[4] as i64) >= hi[2] {
                    continue;
                }
                let box_run = scratch::BoxRun { x0: b[0], x1: b[1], y0: b[2], y1: b[3], z0: b[4], z1: b[5], kind: scratch::plain(b[6] as tree::Kind) };
                let (y0, y1) = if defer_bay_fine { (lo[1] - (2 << sh), hi[1] + (1 << sh)) } else { (lo[1], hi[1]) };
                if (b[3] as i64) <= y0 || (b[2] as i64) >= y1 { continue; }
                any_edit = true;
                box_buf.push(box_run);
            }
            if !box_buf.is_empty() {
                if defer_bay_fine { boundary.boxes(s, box_buf); } else { s.boxes(box_buf); }
                laid.boxes(box_buf);
                box_buf.clear();
            }
        } else {
            let Some(n) = words.get(i + 1).and_then(|&n| usize::try_from(n).ok()) else { break };
            let Some(w) = (n <= (words.len() - i - 2) / 5).then(|| &words[i + 2..i + 2 + n * 5]) else { break };
            i += 2 + n * 5;
            if tag == 3 || tag == 4 {
                let shift = if tag == 3 { 2u32 } else { 3u32 };
                if !s.finer || shift + lod > 40 {
                    let _ = s.fine_runs(&[], shift);
                } else {
                    let k = shift + lod;
                    let sl = s.low.map(|v| v as i64);
                    run_buf.clear();
                    for r in w.as_chunks::<5>().0 {
                        // Use right-shift matching `Scratch::fine_runs` so `k` in `32..=40` never wraps `i64`.
                        let cy = (r[2] as i64 >> k) - sl[1];
                        let cz = (r[3] as i64 >> k) - sl[2];
                        if cz < 0 || cz >= side || (!(0..side).contains(&cy) && !(defer_bay_fine && (-2..=side).contains(&cy))) {
                            continue;
                        }
                        run_buf.push(scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) });
                    }
                    if defer_bay_fine {
                        boundary.coarse_stroke(s, run_buf, shift);
                        any_edit |= !run_buf.is_empty();
                    } else {
                        s.fine_runs(run_buf, shift);
                    }
                    run_buf.clear();
                }
            } else {
                let whole = lod >= 2 && tag != 2;
                run_buf.clear();
                for r in w.as_chunks::<5>().0 {
                    if defer_bay_fine && (r[3] as i64) >= lo[2] && (r[3] as i64) < hi[2] && (r[1] as i64) > lo[0] && (r[0] as i64) < hi[0] {
                        let cy = (r[2] as i64 >> sh) - s.low[1] as i64;
                        if (-2..=side).contains(&cy) {
                            let run = scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) };
                            boundary.mark_run(s.low, lod, &run);
                            any_edit = true;
                        }
                    }
                    if (r[2] as i64) < lo[1]
                        || (r[2] as i64) >= hi[1]
                        || (r[3] as i64) < lo[2]
                        || (r[3] as i64) >= hi[2]
                        || (!whole && ((r[1] as i64) <= lo[0] || (r[0] as i64) >= hi[0]))
                    {
                        // Flush on skipped out-of-sector runs so unsorted wire inputs never merge split `(y, z)` lines.
                        if whole && !run_buf.is_empty() {
                            laid.take(run_buf, whole);
                            run_buf.clear();
                        }
                        continue;
                    }
                    any_edit = true;
                    let run = scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) };
                    // Flush only at `(y, z)` line boundaries so `whole` gap-filling across runs on a line stays bit-exact.
                    if run_buf.len() >= RUN_CHUNK && run_buf.last().is_some_and(|p| p.y != run.y || p.z != run.z) {
                        laid.take(run_buf, whole);
                        run_buf.clear();
                    }
                    run_buf.push(run);
                }
                if !run_buf.is_empty() {
                    laid.take(run_buf, whole);
                    run_buf.clear();
                }
            }
        }
    }
    if has_rows {
        s.rows(&laid.rows());
    }
    if defer_bay_fine {
        bay::apply_fine(s, any_edit.then_some(&boundary));
    } else {
        s.drop_thin();
        s.prune_stale_fine();
    }
    s.release_coarse_scratch();
}

/// Streams wire-encoded edits (`read_edits` format) directly into `scratch::Laid` for `merge_rows` without duplicating
/// `Vec<Edit>` / out-of-column runs in WASM linear memory (#544). Bit-identical to `scratch::merged(&read_edits(words), ...)`.
fn merged_encoded(
    words: &[i32],
    lod: u32,
    x: [i32; 2],
    z: [i32; 2],
    run_buf: &mut Vec<scratch::Run>,
    box_buf: &mut Vec<scratch::BoxRun>,
) -> Vec<scratch::Run> {
    const RUN_CHUNK: usize = 1024;
    const BOX_CHUNK: usize = 512;
    let mut laid = scratch::Laid::within([x[0], i32::MIN, z[0]], [x[1], i32::MAX, z[1]]);
    let (x0, x1, z0, z1) = (x[0] as i64, x[1] as i64, z[0] as i64, z[1] as i64);
    let lumps = scratch::lumps;
    let mut i = 0usize;
    while i < words.len() {
        let tag = words[i];
        if tag == 0 {
            let Some(w) = words.get(i + 1..i + 6) else { break };
            let centre = [w[0], w[1], w[2]];
            let radius = w[3];
            let kind = scratch::plain(w[4] as tree::Kind);
            if kind == 0 {
                laid.blast(centre, radius, lumps(&centre));
            } else {
                laid.ball(centre, radius);
            }
            i += 6;
        } else if tag == 5 {
            let Some(n) = words.get(i + 1).and_then(|&n| usize::try_from(n).ok()) else { break };
            let Some(w) = (n <= (words.len() - i - 2) / 7).then(|| &words[i + 2..i + 2 + n * 7]) else { break };
            i += 2 + n * 7;
            box_buf.clear();
            for b in w.as_chunks::<7>().0 {
                if (b[1] as i64) <= x0 || (b[0] as i64) >= x1 || (b[5] as i64) <= z0 || (b[4] as i64) >= z1 {
                    continue;
                }
                box_buf.push(scratch::BoxRun { x0: b[0], x1: b[1], y0: b[2], y1: b[3], z0: b[4], z1: b[5], kind: scratch::plain(b[6] as tree::Kind) });
                if box_buf.len() >= BOX_CHUNK {
                    laid.boxes(box_buf);
                    box_buf.clear();
                }
            }
            if !box_buf.is_empty() {
                laid.boxes(box_buf);
                box_buf.clear();
            }
        } else {
            let Some(n) = words.get(i + 1).and_then(|&n| usize::try_from(n).ok()) else { break };
            let Some(w) = (n <= (words.len() - i - 2) / 5).then(|| &words[i + 2..i + 2 + n * 5]) else { break };
            i += 2 + n * 5;
            if tag == 3 || tag == 4 {
                continue;
            }
            let whole = lod >= 2 && tag != 2;
            run_buf.clear();
            for r in w.as_chunks::<5>().0 {
                if (r[3] as i64) < z0 || (r[3] as i64) >= z1 || (!whole && ((r[1] as i64) <= x0 || (r[0] as i64) >= x1)) {
                    if whole && !run_buf.is_empty() {
                        laid.take(run_buf, whole);
                        run_buf.clear();
                    }
                    continue;
                }
                let run = scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) };
                if run_buf.len() >= RUN_CHUNK && run_buf.last().is_some_and(|p| p.y != run.y || p.z != run.z) {
                    laid.take(run_buf, whole);
                    run_buf.clear();
                }
                run_buf.push(run);
            }
            if !run_buf.is_empty() {
                laid.take(run_buf, whole);
                run_buf.clear();
            }
        }
    }
    laid.rows()
}

/// Borrow complete records, stopping at the first malformed length.
fn edit_records(mut words: &[i32]) -> impl Iterator<Item = (i32, &[i32])> {
    std::iter::from_fn(move || {
        let tag = *words.first()?;
        let (header, len) = if tag == 0 {
            (1, 5)
        } else {
            let n = usize::try_from(*words.get(1)?).ok()?;
            (2, n.checked_mul(if tag == 5 { 7 } else { 5 })?)
        };
        let tail = words.get(header..)?;
        let payload = tail.get(..len)?;
        words = &tail[len..];
        Some((tag, payload))
    })
}

/// Edits as whole numbers, one after another: 0, x, y, z, radius, kind for a ball; 1, how many rows, then x0, x1, y, z, kind for each;
/// 2 as 1, for rows that many edits came to; 3 as 1, for rows of cells a quarter the size (x0, x1, y, z in quarter cells); 4 as 3, in cells an eighth the size;
/// 5, how many boxes, then x0, x1, y0, y1, z0, z1, kind (7 words) for each (`Edit::Boxes`).
///
/// The numbers come from outside the core (a page, another player): any numbers at all are read without harm. An
/// edit is taken whole or not at all: one that says it has fewer than no rows, or more numbers than there are, is not
/// read, and nor is anything after it, for where the next would begin is not known. Any number but 0, 2, 3, 4 and 5 that
/// begins an edit is read as 1, as it always was. No kind read has the mark of finer cells (kinds.rs `FINE`): that is
/// the core's own to give, so nothing that is told of an edit, the solver included, sees one from outside.
pub fn read_edits(words: &[i32]) -> Vec<Edit> {
    let mut out = Vec::new();
    for (tag, w) in edit_records(words) {
        if tag == 0 {
            out.push(Edit::Ball { centre: [w[0], w[1], w[2]], radius: w[3], kind: scratch::plain(w[4] as tree::Kind) });
        } else if tag == 5 {
            let boxes = w
                .as_chunks::<7>().0.iter()
                .map(|b| scratch::BoxRun { x0: b[0], x1: b[1], y0: b[2], y1: b[3], z0: b[4], z1: b[5], kind: scratch::plain(b[6] as tree::Kind) })
                .collect();
            out.push(Edit::Boxes(boxes));
        } else {
            let rows = w.as_chunks::<5>().0.iter().map(|r| scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) }).collect();
            out.push(match tag { 2 => Edit::Rows(rows), 3 => Edit::Fine(rows, 2), 4 => Edit::Fine(rows, 3), _ => Edit::Runs(rows) });
        }
    }
    out
}

// ── What a page or a world process calls ────────────────────────────────────

/// Analytical column summary for fast GPU rubble floor tiles (`rubble_tile`, #332).
#[derive(Clone, Copy)]
pub(crate) struct RubbleCol {
    pub ground_top: i32,
    pub ground_kind: tree::Kind,
    pub build_lo: i32,
    pub build_hi: i32,
    pub build_kind: tree::Kind,
    pub deck_lo: i32,
    pub deck_hi: i32,
}


/// How big a box round a change is asked what still holds: 16 m across and deep, 22 m tall.
pub const SETTLE: [usize; 3] = [160, 224, 160];
/// The biggest box queued support jobs are merged into off a phone: a `SETTLE` box and two metres more each way across.
pub const SETTLE_MERGED: [usize; 3] = [SETTLE[0] + 32, SETTLE[1], SETTLE[2] + 32];
/// The box a charge is asked about in again, in blocks (support.rs `release_far`): 32 m across, 25.6 m tall, whole sectors.
pub const WIDE: [usize; 3] = [320, 256, 320];
/// How many times over what has landed is asked again whether it holds, in the support rule's own tests: a heap
/// took six to come to rest, and nine once a cell could be crushed by what rests on it.
pub const ROUNDS: u32 = 12;


pub use ffi::*;


/// Test-only: `f` over every item on every core, the answers in the items' order. For the long sweeps over the
/// town (#677), so the one test does not hold back the run. A panic in `f` is the test's panic.
#[cfg(test)]
pub(crate) fn on_every_core<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let n = std::thread::available_parallelism().map_or(4, |n| n.get()).min(items.len()).max(1);
    let mut out: Vec<Option<R>> = (0..items.len()).map(|_| None).collect();
    std::thread::scope(|s| {
        let f = &f;
        let handles: Vec<_> = (0..n).map(|t| s.spawn(move || items.iter().enumerate().skip(t).step_by(n).map(|(i, x)| (i, f(x))).collect::<Vec<_>>())).collect();
        for h in handles {
            for (i, r) in h.join().unwrap_or_else(|e| std::panic::resume_unwind(e)) {
                out[i] = Some(r);
            }
        }
    });
    out.into_iter().map(|r| r.expect("every item has its answer")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kinds::FINE;
    use crate::scratch::{FINE_BLOCKS, Run, TREE_WORDS};
    use crate::tree::{CELLS, Kind, SIDE, at};

    #[test]
    fn live_cover_nav_uses_packed_sector_slabs() {
        let mut bodies = bodies::Bodies::new();
        let mut live = super::LiveBodiesWorld::new(&mut bodies, [32.0, 128.0, 32.0], 64.0);
        let mut extract = nav::heightfield::TileExtract::new(&mut live, 0, 0, None);
        let mut budget = i64::MAX;
        assert!(extract.step(&mut live, &mut budget));
        let scratch = extract.take_buffers().heap_bytes();
        assert!((1..=1 << 20).contains(&scratch), "live cover must reuse the packed slab path ({scratch} bytes)");
    }

    /// A sector made of edits as a page sends them, with cells allowed to hold finer cells.
    fn made(words: &[i32], sx: i32, sy: i32, sz: i32, lod: u32) -> (Scratch, Vec<u32>, Whole) {
        let (mut s, mut tree) = (Scratch::new(), Vec::new());
        s.finer = true;
        let whole = sector(&mut s, sx, sy, sz, lod, &read_edits(words), &mut tree);
        (s, tree, whole)
    }

    /// What must hold of any sector made of any edits: a cell has the mark only with a block of its own that is
    /// neither empty nor all one kind, the limits hold, and the tree is sound and says the same.
    fn sane(s: &Scratch, tree: &[u32], whole: Whole) {
        let marked: Vec<usize> = (0..CELLS).filter(|&i| s.cells[i] & FINE != 0).collect();
        assert!(s.lod == 0 && s.finer || marked.is_empty(), "a mark where no cell may hold finer cells");
        assert!(marked.len() <= FINE_BLOCKS && s.fine.len() <= 2 * FINE_BLOCKS, "{} blocks, room for {}", marked.len(), s.fine.len());
        let mut blocks = std::collections::HashSet::new();
        for &i in &marked {
            let block = *s.fine_of.get(&(i as u32)).expect("a cell with the mark and no block");
            assert!(blocks.insert(block), "two cells share a block");
            let b = &s.fine[block as usize];
            assert!(b.iter().any(|&k| k != 0) && b.iter().any(|&k| k != b[0]), "a block that is empty or all one kind");
            assert!(b.iter().all(|&k| k & FINE == 0), "a mark inside a block");
        }
        match whole {
            Whole::Tree(words) => {
                assert!(words == tree.len() && words <= TREE_WORDS, "{words} words");
                assert_eq!(tree::tests::sound(tree), marked.len());
            }
            Whole::Uniform(kind) => assert_eq!(kind & FINE, 0),
            Whole::Empty => {}
        }
    }

    /// Defect 1: no edit can give a cell the mark, so rows of finer cells never look for a block that is not there.
    #[test]
    fn a_plain_row_of_a_marked_kind_then_fine_rows_on_its_cell() {
        for tag in [0, 1, 2] {
            let first: &[i32] = if tag == 0 { &[0, 10, 5, 5, 0, 0x0541] } else { &[tag, 1, 10, 11, 5, 5, 0x0541] };
            for (fine, x, yz) in [(3, 40, 20), (4, 80, 40)] {
                let (s, tree, whole) = made(&[first, &[fine, 1, x, x + 1, yz, yz, 0x0509]].concat(), 0, 0, 0, 0);
                sane(&s, &tree, whole);
                assert_eq!(s.cells[at(10, 5, 5)], 0x0501 | FINE, "most of the cell is the first edit's kind, without the mark it came with");
                assert_eq!(tree::fine_at(&tree, 80, 40, 40), 0x0509);
                assert_eq!(tree::fine_at(&tree, 87, 47, 47), 0x0501);
            }
        }
    }

    /// Defect 2: a row of kind 0 into air leaves no block behind, and a marked kind written there after is a plain cell.
    #[test]
    fn a_fine_row_of_nothing_into_air_then_a_marked_kind() {
        let (s, tree, whole) = made(&[3, 1, 40, 41, 2600, 20, 0, 1, 1, 10, 11, 650, 5, 0x0541], 0, 10, 0, 0);
        sane(&s, &tree, whole);
        assert_eq!(s.cells[at(10, 10, 5)], 0x0501);
        assert!(s.fine_of.is_empty());
    }

    /// One row of eighth cells across every line of cells of sector (0, 10, 0): a block for each of its 262,144 cells.
    fn a_block_for_every_cell() -> Vec<i32> {
        let mut words = vec![4, 4096];
        for y in 0..64 {
            for z in 0..64 {
                words.extend([0, 512, (640 + y) * 8, z * 8, 0x0509]);
            }
        }
        words
    }

    /// Defect 3: an edit that would give a sector more blocks than it may hold is refused whole. The sector is as it
    /// was, says so, and took no room for the blocks.
    #[test]
    fn an_edit_of_too_many_blocks_is_refused_whole() {
        let before: &[i32] = &[3, 2, 40, 41, 2600, 20, 0x0509, 43, 44, 2600, 20, 0x0303];
        let (was, was_tree, _) = made(before, 0, 10, 0, 0);
        let (s, tree, whole) = made(&[before, &a_block_for_every_cell()].concat(), 0, 10, 0, 0);
        sane(&s, &tree, whole);
        assert_eq!(s.refused, 1);
        assert!(s.cells == was.cells && tree == was_tree, "the sector is as it was before the edit");
        assert!(s.fine.capacity() <= 64, "room for {} blocks was taken", s.fine.capacity());
        // Taking away from a sector that is full is not refused: not where the rows pass through air, nor where they
        // empty whole cells that had no block.
        let full = Edit::Fine((0..FINE_BLOCKS as i32).map(|i| Run { x0: (i % 64) * 8, x1: (i % 64) * 8 + 1, y: 5120 + (i / 4096) * 8, z: (i / 64 % 64) * 8, kind: 0x0509 }).collect(), 3);
        let solid = Edit::Runs(vec![Run { x0: 0, x1: 64, y: 700, z: 0, kind: 0x0303 }]);
        // Half of the blocks, a row of whole cells, and 32,768 cells of air.
        let half = (0..64 * 16).map(|i| Run { x0: 0, x1: 512, y: 5120 + i / 64, z: (i % 64) * 8, kind: 0 });
        let row = (0..64).map(|i| Run { x0: 0, x1: 512, y: 5600 + i / 8, z: i % 8, kind: 0 });
        let air = (0..512).map(|i| Run { x0: 0, x1: 512, y: 5300 + (i / 64) * 8, z: (i % 64) * 8, kind: 0 });
        let away = Edit::Fine(half.chain(row).chain(air).collect(), 3);
        let (mut s, mut tree) = (Scratch::new(), Vec::new());
        s.finer = true;
        let whole = sector(&mut s, 0, 10, 0, 0, &[full.clone(), solid.clone()], &mut tree);
        sane(&s, &tree, whole);
        assert_eq!((s.refused, s.fine_of.len()), (0, FINE_BLOCKS));
        let whole = sector(&mut s, 0, 10, 0, 0, &[full.clone(), solid.clone(), Edit::Fine(vec![Run { x0: 9, x1: 10, y: 5200, z: 9, kind: 0x0509 }], 3)], &mut tree);
        sane(&s, &tree, whole);
        assert_eq!((s.refused, s.fine_of.len()), (1, FINE_BLOCKS));
        let whole = sector(&mut s, 0, 10, 0, 0, &[full, solid, away], &mut tree);
        sane(&s, &tree, whole);
        assert_eq!((s.refused, s.fine_of.len(), s.cells[at(5, 60, 0)]), (0, FINE_BLOCKS / 2, 0));
    }

    /// Defect 3: an edit whose blocks could take the sector's tree past its limit is refused whole, and one after it
    /// that takes blocks away is taken.
    #[test]
    fn an_edit_of_too_many_words_is_refused_whole() {
        // Blocks 8 a side, full, of two kinds in sheets turn about, a leaf apart: each is 16 words of mask, one, 256
        // of kinds, and its leaf's table of 64.
        let rows = |cells: std::ops::Range<i32>, kinds: [Kind; 2]| {
            let mut rows = Vec::new();
            for c in cells {
                let (x, y, z) = ((c % 16) * 32, 5120 + (c / 256) * 32, (c / 16 % 16) * 32);
                for i in 0..64 {
                    rows.push(Run { x0: x, x1: x + 8, y: y + i / 8, z: z + i % 8, kind: kinds[i as usize % 2] });
                }
            }
            Edit::Fine(rows, 3)
        };
        let (mut s, mut tree, mut other) = (Scratch::new(), Vec::new(), Vec::new());
        s.finer = true;
        let mut edits = vec![rows(0..1000, [0x0509, 0x0303])];
        let whole = sector(&mut s, 0, 10, 0, 0, &edits, &mut tree);
        sane(&s, &tree, whole);
        assert_eq!((s.refused, s.fine_of.len()), (0, 1000));
        let was = s.cells.clone();
        // The next changes half of those blocks and adds a thousand more.
        edits.push(rows(500..2000, [0x0303, 0x0509]));
        edits.push(rows(0..600, [0, 0]));
        let whole = sector(&mut s, 0, 10, 0, 0, &edits[..2], &mut other);
        sane(&s, &other, whole);
        assert_eq!((s.refused, s.fine_of.len()), (1, 1000));
        assert!(s.cells == was && other == tree, "the sector is as it was before the edit");
        let whole = sector(&mut s, 0, 10, 0, 0, &edits, &mut other);
        sane(&s, &other, whole);
        assert_eq!((s.refused, s.fine_of.len()), (1, 400));
    }

    /// Defect 4: what rows of finer cells put in the world, the same rows of kind 0 take away, in every copy.
    #[test]
    fn a_fine_thing_taken_away_is_gone_from_the_coarser_copies() {
        let thing = |kind: i32| {
            let mut words = vec![4, 256];
            for y in 5200..5216 {
                for z in 32..48 {
                    words.extend([32, 48, y, z, kind]);
                }
            }
            words
        };
        let (put, gone) = (thing(0x0509), thing(0));
        for lod in 0..4 {
            let (sy, cell) = (10 >> lod, at(4 >> lod, (650 >> lod) & 63, 4 >> lod));
            let plain = made(&[], 0, sy, 0, lod).0.cells;
            let there = made(&put, 0, sy, 0, lod).0.cells;
            // The thing is two of the world's cells each way: a copy twice as coarse has it as one cell, the next has not.
            assert_eq!(there[cell], if lod < 2 { 0x0509 } else { plain[cell] }, "{lod} times coarser");
            for words in [[&put[..], &gone].concat(), [&put[..], &put, &gone].concat()] {
                let (s, tree, whole) = made(&words, 0, sy, 0, lod);
                sane(&s, &tree, whole);
                assert!(s.cells == plain, "{lod} times coarser the thing is still there");
            }
            assert!(made(&[&gone[..], &put].concat(), 0, sy, 0, lod).0.cells == there, "{lod} times coarser, taken away and then put");
        }
    }

    /// Defect 7: a row of finer cells across a far sector is one fill, not a count for each fine cell it covers.
    #[test]
    fn fine_rows_across_a_far_sector_are_quick() {
        let n = 2048;
        // 13,000 such rows were 15 s when each fine cell was counted (4,000 were 4.7 s).
        let mut words = vec![4, 13000];
        for i in 0..13000 {
            words.extend([-(1 << 30), 1 << 30, n / 2 + n * (i % 64), n / 2 + n * (i / 64 % 64), 0x0509]);
        }
        let began = std::time::Instant::now();
        let (s, tree, whole) = made(&words, 0, 0, 0, 8);
        assert!(began.elapsed().as_millis() < 3000, "{} ms", began.elapsed().as_millis());
        sane(&s, &tree, whole);
        assert_eq!(s.cells[at(63, 63, 61)], 0x0509);
    }

    /// With the switch off, as it is until a page says otherwise, an edit of finer cells changes nothing in any copy:
    /// each sector is what it is without the edit, and says it refused it.
    #[test]
    fn with_the_switch_off_fine_rows_change_nothing() {
        let plain: &[i32] = &[1, 1, 3, 9, 650, 5, 0x0509];
        let fine: Vec<i32> = (3..=4).flat_map(|tag| [tag, 2, 0, 4096, 2600 << (tag - 3), 16 << (tag - 3), 0x0303, 40, 41, 2600 << (tag - 3), 20 << (tag - 3), 0]).collect();
        for lod in 0..4 {
            let (mut s, mut tree, mut other) = (Scratch::new(), Vec::new(), Vec::new());
            let whole = sector(&mut s, 0, 10 >> lod, 0, lod, &read_edits(&[plain, &fine, plain].concat()), &mut tree);
            sane(&s, &tree, whole);
            assert_eq!(s.refused, 2);
            let cells = s.cells.clone();
            assert_eq!(sector(&mut s, 0, 10 >> lod, 0, lod, &read_edits(&[plain, plain].concat()), &mut other), whole);
            assert!(s.cells == cells && tree == other && s.refused == 0, "{lod} times coarser the sector differs");
            // And on, it is taken: in the finest copy the rows are there.
            s.finer = true;
            sector(&mut s, 0, 10 >> lod, 0, lod, &read_edits(&[plain, &fine, plain].concat()), &mut other);
            assert!(s.refused == 0 && (lod > 0 || s.cells != cells));
        }
    }

    /// Numbers that are not whole edits: what can be read is, and the rest is left.
    #[test]
    fn edits_cut_short_are_not_read() {
        let whole = [0, 1, 2, 3, 4, 5, 1, 2, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        assert_eq!(read_edits(&whole).len(), 2);
        for cut in 0..whole.len() {
            assert_eq!(read_edits(&whole[..cut]).len(), (cut >= 6) as usize, "cut at {cut}");
        }
        for words in [&[1][..], &[3, -1, 0, 0, 0, 0, 0], &[4, i32::MAX, 1, 2, 3, 4, 5], &[2, i32::MIN], &[0, 1, 2], &[3, 2, 1, 2, 3, 4, 5, 6]] {
            assert!(read_edits(words).is_empty());
        }
        assert_eq!(read_edits(&[7, 0, -9, 1, 1, 2, 3, 4, 5, 3, 1]).len(), 2);
    }

    /// Defect 5, and all of them together: edits are numbers from outside, and the core takes any of them. Several
    /// thousand strings of edits by a fixed seed (every tag and some that are none, counts that lie, strings cut short,
    /// places at the ends of the numbers and crowded into a few cells so that edits meet, kinds of every bit) are
    /// applied to sectors at several coarsenesses. Nothing panics, the limits hold, and no cell has the mark without
    /// a block.
    #[test]
    fn any_numbers_are_edits_that_do_no_harm() {
        struct Dice(u64);
        impl Dice {
            fn next(&mut self) -> u64 {
                self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
                let mut z = self.0;
                z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
                z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
                z ^ (z >> 31)
            }
            /// One of `n`.
            fn of(&mut self, n: u64) -> u64 {
                self.next() % n
            }
        }
        const ENDS: [i32; 10] = [i32::MIN, i32::MIN + 1, i32::MAX, i32::MAX - 1, 0, -1, 1, i32::MAX / 2, i32::MIN / 2, 1 << 30];
        let mut d = Dice(0x2590_0259);
        let (mut s, mut tree) = (Scratch::new(), Vec::new());
        let (mut marked, mut refused, mut read) = (0, 0, 0);
        for round in 0..4000 {
            let lod = [0, 0, 0, 0, 1, 2, 5, 8][d.of(8) as usize];
            // A sector in the air, one at the ground, one far off and below zero.
            let [sx, sy, sz] = [[0, 10 >> lod, 0], [0, 0, 0], [-3, 2, -(1 << 20) >> lod]][d.of(3) as usize];
            let low = [sx, sy, sz].map(|v| (v as i64 * SIDE as i64) << lod);
            // A few cells of the sector that this round's edits crowd into, in the world's cells.
            let hot: Vec<[i64; 3]> = (0..3).map(|_| low.map(|v| v + (d.of(64) << lod) as i64)).collect();
            let wide = 1u64 << lod;
            let mut words = Vec::new();
            for _ in 0..1 + d.of(6) {
                let tag = [0, 1, 1, 2, 3, 3, 3, 4, 4, 4, 5, -1][d.of(12) as usize];
                let per: i64 = match tag { 3 => 4, 4 => 8, _ => 1 };
                let place = |d: &mut Dice, axis: usize| -> i32 {
                    match d.of(20) {
                        0 => ENDS[d.of(10) as usize],
                        1 => d.next() as i32,
                        2..=4 => ((low[axis] + d.of(96 * wide) as i64 - 16 * wide as i64) * per) as i32,
                        _ => (hot[d.of(3) as usize][axis] * per + d.of(3 * per as u64 * wide) as i64 - per) as i32,
                    }
                };
                let kind = |d: &mut Dice| match d.of(4) { 0 => d.next() as i32, 1 => 0, 2 => 0x0509 + d.of(3) as i32, _ => 0x0340 + d.of(16) as i32 };
                if tag == 0 {
                    let radius = match d.of(10) { 0 => ENDS[d.of(10) as usize], 1 => d.next() as i32, _ => d.of(6 * wide) as i32 };
                    words.extend([0, place(&mut d, 0), place(&mut d, 1), place(&mut d, 2), radius, kind(&mut d)]);
                    continue;
                }
                let rows = match d.of(12) { 0 => 0, 1 => 300, _ => 1 + d.of(24) } as i32;
                words.extend([tag, match d.of(40) { 0 => -1, 1 => rows + 1, 2 => i32::MAX, _ => rows }]);
                for _ in 0..rows {
                    let x0 = place(&mut d, 0);
                    let x1 = match d.of(8) { 0 => place(&mut d, 0), 1 => x0.wrapping_add(d.of(70 * per as u64 * wide) as i32), _ => x0.wrapping_add(1 + d.of(2 * per as u64 * wide) as i32) };
                    words.extend([x0, x1, place(&mut d, 1), place(&mut d, 2), kind(&mut d)]);
                }
            }
            if d.of(10) == 0 {
                words.truncate(d.of(words.len() as u64 + 1) as usize);
            }
            let edits = read_edits(&words);
            read += edits.len();
            for e in &edits {
                bodies::reach(e);
            }
            scratch::merged(&edits, lod, [low[0] as i32, (low[0] as i32).wrapping_add((SIDE as i32) << lod)], [low[2] as i32, (low[2] as i32).wrapping_add((SIDE as i32) << lod)]);
            s.finer = round % 8 != 7;
            let whole = sector(&mut s, sx, sy, sz, lod, &edits, &mut tree);
            sane(&s, &tree, whole);
            marked += s.cells.iter().filter(|&&k| k & FINE != 0).count();
            refused += s.refused;
        }
        // The edits met: there were cells of finer cells, and edits refused where the switch was off.
        assert!(read > 8000 && marked > 20000 && refused > 500, "{read} edits read, {marked} cells of finer cells, {refused} refused");
    }

    /// A grapple's rope let go by the page (#412, combat-tools.ts `jointsRemove`): it leaves the live solver, the
    /// count drops, the bodies it held wake, and asking again (or for a joint never made) removes nothing.
    #[test]
    fn joints_remove_drops_a_rope_and_wakes_what_it_held() {
        world_forget();
        assert_eq!(joints_remove(1), 0, "with no solver there is nothing to remove");
        assert!(INSTANCE.with_borrow(|i| i.bodies.is_none()), "removing nothing makes no solver");
        let g = ground_at(700, 4070);
        let y0 = (g + 90) as f32;
        let wood = kinds::kind(kinds::WOOD, kinds::OWN) as u32;
        assert!(bodies_throw(700.0, y0, 4070.0, 0.0, 0.0, 0.0, 3, wood) > 0);
        let rope = joints_add_rope(0, 1, 700.0, y0 + 10.0, 4070.0, 700.0, y0, 4070.0, 12.0, 50_000.0);
        let other = joints_add_rope(0, 1, 704.0, y0 + 10.0, 4070.0, 700.0, y0, 4070.0, 12.0, 50_000.0);
        assert!(rope != 0 && other != 0 && rope != other);
        let active_joints = || INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.active_count()));
        assert_eq!(active_joints(), 2);
        let asleep = |set: Option<bool>| {
            INSTANCE.with_borrow_mut(|i| {
                let b = i.bodies.as_mut().unwrap().list.iter_mut().find(|b| b.id == 1).unwrap();
                if let Some(s) = set {
                    b.asleep = s;
                }
                b.asleep
            })
        };
        asleep(Some(true));
        assert_eq!(joints_remove(rope), 1, "a live rope is removed");
        assert_eq!(active_joints(), 1, "the count drops by one, the other rope kept");
        assert!(!asleep(None), "the body the rope held is woken");
        assert_eq!(joints_remove(rope), 0, "a rope already removed is not removed again");
        assert_eq!(joints_remove(9_999), 0, "a joint never made is not removed");
        assert_eq!(joints_set_winch(rope, 5.0), 0, "a removed rope has no winch");
        world_forget();
    }

    /// The Cleave, holding and letting go, poses and plastic welds through the wasm exports (#226).
    #[test]
    fn wasm_abi_cleave_capture_pose_and_plastic_weld_exports() {
        world_forget();
        let g = ground_at(700, 4070);
        let y0 = (g + 120) as f32;
        let wood = kinds::kind(kinds::WOOD, kinds::OWN) as u32;
        assert!(bodies_throw(700.0, y0, 4070.0, 0.0, 0.0, 0.0, 3, wood) > 0);
        assert!(bodies_throw(760.0, y0, 4070.0, 0.0, 0.0, 0.0, 3, wood) > 0);
        // Body 1 welded to the world five cells to its side, with a tiny yield: its own weight bends it.
        // Places as the words hold them, in the world's cells: `b.pos` is counted from the origin (#321).
        let (pos, rot) = INSTANCE.with_borrow(|i| {
            let bodies = i.bodies.as_ref().unwrap();
            let b = bodies.list.iter().find(|b| b.id == 1).unwrap();
            (bodies.origin.told(b.pos), b.rot)
        });
        assert_eq!(rot, [0.0, 0.0, 0.0, 1.0]);
        // (body 1 is unturned: its local offset to the anchor is the world one)
        let anchor = [pos[0] - 5.0, pos[1], pos[2]];
        let weld = joints_add_fixed(0, 1, anchor[0], anchor[1], anchor[2], -5.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0);
        assert!(weld > 0);
        assert_eq!(joints_add_fixed(0, 999, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0), 0, "a missing body makes no weld");
        let joint_bend = |id| INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(-1.0, |b| b.joint_bend(id)));
        assert_eq!(joint_bend(weld), 0.0);
        for _ in 0..20 {
            bodies_advance(1.0 / 60.0);
        }
        assert!(joint_bend(weld) > 0.01, "the live solver must bend a plastic weld past its yield: {}", joint_bend(weld));
        assert_eq!(joint_bend(9999), -1.0);

        // Body 2 is taken and flung; the jointed one is left alone.
        assert_eq!(bodies_capture_orbit(730.0, y0, 4070.0, 100.0, 10), 1);
        assert_eq!(bodies_hang_tick(0.1), 0, "nothing hangs from a Cleave yet");
        assert_eq!(bodies_capture_fling(0.0, 0.0, 0.0, 40.0), 1);
        bodies_advance(1.0 / 60.0);
        let v = INSTANCE.with_borrow(|i| i.bodies.as_ref().unwrap().list.iter().find(|b| b.id == 2).unwrap().vel);
        assert!(v[0].abs() + v[2].abs() > 10.0, "a flung body is let go moving: {v:?}");

        // A pose put from outside.
        assert_eq!(bodies_set_pose(2, 760.0, y0 + 10.0, 4070.0, 0.0, 0.0, 0.0, 1.0, 1.0, 2.0, 3.0, 0.0, 0.0, 0.0), 1);
        assert_eq!(bodies_set_pose(999, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0), 0);
        let b2 = INSTANCE.with_borrow(|i| {
            let bodies = i.bodies.as_ref().unwrap();
            let b = bodies.list.iter().find(|b| b.id == 2).unwrap();
            (bodies.origin.told(b.pos), b.vel, b.asleep)
        });
        assert_eq!(b2, ([760.0, y0 + 10.0, 4070.0], [1.0, 2.0, 3.0], false));

        // A cut through the empty air high over the street cuts nothing and lifts nothing.
        let words = bodies_cleave(700.0, y0 + 300.0, 4070.0, 0.0, 1.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.5, 40.0, 1.0, 0.0, 0.0);
        assert_eq!(words, 0);
        assert_eq!(bodies_cleft_cells(), 0, "a cut through the air frees nothing");
        world_forget();
    }

    /// End-to-end verification of every new systemic WASM `extern "C"` export:
    /// carving, environment, hinges, ropes/winches, ragdolls + POSE output, ballistics, shockwaves, and laser beams.
    #[test]
    fn wasm_abi_systemic_exports_end_to_end() {
        world_forget();
        let g = ground_at(700, 4070);
        let y0 = g + 90;

        // 1. Environment switch (`bodies_set_env`).
        bodies_set_env(1, (g + 40) as f32, 0.25);

        // 2. Spawn a 6x6x6 wood block via `living_spawn` + `living_end` (or `bodies_throw`) and carve it.
        let throw_words = bodies_throw(700.0, y0 as f32, 4070.0, 0.0, 0.0, 0.0, 3, kinds::kind(kinds::WOOD, kinds::OWN) as u32);
        assert!(throw_words > 0);
        // First body ID is 1.
        let carve_s = bodies_carve_sphere(1, 700.0, y0 as f32, 4070.0, 1.5);
        assert!(carve_s > 0, "bodies_carve_sphere must emit output records");
        let carve_c = bodies_carve_capsule(1, 698.0, y0 as f32, 4070.0, 702.0, y0 as f32, 4070.0, 0.8);
        assert!(carve_c > 0, "bodies_carve_capsule must emit output records");
        let carve_p = bodies_carve_plane(1, 700.0, (y0 + 1) as f32, 4070.0, 0.0, 1.0, 0.0, 1.2);
        assert!(carve_p > 0, "bodies_carve_plane must emit output records");

        // 3. Joints: hinge, rope, winch, count, and world-edit anchor invalidation.
        let edit_words = [1, 1, 710, 711, y0, 4070, kinds::kind(kinds::CONCRETE, kinds::OWN) as i32];
        unsafe {
            let ptr = edits_room(edit_words.len());
            std::ptr::copy_nonoverlapping(edit_words.as_ptr(), ptr, edit_words.len());
        }
        world_edit(-1);
        assert_ne!(world_kind(710, y0, 4070), 0);

        let j_hinge = joints_add_hinge(0, 1, 700.0, y0 as f32, 4070.0, 0.0, 1.0, 0.0, 710, y0, 4070);
        let j_rope = joints_add_rope(0, 1, 700.0, (y0 + 10) as f32, 4070.0, 700.0, y0 as f32, 4070.0, 12.0, 50_000.0);
        assert_ne!(j_hinge, 0);
        assert_ne!(j_rope, 0);
        let active_joints = || INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.active_count()));
        assert_eq!(active_joints(), 2);
        assert_eq!(joints_set_winch(j_rope, 5.0), 1);
        assert_eq!(joints_set_winch(j_hinge, 5.0), 0, "winch only applies to distance/rope joints");

        // Clear the hinge's world voxel via `world_edit` -> hinge snaps immediately.
        let clear_words = [1, 1, 710, 711, y0, 4070, 0];
        unsafe {
            let ptr = edits_room(clear_words.len());
            std::ptr::copy_nonoverlapping(clear_words.as_ptr(), ptr, clear_words.len());
        }
        world_edit(-1);
        assert_eq!(active_joints(), 1, "world_edit removing anchor cell must snap hinge");

        // 4. Ragdoll spawn, hit, count, and POSE record emitted by `bodies_advance`.
        let rid = ragdoll_spawn(720.0, y0 as f32, 4070.0, 0.0);
        assert_ne!(rid, 0);
        assert_eq!(INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ragdolls.len())), 1);
        assert_eq!(ragdoll_hit(rid, ragdoll::BoneId::Chest as u32, 120.0, 0.0, 0.0, 0.0), 1);

        // 5. Ballistics, shockwave, and thermal beam exports.
        let pid = ballistics_fire(1, 705.0, (y0 + 10) as f32, 4070.0, 1.0, 0.0, 0.0);
        assert_ne!(pid, 0);
        let waves = shockwave_blast(715.0, (y0 + 5) as f32, 4070.0, 20.0, 300.0, 8);
        assert_eq!(waves, 1);
        let segs = beams_fire(705.0, (y0 + 5) as f32, 4070.0, 1.0, 0.0, 0.0, 150.0, 0.05);
        assert!(segs >= 1);

        let n_words = bodies_advance(1.0 / 60.0);
        assert!(n_words > 0);
        let out = unsafe { std::slice::from_raw_parts(bodies_words(), n_words) };
        let mut saw_pose = false;
        let mut idx = 0;
        while idx < out.len() {
            let tag = out[idx];
            let len = out[idx + 1] as usize;
            if tag == bodies::POSE && len == 18 && out[idx + 2] == rid {
                saw_pose = true;
            }
            idx += 2 + len;
        }
        assert!(saw_pose, "bodies_advance must stream POSE (tag 14) record via bodies_words()");

        // Clean up global thread-local state so other tests remain isolated.
        bodies_set_env(0, 0.0, 0.0);
        world_forget();
    }

    #[test]
    fn rubble_tile_sees_slope_crater_and_walls_without_sector_builds() {
        world_forget();
        // The lead's /city 23% slope at (6, 31, 182) m -> (60, 310, 1820) cells.
        let (cx, cz) = (60, 1820);
        let gy = ground_at(cx, cz);
        let (n, step) = (64i32, 4i32);
        let (x0, z0) = (cx - (n / 2) * step, cz - (n / 2) * step);
        let from_y = gy + 10;

        // 1. Cold unedited tile: matches ground/buildings and builds ZERO 64³ sectors.
        let ptr = rubble_tile(x0, z0, step, n, from_y, 96, 64);
        let tile = unsafe { std::slice::from_raw_parts(ptr, (n * n) as usize) }.to_vec();
        let center_idx = ((n / 2) * n + (n / 2)) as usize;
        assert!((tile[center_idx] - (gy + 1) as f32).abs() <= 2.0, "center street height {} vs ground {}", tile[center_idx], gy + 1);
        assert_eq!(core_mem_stat(6), 0, "rubble_tile must build zero 64³ sectors on cold tiles");

        // 2. Apply a radius-20 blast crater at (cx, gy, cz) via world_edit and verify rubble_tile sees the crater!
        let blast_words = [0i32, cx, gy, cz, 20, 0];
        let room = edits_room(blast_words.len());
        unsafe { std::ptr::copy_nonoverlapping(blast_words.as_ptr(), room, blast_words.len()) };
        world_edit(-1);
        let ptr2 = rubble_tile(x0, z0, step, n, from_y, 96, 64);
        let tile2 = unsafe { std::slice::from_raw_parts(ptr2, (n * n) as usize) }.to_vec();
        let drop = tile[center_idx] - tile2[center_idx];
        assert!(drop >= 10.0, "fresh radius-20 blast crater must drop center height by >= 10 cells, got {drop}");
        assert_eq!(core_mem_stat(6), 0, "rubble_tile must still build zero 64³ sectors with a fresh crater");

        // 3. Adjacent house wall (on Block::Homes beside a street): marks tall walls above from_y + 500.
        let (wx, wz) = (180, 180); // inside lot 0, row 0 of block (0, 0)
        let wgy = ground_at(wx, wz);
        let ptr3 = rubble_tile(wx - 128, wz - 128, step, n, wgy + 10, 96, 64);
        let tile3 = unsafe { std::slice::from_raw_parts(ptr3, (n * n) as usize) }.to_vec();
        let wall_samples = tile3.iter().filter(|&&h| h >= (wgy + 10 + 500) as f32).count();
        let street_samples = tile3.iter().filter(|&&h| h < (wgy + 60) as f32).count();
        assert!(wall_samples > 100 && street_samples > 100, "tile near buildings must distinguish walls ({wall_samples}) from streets ({street_samples})");

        world_forget();
    }

    #[test]
    fn mover_reports_executed_rigid_body_substeps() {
        world_forget();
        let _ = living_figure(700, ground_at(700, 4070) + 30, 4070, 4, 14, 3);
        let _ = bodies_advance(bodies::STEP * 0.5);
        assert_eq!(bodies_last_steps(), 0);
        let _ = bodies_advance(bodies::STEP * 1.75);
        assert_eq!(bodies_last_steps(), 2);
        let _ = bodies_flush();
        assert_eq!(bodies_last_steps(), 0);
        world_forget();
    }

    #[test]
    fn wasm_hang_tick_preserves_words_across_flush_and_reports_last_dt() {
        world_forget();
        let g = ground_at(700, 4070);
        // Build a concrete tower [700..750, g..g+160, 4070..4120] and slice horizontally at g+60.
        let mut runs: Vec<i32> = Vec::new();
        for y in g..g + 160 {
            for z in 4070..4120 {
                if z < 4074 || z >= 4116 {
                    runs.extend([700, 750, y, z, kinds::kind(kinds::CONCRETE, kinds::OWN) as i32]);
                } else {
                    runs.extend([700, 704, y, z, kinds::kind(kinds::CONCRETE, kinds::OWN) as i32]);
                    runs.extend([746, 750, y, z, kinds::kind(kinds::CONCRETE, kinds::OWN) as i32]);
                }
            }
        }
        let mut words = Vec::with_capacity(2 + runs.len());
        words.push(1);
        words.push((runs.len() / 5) as i32);
        words.extend_from_slice(&runs);
        let room = edits_room(words.len());
        unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), room, words.len()) };
        world_edit(-1);

        let (c, s) = (0.9f32.cos(), 0.9f32.sin());
        let _ = bodies_cleave(550.0, (g + 60) as f32, 4095.0, 0.0, 1.0, 0.0, c, 0.0, -s, s, 0.0, c, 1.8, 450.0, 0.0, 0.0, 0.0);
        assert!(bodies_hanging() > 0, "cleave must queue hang/lift work");

        let mut saw_born = false;
        let mut saw_edit = false;
        for _ in 0..80 {
            let _ = bodies_hang_tick(1.0 / 60.0);
            let n = bodies_flush();
            let out = unsafe { std::slice::from_raw_parts(bodies_words(), n) };
            let mut idx = 0;
            while idx + 2 <= out.len() {
                let (tag, len) = (out[idx], out[idx + 1] as usize);
                if tag == bodies::BORN { saw_born = true; }
                if tag == bodies::EDIT || tag == bodies::EDIT_BOXES { saw_edit = true; }
                idx += 2 + len;
            }
            if saw_born && saw_edit {
                break;
            }
        }
        assert!(saw_born && saw_edit, "bodies_hang_tick records must ride out through bodies_flush (born={saw_born}, edit={saw_edit})");
        assert_eq!(bodies_last_dt(), 0.0, "bodies_flush must report last_dt == 0.0");

        let _ = bodies_advance(0.5);
        let stepped = bodies_last_dt();
        let dropped = bodies_last_dropped_dt();
        assert!((stepped + dropped - 0.5).abs() < 1e-4, "last_dt {stepped} + last_dropped_dt {dropped} must add up to the 0.5 s asked");
        assert!((stepped - 0.1).abs() < 1e-4 || (stepped - 0.025).abs() < 1e-4, "bodies_advance must report clamped last_dt, got {stepped}");
        world_forget();
    }

    #[test]
    fn eqs_exports_respect_world_budget() {
        let reset_budget = || {
            world_forget();
            INSTANCE.with_borrow_mut(|i| {
                i.budget = None;
                i.keep_limit = None;
            });
        };
        let check_budget = |label: &str| {
            INSTANCE.with_borrow(|i| {
                let b = i.bodies.as_ref().unwrap_or_else(|| panic!("{label}: bodies not created"));
                assert_eq!(b.ground.keep_limit(), 12, "{label}: keep_limit must follow world_budget");
                assert_eq!(b.tier, bodies::Tier::Phone, "{label}: tier must follow world_budget");
                assert_eq!(b.max_bodies, 37, "{label}: max_bodies must follow world_budget");
                assert_eq!(b.max_fires, 9, "{label}: max_fires must follow world_budget");
            });
        };

        #[cfg(feature = "test-ffi")]
        {
            // 4. eqs_find_cover
            reset_budget();
            world_budget(2, 12, 37, 9);
            let _ = eqs_find_cover(60.0, 10.0, 1820.0, 100.0, 10.0, 1820.0, 40.0);
            check_budget("eqs_find_cover");

            // 5. eqs_find_shelter
            reset_budget();
            world_budget(2, 12, 37, 9);
            let _ = eqs_find_shelter(60.0, 10.0, 1820.0, 40.0);
            check_budget("eqs_find_shelter");

            // 6. eqs_find_vantage
            reset_budget();
            world_budget(2, 12, 37, 9);
            let _ = eqs_find_vantage(60.0, 10.0, 1820.0, 100.0, 10.0, 1820.0, 10.0, 40.0);
            check_budget("eqs_find_vantage");
        }

        reset_budget();
    }

    #[cfg(feature = "offline-tools")]
    #[test]
    fn hero_faces_rejects_nonpositive_and_oversized_volumes() {
        landmarks::clear();
        // Load a small synthetic LND1 landmark pack (zero hardcoded SF landmarks in core.wasm).
        let mut cells = [0u16; 64];
        cells[0] = kinds::kind(kinds::CONCRETE, kinds::grey(4));
        cells[1] = kinds::kind(kinds::CONCRETE, kinds::grey(4));
        let pack = landmarks::LandmarkPack {
            id: 99,
            flags: landmarks::FLAG_OWNS_ALL,
            reach: [-10.0, 0.0, -10.0, 10.0, 20.0, 10.0],
            night: [0.0; 12],
            volumes: vec![landmarks::LandmarkVolume::from_bricks(4, [([0, 0, 0], cells)])],
            owns_grid: None,
            surface_grid: None,
            tread_grid: None,
            mask_grid: None,
            decks: Vec::new(),
            shapes: None, house: None,
        };
        assert_eq!(landmarks::load(&pack.encode_lnd1()), 1);
        // Non-positive dimensions or step must return 0 cleanly.
        assert_eq!(hero_faces(99, 0, -5, 0, -5, 10, 10, 10), 0);
        assert_eq!(hero_faces(99, -10, -5, 0, -5, 10, 10, 10), 0);
        assert_eq!(hero_faces(99, 10, 0, 0, 0, 0, 4, 4), 0);
        assert_eq!(hero_faces(99, 10, 0, 0, 0, -4, 4, 4), 0);
        assert_eq!(hero_faces(99, 10, 0, 0, 0, 4, -4, 4), 0);
        assert_eq!(hero_faces(99, 10, 0, 0, 0, 4, 4, -4), 0);
        // Oversized volume: (512+2)^3 = 135,796,744 > MAX_HERO_FACE_CELLS (67,108,864) must return 0 without allocating.
        assert_eq!(hero_faces(99, 10, -10, 0, -10, 512, 512, 512), 0);
        // Valid streamed landmark pack must emit faces.
        let r = landmarks::reach(99).expect("streamed landmark reach");
        let s = 4.0 * 0.1;
        let u0 = (r[0] / s).floor() as i32;
        let y0 = (r[1] / s).floor() as i32;
        let w0 = (r[2] / s).floor() as i32;
        let nu = (r[3] / s).ceil() as i32 - u0;
        let ny = (r[4] / s).ceil() as i32 - y0;
        let nw = (r[5] / s).ceil() as i32 - w0;
        assert!(hero_faces(99, 4, u0, y0, w0, nu, ny, nw) > 0, "streamed landmark must emit faces");
        landmarks::clear();
    }

    #[test]
    fn bay_mutators_invalidate_make_finer_cache() {
        bay::clear();
        world_forget();
        let finer_of = || INSTANCE.with_borrow(|i| i.finer_of);

        // Town mode: populate finer_of cache on a sector containing ground.
        let gy = ground_at(16, 16);
        let sy = gy.div_euclid(tree::SIDE as i32);
        let town_words = make_finer(0, sy * 2, 0, 1);
        assert!(town_words > 0, "town ground sector must produce non-empty finer tree");
        assert_eq!(finer_of(), Some([0, sy, 0]));

        // 1. bay_begin invalidates cache and changes make_finer output (Bay with no packs is empty).
        bay_begin();
        assert_eq!(finer_of(), None, "bay_begin must invalidate finer_of");
        let bay_empty_words = make_finer(0, sy * 2, 0, 1);
        assert_ne!(bay_empty_words, town_words, "make_finer must not serve stale town cells after bay_begin");

        // 2..8. Every other bay_* state mutator invalidates finer_of.
        let check_invalidation = |name: &str, f: &dyn Fn()| {
            let _ = make_finer(0, sy * 2, 0, 1);
            assert!(finer_of().is_some(), "{name}: setup should populate finer_of");
            f();
            assert_eq!(finer_of(), None, "{name} must invalidate finer_of");
        };
        check_invalidation("bay_load", &|| { let _ = bay_load(); });
        check_invalidation("bay_drop", &|| { let _ = bay_drop(0, 0, 16); });
        check_invalidation("bay_marks", &|| { let _ = bay_marks(); });
        check_invalidation("bay_kerbs", &|| { let _ = bay_kerbs(); });
        check_invalidation("bay_bridges", &|| { let _ = bay_bridges(); });
        check_invalidation("bay_hero", &|| { let _ = bay_hero(0, 0, 0, 0, 0); });
        check_invalidation("bay_landmarks", &|| { bay_landmarks(0); });
        check_invalidation("bay_style", &|| { bay_style(1); });
        #[cfg(feature = "offline-tools")]
        check_invalidation("bay_roofs", &|| { bay_roofs(0); });

        bay_landmarks(1);
        bay_style(1);
        #[cfg(feature = "offline-tools")]
        bay_roofs(1);
        bay::clear();
        world_forget();
    }

    #[test]
    fn bay_style_defaults_on_and_toggling_bumps_gen() {
        assert!(bay::is_style_c(), "a fresh core must use Style C");
        bay_style(0);
        assert!(!bay::is_style_c(), "bay_style(0) must disable Style C flag");
        let gen0 = bay::pack_gen();
        bay_style(1);
        assert!(bay::is_style_c(), "bay_style(1) must enable Style C flag");
        assert_ne!(bay::pack_gen(), gen0, "bay_style must bump pack_gen");
        let gen1 = bay::pack_gen();
        bay_style(-3);
        assert!(bay::is_style_c(), "any non-zero bay_style input must enable Style C");
        assert_ne!(bay::pack_gen(), gen1, "bay_style must bump pack_gen on every call");
    }

    #[test]
    fn read_edits_parses_tag_5_boxes_and_unknown_tag_as_runs() {
        let concrete = kinds::kind(kinds::CONCRETE, kinds::OWN) as i32;
        let words = [
            5, 1, 10, 20, 5, 15, 30, 40, concrete, // Edit::Boxes (tag 5)
            99, 1, 1, 4, 2, 3, concrete,            // unknown tag -> Edit::Runs
        ];
        let edits = read_edits(&words);
        assert_eq!(edits.len(), 2);
        match &edits[0] {
            Edit::Boxes(boxes) => {
                assert_eq!(boxes.len(), 1);
                assert_eq!((boxes[0].x0, boxes[0].x1, boxes[0].y0, boxes[0].y1, boxes[0].z0, boxes[0].z1), (10, 20, 5, 15, 30, 40));
                assert_eq!(boxes[0].kind, concrete as tree::Kind);
            }
            _ => panic!("expected Edit::Boxes"),
        }
        assert!(matches!(&edits[1], Edit::Runs(r) if r.len() == 1));
        // Truncated tag 5 is ignored cleanly.
        assert!(read_edits(&[5, 1, 10, 20, 5]).is_empty());
        assert!(read_edits(&[5, -1, 0, 0, 0, 0, 0, 0, 0]).is_empty());
    }

    #[test]
    fn solid_box_is_refused_where_its_far_corner_is_not_a_cell() {
        // The first call of a fresh instance makes the solver it asks.
        assert!(!world_solid_box(0, 0, 0, 1, 2, 2, 2).is_null());
        for (at, step, n) in [(i32::MAX - 1, 1, 4), (0, i32::MAX, 3), (i32::MIN, i32::MAX, 4), (0, 1, u32::MAX), (0, i32::MAX, u32::MAX), (0, 0, 2), (0, -1, 2), (0, 1, 0)] {
            assert!(world_solid_box(at, 0, 0, step, n, 1, 1).is_null(), "x {at} step {step} n {n}");
            assert!(world_solid_box(0, at, 0, step, 1, n, 1).is_null(), "y {at} step {step} n {n}");
            assert!(world_solid_box(0, 0, at, step, 1, 1, n).is_null(), "z {at} step {step} n {n}");
        }
    }

    #[test]
    fn rubble_tile_preserves_same_edit_run_order() {
        world_forget();
        let (cx, cz) = (60, 1820);
        let gy = ground_at(cx, cz);
        let concrete = kinds::kind(kinds::CONCRETE, kinds::OWN) as i32;

        // Part A: Same-edit overlapping runs must preserve last-write-wins order (stable sort).
        // Build > 64 run hits across multiple samples so an unstable sort partitions and reorders equal (s, ord) keys.
        let (n, step) = (16i32, 4i32);
        let (x0, z0) = (cx, cz);
        let y_test = gy + 6;
        let from_y = gy + 16;
        let mut runs: Vec<i32> = Vec::new();
        // First write solid on every sample along row j=0..4, then overwrite alternating samples in reverse order.
        for j in 0..8i32 {
            for i in 0..8i32 {
                let x = x0 + i * step;
                let z = z0 + j * step;
                // Write solid first, then air last for even (i+j), and air first then solid last for odd (i+j).
                let first_k = if (i + j) % 2 == 0 { concrete } else { 0 };
                runs.extend([x, x + 1, y_test, z, first_k]);
            }
        }
        for j in (0..8i32).rev() {
            for i in (0..8i32).rev() {
                let x = x0 + i * step;
                let z = z0 + j * step;
                let last_k = if (i + j) % 2 == 0 { 0 } else { concrete };
                runs.extend([x, x + 1, y_test, z, last_k]);
            }
        }
        let mut words = Vec::with_capacity(2 + runs.len());
        words.push(1);
        words.push((runs.len() / 5) as i32);
        words.extend_from_slice(&runs);
        let room = edits_room(words.len());
        unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), room, words.len()) };
        world_edit(-1);

        let ptr = rubble_tile(x0, z0, step, n, from_y, 32, 16);
        let tile = unsafe { std::slice::from_raw_parts(ptr, (n * n) as usize) }.to_vec();
        for j in 0..8usize {
            for i in 0..8usize {
                let h = tile[j * (n as usize) + i];
                if (i + j) % 2 == 0 {
                    assert!(
                        h < (y_test + 1) as f32,
                        "sample ({i},{j}) had solid then air in same edit; last-write-wins must be air (< {}), got {h}",
                        y_test + 1
                    );
                } else {
                    assert_eq!(
                        h,
                        (y_test + 1) as f32,
                        "sample ({i},{j}) had air then solid in same edit; last-write-wins must be solid ({}), got {h}",
                        y_test + 1
                    );
                }
            }
        }

        world_forget();
    }

    #[test]
    fn rubble_tile_deep_crater_floor_clamps_to_y_lo() {
        world_forget();
        let (cx, cz) = (60, 1820);
        let gy = ground_at(cx, cz);

        // Deep crater emptying y_lo..=from_y must not snap back up to pre-crater ground_top,
        // while unblasted ground below y_lo still returns ground_top.
        let depth = 12i32;
        let crater_from_y = gy + 4;
        let y_lo = crater_from_y - depth; // gy - 8, well below gy
        let carve = [5, 1, cx - 2, cx + 3, gy - 30, gy + 10, cz - 2, cz + 3, 0];
        let room = edits_room(carve.len());
        unsafe { std::ptr::copy_nonoverlapping(carve.as_ptr(), room, carve.len()) };
        world_edit(-1);

        let ptr_crater = rubble_tile(cx, cz, 4, 4, crater_from_y, depth, 16);
        let h_crater = unsafe { *ptr_crater };
        assert_eq!(
            h_crater, y_lo as f32,
            "deep crater emptying y_lo..=from_y must return y_lo ({y_lo}), not snap up to pre-crater ground ({gy}), got {h_crater}"
        );

        // Complementary case: unblasted deep ground below y_lo still returns ground_top.
        world_forget();
        let high_from_y = gy + 40;
        let high_y_lo = high_from_y - depth; // gy + 28 > ground_top
        // Touch the column with an air box inside [high_y_lo..high_from_y] so the dirty path runs.
        let noop_air = [5, 1, cx - 2, cx + 3, high_y_lo + 1, high_y_lo + 4, cz - 2, cz + 3, 0];
        let room = edits_room(noop_air.len());
        unsafe { std::ptr::copy_nonoverlapping(noop_air.as_ptr(), room, noop_air.len()) };
        world_edit(-1);

        let ptr_high = rubble_tile(cx, cz, 4, 4, high_from_y, depth, 16);
        let h_high = unsafe { *ptr_high };
        assert!(
            h_high <= (gy + 2) as f32 && h_high < high_y_lo as f32,
            "unblasted deep ground below y_lo ({high_y_lo}) must return ground_top (~{}), got {h_high}",
            gy + 1
        );
        world_forget();
    }

    #[test]
    fn nav_syncs_solver_edits_before_world_edit_blast_and_dirty_count() {
        let (ax, az) = (60, 1820);
        let (bx, bz) = (2060, 1820); // far away, uncached tile
        let gy_a = ground_at(ax, az);
        let gy_b = ground_at(bx, bz);
        let push_solver_edit_at_a = || {
            INSTANCE.with_borrow_mut(|i| {
                let b = moving(i);
                b.ground.push(
                    Edit::Ball { centre: [ax, gy_a, az], radius: 4, kind: kinds::kind(kinds::CONCRETE, kinds::OWN) },
                    false,
                    None,
                );
            });
        };

        // 1. nav_dirty_count() must sync pending solver-generated edits immediately.
        world_forget();
        assert!(nav_bake_area(ax as f32, az as f32, 0, 4) > 0);
        assert_eq!(nav_dirty_count(), 0);
        push_solver_edit_at_a();
        assert!(
            nav_dirty_count() > 0,
            "nav_dirty_count must sync solver-generated ground edits before reporting count"
        );

        // 2. world_edit at distant uncached tile B must NOT skip prior solver edit at cached tile A.
        world_forget();
        assert!(nav_bake_area(ax as f32, az as f32, 0, 4) > 0);
        assert_eq!(nav_dirty_count(), 0);
        push_solver_edit_at_a();
        let edit_b = [0, bx, gy_b, bz, 4, 0];
        let room = edits_room(edit_b.len());
        unsafe { std::ptr::copy_nonoverlapping(edit_b.as_ptr(), room, edit_b.len()) };
        world_edit(-1);
        assert!(
            nav_dirty_count() > 0,
            "world_edit must sync prior solver edits before advancing seen_edits"
        );

        // 3. bodies_blast at distant uncached tile B must NOT skip prior solver edit at cached tile A.
        world_forget();
        assert!(nav_bake_area(ax as f32, az as f32, 0, 4) > 0);
        assert_eq!(nav_dirty_count(), 0);
        push_solver_edit_at_a();
        let _ = bodies_blast(bx, gy_b, bz, 4, -1, 0);
        assert!(
            nav_dirty_count() > 0,
            "bodies_blast must sync prior solver edits before advancing seen_edits"
        );

        world_forget();
    }
    /// A Bay tile that lands on a page core (#398 box 4, mover.ts and main.ts `setTaken`): with no solver yet,
    /// `world_regrow` makes none; with one, it forgets the sectors it kept over those columns and wakes what sleeps
    /// there.
    #[test]
    fn world_regrow_makes_no_solver_and_forgets_and_wakes_with_one() {
        world_forget();
        world_regrow(600, 4000, 800, 4150);
        assert!(INSTANCE.with_borrow(|i| i.bodies.is_none()), "a regrow with no solver made one");
        let g = ground_at(700, 4070);
        let (sx, sy, sz) = (700_i32.div_euclid(SIDE as i32), g.div_euclid(SIDE as i32), 4070_i32.div_euclid(SIDE as i32));
        let warmed = INSTANCE.with_borrow_mut(|i| {
            let b = moving(i);
            let s = tree::SIDE as i32;
            let _ = b.ground.region([sx.saturating_mul(s), sy.saturating_mul(s), sz.saturating_mul(s)], [1, 1, 1]);
            b.ground.kept_cells_count()
        });
        assert!(warmed > 0, "the sector the ground's top crosses is kept, of mixed cells");
        let wood = kinds::kind(kinds::WOOD, kinds::OWN) as u32;
        assert!(bodies_throw(700.0, (g + 40) as f32, 4070.0, 0.0, 0.0, 0.0, 3, wood) > 0);
        let asleep = |set: Option<bool>| {
            INSTANCE.with_borrow_mut(|i| {
                let b = i.bodies.as_mut().unwrap().list.iter_mut().find(|b| b.id == 1).unwrap();
                if let Some(s) = set {
                    b.asleep = s;
                }
                b.asleep
            })
        };
        asleep(Some(true));
        let kept = core_mem_stat(5);
        assert!(kept > 0);
        world_regrow(600, 4000, 800, 4150);
        assert!(core_mem_stat(5) < kept, "the kept sector over those columns is forgotten ({kept} -> {})", core_mem_stat(5));
        assert!(!asleep(None), "what slept over those columns is woken");
        world_forget();
    }

    /// Sector pre-warm (#259, `world_warm_sector`): a sector warmed is kept, so a second warm of it makes
    /// nothing new and is quicker than the first, and the keep limit still holds.
    #[cfg(feature = "test-ffi")]
    #[test]
    fn world_warm_sector_keeps_a_sector_and_hits_it_again() {
        world_forget();
        let g = ground_at(700, 4070);
        let (sx, sy, sz) = (700_i32.div_euclid(SIDE as i32), g.div_euclid(SIDE as i32), 4070_i32.div_euclid(SIDE as i32));
        assert_eq!(core_mem_stat(5), 0);
        let t = std::time::Instant::now();
        let first = world_warm_sector(sx, sy, sz);
        let cold = t.elapsed();
        assert_eq!(first, 1, "one mixed sector kept");
        assert_eq!(core_mem_stat(5), 1);
        let t = std::time::Instant::now();
        let again = world_warm_sector(sx, sy, sz);
        let warm = t.elapsed();
        assert_eq!(again, 1, "warming it again keeps nothing more");
        eprintln!("world_warm_sector: cold={cold:?} warm={warm:?}");
        assert!(warm < cold, "a kept sector is a hit: {warm:?} again against {cold:?} the first time");
        world_memory_budget(4);
        for dx in 0..8 {
            world_warm_sector(sx + dx, sy, sz);
        }
        assert!(core_mem_stat(5) <= 4, "warming obeys the keep limit ({} kept)", core_mem_stat(5));
        // (the limit outlives the solver on this thread: put back as it was for the next test)
        INSTANCE.with_borrow_mut(|i| i.keep_limit = None);
        world_forget();
    }

    #[test]
    fn streaming_make_sector_and_merge_rows_match_read_edits_bit_exact() {
        let mut words: Vec<i32> = Vec::new();
        // Mix Ball (fill), Blast, Runs (including straddling empty runs for lod >= 2 `whole` mode), Rows, Boxes, and Fine.
        words.extend([0, 200, 12, 330, 8, kinds::kind(kinds::BRICK, 1) as i32]);
        // Runs spanning multiple sectors in Y/Z + straddling X outside [192..256) on (y=12, z=330).
        // `Edit::Runs` and `Edit::Rows` are sorted by `(y, z, x0)` per the edit contract (`edits.ts`).
        let mut runs1_items: Vec<[i32; 5]> = vec![
            // Two empty runs straddling [192, 256) on same (y, z) to test `whole` gap-fill preservation.
            [180, 186, 12, 330, 0],
            [260, 270, 12, 330, 0],
        ];
        for idx in 0..1600i32 {
            let y = (idx % 160) - 20;
            let z = 310 + ((idx / 160) * 6);
            let x0 = 185 + ((idx * 7) % 80);
            let k = if idx % 4 == 0 { 0 } else { kinds::kind(kinds::WOOD, (idx % 3) as u8) as i32 };
            runs1_items.push([x0, x0 + 3, y, z, k]);
        }
        runs1_items.sort_unstable_by_key(|r| (r[2], r[3], r[0]));
        words.extend([1, runs1_items.len() as i32]);
        for r in &runs1_items {
            words.extend(r);
        }
        // Blast
        words.extend([0, 210, 16, 335, 6, 0]);
        // Boxes (> 512 boxes including partial clearing boxes + filling boxes in the same coarse cell to verify lod > 0 parity)
        let mut box_items: Vec<[i32; 7]> = Vec::new();
        // Two 30%-ish clearing boxes in the same lod=2/3 coarse cell [200..208, 8..16, 328..336], separated by > 512 dummy boxes!
        box_items.push([200, 203, 8, 16, 328, 336, 0]);
        for bi in 0..550i32 {
            let bx = 195 + (bi % 40);
            let bz = 325 + ((bi / 40) % 20);
            let bk = if bi % 3 == 0 { 0 } else { kinds::kind(kinds::CONCRETE, (bi % 2) as u8) as i32 };
            box_items.push([bx, bx + 2, 6, 10, bz, bz + 2, bk]);
        }
        box_items.push([203, 206, 8, 16, 328, 336, 0]);
        box_items.push([200, 208, 8, 16, 328, 336, kinds::kind(kinds::BRICK, 1) as i32]);
        box_items.push([0, 10, 0, 10, 0, 10, 0]); // out-of-sector box
        words.extend([5, box_items.len() as i32]);
        for b in &box_items {
            words.extend(b);
        }
        // Rows (tag 2)
        let mut rows2_items: Vec<[i32; 5]> = Vec::new();
        for idx in 0..400i32 {
            let y = 10 + (idx % 40);
            let z = 320 + ((idx / 40) * 3);
            let x0 = 192 + ((idx * 5) % 60);
            rows2_items.push([x0, x0 + 4, y, z, kinds::kind(kinds::BRICK, 2) as i32]);
        }
        rows2_items.sort_unstable_by_key(|r| (r[2], r[3], r[0]));
        words.extend([2, rows2_items.len() as i32]);
        for r in &rows2_items {
            words.extend(r);
        }
        // Fine (tag 3)
        words.extend([3, 2, 800, 808, 48, 1320, kinds::kind(kinds::BRICK, 3) as i32, 0, 4, 0, 0, kinds::kind(kinds::WOOD, 0) as i32]);
        // Truncated trailing edit to confirm exact truncation handling parity with `read_edits`.
        words.extend([1, 50, 1, 2]);

        let parsed = read_edits(&words);
        for finer_on in [false, true] {
            for lod in 0..=3u32 {
                let side = (SIDE as i32) << lod;
                let (sx, sy, sz) = (200i32.div_euclid(side), 12i32.div_euclid(side), 330i32.div_euclid(side));
                let (mut s_ref, mut s_stream) = (Scratch::new(), Scratch::new());
                s_ref.finer = finer_on;
                s_stream.finer = finer_on;
                let (mut t_ref, mut t_stream) = (Vec::new(), Vec::new());
                let (mut rb, mut bb) = (Vec::new(), Vec::new());
                let w_ref = sector(&mut s_ref, sx, sy, sz, lod, &parsed, &mut t_ref);
                fill_encoded(&mut s_stream, sx, sy, sz, lod, &words, &mut rb, &mut bb);
                let w_stream = tree::encode_fine(&s_stream.cells, &s_stream.fine_of, &s_stream.fine, &mut t_stream);
                assert_eq!(s_stream.refused, s_ref.refused, "finer={finer_on} lod={lod} refused mismatch");
                assert_eq!(s_stream.cells, s_ref.cells, "finer={finer_on} lod={lod} cells mismatch");
                match (w_ref, w_stream) {
                    (Whole::Empty, Whole::Empty) => {}
                    (Whole::Uniform(a), Whole::Uniform(b)) => assert_eq!(a, b),
                    (Whole::Tree(a), Whole::Tree(b)) => {
                        assert_eq!(a, b);
                        assert_eq!(&t_stream[..b], &t_ref[..a], "finer={finer_on} lod={lod} tree words mismatch");
                    }
                    _ => panic!("finer={finer_on} lod={lod} Whole variant mismatch"),
                }
            }
        }
        // Check `merged_encoded` parity across lod 0..=3.
        for lod in 0..=3u32 {
            let (mut rb, mut bb) = (Vec::new(), Vec::new());
            let ref_rows = scratch::merged(&parsed, lod, [192, 256], [320, 384]);
            let enc_rows = merged_encoded(&words, lod, [192, 256], [320, 384], &mut rb, &mut bb);
            assert_eq!(enc_rows, ref_rows, "lod={lod} merged_encoded mismatch");
        }
    }

    #[test]
    fn edits_room_zero_reclaims_scratch_capacity() {
        let _ = edits_room(200_000);
        assert!(core_mem_stat(2) >= 200_000 * 4);
        let _ = edits_room(0);
        assert!(
            core_mem_stat(2) <= 256 * 1024,
            "edits_room(0) must shrink scratch capacity (got {} bytes)",
            core_mem_stat(2)
        );
    }

    #[test]
    fn phone_ground_edits_prunes_distant_runs_and_preserves_balls_and_nearby() {
        world_forget();
        world_budget(2, 8, 48, 1200); // Phone tier

        let push_words = |words: &[i32]| {
            let ptr = edits_room(words.len());
            unsafe {
                std::ptr::copy_nonoverlapping(words.as_ptr(), ptr, words.len());
            }
            world_edit(-1);
        };

        // 1. Place a distant Ball crater at x=0, z=0 (must survive pruning forever).
        push_words(&[0, 32, 32, 32, 8, 0]);

        // 2. Push 18 distant Runs edits (~320 KB each -> ~5.76 MB total > 4 MB phone cap) at x=0..3000.
        let runs_per_edit = 16_000usize;
        let mut buf = Vec::with_capacity(2 + runs_per_edit * 5);
        for batch in 0..18 {
            buf.clear();
            buf.push(1);
            buf.push(runs_per_edit as i32);
            let bx = batch * 100;
            for r in 0..runs_per_edit {
                buf.extend_from_slice(&[bx + (r as i32 % 32), bx + (r as i32 % 32) + 2, 10 + (r as i32 % 16), (r as i32 / 32) % 64, 8]);
            }
            push_words(&buf);
        }

        // 3. Move focus 500 m east (x = 50_000) via nav_bake_area (re-prunes even before any new edit arrives),
        // then add a nearby Runs edit; distant edits must be pruned <= 2 MiB while nearby survives.
        let _ = nav_bake_area(50_000.0, 50_000.0, 1, 1);
        buf.clear();
        buf.push(1);
        buf.push(200);
        for r in 0..200 {
            buf.extend_from_slice(&[50_000 + (r % 20), 50_000 + (r % 20) + 2, 10, 50_000 + (r / 20), 8]);
        }
        push_words(&buf);

        let ground_bytes = core_mem_stat(3);
        let scratch_bytes = core_mem_stat(2);
        assert!(
            ground_bytes <= PHONE_GROUND_EDITS_CAP + 256 * 1024,
            "phone Ground::edits bytes must stay bounded (got {ground_bytes} bytes)"
        );
        assert!(
            scratch_bytes <= 256 * 1024,
            "world_edit must reclaim oversized edits scratch (got {scratch_bytes} bytes)"
        );
        // Verify compaction removed old runs and retained the crater and nearby edit.
        INSTANCE.with_borrow(|i| {
            let b = i.bodies.as_ref().expect("bodies present");
            assert!(b.ground.edits.len() < 6, "distant record metadata must be released");
            assert!(matches!(b.ground.edits[0], Edit::Ball { centre: [32, 32, 32], radius: 8, kind: 0 }));
            assert!(matches!(b.ground.edits.last().unwrap(), Edit::Runs(v) if v.len() == 200), "nearby Runs edit must survive");
        });

        // 3b. Phone nav_bake_area across a multi-tile drive stays bounded <= PHONE_NAV_TILES_CAP (112 vs 512 desktop).
        INSTANCE.with_borrow_mut(|i| i.nav.reset());
        // A crater by the origin, whose tile the drive leaves far behind.
        push_words(&[0, 32, 160, 32, 8, 0]);
        for step in 0..16 {
            let fx = (step * 400) as f32;
            let _ = nav_bake_area(fx, 0.0, 2, 25);
        }
        let tile_count = INSTANCE.with_borrow(|i| i.nav.cache.tile_count());
        assert!(
            tile_count <= PHONE_NAV_TILES_CAP,
            "phone nav_tile_count must stay <= {} (got {})",
            PHONE_NAV_TILES_CAP,
            tile_count
        );
        let origin = (nav::heightfield::world_to_tile(32), nav::heightfield::world_to_tile(32));
        INSTANCE.with_borrow(|i| {
            assert!(i.nav.cache.get(origin).is_none(), "the drive should have evicted the origin tile");
            assert!(i.bodies.as_ref().unwrap().ground.column_edit_y(origin.0, origin.1).is_some(), "the next bake still sees the retained edit after eviction");
        });

        // 4. Desktop tier must NOT prune edits.
        world_forget();
        world_budget(0, 32, 320, 60_000);
        for batch in 0..18 {
            buf.clear();
            buf.push(1);
            buf.push(runs_per_edit as i32);
            let bx = batch * 100;
            for r in 0..runs_per_edit {
                buf.extend_from_slice(&[bx + (r as i32 % 32), bx + (r as i32 % 32) + 2, 10 + (r as i32 % 16), (r as i32 / 32) % 64, 8]);
            }
            push_words(&buf);
        }
        assert!(
            core_mem_stat(3) > PHONE_GROUND_EDITS_CAP,
            "desktop tier must keep all edits unpruned (got {} bytes)",
            core_mem_stat(3)
        );
        world_forget();
        INSTANCE.with_borrow_mut(|i| {
            i.budget = None;
            i.keep_limit = None;
        });
    }

    #[test]
    fn phone_edit_pruning_clears_index_keys_and_boxes() {
        world_forget();
        world_budget(2, 16, 48, 1200);
        let push_words = |words: &[i32]| {
            let ptr = edits_room(words.len());
            unsafe {
                std::ptr::copy_nonoverlapping(words.as_ptr(), ptr, words.len());
            }
            world_edit(-1);
        };
        // Seed 3 Ball craters far away (must stay intact and indexed) + 400 small distant Runs edits
        // across distinct sectors so edit_index_keys > PHONE_GROUND_INDEX_KEYS_CAP even with tiny payloads.
        for k in 0..3 {
            push_words(&[0, 100 + k * 200, 16, 100, 6, 0]);
        }
        for k in 0..400 {
            let x = 3_000 + k * 96;
            let z = 3_000 + (k % 7) * 96;
            push_words(&[1, 1, x, x + 4, 16, z, 8]);
        }
        // Move focus 60 km east and push 4 nearby Runs edits within 160 m.
        let _ = nav_bake_area(60_000.0, 60_000.0, 1, 1);
        for k in 0..4 {
            let x = 60_000 + k * 10;
            push_words(&[1, 1, x, x + 4, 16, 60_000, 8]);
        }
        // Also push an empty PRUNED_WORDS edit (`Rows(vec![])`) and ensure it does not index or misalign.
        push_words(&[2, 0]);

        INSTANCE.with_borrow(|i| {
            let b = i.bodies.as_ref().expect("bodies present");
            assert!(b.ground.edits.len() <= 157, "at least 250 distant rows should be released");
            assert!(
                b.ground.edit_index_keys() <= PHONE_GROUND_INDEX_KEYS_TARGET + 64,
                "phone pruning must clear distant sector_edits/col_edits keys (got {})",
                b.ground.edit_index_keys()
            );
            for edit in &b.ground.edits[..3] {
                assert!(matches!(edit, Edit::Ball { .. }), "craters must survive");
            }
            assert!(!b.ground.edits.iter().any(|e| matches!(e, Edit::Runs(r) | Edit::Rows(r) if r.is_empty())));
            for edit in &b.ground.edits[b.ground.edits.len() - 4..] {
                assert!(matches!(edit, Edit::Runs(r) if r.len() == 1 && r[0].z == 60_000));
            }
        });
        world_forget();
        INSTANCE.with_borrow_mut(|i| {
            i.budget = None;
            i.keep_limit = None;
        });
    }

    #[test]
    fn phone_compaction_keeps_solver_order_and_invalidates_nav() {
        world_forget();
        world_budget(2, 8, 48, 1200);
        world_set_focus(32, 32);
        let old = [32, 200, 32];
        let new = [3200, 200, 32];
        let row = |[x, y, z]: [i32; 3], kind| Edit::Runs(vec![scratch::Run { x0: x, x1: x + 1, y, z, kind }]);
        INSTANCE.with_borrow_mut(|i| {
            let b = moving(i);
            b.ground.push(row(old, 8), true, None);
            b.ground.push(row(new, 8), false, None);
        });
        nav_bake_area(32.0, 32.0, 0, 1);
        assert_eq!(nav_dirty_count(), 0);
        assert_eq!(world_kind(old[0], old[1], old[2]), 8);

        world_set_focus(new[0], new[2]);
        assert_eq!(core_mem_stat(16), 1, "only the authored row remains");
        assert_ne!(world_kind(old[0], old[1], old[2]), 8);
        assert_eq!(nav_dirty_count(), 1, "the cached tile must rebake after the old row vanishes");

        INSTANCE.with_borrow_mut(|i| {
            let b = moving(i);
            b.ground.push(row(new, 9), true, None);
            b.ground.push(row(new, 0), false, Some(1));
            assert_eq!(b.ground.own(), 2);
        });
        assert_eq!(world_kind(new[0], new[1], new[2]), 9, "the older remote cut precedes solver edit #2");
        world_forget();
    }

    #[test]
    fn managed_phone_rubble_keeps_every_release_until_the_page_retires_the_cluster() {
        world_forget();
        world_budget(2, 8, 48, 1200);
        world_page_retires_edits();
        world_set_focus(32, 32);
        let y = 1000;
        let release = |x| vec![scratch::Run { x0: x, x1: x + 1, y, z: 32, kind: 8 }];
        INSTANCE.with_borrow_mut(|i| {
            let b = moving(i);
            b.change(release(32));
            b.change(release(33));
            for _ in 0..511 {
                b.change(release(36));
            }
            prune_phone_ground_edits(i);
        });
        assert_eq!(core_mem_stat(16), 513);
        for x in [32, 33, 36] {
            assert_eq!(world_kind(x, y, 32), 8);
        }
        INSTANCE.with_borrow_mut(|i| i.edits.extend_from_slice(&[1, 2]));
        world_retire_edits(0);
        for x in [32, 33] {
            assert_eq!(world_kind(x, y, 32), 0);
        }
        assert_eq!(world_kind(36, y, 32), 8);
        INSTANCE.with_borrow_mut(|i| {
            assert_eq!(i.bodies.as_ref().unwrap().ground.own(), 513);
            // (The page's own core never moves: told of every one, it kept them all.)
            assert!(i.bodies.as_ref().unwrap().given_back.is_empty(), "kept where nothing lies that could stand again");
            i.page_retires_edits = false;
        });
        world_forget();
    }

    /// Finding 2 (#541): A distant rolling NPC vehicle 190 m away must NEVER hijack `last_focus_xz`
    /// during `bodies_advance` or cause `prune_phone_ground_edits` to prune edits near the player's focus.
    #[test]
    fn distant_moving_npc_does_not_hijack_focus_or_prune_player_edits() {
        world_forget();
        world_budget(2, 16, 48, 1200);
        let push_words = |words: &[i32]| {
            let ptr = edits_room(words.len());
            unsafe {
                std::ptr::copy_nonoverlapping(words.as_ptr(), ptr, words.len());
            }
            world_edit(-1);
        };

        // 1. Set explicit player focus at [200, 200] and place 400 small Runs edits near the player
        // (well within PHONE_GROUND_PROTECT_RADIUS = 1600, but spanning > PHONE_GROUND_INDEX_KEYS_CAP keys).
        world_set_focus(200, 200);
        for k in 0..400 {
            let x = 200 + (k % 20) * 64 - 640;
            let z = 200 + (k / 20) * 64 - 640;
            push_words(&[1, 1, x, x + 4, 240, z, 8]);
        }

        // 2. Spawn a distant rolling live NPC vehicle 190 m east ([2100, 200]) and move it fast (speed2 > 4.0).
        let npc_cells = [kinds::kind(kinds::STEEL, kinds::OWN) as i32; 8];
        let ptr = edits_room(npc_cells.len());
        unsafe {
            std::ptr::copy_nonoverlapping(npc_cells.as_ptr(), ptr, npc_cells.len());
        }
        let gy = city::ground(2100, 200);
        let _ = living_spawn(2, 2, 2, 2100, gy + 10, 200, 0);
        let npc_id = living_last();
        assert!(npc_id > 0);
        let motor: [f32; 17] = [0.0, 0.8, 200.0, 250.0, 0.5, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0, 4.0, 1.0, 1.0];
        let mptr = edits_room(motor.len());
        unsafe {
            for (k, &v) in motor.iter().enumerate() {
                *mptr.add(k) = v.to_bits() as i32;
            }
        }
        let _ = living_motor(npc_id, motor.len());
        living_kick(npc_id, 120.0, 0.0, 0.0);

        for _ in 0..5 {
            let _ = bodies_advance(1.0 / 60.0);
        }

        INSTANCE.with_borrow(|i| {
            assert_eq!(
                i.last_focus_xz,
                Some([200, 200]),
                "distant rolling NPC must not hijack last_focus_xz"
            );
            let b = i.bodies.as_ref().expect("bodies present");
            let intact = (0..400)
                .filter(|&idx| matches!(&b.ground.edits[idx], Edit::Runs(r) if r.len() == 1))
                .count();
            assert_eq!(intact, 400, "player-adjacent Runs edits must not be pruned by distant NPC");
        });

        // 3. Once explicit focus genuinely moves 300 m east via `world_set_focus`, old edits at [200, 200] DO prune.
        world_set_focus(3_200, 200);
        INSTANCE.with_borrow(|i| {
            assert_eq!(i.last_focus_xz, Some([3_200, 200]));
            let b = i.bodies.as_ref().expect("bodies present");
            assert!(b.ground.edits.len() <= 300, "the focus move must release distant edits");
        });

        world_forget();
        INSTANCE.with_borrow_mut(|i| {
            i.budget = None;
            i.keep_limit = None;
        });
    }

    #[test]
    fn staged_bay_load_keeps_player_edits_until_focus_moves() {
        world_forget();
        bay_begin();
        world_budget(2, 16, 48, 1200);
        world_set_focus(200, 200);
        for k in 0..400 {
            let x = 200 + (k % 20) * 64 - 640;
            let z = 200 + (k / 20) * 64 - 640;
            let words = [1, 1, x, x + 4, 240, z, 8];
            let ptr = edits_room(words.len());
            unsafe {
                std::ptr::copy_nonoverlapping(words.as_ptr(), ptr, words.len());
            }
            world_edit(-1);
        }
        let header = [0x3159_4142i32, 0, 0, 2500, 2500, 2, 3200, 200, 0, 0, 0, 0, 0, 0, 0, 0];
        let mut pack = Vec::new();
        pack.extend(header.into_iter().flat_map(i32::to_le_bytes));
        pack.extend([100i16; 4].into_iter().flat_map(i16::to_le_bytes));
        let ptr = bay_room(pack.len());
        unsafe {
            std::ptr::copy_nonoverlapping(pack.as_ptr(), ptr, pack.len());
        }
        assert_eq!(bay_load_staged(), 1);
        let intact = || {
            INSTANCE.with_borrow(|i| {
                i.bodies.as_ref().unwrap().ground.edits.iter()
                    .filter(|e| matches!(e, Edit::Runs(r) if !r.is_empty())).count()
            })
        };
        assert_eq!(INSTANCE.with_borrow(|i| i.last_focus_xz), Some([200, 200]));
        assert_eq!(intact(), 400, "staging must preserve nearby collision edits");
        world_set_focus(3200, 200);
        assert!(intact() < 400, "a committed move can prune distant edits");
        bay::clear();
        world_forget();
        INSTANCE.with_borrow_mut(|i| {
            i.budget = None;
            i.keep_limit = None;
        });
    }

    /// Finding 3 (#541): When Pass 2 phone pruning removes local `Runs` rubble under a sleeping body,
    /// `prune_phone_ground_edits` must wake that sleeper so no body remains asleep floating in mid-air.
    #[test]
    fn pass2_phone_pruning_wakes_sleepers_on_pruned_rubble() {
        world_forget();
        world_budget(2, 16, 48, 1200);
        world_set_focus(200, 200);

        let push_words = |words: &[i32]| {
            let ptr = edits_room(words.len());
            unsafe {
                std::ptr::copy_nonoverlapping(words.as_ptr(), ptr, words.len());
            }
            world_edit(-1);
        };

        // 1. Place a local Runs platform at (200, 260, 200) as edit 0.
        push_words(&[1, 1, 196, 204, 260, 200, kinds::kind(kinds::CONCRETE, kinds::OWN) as i32]);

        // 2. Seat a sleeping body directly on top of that platform.
        INSTANCE.with_borrow_mut(|i| {
            let b = moving(i);
            let mut body = bodies::Body::new(
                999,
                vec![kinds::kind(kinds::WOOD, kinds::OWN); 8],
                [2, 2, 2],
                [199, 261, 199],
            )
            .seat(b.origin);
            body.asleep = true;
            b.list.push(body);
        });

        // 3. Push 18 large local Runs edits (~320 KB each -> > 3 MiB hard cap) at (200, 200) to trigger Pass 2 pruning of edit 0.
        let runs_per_edit = 16_000usize;
        let mut buf = Vec::with_capacity(2 + runs_per_edit * 5);
        for batch in 0..18 {
            buf.clear();
            buf.push(1);
            buf.push(runs_per_edit as i32);
            for r in 0..runs_per_edit {
                buf.extend_from_slice(&[
                    220 + (r as i32 % 16),
                    222 + (r as i32 % 16),
                    240 + (batch % 8),
                    220 + ((r as i32 / 16) % 16),
                    8,
                ]);
            }
            push_words(&buf);
        }

        INSTANCE.with_borrow(|i| {
            let b = i.bodies.as_ref().expect("bodies present");
            assert!(
                !b.ground.edits.iter().any(|e| matches!(e, Edit::Runs(r) if r.iter().any(|run| run.y == 260))),
                "edit 0 platform must have been pruned by Pass 2"
            );
            let sleeper = b.list.iter().find(|body| body.id == 999).expect("body 999 present");
            assert!(!sleeper.asleep, "sleeper resting on Pass-2 pruned rubble must be woken");
        });

        world_forget();
        INSTANCE.with_borrow_mut(|i| {
            i.budget = None;
            i.keep_limit = None;
        });
    }

    /// #1149 review: the `BORN` a car told its weight is re-announced with rides out on the next delivery, and is not
    /// cleared by the step that follows before the page has read it.
    #[test]
    fn a_car_told_its_weight_is_born_again_in_the_next_delivery() {
        world_forget();
        let id = INSTANCE.with_borrow_mut(|i| {
            let b = moving(i);
            let size = [20usize, 8, 10];
            let mut cells = vec![0; size[0] * size[1] * size[2]];
            for y in 1..size[1] {
                for z in 0..size[2] {
                    for x in 0..size[0] {
                        if x == 0 || y == 1 || z == 0 || x == size[0] - 1 || y == size[1] - 1 || z == size[2] - 1 {
                            cells[x + size[0] * (z + size[2] * y)] = kinds::kind(kinds::STEEL, kinds::OWN);
                        }
                    }
                }
            }
            let ground = ground_at(60, 1820);
            let id = b.spawn(cells, size, [60, ground + 2, 1820], false);
            let mut motor = vec![0.0, 1.0, 50.0, 200.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 120.0];
            for (x, z, front) in [(4.0, 1.0, false), (4.0, 9.0, false), (16.0, 1.0, true), (16.0, 9.0, true)] {
                motor.extend([x, 2.0, z, 4.0, front as u32 as f32, !front as u32 as f32]);
            }
            assert!(b.motor(id, &motor));
            id
        });
        let _ = bodies_advance(1.0 / 60.0);
        assert_eq!(living_mass(id, 900.0, 11.0, 3.0, 5.0, 0.0, 0.0, 0.0, f32::NAN), 1);
        let _ = bodies_advance(1.0 / 60.0);
        INSTANCE.with_borrow(|i| {
            let out = &i.bodies.as_ref().unwrap().out;
            let (mut k, mut told) = (0, None);
            while k + 1 < out.len() {
                if out[k] == bodies::BORN && out[k + 2] == id {
                    told = Some(f32::from_bits(out[k + 2 + 5]));
                }
                k += 2 + out[k + 1] as usize;
            }
            let x = told.expect("the step after living_mass delivers its BORN");
            assert!((x - 11.0).abs() < 0.05, "told its new middle: {x}");
        });
        world_forget();
    }

    #[test]
    fn wave2c_pillars_ffi_validation_and_roundtrip() {
        world_forget();
        // Invalid / NaN / oversized host inputs must return safe sentinel values without panicking.
        assert_eq!(stress_analyze(0, 0, 0, 0, 10, 10), 0.0);
        assert_eq!(stress_analyze(0, 0, 0, 129, 129, 129), 0.0);
        assert_eq!(pancake_crush(0, 0, 0, f32::NAN, 10.0, 4), 0);
        assert_eq!(pancake_crush(0, 0, 0, -5.0, 10.0, 4), 0);
        assert_eq!(water_live_wire_add(f32::NAN, 0.0, 0.0, 600.0, 4.0), 0);
        assert_eq!(water_live_wire_update(999, 0.0, 0.0, 0.0, 1), 0);
        assert_eq!(water_live_wire_remove(999), 0);
        assert_eq!(thruster_add(0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 100.0, 1.0, 5.0), 0);
        assert_eq!(thruster_add(999, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, f32::NAN, 1.0, 5.0), 0);
        assert_eq!(thruster_set_throttle(999, f32::NAN), 0);
        assert_eq!(joints_add_axle(0, 0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 100.0, 0.0), 0);
        assert_eq!(joints_add_piston(0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 5.0, 1.0, 2.0, 100.0, 0.0), 0);
        assert_eq!(joints_add_spring_6dof(0, 0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 4.0, 0.7, 4.0, 0.7, 100.0, 100.0), 0);
        assert_eq!(joints_set_motor(999, 9, 1.0, 10.0), 0);
        assert_eq!(sensor_add(999, 99, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0, 1, 1.0, 0.0), 0);
        assert_eq!(ragdoll_enable_reflexes(999), 0);
        assert_eq!(ragdoll_blast_cover(999, 0.0, 0.0, 0.0, f32::NAN), 0);
        assert_eq!(ragdoll_try_grab(999, 99, 0.0, 0.0, 0.0), 0);
        assert_eq!(ragdoll_release_grab(999, 99), 0);
        assert_eq!(ragdoll_active_reflex(999), 0);
        assert_eq!(perception_sample_sight(f32::NAN, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0), 0.0);
        assert_eq!(eqs_find_cover_live(f32::NAN, 0.0, 0.0, 10.0, 0.0, 0.0, 32.0), 0);

        // Happy-path cable span + sever + snap drain + live wire registration.
        let cid = cable_span_add(60.0, 100.0, 1820.0, 100.0, 100.0, 1820.0, 8, 0);
        let cable_count = INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.cables().len()));
        assert!(cid > 0 && cable_count == 1);
        let severed = cable_sever_at(80.0, 100.0, 1820.0, 10.0);
        assert!(severed >= 1, "expected at least one cable segment severed");
        let snaps = cable_snaps_drain();
        assert_eq!(snaps, severed);
        let live_wires = INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.water.live_wires().len()));
        assert!(live_wires >= 1, "snapped trolley wire should register live wire source");
        assert_eq!(cable_snaps_drain(), 0, "second drain must be empty");

        // Happy-path ragdoll survival reflex triggers.
        let gy = ground_at(60, 1820) as f32 + 1.0;
        let rid = ragdoll_spawn(60.0, gy, 1820.0, 0.0);
        assert!(rid > 0);
        assert_eq!(ragdoll_enable_reflexes(rid), 1);
        assert_eq!(ragdoll_blast_cover(rid, 80.0, gy + 5.0, 1820.0, 0.9), 1);
        assert_eq!(ragdoll_active_reflex(rid), ragdoll::SurvivalReflex::BlastCover as u32);
        let tip = INSTANCE.with_borrow(|i| {
            let b = i.bodies.as_ref().unwrap();
            let r = b.ragdolls.iter().find(|r| r.id == rid).unwrap();
            b.origin.told(r.ragdoll.hand_tip_world(ragdoll::BoneId::ForearmL))
        });
        assert_eq!(ragdoll_try_grab(rid, ragdoll::BoneId::ForearmL as u32, tip[0], tip[1], tip[2]), 1);
        assert_eq!(ragdoll_active_reflex(rid), ragdoll::SurvivalReflex::GrabCling as u32);
        assert_eq!(ragdoll_release_grab(rid, ragdoll::BoneId::ForearmL as u32), 1);
        assert_eq!(ragdoll_active_reflex(rid), ragdoll::SurvivalReflex::None as u32);

        // Smoke/steam media attenuation via perception_sample_sight.
        let sky_y = gy + 2000.0;
        perception_media_clear();
        let clear_vis = perception_sample_sight(60.5, sky_y, 1820.5, 100.5, sky_y, 1820.5, 1.0);
        assert!(clear_vis > 0.99, "clear sky visibility should be ~1.0, got {clear_vis}");
        let dim_vis = perception_sample_sight(60.5, sky_y, 1820.5, 100.5, sky_y, 1820.5, 0.25);
        assert!((dim_vis - 0.5).abs() < 0.05, "0.25 luminance should yield ~0.5 visibility, got {dim_vis}");
        assert_eq!(perception_media_add(80.5, sky_y, 1820.5, 12.0, 0.25, 0.25), 1);
        let smoky_vis = perception_sample_sight(60.5, sky_y, 1820.5, 100.5, sky_y, 1820.5, 1.0);
        assert!(smoky_vis < 0.25, "dense smoke+steam cloud must strongly attenuate visibility, got {smoky_vis}");

        // Single-call world_los FFI export: clear across sky/glass, blocked by solid brick wall.
        assert_eq!(world_los(60.5, sky_y + 10.0, 1820.5, 100.5, sky_y + 10.0, 1820.5), 1);
        let wall_y = (sky_y + 10.0).floor() as i32;
        let glass_runs = [80, 81, wall_y, 1820, kinds::kind(kinds::GLASS, kinds::OWN) as i32];
        let mut glass_words = vec![1i32, 1i32];
        glass_words.extend_from_slice(&glass_runs);
        let room = edits_room(glass_words.len());
        unsafe { std::ptr::copy_nonoverlapping(glass_words.as_ptr(), room, glass_words.len()) };
        world_edit(-1);
        assert_eq!(world_los(60.5, sky_y + 10.0, 1820.5, 100.5, sky_y + 10.0, 1820.5), 1);
        let brick_runs = [90, 91, wall_y, 1820, kinds::kind(kinds::BRICK, kinds::OWN) as i32];
        let mut brick_words = vec![1i32, 1i32];
        brick_words.extend_from_slice(&brick_runs);
        let room = edits_room(brick_words.len());
        unsafe { std::ptr::copy_nonoverlapping(brick_words.as_ptr(), room, brick_words.len()) };
        world_edit(-1);
        assert_eq!(world_los(60.5, sky_y + 10.0, 1820.5, 100.5, sky_y + 10.0, 1820.5), 0);

        world_forget();
    }

    #[test]
    fn phone_far_reconcile_sector_by_sector_avoids_kept_thrash() {
        // Wave 7B-1 Failure 4 regression (#544): with keep_limit=8, reconciling a 3×3 XZ sector Found box
        // (9 sectors > keep_limit) cell-by-cell via `ground.kind` thrashed `Ground::kept` on every Z-row
        // (thousands of 64³ sector rebuilds -> >10 s mover stall). Sector-by-sector `region_sector`
        // reconciliation must touch each mutated sector at most once.
        world_forget();
        world_budget(2, 8, 48, 1200);
        let gy = ground_at(160, 160);
        // Build a 3×3 XZ sector floating brick canopy (x=[40..220], z=[40..220], spans sx=0..=2, sz=0..=2 = 9 sectors)
        // supported by a narrow central pillar, then blast the pillar so `Far` queues a 9-sector collapse.
        let mut runs = Vec::new();
        let y_base = gy + 20;
        for z in 48..208 {
            runs.extend_from_slice(&[48, 208, y_base, z, kinds::kind(kinds::BRICK, kinds::OWN) as i32]);
        }
        let mut words = vec![1i32, (runs.len() / 5) as i32];
        words.extend_from_slice(&runs);
        let room = edits_room(words.len());
        unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), room, words.len()) };
        world_edit(-1);

        // Blast near the center to schedule a wide Far check (`FAR_AFTER = 0.25 s`).
        bodies_blast(128, y_base, 128, 14, -1, 0);
        let mut mid_injected = false;
        let mut fills_at_found_reconcile_start = 0u64;
        for step in 0..80 {
            bodies_advance(1.0 / 30.0);
            let has_found = INSTANCE.with_borrow(|i| {
                i.bodies.as_ref().is_some_and(|b| b.has_found_far())
            });
            if has_found && !mid_injected {
                // Inject a wide mutation spanning all 9 sectors (sx=0..=2, sz=0..=2) while Found is gathering,
                // forcing Found reconciliation (`self.ground.edit_gen != found.edits_gen_at`) across > keep_limit sectors.
                let mut m_runs = Vec::new();
                for z in [56, 128, 196] {
                    m_runs.extend_from_slice(&[56, 200, y_base + 1, z, kinds::kind(kinds::BRICK, kinds::OWN) as i32]);
                }
                let mut m_words = vec![1i32, (m_runs.len() / 5) as i32];
                m_words.extend_from_slice(&m_runs);
                let r2 = edits_room(m_words.len());
                unsafe { std::ptr::copy_nonoverlapping(m_words.as_ptr(), r2, m_words.len()) };
                world_edit(-1);
                fills_at_found_reconcile_start = INSTANCE.with_borrow(|i| i.bodies.as_ref().unwrap().ground.fills);
                mid_injected = true;
            }
            if mid_injected && !has_found && step > 10 {
                break;
            }
        }
        let fills_after = INSTANCE.with_borrow(|i| i.bodies.as_ref().unwrap().ground.fills);
        let delta_fills = fills_after.saturating_sub(fills_at_found_reconcile_start);
        assert!(mid_injected, "test must trigger Found reconciliation across 9 sectors");
        assert!(
            delta_fills <= 80,
            "sector-by-sector Found reconciliation must stay O(sectors) with keep_limit=8 (got {delta_fills} fills)"
        );
        world_forget();
    }

    #[test]
    fn phone_fine_buf_drops_scratch_and_trims_to_zero() {
        // Wave 7B-1 Failure 2 regression (#544): phone FineBuf previously pre-allocated PHONE_MESH_CELLS (6.8 MB)
        // + PHONE_MESH_CORNERS (5.5 MB) + PHONE_FINE_CELLS (2 MB) and retained them forever on mainCore.
        world_forget();
        world_budget(2, 8, 48, 1200);
        let (w, h, d) = (96usize, 40usize, 48usize);
        let n = w * h * d;
        let ptr = fine_cells_room(n);
        let slice = unsafe { std::slice::from_raw_parts_mut(ptr, n) };
        for y in 6..34 {
            for z in 6..42 {
                for x in 8..88 {
                    if y == 6 || y == 33 || z == 6 || z == 41 || x == 8 || x == 87 {
                        slice[(y * d + z) * w + x] = kinds::kind(kinds::STEEL, 40);
                    }
                }
            }
        }
        let faces = fine_faces_smooth(w, h, d, 5);
        assert!(faces > 500, "expected smooth faces > 500, got {faces}");
        let retained = core_mem_stat(7);
        assert!(
            retained <= 2 * 1024 * 1024,
            "phone FineBuf must drop smooth scratch immediately (got {} bytes)",
            retained
        );
        fine_trim();
        assert_eq!(core_mem_stat(7), 0, "fine_trim() must release phone FineBuf buffers to 0 bytes");
        world_forget();
    }

    #[test]
    fn phone_nav_cap_40_and_sector_bits_limit_tiers() {
        world_forget();
        world_budget(2, 4, 48, 1200);
        INSTANCE.with_borrow_mut(|i| i.nav.reset());
        let _ = nav_bake_area(0.0, 0.0, 1, 5);
        INSTANCE.with_borrow(|i| {
            let b = i.bodies.as_ref().expect("bodies initialized by nav_bake_area");
            assert_eq!(b.ground.sector_bits_limit(), 8, "keep_limit=4 must allocate 8 Sector::Bits slots");
        });
        world_budget(2, 8, 48, 1200);
        INSTANCE.with_borrow(|i| {
            let b = i.bodies.as_ref().expect("bodies initialized");
            assert_eq!(b.ground.sector_bits_limit(), 16, "keep_limit=8 must allocate 16 Sector::Bits slots");
        });
        world_budget(2, 10, 48, 1200);
        INSTANCE.with_borrow_mut(|i| i.nav.reset());
        for step in 0..20 {
            let fx = (step * 384) as f32;
            let _ = nav_bake_area(fx, 0.0, 2, 25);
        }
        INSTANCE.with_borrow(|i| {
            let b = i.bodies.as_ref().expect("bodies initialized by nav_bake_area");
            assert_eq!(b.ground.sector_bits_limit(), 24, "keep_limit=10 must allocate 24 Sector::Bits slots");
        });
        let tiles = INSTANCE.with_borrow(|i| i.nav.cache.tile_count());
        let nav_bytes = core_mem_stat(20);
        assert!(tiles <= 40, "phone nav_tile_count must stay <= 40 (got {tiles})");
        assert!(nav_bytes > 0 && nav_bytes <= 4 * 1024 * 1024, "core_mem_stat(20) nav heap bounded (got {nav_bytes} bytes)");
        world_forget();
    }

    #[test]
    fn phone_edit_indices_shrink_after_pruning() {
        world_forget();
        world_budget(2, 4, 48, 1200);
        for k in 0..400 {
            let x = k * 70;
            // Edit::Runs with 1 run: [tag=1, count=1, x0, x1, y, z, kind]
            let words = [1i32, 1, x, x + 2, 10, 0, 1];
            let ptr = edits_room(words.len());
            unsafe { std::ptr::copy_nonoverlapping(words.as_ptr(), ptr, words.len()) };
            world_edit_transient(-1, 1);
        }
        let peak_index = core_mem_stat(8);
        assert!(peak_index > 8_000, "expected edit index storage to grow with 400 scattered runs (got {peak_index})");
        let groups = [1i32];
        let ptr = edits_room(groups.len());
        unsafe { std::ptr::copy_nonoverlapping(groups.as_ptr(), ptr, groups.len()) };
        world_retire_edits(1);
        assert_eq!(core_mem_stat(16), 0, "all retired transient edits must be compacted away");
        let after_index = core_mem_stat(8);
        assert!(
            after_index < peak_index / 2,
            "shrink_edit_indices must reclaim edit vec & hash table capacity (peak={peak_index}, after={after_index})"
        );
        world_forget();
    }

    /// #1705: Phone-tier hard-cap edit pruning (`PHONE_GROUND_EDITS_HARD_CAP`) must never retire
    /// an active walk-in interior shell while the player's focus (main-thread core) or living
    /// figure (mover core) stands inside its carved bounds.
    #[test]
    fn phone_pruning_protects_walk_in_shell_holding_focus_or_figure() {
        world_forget();
        world_budget(2, 8, 48, 1200);
        let floor_y = 284;
        // 1. Carve an unmanaged WalkIn shell (Edit::Runs, group 0, like angled 641 Vallejo St when shopWindows=false)
        // around (520, floor_y..floor_y+30, 660) — clears air inside a solid PLASTER block.
        let base_plaster = [5i32, 1, 500, 560, floor_y - 2, floor_y + 40, 640, 700, kinds::kind(kinds::PLASTER, kinds::OWN) as i32];
        let ptr = edits_room(base_plaster.len());
        unsafe { std::ptr::copy_nonoverlapping(base_plaster.as_ptr(), ptr, base_plaster.len()) };
        world_edit(-1);

        // Build a WalkIn Edit::Runs clearing the room interior at (510..550, floor_y..floor_y+28, 650..690).
        let mut shell_words = vec![1i32, 0];
        let mut run_count = 0i32;
        for y in floor_y..floor_y + 28 {
            for z in 650..690 {
                shell_words.extend_from_slice(&[510, 550, y, z, 0]);
                run_count += 1;
            }
        }
        shell_words[1] = run_count;
        let ptr = edits_room(shell_words.len());
        unsafe { std::ptr::copy_nonoverlapping(shell_words.as_ptr(), ptr, shell_words.len()) };
        world_edit_walk_in(-1, 0);

        // Case A (main-thread core): ONLY player focus stands inside the carved walk-in room (no figure body).
        // Push > 1.6 MiB (> PHONE_GROUND_EDITS_HARD_CAP) across 20 NEARBY non-far Edit::Runs around (525, 665)
        // so `far == false` and hard-cap pruning starts from index 0 (the walk-in shell on unmodified base).
        world_set_focus(525, 665);
        assert_eq!(world_kind(525, floor_y + 10, 665), 0, "interior must start carved clear before pruning");

        let runs_per_edit = 4500i32; // 4500 * 20 bytes = 90 KB per edit -> 20 edits = 1.8 MB > 1.5 MiB
        let mut filler = Vec::with_capacity(2 + runs_per_edit as usize * 5);
        for k in 0..20 {
            filler.clear();
            filler.push(1);
            filler.push(runs_per_edit);
            let bx = 620 + k * 4;
            for r in 0..runs_per_edit {
                filler.extend_from_slice(&[bx, bx + 2, 10 + (r % 20), 620 + (r / 20), 8]);
            }
            let ptr = edits_room(filler.len());
            unsafe { std::ptr::copy_nonoverlapping(filler.as_ptr(), ptr, filler.len()) };
            world_edit(-1);
        }

        // The carved room holding the player's focus must NOT have been pruned back into solid PLASTER.
        assert_eq!(
            world_kind(525, floor_y + 10, 665),
            0,
            "walk-in shell holding player focus must remain carved air under phone hard-cap pruning"
        );

        // Case B (mover core): a living figure stands inside the carved walk-in room even if focus is elsewhere.
        let _ = living_figure(523, floor_y + 3, 664, 4, 14, 3);
        world_set_focus(3000, 3000);
        for k in 20..40 {
            filler.clear();
            filler.push(1);
            filler.push(runs_per_edit);
            let bx = 3000 + k * 80;
            for r in 0..runs_per_edit {
                filler.extend_from_slice(&[bx, bx + 2, 10 + (r % 20), 3000 + (r / 20), 8]);
            }
            let ptr = edits_room(filler.len());
            unsafe { std::ptr::copy_nonoverlapping(filler.as_ptr(), ptr, filler.len()) };
            world_edit(-1);
        }
        assert_eq!(
            world_kind(525, floor_y + 10, 665),
            0,
            "walk-in shell holding live figure must remain carved air under phone hard-cap pruning"
        );
        assert_eq!(
            world_kind(525, floor_y + 15, 665),
            0,
            "walk-in shell head cell must remain carved air under phone hard-cap pruning"
        );
        // Case C: repeated non-walk-in rubble Edit::Runs overlapping a living figure (with focus ALSO inside the room
        // so `far == false`, isolating PHONE_GROUND_EDITS_HARD_CAP) MUST still be hard-cap pruned (#1705).
        world_set_focus(525, 665);
        for k in 0..24 {
            filler.clear();
            filler.push(1);
            filler.push(runs_per_edit);
            for r in 0..runs_per_edit {
                filler.extend_from_slice(&[515 + (k % 4), 535 + (k % 4), floor_y + 10 + (r % 5), 655 + (r / 5), 8]);
            }
            let ptr = edits_room(filler.len());
            unsafe { std::ptr::copy_nonoverlapping(filler.as_ptr(), ptr, filler.len()) };
            world_edit(-1);
        }
        let edits_bytes: usize = ffi::INSTANCE.with_borrow(|inst| {
            inst.bodies.as_ref().map_or(0, |b| {
                b.ground.edits.iter().map(|e| match e {
                    crate::Edit::Runs(r) | crate::Edit::Rows(r) => r.len() * std::mem::size_of::<scratch::Run>(),
                    _ => 0,
                }).sum()
            })
        });
        assert!(
            edits_bytes <= 2 * 1024 * 1024,
            "non-walk-in rubble overlapping a live figure must still be hard-cap pruned (got {} bytes)",
            edits_bytes
        );
        world_forget();
    }
}

