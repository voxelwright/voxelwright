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
pub mod ballistics;
pub mod bay;
pub mod beams;
pub mod bridges;
pub mod heroes;
#[cfg(feature = "offline-tools")]
mod hero_topology;
#[cfg(feature = "offline-tools")]
mod hero_preqem;
#[cfg(feature = "offline-tools")]
mod hero_qem;
#[cfg(feature = "offline-tools")]
mod hero_surface;
#[cfg(feature = "offline-tools")]
mod hero_format;
#[cfg(feature = "offline-tools")]
mod hero_cut;
pub mod bodies;
pub mod broadphase;
pub mod city;
pub mod crash_field;
pub mod eqs;
pub mod fine;
pub mod fire;
pub mod hash;
pub mod joints;
pub mod kinds;
pub mod land;
pub mod melee;
mod melee_ffi;
pub mod nav;
pub mod perception;
pub mod podium;
pub mod ragdoll;
mod roofs;
pub mod scratch;
pub mod solver;
#[cfg(feature = "offline-tools")]
mod source_gate;
pub mod sports;
pub mod support;
pub mod tree;
pub mod water;
#[cfg(feature = "test-ffi")]
mod water_ffi;

use scratch::Scratch;
use std::cell::RefCell;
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

/// One sector's cells as the world stands: the city's rules, then the edits, in order.
pub fn fill(s: &mut Scratch, sx: i32, sy: i32, sz: i32, lod: u32, edits: &[Edit]) {
    fill_of(s, sx, sy, sz, lod, edits.iter());
}

/// As `fill`, of edits picked out by whoever knows which can reach the sector: the order is still theirs.
pub fn fill_of<'a>(s: &mut Scratch, sx: i32, sy: i32, sz: i32, lod: u32, edits: impl Iterator<Item = &'a Edit>) {
    s.start(sx, sy, sz, lod);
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
                match e {
                    Edit::Ball { centre, radius, kind: 0 } => s.blast(*centre, *radius, lumps(centre)),
                    Edit::Ball { centre, radius, kind } => s.ball(*centre, *radius, scratch::plain(*kind), 0, 0, None),
                    Edit::Runs(runs) | Edit::Rows(runs) => s.runs(runs),
                    Edit::Boxes(boxes) => s.boxes(boxes),
                    // A sector that does not take them says so itself (`Scratch::refused`).
                    Edit::Fine(runs, shift) => drop(s.fine_runs(runs, *shift)),
                }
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
            for b in w.chunks_exact(7) {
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
                    for r in w.chunks_exact(5) {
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
                for r in w.chunks_exact(5) {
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
                    for r in w.chunks_exact(5) {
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
                    for r in w.chunks_exact(5) {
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
            for b in w.chunks_exact(7) {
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
                    for r in w.chunks_exact(5) {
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
                for r in w.chunks_exact(5) {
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
            for b in w.chunks_exact(7) {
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
            for r in w.chunks_exact(5) {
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
                .chunks_exact(7)
                .map(|b| scratch::BoxRun { x0: b[0], x1: b[1], y0: b[2], y1: b[3], z0: b[4], z1: b[5], kind: scratch::plain(b[6] as tree::Kind) })
                .collect();
            out.push(Edit::Boxes(boxes));
        } else {
            let rows = w.chunks_exact(5).map(|r| scratch::Run { x0: r[0], x1: r[1], y: r[2], z: r[3], kind: scratch::plain(r[4] as tree::Kind) }).collect();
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

struct Instance {
    scratch: Scratch,
    tree: Vec<u32>,
    /// Edits for the next calls, as `read_edits` reads them.
    edits: Vec<i32>,
    out: [i32; 6],
    /// What `merge_rows` made, as `read_edits` reads it.
    merged: Vec<i32>,
    /// What has come loose and moves, in the one instance that is asked to move it.
    bodies: Option<Box<bodies::Bodies>>,
    /// For `make_finer`: the finer sector's cells, and which sector of the world's own cells the scratch now holds.
    finer: Vec<tree::Kind>,
    finer_of: Option<[i32; 3]>,
    /// Reusable scratch for fine-voxel meshing, RLE, coarsening and procedural vehicle sculpts (#139).
    fine_buf: fine::FineBuf,
    /// Reusable scratch for true-surface mesh baking and 5-view rasterization (#262).
    #[cfg(feature = "offline-tools")]
    bake_buf: bake::BakeBuf,
    /// Precision 480 Hz sports/tennis physics & deterministic rollback state (#166).
    sports: Option<Box<sports::SportsWorld>>,
    /// Destructible tiled navmesh, HPA* portals, panic flow fields and ORCA/RVO2 crowd avoidance (#164).
    nav: nav::NavWorld,
    /// Optional override for how many 512 KB `Ground::kept` sectors this core holds (`world_memory_budget`).
    keep_limit: Option<usize>,
    /// Explicit tier and play caps set by `world_budget` (`(tier, keeps, max_bodies, max_fires)`, #255).
    budget: Option<(bodies::Tier, usize, usize, usize)>,
    /// Reusable output & column scratch for `rubble_tile` (#332).
    rubble_heights: Vec<f32>,
    rubble_cols: Vec<RubbleCol>,
    /// Reusable solidity output buffer for `world_solid_box` (32 KB for a 32³ smoke grid).
    solid_box: Vec<u8>,
    /// True when `bodies_hang_tick` emitted `EDIT`/`BORN`/`DUST` records into `bodies.out` waiting for the
    /// following `bodies_advance`/`bodies_flush` response to deliver them (#334).
    out_pending: bool,
    /// Reused bounded chunk scratch for streaming `make_sector` / `merge_rows` without `Vec<Edit>` copies (#544).
    run_buf: Vec<scratch::Run>,
    box_buf: Vec<scratch::BoxRun>,
    /// Most recent world `(x, z)` focus seen by this core (for phone distant `Ground::edits` pruning, #544).
    last_focus_xz: Option<[i32; 2]>,
    /// The page or mover supplies active focus. Pack loads and blast targets are only fallbacks.
    explicit_focus: bool,
    last_pruned_edit_gen: u64,
    /// Focus `(x, z)` when `prune_phone_ground_edits` last checked capacity so driving away re-prunes even with no new edits (#544).
    last_pruned_focus_xz: Option<[i32; 2]>,
    /// The local phone mover waits for the page to retire solver edits by serial.
    page_retires_edits: bool,
}

thread_local! {
    static INSTANCE: RefCell<Instance> = RefCell::new(Instance {
        scratch: Scratch::new(),
        tree: Vec::new(),
        edits: Vec::new(),
        out: [0; 6],
        merged: Vec::new(),
        bodies: None,
        finer: Vec::new(),
        finer_of: None,
        fine_buf: fine::FineBuf::new(),
        #[cfg(feature = "offline-tools")]
        bake_buf: bake::BakeBuf::new(),
        sports: None,
        nav: nav::NavWorld::new(),
        keep_limit: None,
        budget: None,
        rubble_heights: Vec::new(),
        rubble_cols: Vec::new(),
        solid_box: Vec::new(),
        out_pending: false,
        run_buf: Vec::new(),
        box_buf: Vec::new(),
        last_focus_xz: None,
        explicit_focus: false,
        last_pruned_edit_gen: 0,
        last_pruned_focus_xz: None,
        page_retires_edits: false,
    });
}

/// Phone-tier `Ground::edits` heap payload caps (#544): keeps `wasmPage` and `wasmMover` bounded during multi-km
/// downtown drives with rockets/crashes while preserving all `Edit::Ball` craters, `Edit::Boxes`, and nearby rubble.
const PHONE_GROUND_EDITS_CAP: usize = 1 << 20;
const PHONE_GROUND_EDITS_TARGET: usize = 512 << 10;
const PHONE_GROUND_EDITS_HARD_CAP: usize = 1536 << 10;
const PHONE_GROUND_PROTECT_RADIUS: i64 = 1600; // 160 m
const PHONE_GROUND_MOVE_REPRUNE_SQ: i64 = 640 * 640; // 64 m
const PHONE_GROUND_TRANSIENT_COUNT_CAP: usize = 512;
/// Phone-tier spatial edit index bounds (#541): prune distant `Runs`/`Rows` even when small payloads
/// stay under `PHONE_GROUND_EDITS_CAP` so `sector_edits`/`col_edits` cannot grow linearly over multi-km drives.
const PHONE_GROUND_INDEX_KEYS_CAP: usize = 384;
const PHONE_GROUND_INDEX_KEYS_TARGET: usize = 192;
/// Phone-tier cached nav tile bounds (#544): phone warms radius 2 (5×5 = 25 tiles), so capping `NavWorld::cache`
/// at 40 -> 28 tiles (protecting radius 2, dist² <= 5) bounds `wasmPage` nav memory under ~1.2 MB across multi-km drives.
const PHONE_NAV_TILES_CAP: usize = 40;
const PHONE_NAV_TILES_TARGET: usize = 28;

#[inline]
fn reclaim_edits_scratch(edits: &mut Vec<i32>) {
    edits.clear();
    if edits.capacity() > 16_384 {
        edits.shrink_to(0);
    }
}

#[inline]
fn edit_payload_bytes(e: &Edit) -> usize {
    match e {
        Edit::Runs(r) | Edit::Rows(r) | Edit::Fine(r, _) => r.capacity() * std::mem::size_of::<scratch::Run>(),
        Edit::Boxes(b) => b.capacity() * std::mem::size_of::<scratch::BoxRun>(),
        Edit::Ball { .. } => 0,
    }
}

fn edit_far((lo, hi): ([i32; 3], [i32; 3]), [x, z]: [i32; 2]) -> bool {
    let dx = (lo[0] as i64 - x as i64).max(x as i64 - hi[0] as i64).max(0);
    let dz = (lo[2] as i64 - z as i64).max(z as i64 - hi[2] as i64).max(0);
    dx.saturating_mul(dx).saturating_add(dz.saturating_mul(dz)) > PHONE_GROUND_PROTECT_RADIUS.pow(2)
}

/// Evicts distant navmesh tiles on `Tier::Phone` past `PHONE_NAV_TILES_CAP` so `wasmPage` does not grow toward the
/// desktop 512-tile ceiling while driving across SF (#544). Preserves cardinal neighbor portal consistency.
fn trim_phone_nav_tiles(i: &mut Instance, fx: f32, fz: f32) {
    if !i.budget.is_some_and(|(tier, ..)| tier == bodies::Tier::Phone) {
        return;
    }
    let tx = nav::heightfield::world_to_tile(fx.floor() as i32);
    let tz = nav::heightfield::world_to_tile(fz.floor() as i32);
    i.nav.cache.trim_to(tx, tz, PHONE_NAV_TILES_CAP, PHONE_NAV_TILES_TARGET, 5);
}

/// Retires transient destruction beyond the active phone window and enforces the existing rubble byte budget.
fn prune_phone_ground_edits(i: &mut Instance) {
    let Some(b) = i.bodies.as_mut() else { return };
    if b.tier != bodies::Tier::Phone {
        return;
    }
    let len = b.ground.edits.len();
    let focus_moved = match (i.last_focus_xz, i.last_pruned_focus_xz) {
        (Some(cur), Some(prev)) => {
            let dx = cur[0] as i64 - prev[0] as i64;
            let dz = cur[1] as i64 - prev[1] as i64;
            dx.saturating_mul(dx).saturating_add(dz.saturating_mul(dz)) >= PHONE_GROUND_MOVE_REPRUNE_SQ
        }
        (Some(_), None) => true,
        _ => false,
    };
    if b.ground.edit_gen == i.last_pruned_edit_gen && !focus_moved {
        return;
    }
    if focus_moved {
        i.last_pruned_focus_xz = i.last_focus_xz;
    }
    let managed = |ground: &bodies::Ground, at| {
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
    let mut pruned = false;
    let mut back = Vec::new();
    for at in 0..len {
        if managed(&b.ground, at) {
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

/// Current material weight without changing the world table.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn material_weight(material: u32) -> f32 {
    kinds::weighs((material & 255) as u8)
}

/// What a cell of a material weighs against water, set from outside while the core runs (#264: a kernel table as
/// data). 0 or less puts back the engine's own. Returns what it weighs now.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn material_weighs(material: u32, value: f32) -> f32 {
    kinds::set_weighs((material & 255) as u8, value)
}

/// Room for edits of `words` whole numbers (see `read_edits`); write them at the address returned. They stay for every call until asked for again.
#[unsafe(no_mangle)]
pub extern "C" fn edits_room(words: usize) -> *mut i32 {
    INSTANCE.with_borrow_mut(|i| {
        i.edits.clear();
        if words == 0 {
            if i.edits.capacity() > 16_384 {
                i.edits.shrink_to(0);
            }
        } else if i.edits.capacity() > 131_072 && words <= 32_768 {
            i.edits.shrink_to(32_768);
        }
        i.edits.resize(words, 0);
        i.edits.as_mut_ptr()
    })
}

/// The edits in the room as one edit of rows that leaves a column of sectors the same in the copy `lod` times
/// coarser when it is put after every ball and blast among them (`scratch::merged`): the column from `x0`, `z0` up
/// to `x1`, `z1` in the finest cells. Returns how many words it is; they are at `merged_words`.
#[unsafe(no_mangle)]
pub extern "C" fn merge_rows(lod: u32, x0: i32, x1: i32, z0: i32, z1: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let i = &mut *i;
        let rows = merged_encoded(&i.edits, lod, [x0, x1], [z0, z1], &mut i.run_buf, &mut i.box_buf);
        reclaim_edits_scratch(&mut i.edits);
        if i.run_buf.capacity() > 4096 {
            i.run_buf.shrink_to(4096);
        }
        if i.box_buf.capacity() > 1024 {
            i.box_buf.shrink_to(1024);
        }
        i.merged.clear();
        let need = 2 + rows.len() * 5;
        if i.merged.capacity() > 65_536 && need <= 16_384 {
            i.merged.shrink_to(16_384);
        }
        if i.merged.capacity() < need {
            i.merged.reserve_exact(need - i.merged.len());
        }
        i.merged.extend([2, rows.len() as i32]);
        for r in rows {
            i.merged.extend([r.x0, r.x1, r.y, r.z, r.kind as i32]);
        }
        i.merged.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn merged_words() -> *const i32 {
    INSTANCE.with_borrow(|i| i.merged.as_ptr())
}

/// Diagnostic counters for Wasm linear-memory ownership (#255, #541):
/// `0` packs count, `1` packs bytes, `2` edits/merged scratch bytes, `3` ground edits bytes,
/// `4` ground `Sector::Bits` count, `5` ground `Kept::Cells` count, `6` ground total sectors, `7` `fine_buf` bytes,
/// `8` ground edit index bytes, `9` ground sectors heap bytes, `10` ground kept+scratch heap bytes,
/// `11` bodies list heap bytes, `12` bodies queues/out/rested heap bytes, `13` bodies subsystems heap bytes,
/// `14` thread-local `SUPPORT_SCRATCH` bytes, `15` extra Bay state bytes, `16` `ground.edits.len()`,
/// `17` edit index key count, `18` total `ground.kept.len()`, `19` `bodies.rested.len()`.
#[unsafe(no_mangle)]
pub extern "C" fn core_mem_stat(which: u32) -> usize {
    match which {
        0 => bay::packs_mem().0,
        1 => bay::packs_mem().1,
        2 => INSTANCE.with_borrow(|i| {
            (i.edits.capacity() + i.merged.capacity() + i.tree.capacity()) * 4
                + i.run_buf.capacity() * std::mem::size_of::<scratch::Run>()
                + i.box_buf.capacity() * std::mem::size_of::<scratch::BoxRun>()
        }),
        3 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().0)),
        4 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().1)),
        5 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().2)),
        6 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().3)),
        7 => INSTANCE.with_borrow(|i| i.fine_buf.heap_bytes()),
        8 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.edit_index_bytes())),
        9 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.sectors_heap_bytes())),
        10 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.kept_heap_bytes())),
        11 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.list_heap_bytes())),
        12 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.queues_heap_bytes())),
        13 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.subsystems_heap_bytes())),
        14 => support::scratch_mem_bytes(),
        15 => bay::extra_mem_bytes(),
        16 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.edits.len())),
        17 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.edit_index_keys())),
        18 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.kept_entries_count())),
        19 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.rested.len())),
        20 => INSTANCE.with_borrow(|i| i.nav.heap_bytes()),
        _ => 0,
    }
}

/// Whether cells may hold finer cells (#259, the page's `bricks`): not, until told. Where they may not, an edit of
/// tag 3 or 4 changes nothing in any copy, and each sector it is made with counts it in `fine_refused`.
#[unsafe(no_mangle)]
pub extern "C" fn fine_cells(on: u32) {
    INSTANCE.with_borrow_mut(|i| {
        i.scratch.finer = on != 0;
        // Only update the solver's world if this instance already holds one (#255: sector workers call `fine_cells` on
        // every column ask and must not allocate a full `Bodies` solver just to store a flag they never use).
        if let Some(b) = i.bodies.as_mut() {
            let g = &mut b.ground;
            if g.scratch.finer != (on != 0) {
                g.scratch.finer = on != 0;
                g.forget_all();
            }
        }
    })
}

/// How many edits of finer cells the sector last made by `make_sector` refused whole: the switch is off, or the
/// sector's limits (scratch.rs `FINE_BLOCKS`, `TREE_WORDS`).
#[unsafe(no_mangle)]
pub extern "C" fn fine_refused() -> u32 {
    INSTANCE.with_borrow(|i| i.scratch.refused)
}

/// Makes a sector. Returns how many words its tree is: 0 for all air, 1 for all one kind (that kind is the one word), else the tree. The words are at `tree_words`.
#[unsafe(no_mangle)]
pub extern "C" fn make_sector(sx: i32, sy: i32, sz: i32, lod: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let i = &mut *i;
        i.finer_of = None;
        if i.tree.capacity() > 131_072 {
            i.tree = Vec::new();
        }
        fill_encoded(&mut i.scratch, sx, sy, sz, lod, &i.edits, &mut i.run_buf, &mut i.box_buf);
        if i.run_buf.capacity() > 4096 {
            i.run_buf.shrink_to(4096);
        }
        if i.box_buf.capacity() > 1024 {
            i.box_buf.shrink_to(1024);
        }
        let words = match tree::encode_fine(&i.scratch.cells, &i.scratch.fine_of, &i.scratch.fine, &mut i.tree) {
            Whole::Empty => 0,
            Whole::Uniform(kind) => {
                i.tree.clear();
                i.tree.push(kind as u32);
                1
            }
            Whole::Tree(words) => words,
        };
        words
    })
}

/// What the sector last made by `make_sector` draws on top at one of its columns (`cx`, `cz` in its cells, 0..64), at
/// one of that column's 8 x 8 sub-columns (`sub` = sx + 8 sz): the top of the highest solid cell or finer cell, in
/// eighths of the sector's cells from its floor, plus one, in the high 16 bits, and that cell's kind in the low 16, or
/// 0 where the column is all air. Only cells under `below` (in the sector's cells) are read, so what hangs over a road
/// (a crown, a wire) is not its top. For checks that read what each level of detail draws (sf/check-streets.mjs, #1114).
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn sector_top8(cx: u32, cz: u32, sub: u32, below: u32) -> u32 {
    use tree::{at, SIDE};
    INSTANCE.with_borrow(|i| {
        let s = &i.scratch;
        let (cx, cz, sub) = (cx as usize, cz as usize, sub as usize);
        if cx >= SIDE || cz >= SIDE || sub >= 64 || s.cells.len() != tree::CELLS {
            return 0;
        }
        for y in (0..SIDE.min(below as usize)).rev() {
            let n = at(cx, y, cz);
            let cell = s.cells[n];
            if cell == 0 {
                continue;
            }
            if cell & kinds::FINE == 0 {
                return ((y * 8 + 8 + 1) << 16 | cell as usize) as u32;
            }
            let Some(block) = s.fine_of.get(&(n as u32)).and_then(|&b| s.fine.get(b as usize)) else {
                return ((y * 8 + 8 + 1) << 16 | (cell & !kinds::FINE) as usize) as u32;
            };
            for sy in (0..8).rev() {
                let k = block[sub % 8 + 8 * (sub / 8) + 64 * sy];
                if k != 0 {
                    return ((y * 8 + sy + 1 + 1) << 16 | k as usize) as u32;
                }
            }
        }
        0
    })
}

/// Makes a sector of cells finer than the world's (#259, an experiment): one 2^`fine`-th each way of the sector of the
/// world's own cells it lies in, every cell of that written 2^`fine` times each way. `sx`, `sy`, `sz` count sectors of
/// the finer cells. It holds no more shape than the world's cells do: it is what a finer box round the eye would hold
/// where nothing fine has been made, and so what such a box costs to make, keep and march. No edits are applied.
#[unsafe(no_mangle)]
pub extern "C" fn make_finer(sx: i32, sy: i32, sz: i32, fine: u32) -> usize {
    use tree::{at, SIDE};
    INSTANCE.with_borrow_mut(|i| {
        let parent = [sx >> fine, sy >> fine, sz >> fine];
        if i.finer_of != Some(parent) {
            fill(&mut i.scratch, parent[0], parent[1], parent[2], 0, &[]);
            i.finer_of = Some(parent);
        }
        let part = SIDE >> fine;
        let off = [sx, sy, sz].map(|v| (v & ((1 << fine) - 1)) as usize * part);
        i.finer.resize(tree::CELLS, 0);
        for y in 0..SIDE {
            for z in 0..SIDE {
                for x in 0..SIDE {
                    i.finer[at(x, y, z)] = i.scratch.cells[at(off[0] + (x >> fine), off[1] + (y >> fine), off[2] + (z >> fine))];
                }
            }
        }
        match tree::encode(&i.finer, &mut i.tree) {
            Whole::Empty => 0,
            Whole::Uniform(kind) => {
                i.tree.clear();
                i.tree.push(kind as u32);
                1
            }
            Whole::Tree(words) => words,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn tree_words() -> *const u32 {
    INSTANCE.with_borrow(|i| i.tree.as_ptr())
}

/// The sectors of a column of sectors worth making: writes the first and last to the address returned. Below is earth, above is air.
#[unsafe(no_mangle)]
pub extern "C" fn sector_span(sx: i32, sz: i32, lod: u32) -> *const i32 {
    INSTANCE.with_borrow_mut(|i| {
        let (lo, hi) = city::span(sx, sz, lod);
        i.out[0] = lo;
        i.out[1] = hi;
        i.out.as_ptr()
    })
}

/// Room for the bytes of a pack of the Bay (#373, bay.rs): write them at the address returned, then `bay_load` or `bay_cook`.
#[unsafe(no_mangle)]
pub extern "C" fn bay_room(bytes: usize) -> *mut u8 {
    bay::room(bytes)
}

/// Pre-cooks raw `BAY1` bytes in `bay_room` into a flat `BAYC` buffer (all clean/repair/index passes already applied)
/// so main, mover, and sector cores ingest the tile in sub-millisecond time via `bay_load`. Returns cooked byte length
/// (read from `bay_cooked()`), or -1 on invalid bytes.
#[unsafe(no_mangle)]
pub extern "C" fn bay_cook(strip_wires: i32) -> i32 {
    bay::cook(strip_wires != 0)
}

/// Address of the cooked `BAYC` bytes last written by `bay_cook`.
#[unsafe(no_mangle)]
pub extern "C" fn bay_cooked() -> *const u8 {
    bay::cooked_ptr()
}

/// Takes the pack in the room: from then on this core's world is the Bay's, not the town's. Returns how many packs
/// it holds, or -1 where the bytes are not a pack. Every core that makes or asks about the same world must hold
/// the same packs.
#[unsafe(no_mangle)]
pub extern "C" fn bay_load() -> i32 {
    load_bay(true)
}

/// Takes a pack for a possible relocation without changing the active edit-pruning focus.
#[unsafe(no_mangle)]
pub extern "C" fn bay_load_staged() -> i32 {
    load_bay(false)
}

fn load_bay(update_focus: bool) -> i32 {
    let held = bay::load();
    // Invalidate `make_finer`'s cached parent sector so it never serves pre-load cells.
    // What sleeps over a fine pack that has come stands on the ground as it now is (sleep.rs `ground_came`, #370).
    // Only in a core that moves anything: most only make sectors, and are given no solver for this.
    INSTANCE.with_borrow_mut(|i| {
        i.finer_of = None;
        if let Some((lo, hi, gstep)) = bay::came() {
            if update_focus && gstep <= 10 && !i.explicit_focus {
                i.last_focus_xz = Some([lo[0].midpoint(hi[0]), lo[1].midpoint(hi[1])]);
            }
            if let Some(b) = i.bodies.as_mut() {
                b.ground_came(lo, hi, Some(gstep));
            }
            if update_focus && gstep <= 10 {
                prune_phone_ground_edits(i);
            }
        }
    });
    held
}

/// Makes this core's world the Bay's with no pack held yet (bay.rs `begin`): packs then come and go.
#[unsafe(no_mangle)]
pub extern "C" fn bay_begin() {
    bay::begin();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Null on invalid size or allocation failure. The caller may retry with coverage alone.
#[unsafe(no_mangle)]
pub extern "C" fn bay_marks_room(bytes: usize) -> *mut u8 {
    bay::marks_room(bytes)
}

/// Takes the road's marks from the street graph in the room (`bay_marks_room`; bay.rs `marks`): every core of a world is told
/// the same before its sectors are made. Returns how many segments it holds, or -1 where the bytes are not marks.
#[unsafe(no_mangle)]
pub extern "C" fn bay_marks() -> i32 {
    let n = bay::marks();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// The local road survey for the primary visibility pass (#1406).
#[unsafe(no_mangle)]
pub extern "C" fn bay_road_field(x: i32, z: i32) -> *const f32 {
    bay::road::field(x, z)
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_road_field_words() -> usize { bay::road::field_words() }

/// Install the compact subset used for render relief and foot placement.
/// Return a segment count, -1 for invalid data, -2 to retry after memory
/// pressure, or -3 when page indexing would exceed the work budget.
#[unsafe(no_mangle)]
pub extern "C" fn bay_road_finish() -> i32 { bay::load_marks(true) }

/// Sound calls this only after a footfall has found live asphalt. Reject
/// other decks and cuts, and check overhead cover before adding a splash.
#[unsafe(no_mangle)]
pub extern "C" fn world_road_step(x: f64, z: f64, y: i32, rain: f32) -> u32 {
    let (ix, iz) = (x.floor() as i32, z.floor() as i32);
    let (fx, fz) = ((x - x.floor()) as f32, (z - z.floor()) as f32);
    let cell = [ix, y, iz];
    let Some((_, runoff)) = bay::road::profile(cell, fx, fz) else { return 0 };
    let c = bay::road::contact(cell, fx, fz, [0.0; 2], |_, _| true);
    if c.on_iron() { return 1; }
    if rain > 0.15 && c.pooling(cell, fx, fz, rain, runoff) * rain > 0.5
        && INSTANCE.with_borrow_mut(|i| moving(i).ground.under(ix, y + 320, iz, 317) == i32::MIN)
    { return 2; }
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_road_epoch() -> u32 { bay::pack_gen() }

/// Refine an existing height query for a shoe or a drawn tyre. A live
/// material check rejects edits even when the new floor has the old height.
#[unsafe(no_mangle)]
pub extern "C" fn world_road_top(x: f64, z: f64, top: i32) -> f32 {
    if !bay::on() || top == i32::MIN { return top as f32; }
    let (ix, iz) = (x.floor() as i32, z.floor() as i32);
    let Some(h) = bay::road::height([ix, top - 1, iz], (x - x.floor()) as f32, (z - z.floor()) as f32) else { return top as f32 };
    let mat = INSTANCE.with_borrow_mut(|i| kinds::material(moving(i).ground.kind_no_alloc(ix, top - 1, iz)));
    if mat != kinds::ASPHALT { return top as f32; }
    h + bay::road::contact([ix, top - 1, iz], (x - x.floor()) as f32, (z - z.floor()) as f32, [0.0; 2], |_, _| true).lift()
}

/// Takes surveyed kerb polylines from the street graph in the room (`bay_room`; bay.rs `kerbs`): every core of a world
/// is told the same before its sectors are made so sidewalks follow surveyed edges at sub-cell precision. Returns how
/// many polylines it holds, or -1 where the bytes are not kerbs.
#[unsafe(no_mangle)]
pub extern "C" fn bay_kerbs() -> i32 {
    let n = bay::kerbs();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// Takes surveyed elevated bridges, viaducts, ramps and piers in the room (`bay_room`; bay.rs `bridges`): every core
/// of a world is told the same before its sectors are made (#228). Returns span count, or -1 on invalid bytes.
#[unsafe(no_mangle)]
pub extern "C" fn bay_bridges() -> i32 {
    let n = bay::bridges();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// Elevated bridge deck driving-surface top cell (`top_g + 1`, matching `feet_at`) at `(x, z)` for OSM `layer`,
/// or `i32::MIN` when no bridge deck at that layer covers `(x, z)` (#228).
#[unsafe(no_mangle)]
pub extern "C" fn bay_bridge_y(x: i32, z: i32, layer: i32) -> i32 {
    bay::bridge_y(x, z, layer)
}

/// Excavated Broadway Tunnel driving-surface top cell (`floor_g + 1`, matching `feet_at` & `bay_bridge_y`)
/// when `(x, z)` lies inside either drivable tunnel bore, or `i32::MIN` outside (#352).
#[unsafe(no_mangle)]
pub extern "C" fn bay_tunnel_y(x: i32, z: i32) -> i32 {
    bay::tunnel_y(x, z)
}

/// Lets go of one pack, named by where its ground starts and how far apart its samples are. Returns how many are held.
/// What sleeps on it sleeps on (sleep.rs: a pack that leaves takes the knowing of the ground, not the ground).
#[unsafe(no_mangle)]
pub extern "C" fn bay_drop(x0: i32, z0: i32, gstep: i32) -> i32 {
    let n = bay::drop(x0, z0, gstep);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// A landmark stands here (#450, bay.rs `hero`): its rule's sort, where its frame's middle is (x, z, cells), its foot's
/// height (cells) and its turn (millionths of a radian, from x towards z). Every core of a world is told the same,
/// before its sectors are made. 0 where no rule has that sort.
#[unsafe(no_mangle)]
pub extern "C" fn bay_hero(sort: u32, x: i32, z: i32, foot: i32, turn: i32) -> i32 {
    let n = bay::hero(sort, x, z, foot, turn);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// Whether this core makes landmarks as the world's cells (bay.rs `landmarks`): 0 leaves them out.
#[unsafe(no_mangle)]
pub extern "C" fn bay_landmarks(on: i32) {
    bay::landmarks(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Whether this core builds with Style C rules (bay.rs `style`, #1042): 0 = previous look, non-zero = Style C (default).
#[unsafe(no_mangle)]
pub extern "C" fn bay_style(on: i32) {
    bay::style(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Whether this core's sectors hold the cells of street lamps, stop signs and poles (bay/furniture.rs, #1450): 0 in a
/// core that makes the drawn world, where the page draws their true shapes. What is solid always holds them.
#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture_drawn(on: i32) {
    bay::furniture::set_drawn(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// The street lamps, stop signs and poles whose foot is in a square of columns `size` wide (#1450): how many, eight
/// numbers each at `bay_furniture_told` (bay/furniture.rs `tell`).
#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture(x: i32, z: i32, size: i32) -> usize {
    bay::furniture::tell(x, z, size)
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture_told() -> *const i32 {
    bay::furniture::told()
}

/// Whether this core fits clean parametric roofs (planes, parapets, rooftop boxes) on Bay tiles (bay.rs `roofs`, #1108).
/// Default on (`1`); set `0` to keep the legacy cleaned lidar roof scan for A/B checks.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roofs(on: i32) {
    bay::roofs(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Diagnostic: fitted roof kind for building `bldg_idx` in loaded pack `pack_idx` (#1108).
/// Returns `0=Scan`, `1=Flat`, `2=Shed`, `3=Gable`, `4=Hip`, or `-1` if out of bounds.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roof_kind(pack_idx: i32, bldg_idx: i32) -> i32 {
    bay::roof_kind(pack_idx, bldg_idx)
}

/// Diagnostic: cells the parapet of a fitted flat roof rises (`0` = no ring, #1108), or `-1` for any other building.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roof_parapet(pack_idx: i32, bldg_idx: i32) -> i32 {
    bay::roof_parapet(pack_idx, bldg_idx)
}

/// Diagnostic: number of kept clean rooftop boxes in loaded pack `pack_idx` (#1108), or `-1` if out of bounds.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roof_boxes(pack_idx: i32) -> i32 {
    bay::roof_boxes_count(pack_idx)
}

/// Maximum padded cell volume for bake-time `hero_faces` calls (64M cells: safely above City Hall's ~23.5M far-bake
/// block at step 4, while blocking the ~1.08B / 2.15 GiB `1025^3` allocation).
#[cfg(feature = "offline-tools")]
const MAX_HERO_FACE_CELLS: usize = 1 << 26;

/// The outside faces of a block of a landmark (#423, heroes.rs `faces`) in cells `step` wide, for its far model:
/// returns how many words, which are at `hero_faces_at`.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_faces(sort: u32, step: i32, u: i32, y: i32, w: i32, nu: i32, ny: i32, nw: i32) -> usize {
    if nu <= 0 || ny <= 0 || nw <= 0 || step <= 0 {
        return 0;
    }
    let gu = (nu.min(1023) as usize) + 2;
    let gy = (ny.min(1023) as usize) + 2;
    let gw = (nw.min(1023) as usize) + 2;
    let Some(cells) = gu.checked_mul(gy).and_then(|v| v.checked_mul(gw)) else {
        return 0;
    };
    if cells > MAX_HERO_FACE_CELLS {
        return 0;
    }
    heroes::faces(sort, step, [u, y, w], [nu, ny, nw])
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_faces_at() -> *const u32 {
    heroes::faces_at()
}

/// One number of the box a landmark keeps within, in its own metres (heroes.rs `reach`): 0 to 2 its low corner
/// (u, y, w), 3 to 5 its high. Not a number where there is no such landmark.
#[unsafe(no_mangle)]
pub extern "C" fn hero_reach(sort: u32, which: usize) -> f32 {
    heroes::reach(sort).and_then(|r| r.get(which).copied()).unwrap_or(f32::NAN)
}

/// One number of a landmark's own light by night (heroes.rs `night`). Not a number where it has none.
#[unsafe(no_mangle)]
pub extern "C" fn hero_night(sort: u32, which: usize) -> f32 {
    heroes::night(sort).and_then(|r| r.get(which).copied()).unwrap_or(f32::NAN)
}

/// Whether a landmark's rule is all there is at (u, w) in its frame, metres (heroes.rs `owns`): 1, or 0.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_owns(sort: u32, u: f32, w: f32) -> i32 {
    heroes::owns(sort, u, 0.0, w) as i32
}

/// The Golden Gate's own geometry for its drive check (heroes.rs `gg_probe`, test/golden-gate.mjs, #1120): what
/// `which` names, at (u, w) in its frame, metres.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_gg(which: u32, u: f32, w: f32) -> f32 {
    heroes::gg_probe(which, u, w)
}

/// Only tree faces inside a measured Conservatory palm crown are replaced by its fronds.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_owns_tree(sort: u32, u: f32, w: f32) -> i32 {
    (sort == heroes::CONSERVATORY && heroes::valley_palm_return(u, w)) as i32
}

/// Switches this instance into or out of pure Studio Podium mode (#630): an infinite flat studio floor at
/// `y = 255` with a flush circular turntable at `(0, 0)` and zero buildings, roads, trees, or poles.
#[unsafe(no_mangle)]
pub extern "C" fn world_podium(on: u32) {
    let want = on != 0;
    if podium::on() == want {
        return;
    }
    podium::set(want);
    INSTANCE.with_borrow_mut(|i| {
        i.finer_of = None;
        i.bodies = None;
        i.out_pending = false;
        i.nav.reset();
    });
}

/// Generated-town shop nearest the requested column, or null in the Bay, on the podium, or outside a town block.
#[unsafe(no_mangle)]
pub extern "C" fn town_shop_front(x: i32, z: i32, shop: u32) -> *const i32 {
    if podium::on() || bay::on() || shop >= 5 || x.unsigned_abs() > 10_000_000 || z.unsigned_abs() > 10_000_000 {
        return std::ptr::null();
    }
    let Some(front) = city::shop_front(x, z, shop) else { return std::ptr::null() };
    INSTANCE.with_borrow_mut(|i| { i.out = front; i.out.as_ptr() })
}

/// How high the ground is at a column of the finest cells.
#[unsafe(no_mangle)]
pub extern "C" fn ground_at(x: i32, z: i32) -> i32 {
    city::ground(x, z)
}

/// Where someone on foot stands at a column by the town's rule (city::footing): the height of their feet.
#[unsafe(no_mangle)]
pub extern "C" fn feet_at(x: i32, z: i32) -> i32 {
    city::footing(x, z).0
}

/// Where the ground's surface is at a column of the Bay, in quarter cells (2.5 cm): what a wheel meets on a graded road
/// (bay.rs `surface4`). On the podium or in the town, the top of its top cell.
#[unsafe(no_mangle)]
pub extern "C" fn surface4_at(x: i32, z: i32) -> i32 {
    if podium::on() {
        (podium::FLOOR_Y + 1) * 4
    } else if bay::on() {
        bay::surface4(x, z)
    } else {
        city::footing(x, z).0 * 4
    }
}

/// What is under someone on foot at a column by the town's rule: the sort of block (0 open country, 1 shore, 2 park,
/// 3 homes, 4 towers, 5 yard), and 8 more if it is paving.
#[unsafe(no_mangle)]
pub extern "C" fn paving_at(x: i32, z: i32) -> i32 {
    let (_, paved, sort) = city::footing(x, z);
    sort + if paved { 8 } else { 0 }
}

/// What stands on one column of the Bay for the street-mound check (bay.rs `street_probe`, #1115): eight numbers
/// (raw class, drawn class, ground cell, what stands, its top, trunk here, surveyed trunk near, ground kind), or null
/// off the Bay.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_street_probe(x: i32, z: i32) -> *const i32 {
    if !bay::on() {
        return std::ptr::null();
    }
    let v = bay::street_probe(x, z);
    STREET_PROBE.with_borrow_mut(|o| { *o = v; o.as_ptr() })
}

#[cfg(feature = "offline-tools")]
thread_local! {
    static STREET_PROBE: std::cell::RefCell<[i32; 8]> = const { std::cell::RefCell::new([0; 8]) };
}

/// What the ground's top is made of at a column by the land's own rule, before anything was done to it: its kind.
/// A question of the rule alone, so it costs what `ground_at` does and makes no sector (`world_kind` makes one).
#[unsafe(no_mangle)]
pub extern "C" fn top_at(x: i32, z: i32) -> u32 {
    city::top(x, z) as u32
}

/// How big a box round a change is asked what still holds: 16 m across and deep, 22 m tall.
pub const SETTLE: [usize; 3] = [160, 224, 160];
/// The box a charge is asked about in again, in blocks (support.rs `release_far`): 32 m across, 25.6 m tall, whole sectors.
pub const WIDE: [usize; 3] = [320, 256, 320];
/// How many times over what has landed is asked again whether it holds, in the support rule's own tests: a heap
/// took six to come to rest, and nine once a cell could be crushed by what rests on it.
pub const ROUNDS: u32 = 12;

// ── Bodies: what has come loose and moves (bodies.rs). One instance, in a worker of its own or the world process. ──

fn make_bodies(finer: bool, keep_limit: Option<usize>, budget: Option<(bodies::Tier, usize, usize, usize)>) -> Box<bodies::Bodies> {
    let mut b = Box::new(bodies::Bodies::new());
    b.ground.scratch.finer = finer;
    if let Some((tier, keeps, max_bodies, max_fires)) = budget {
        b.set_budget(tier, keeps, max_bodies, max_fires);
    } else if let Some(limit) = keep_limit {
        b.ground.set_keep_limit(limit);
    }
    b
}

fn moving(i: &mut Instance) -> &mut bodies::Bodies {
    // A solver made anew (after `world_forget`) is told what the last was: whether cells may hold finer cells,
    // and any device tier / sector cache / play cap set by `world_budget` or `world_memory_budget`.
    let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
    i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget))
}

/// Returns the solver for a call whose return value is `b.out.len()`, clearing `b.out` unless a preceding
/// `bodies_hang_tick` left `EDIT`/`BORN`/`DUST` records waiting to ride out with this response (#334).
fn begin_out(i: &mut Instance) -> &mut bodies::Bodies {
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

/// Bounds how many full 64³ sectors (`Kept::Cells`, 512 KB each) this core's solver keeps cached in WASM memory
/// (clamped to `4..=256`), immediately evicting excess cached sectors and `Sector::Bits` slots.
#[unsafe(no_mangle)]
pub extern "C" fn world_memory_budget(keeps: usize) {
    INSTANCE.with_borrow_mut(|i| {
        let clamped = keeps.clamp(4, 256);
        i.keep_limit = Some(clamped);
        if let Some(b) = i.bodies.as_mut() {
            b.ground.set_keep_limit(clamped);
        }
    })
}

/// Sets the explicit device tier (`0` desktop, `1` tablet, `2` phone), `Kept::Cells` sector cache limit,
/// loose body cap, and static fire cap (#255) so `bay.ts` `BUDGETS` is the single owner of every tier cap.
#[unsafe(no_mangle)]
pub extern "C" fn world_budget(tier: u32, keeps: usize, max_bodies: usize, max_fires: usize) {
    INSTANCE.with_borrow_mut(|i| {
        let tier = bodies::Tier::from_u32(tier);
        bay::reuse_packs(tier == bodies::Tier::Phone);
        i.fine_buf.phone = tier == bodies::Tier::Phone;
        let clamped = keeps.clamp(4, 256);
        i.keep_limit = Some(clamped);
        i.budget = Some((tier, clamped, max_bodies, max_fires));
        if tier == bodies::Tier::Phone {
            let (fx, fz) = i.last_focus_xz.map_or((0.0, 0.0), |[x, z]| (x as f32, z as f32));
            trim_phone_nav_tiles(i, fx, fz);
            i.fine_buf.trim_phone();
        }
        if let Some(b) = i.bodies.as_mut() {
            b.set_budget(tier, clamped, max_bodies, max_fires);
            i.last_pruned_edit_gen = 0;
            i.last_pruned_focus_xz = None;
            prune_phone_ground_edits(i);
        }
    })
}

/// Tells the solver of edits made by someone else (a blast): the edits written at `edits_room`. `after` is how many of
/// the solver's own edits their maker had heard of when it made them, so that everyone applies all edits in one order;
/// under zero puts them last.
#[unsafe(no_mangle)]
pub extern "C" fn world_edit(after: i32) {
    tell_world_edit(after, None, false);
}

/// Applies a transient edit. A positive group ID makes its lifetime page-managed.
#[unsafe(no_mangle)]
pub extern "C" fn world_edit_transient(after: i32, group: i32) {
    tell_world_edit(after, Some(group.max(0) as u32), false);
}

/// Keeps the local mover's solver edits until they are retired by the page.
#[unsafe(no_mangle)]
pub extern "C" fn world_page_retires_edits() {
    INSTANCE.with_borrow_mut(|i| i.page_retires_edits = true);
}

/// Retires sorted page group IDs followed by sorted solver edit serials, supplied via `edits_room`.
#[unsafe(no_mangle)]
pub extern "C" fn world_retire_edits(group_count: usize) {
    INSTANCE.with_borrow_mut(|i| {
        let (Some(b), Some((groups, serials))) = (i.bodies.as_mut(), i.edits.split_at_checked(group_count)) else {
            reclaim_edits_scratch(&mut i.edits);
            return;
        };
        i.nav.sync_edits(&b.ground);
        let mut pruned = false;
        let mut back = Vec::new();
        for at in 0..b.ground.edits.len() {
            let matches = match b.ground.edit_group(at) {
                Some(id) => groups.binary_search_by_key(&id, |&word| word as u32).is_ok(),
                None if !b.ground.edit_is_transient(at) => false,
                None => {
                    let serial = b.ground.edit_serial(at);
                    serial != 0 && serials.binary_search_by_key(&serial, |&word| word as u32).is_ok()
                }
            };
            if matches && let Some((lo, hi)) = b.ground.clear_edit(at) {
                b.wake_in_cells(lo, hi, 2);
                i.nav.mark_dirty_box(lo, hi);
                back.push((lo, hi));
                pruned = true;
            }
        }
        if pruned {
            b.ground.compact_edits();
            i.nav.seen_edits = b.ground.edits.len();
            b.invalidate_joint_world_anchors();
            b.gave_back(back);
        }
        reclaim_edits_scratch(&mut i.edits);
    });
}

/// Whether an edit reaches the timber trim within these inclusive cell bounds.
#[unsafe(no_mangle)]
pub extern "C" fn world_trim_edited(x: i32, y: i32, z: i32, u: i32, v: i32, w: i32) -> u32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().is_some_and(|b| b.ground.trim_edited([x, y, z], [u, v, w])) as u32)
}

/// The durable cut record a mover can emit. Earlier cores knew about
/// walk-ins but reported all detached cells as ordinary debris.
#[unsafe(no_mangle)]
pub extern "C" fn world_display_cut_tag() -> u32 {
    bodies::DISPLAY_CUT
}

/// Number of unfinished display hits the page can keep for replay.
#[unsafe(no_mangle)]
pub extern "C" fn world_display_hit_limit() -> usize {
    bodies::DISPLAY_HIT_LIMIT
}

/// 0 complete, 1 waiting for support, 2 incomplete due to overload (consumed once).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_display_status() -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.display_status()))
}

/// Opaque replay position for an unfinished hit, or -1 when settled.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_display_progress(x: i32, y: i32, z: i32, radius: i32, previous: i32) -> i32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(-1, |b| b.display_progress([x, y, z], radius, previous)))
}

/// Close an interrupted blast after replay. Only the missing permanent
/// display cuts are reported, with their usual solver serials.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_replay_display_blast(x: i32, y: i32, z: i32, radius: i32, progress: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.resume_display_blast([x, y, z], radius, progress);
        b.out.len()
    })
}

/// Fitted walk-in geometry, in the same edit order on the page and the mover.
#[unsafe(no_mangle)]
pub extern "C" fn world_edit_walk_in(after: i32, group: u32) {
    tell_world_edit(after, (group != 0).then_some(group), true);
}

fn tell_world_edit(after: i32, group: Option<u32>, walk_in: bool) {
    let after = usize::try_from(after).ok();
    INSTANCE.with_borrow_mut(|i| {
        if let Some(b) = i.bodies.as_ref() {
            i.nav.sync_edits(&b.ground);
        }
        let edits = read_edits(&i.edits);
        reclaim_edits_scratch(&mut i.edits);
        for e in &edits {
            let (lo, hi) = bodies::reach(e);
            if lo[0] < hi[0] && lo[1] < hi[1] && lo[2] < hi[2] {
                i.nav.mark_dirty_box(lo, hi);
                // Only seed focus from edits when no L0 `bay_load` or `bodies_blast` focus exists yet (prevents distant peer/board edits hijacking focus, #544).
                if i.last_focus_xz.is_none() {
                    i.last_focus_xz = Some([lo[0].midpoint(hi[0]), lo[2].midpoint(hi[2])]);
                }
            }
        }
        let n_edits = {
            let b = moving(i);
            for e in edits {
                // Whatever sleeps where the world has changed is stepped again, and sleeps again if nothing reached it.
                let (lo, hi) = bodies::reach(&e);
                if (0..3).any(|axis| lo[axis] >= hi[axis]) {
                    continue;
                }
                b.wake_in_cells(lo, hi, 2);
                b.stir_edit(&e);
                b.was_cut(lo, hi);
                if walk_in {
                    b.ground.push_grouped_walk_in(e, after, group.unwrap_or(0));
                } else if let Some(group) = group {
                    b.ground.push_transient(e, after, group);
                } else {
                    b.ground.push(e, false, after);
                }
            }
            b.invalidate_joint_world_anchors();
            b.ground.edits.len()
        };
        i.nav.seen_edits = n_edits;
        prune_phone_ground_edits(i);
    })
}

/// Has the solver make again what it kept of the world's cells in a box of columns (#526): a pack of the Bay came there
/// after it was asked about. Nothing done to the world is forgotten. With no solver yet nothing was kept, so none is
/// made for it (#398: a page core told of every tile it takes never grows a solver it does not use).
#[unsafe(no_mangle)]
pub extern "C" fn world_regrow(x0: i32, z0: i32, x1: i32, z1: i32) {
    INSTANCE.with_borrow_mut(|i| {
        i.nav.mark_dirty_box([x0, i32::MIN / 2, z0], [x1, i32::MAX / 2, z1]);
        // (and what sleeps over those columns is woken to stand on them as they are now made, #370)
        if let Some(b) = i.bodies.as_mut() {
            b.ground_came([x0, z0], [x1, z1], None);
        }
    })
}

/// Has the solver make and keep one 64³ sector of the world's cells now (#259), so that a blast there later reads it
/// from `Ground::kept` instead of making it in its own call. No page caller yet (for warming a predicted impact box
/// ahead of a rocket in flight). Keeping it obeys the sector cache's limit (`world_budget`). Returns how many mixed
/// sectors are kept (`core_mem_stat(5)`); one all of a kind is kept too, without adding to that count.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn world_warm_sector(sx: i32, sy: i32, sz: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let s = tree::SIDE as i32;
        let _ = b.ground.region([sx.saturating_mul(s), sy.saturating_mul(s), sz.saturating_mul(s)], [1, 1, 1]);
        b.ground.kept_cells_count() as u32
    })
}

/// Forgets everything done to the world and everything that moves in it: the instance is as it began. For a page that
/// leaves one world for another (#264): the other's edits are then told with `world_edit`.
#[unsafe(no_mangle)]
pub extern "C" fn world_forget() {
    INSTANCE.with_borrow_mut(|i| {
        i.bodies = None;
        i.out_pending = false;
        i.last_focus_xz = None;
        i.explicit_focus = false;
        i.last_pruned_edit_gen = 0;
        i.last_pruned_focus_xz = None;
        reclaim_edits_scratch(&mut i.edits);
        i.nav.reset();
        if i.budget.is_some_and(|(tier, ..)| tier == bodies::Tier::Phone) {
            support::trim_phone_scratch();
        }
    });
    PILLARS_BUF.with_borrow_mut(|p| p.clear());
}

/// A blast at a point, of the solver's own doing: the edit is made here (do not also tell it with `world_edit`),
/// what it empties comes out as lumps, and what it leaves unheld comes loose. `after` is how many of the solver's own
/// edits the blast's maker had heard of; under zero puts it last. `spark` (not zero) lets it set alight what can
/// burn round it. Returns how many words tell it, at `bodies_words`:
/// records as in bodies.rs (cells taken out of the world, each body born, dust).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_blast(x: i32, y: i32, z: i32, radius: i32, after: i32, spark: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if !i.explicit_focus {
            i.last_focus_xz = Some([x, z]);
        }
        if let Some(b) = i.bodies.as_ref() {
            i.nav.sync_edits(&b.ground);
        }
        let (out_len, extra, n_edits) = {
            let b = begin_out(i);
            let edits_before = b.ground.edits.len();
            b.blast([x, y, z], radius, if after < 0 { None } else { Some(after as usize) }, spark != 0);
            let out_len = b.out.len();
            let extra: Vec<_> = b.ground.edits[edits_before..].iter().map(bodies::reach).collect();
            let n_edits = b.ground.edits.len();
            (out_len, extra, n_edits)
        };
        let far = radius.saturating_mul(3).saturating_add(2);
        i.nav.mark_dirty_box(
            [x.saturating_sub(far), y.saturating_sub(far), z.saturating_sub(far)],
            [x.saturating_add(far).saturating_add(1), y.saturating_add(far).saturating_add(1), z.saturating_add(far).saturating_add(1)],
        );
        for (lo, hi) in extra {
            i.nav.mark_dirty_box(lo, hi);
        }
        i.nav.seen_edits = n_edits;
        prune_phone_ground_edits(i);
        out_len
    })
}

/// Sets the explicit player/camera focus `(x, z)` in fine cells for phone-tier ground-edit pruning (#541).
#[unsafe(no_mangle)]
pub extern "C" fn world_set_focus(x: i32, z: i32) {
    INSTANCE.with_borrow_mut(|i| {
        i.last_focus_xz = Some([x, z]);
        i.explicit_focus = true;
        prune_phone_ground_edits(i);
    })
}

/// Moves the bodies on by `dt` seconds. Returns how many words tell it, at `bodies_words`: where each body is, which
/// have come to rest and the cells they are now.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_advance(dt: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let out_len = {
            let b = begin_out(i);
            b.advance(dt);
            b.out.len()
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

/// Emits current body poses, flame positions, and ragdoll poses at `bodies_words` without stepping simulation time
/// or advancing time-sliced queues (#334).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_flush() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.flush();
        b.out.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn bodies_words() -> *const u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).out.as_ptr())
}

/// How many bodies are moving (and what else is yet to be stepped for, `Bodies::busy`): none, and there is nothing
/// to call `bodies_advance` for. What a ghost put somewhere else may have woken is woken first (`busy_now`, #370).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_count() -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).busy_now())
}

/// How many bodies sleep with nothing under them (#370, `Bodies::asleep_unsupported`): none, unless something is
/// wrong. All of them, for the flight recorder's `asleep_unsupported` when a scene has just come to rest.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unsupported() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).asleep_unsupported() as u32)
}

/// The same of at most `most` sleepers, going on from where the last call stopped (`asleep_unsupported_some`): what a
/// call costs does not grow with how many sleep. For asking while things move.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unsupported_some(most: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).asleep_unsupported_some(most as usize) as u32)
}

/// How many sleepers the last of either could not judge (`Bodies::unjudged`): on a joint that may or may not be at
/// rest, or over a column of the Bay whose fine pack is not held. Told apart, and no fault.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unjudged() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).unjudged as u32)
}

/// The first body the last `bodies_asleep_unsupported` found: its id (`what` 0) or where it is along x, y or z
/// (`what` 1 to 3), in the world's cells. Nothing (0) when it found none.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_asleep_unsupported_at(what: u32) -> f64 {
    INSTANCE.with_borrow_mut(|i| moving(i).unsupported_at.map_or(0.0, |(id, at)| match what { 0 => id as f64, 1..=3 => at[what as usize - 1], _ => 0.0 }))
}

#[unsafe(no_mangle)]
pub extern "C" fn bodies_tried() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).tried)
}

/// The clamped simulation `dt` (seconds) stepped by the most recent `bodies_advance` call (`0.0` after `bodies_flush`),
/// so hosts advance their own actor/rule timers on the exact same capped clock (#334).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_last_dt() -> f32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0.0, |b| b.last_dt))
}

/// Number of rigid-body substeps actually taken by the latest advance.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_last_steps() -> u32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().filter(|b| b.last_dt > 0.0).map_or(0, |b| b.steps))
}

/// Sets alight what can burn within `radius` cells of a point. Returns how many cells caught.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_ignite(x: i32, y: i32, z: i32, radius: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).ignite([x, y, z], radius, false))
}

/// How many cells are alight.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_burning() -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).fire.burning())
}

/// What a cell of the world the solver moves in is made of, edits and all: 0 for air (kinds.rs for the rest).
#[unsafe(no_mangle)]
pub extern "C" fn world_kind(x: i32, y: i32, z: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        moving(i).ground.kind_no_alloc(x, y, z) as u32
    })
}

/// Whether a cell of the world is solid (`1`) or air (`0`), edits and all, without allocating 512 KB `Ground::kept` sectors.
#[unsafe(no_mangle)]
pub extern "C" fn world_solid(x: i32, y: i32, z: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        moving(i).ground.solid_no_alloc(x, y, z) as u32
    })
}

/// Whether a cell of the world stops a body (`1`): solid, and not of what gives way (kinds.rs `gives_way`, leaves),
/// as the solver has it (`Ground::stops`). What the page asks to tell a player shut inside a wall from one in a bush.
#[unsafe(no_mangle)]
pub extern "C" fn world_stops(x: i32, y: i32, z: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        moving(i).ground.stops(x, y, z) as u32
    })
}

/// Fast single-call 3D DDA line-of-sight check between `(ax, ay, az)` and `(bx, by, bz)`.
/// Returns `1` if clear (air, water, glass, foliage) and `0` if blocked by an opaque solid voxel.
#[unsafe(no_mangle)]
pub extern "C" fn world_los(ax: f32, ay: f32, az: f32, bx: f32, by: f32, bz: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        if i.last_focus_xz.is_none() && ax.is_finite() && az.is_finite() {
            i.last_focus_xz = Some([ax.floor() as i32, az.floor() as i32]);
        }
        moving(i).ground.world_los([ax, ay, az], [bx, by, bz]) as i32
    })
}

/// Samples a 3D strided grid of solidity flags (`0`/`1`) at `(ox + ix * step, oy + iy * step, oz + iz * step)`
/// laid out as `ix + nx * (iz + nz * iy)`, returning the byte pointer (or null on invalid/empty bounds).
#[unsafe(no_mangle)]
pub extern "C" fn world_solid_box(ox: i32, oy: i32, oz: i32, step: i32, nx: u32, ny: u32, nz: u32) -> *const u8 {
    INSTANCE.with_borrow_mut(|i| {
        if i.bodies.is_none() {
            let _ = moving(i);
        }
        let bodies = i.bodies.as_mut().unwrap();
        bodies.ground.sample_solid_box(ox, oy, oz, step, nx as usize, ny as usize, nz as usize, &mut i.solid_box);
        if i.solid_box.is_empty() { std::ptr::null() } else { i.solid_box.as_ptr() }
    })
}

/// Top solid cell + 1 at or below `y` within `depth` cells (edits and all), or `i32::MIN` if none.
#[unsafe(no_mangle)]
pub extern "C" fn world_under(x: i32, y: i32, z: i32, depth: i32) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ground.under(x, y, z, depth))
}

#[inline]
fn resolve_rubble_unedited(c: RubbleCol, from_y: i32, depth: i32, up: i32) -> f32 {
    let y_lo = from_y - depth;
    let y_hi = from_y + up;
    let mut solid_top = i32::MIN;
    if from_y < c.ground_top {
        solid_top = solid_top.max(c.ground_top);
    }
    if c.build_lo < c.build_hi && from_y >= c.build_lo && from_y < c.build_hi {
        solid_top = solid_top.max(c.build_hi);
    }
    if c.deck_lo < c.deck_hi && from_y >= c.deck_lo && from_y < c.deck_hi {
        solid_top = solid_top.max(c.deck_hi);
    }
    if solid_top != i32::MIN {
        return if solid_top <= y_hi { solid_top as f32 } else { (from_y + 1000) as f32 };
    }
    let mut best = i32::MIN;
    if c.ground_top <= from_y && c.ground_top > y_lo {
        best = best.max(c.ground_top);
    }
    if c.build_lo < c.build_hi && c.build_hi <= from_y && c.build_hi > y_lo {
        best = best.max(c.build_hi);
    }
    if c.deck_lo < c.deck_hi && c.deck_hi <= from_y && c.deck_hi > y_lo {
        best = best.max(c.deck_hi);
    }
    if best != i32::MIN { best as f32 } else { c.ground_top as f32 }
}

/// Fills an `n x n` grid of surface heights (cells, `f32`) for GPU rubble at `(x0 + i * step, z0 + j * step)` (#332).
/// Looks down `depth` cells from `from_y`, and if already solid at `from_y` looks up `up` cells (returning
/// `from_y + 1000` when still solid, so tall walls deflect rubble horizontally while low roofs/uphill slopes return
/// their true top). Evaluates terrain, buildings and all edits in `Ground::edits` directly per column without
/// building 64³ sectors. Returns a pointer to `n * n` `f32` values in Wasm linear memory.
#[unsafe(no_mangle)]
pub extern "C" fn rubble_tile(x0: i32, z0: i32, step: i32, n: i32, from_y: i32, depth: i32, up: i32) -> *const f32 {
    INSTANCE.with_borrow_mut(|inst| {
        let n_u = (n.max(1) as usize).min(128);
        let step = step.max(1);
        let depth = depth.clamp(1, 127);
        let up = up.clamp(0, 64);
        let span = (depth + up + 1).min(192) as usize;
        let y_lo = from_y - depth;
        let y_hi = y_lo + span as i32;
        let count = n_u * n_u;
        let empty_col = RubbleCol { ground_top: 0, ground_kind: 0, build_lo: 0, build_hi: 0, build_kind: 0, deck_lo: 0, deck_hi: 0 };
        inst.rubble_cols.resize(count, empty_col);
        inst.rubble_heights.resize(count, 0.0);

        if podium::on() {
            podium::rubble_tile_cols(x0, z0, step, n_u, &mut inst.rubble_cols[..count]);
        } else if bay::on() {
            bay::rubble_tile_cols(x0, z0, step, n_u, &mut inst.rubble_cols[..count]);
        } else {
            city::rubble_tile_cols(x0, z0, step, n_u, &mut inst.rubble_cols[..count]);
        }

        let x1_excl = x0 + (n_u as i32 - 1) * step + 1;
        let z1_excl = z0 + (n_u as i32 - 1) * step + 1;
        let edits: &[Edit] = inst.bodies.as_ref().map_or(&[], |b| b.ground.edits.as_slice());

        enum TileEdit<'a> {
            Blast(scratch::BlastBounds),
            Fill { centre: [i32; 3], r2: i64, r: i32, kind: tree::Kind },
            Boxes(&'a [scratch::BoxRun]),
            Runs,
        }

        let mut active: Vec<TileEdit<'_>> = Vec::new();
        let mut dirty = [0u64; 256]; // up to 128 * 128 = 16,384 bits
        let mut any_dirty = false;
        // (sample_idx, edit_ord, y_off, kind)
        let mut run_hits: Vec<(u32, u32, u8, tree::Kind)> = Vec::new();

        let mark_rect = |rx0: i32, rx1: i32, rz0: i32, rz1: i32, dirty: &mut [u64; 256], any_dirty: &mut bool| {
            let i0 = (rx0 - x0 + step - 1).div_euclid(step).max(0) as usize;
            let i1 = ((rx1 - 1 - x0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
            let j0 = (rz0 - z0 + step - 1).div_euclid(step).max(0) as usize;
            let j1 = ((rz1 - 1 - z0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
            if i0 < i1 && j0 < j1 {
                *any_dirty = true;
                for j in j0..j1 {
                    let row = j * n_u;
                    for i in i0..i1 {
                        let s = row + i;
                        dirty[s >> 6] |= 1u64 << (s & 63);
                    }
                }
            }
        };

        for e in edits {
            let (lo, hi) = bodies::reach(e);
            if hi[0] <= x0 || lo[0] >= x1_excl || hi[2] <= z0 || lo[2] >= z1_excl || hi[1] <= y_lo || lo[1] >= y_hi {
                continue;
            }
            let ord = active.len() as u32;
            match e {
                Edit::Ball { centre, radius, kind: 0 } => {
                    let bb = scratch::BlastBounds::new(*centre, *radius, scratch::lumps(centre));
                    let r = bb.max_reach as i32;
                    let i0 = (centre[0] - r - x0 + step - 1).div_euclid(step).max(0) as usize;
                    let i1 = ((centre[0] + r - x0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
                    let j0 = (centre[2] - r - z0 + step - 1).div_euclid(step).max(0) as usize;
                    let j1 = ((centre[2] + r - z0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
                    let mut hit = false;
                    let earth_r2 = bb.max_r2[kinds::EARTH as usize];
                    let deck_r2 = bb.max_r2[kinds::CONCRETE as usize];
                    for j in j0..j1 {
                        let wz = (z0 + (j as i32) * step) as i64;
                        let dz = wz - bb.centre[2];
                        let dz2 = dz.saturating_mul(dz);
                        if dz2 > bb.max_reach2 {
                            continue;
                        }
                        let row = j * n_u;
                        for i in i0..i1 {
                            let wx = (x0 + (i as i32) * step) as i64;
                            let dx = wx - bb.centre[0];
                            let dxz2 = dz2.saturating_add(dx.saturating_mul(dx));
                            if dxz2 > bb.max_reach2 {
                                continue;
                            }
                            let s = row + i;
                            let c = inst.rubble_cols[s];
                            let mut col_r2 = earth_r2.max(bb.max_r2[kinds::material(c.ground_kind) as usize]);
                            if c.build_lo < c.build_hi {
                                col_r2 = col_r2.max(bb.max_r2[kinds::material(c.build_kind) as usize]);
                            }
                            if c.deck_lo < c.deck_hi {
                                col_r2 = col_r2.max(deck_r2);
                            }
                            if dxz2 <= col_r2 {
                                dirty[s >> 6] |= 1u64 << (s & 63);
                                hit = true;
                            }
                        }
                    }
                    if hit {
                        any_dirty = true;
                        active.push(TileEdit::Blast(bb));
                    }
                }
                Edit::Ball { centre, radius, kind } => {
                    let r = *radius;
                    mark_rect(centre[0] - r, centre[0] + r + 1, centre[2] - r, centre[2] + r + 1, &mut dirty, &mut any_dirty);
                    active.push(TileEdit::Fill { centre: *centre, r2: (r as i64) * (r as i64), r, kind: scratch::plain(*kind) });
                }
                Edit::Boxes(boxes) => {
                    let mut hit = false;
                    for bx in boxes {
                        if bx.x1 <= x0 || bx.x0 >= x1_excl || bx.z1 <= z0 || bx.z0 >= z1_excl || bx.y1 <= y_lo || bx.y0 >= y_hi {
                            continue;
                        }
                        mark_rect(bx.x0, bx.x1, bx.z0, bx.z1, &mut dirty, &mut any_dirty);
                        hit = true;
                    }
                    if hit {
                        active.push(TileEdit::Boxes(boxes));
                    }
                }
                Edit::Runs(runs) | Edit::Rows(runs) => {
                    let before = run_hits.len();
                    for run in runs {
                        if run.y < y_lo || run.y >= y_hi || run.x1 <= x0 || run.x0 >= x1_excl {
                            continue;
                        }
                        let dz = run.z - z0;
                        if dz < 0 || dz % step != 0 {
                            continue;
                        }
                        let j = (dz / step) as usize;
                        if j >= n_u {
                            continue;
                        }
                        let i0 = (run.x0 - x0 + step - 1).div_euclid(step).max(0) as usize;
                        let i1 = ((run.x1 - 1 - x0).div_euclid(step) + 1).min(n_u as i32).max(0) as usize;
                        if i0 >= i1 {
                            continue;
                        }
                        let y_off = (run.y - y_lo) as u8;
                        let k = scratch::plain(run.kind);
                        let row = j * n_u;
                        for i in i0..i1 {
                            let s = row + i;
                            dirty[s >> 6] |= 1u64 << (s & 63);
                            run_hits.push((s as u32, ord, y_off, k));
                        }
                    }
                    if run_hits.len() > before {
                        any_dirty = true;
                        active.push(TileEdit::Runs);
                    }
                }
                Edit::Fine(_, _) => {}
            }
        }

        if !any_dirty {
            for s in 0..count {
                inst.rubble_heights[s] = resolve_rubble_unedited(inst.rubble_cols[s], from_y, depth, up);
            }
            return inst.rubble_heights.as_ptr();
        }

        if !run_hits.is_empty() {
            run_hits.sort_by_key(|&(s, ord, _, _)| (s, ord));
        }
        let mut run_cur = 0usize;
        let f_idx = depth as usize;
        let earth_k = kinds::kind(kinds::EARTH, kinds::OWN);
        let deck_k = kinds::kind(kinds::CONCRETE, kinds::OWN);
        let mut col_buf = [0u16; 192];

        for s in 0..count {
            let c = inst.rubble_cols[s];
            if (dirty[s >> 6] >> (s & 63)) & 1 == 0 {
                inst.rubble_heights[s] = resolve_rubble_unedited(c, from_y, depth, up);
                continue;
            }
            let x = x0 + ((s % n_u) as i32) * step;
            let z = z0 + ((s / n_u) as i32) * step;
            col_buf[..span].fill(0);
            let g_end = (c.ground_top - y_lo).clamp(0, span as i32) as usize;
            if g_end > 0 {
                col_buf[..g_end].fill(earth_k);
                let top_idx = c.ground_top - 1 - y_lo;
                if top_idx >= 0 && (top_idx as usize) < span {
                    col_buf[top_idx as usize] = c.ground_kind;
                }
            }
            let mut col_top = g_end;
            if c.build_lo < c.build_hi {
                let b0 = (c.build_lo - y_lo).clamp(0, span as i32) as usize;
                let b1 = (c.build_hi - y_lo).clamp(0, span as i32) as usize;
                if b0 < b1 {
                    col_buf[b0..b1].fill(c.build_kind);
                    col_top = col_top.max(b1);
                }
            }
            if c.deck_lo < c.deck_hi {
                let d0 = (c.deck_lo - y_lo).clamp(0, span as i32) as usize;
                let d1 = (c.deck_hi - y_lo).clamp(0, span as i32) as usize;
                if d0 < d1 {
                    col_buf[d0..d1].fill(deck_k);
                    col_top = col_top.max(d1);
                }
            }

            while run_cur < run_hits.len() && (run_hits[run_cur].0 as usize) < s {
                run_cur += 1;
            }
            let s_run_start = run_cur;
            while run_cur < run_hits.len() && (run_hits[run_cur].0 as usize) == s {
                run_cur += 1;
            }
            let s_runs = &run_hits[s_run_start..run_cur];
            let mut r_pos = 0usize;

            let (wx, wz) = (x as i64, z as i64);
            for (ord, te) in active.iter().enumerate() {
                let ord_u = ord as u32;
                match te {
                    TileEdit::Blast(bb) => {
                        let dx = wx - bb.centre[0];
                        let dz = wz - bb.centre[2];
                        let dxz2 = dx.saturating_mul(dx).saturating_add(dz.saturating_mul(dz));
                        if dxz2 > bb.max_reach2 {
                            continue;
                        }
                        let ry0 = ((bb.centre[1] - bb.max_reach) as i32 - y_lo).clamp(0, col_top as i32) as usize;
                        let ry1 = ((bb.centre[1] + bb.max_reach + 1) as i32 - y_lo).clamp(0, col_top as i32) as usize;
                        for k in ry0..ry1 {
                            let kind = col_buf[k];
                            if kind != 0 {
                                let wy = (y_lo + k as i32) as i64;
                                let dy = wy - bb.centre[1];
                                let d2 = dxz2.saturating_add(dy.saturating_mul(dy));
                                if bb.hits(wx, wy, wz, d2, kind) {
                                    col_buf[k] = 0;
                                }
                            }
                        }
                    }
                    TileEdit::Fill { centre, r2, r, kind } => {
                        let dx = wx - centre[0] as i64;
                        let dz = wz - centre[2] as i64;
                        let dxz2 = dx * dx + dz * dz;
                        if dxz2 > *r2 {
                            continue;
                        }
                        let ry0 = (centre[1] - *r - y_lo).clamp(0, span as i32) as usize;
                        let ry1 = (centre[1] + *r + 1 - y_lo).clamp(0, span as i32) as usize;
                        for k in ry0..ry1 {
                            let dy = (y_lo + k as i32) as i64 - centre[1] as i64;
                            if dxz2 + dy * dy <= *r2 {
                                col_buf[k] = *kind;
                            }
                        }
                        if *kind != 0 {
                            col_top = col_top.max(ry1);
                        }
                    }
                    TileEdit::Boxes(boxes) => {
                        for bx in *boxes {
                            if x < bx.x0 || x >= bx.x1 || z < bx.z0 || z >= bx.z1 {
                                continue;
                            }
                            let b0 = (bx.y0 - y_lo).clamp(0, span as i32) as usize;
                            let b1 = (bx.y1 - y_lo).clamp(0, span as i32) as usize;
                            if b0 < b1 {
                                col_buf[b0..b1].fill(bx.kind);
                                if bx.kind != 0 {
                                    col_top = col_top.max(b1);
                                }
                            }
                        }
                    }
                    TileEdit::Runs => {
                        while r_pos < s_runs.len() && s_runs[r_pos].1 < ord_u {
                            r_pos += 1;
                        }
                        while r_pos < s_runs.len() && s_runs[r_pos].1 == ord_u {
                            let k_idx = s_runs[r_pos].2 as usize;
                            let rk = s_runs[r_pos].3;
                            col_buf[k_idx] = rk;
                            if rk != 0 {
                                col_top = col_top.max(k_idx + 1);
                            }
                            r_pos += 1;
                        }
                    }
                }
            }

            let h = if col_buf[f_idx] != 0 {
                let mut found = None;
                for k in (f_idx + 1)..span {
                    if col_buf[k] == 0 {
                        found = Some((y_lo + k as i32) as f32);
                        break;
                    }
                }
                found.unwrap_or((from_y + 1000) as f32)
            } else {
                let mut found = None;
                for k in (0..f_idx).rev() {
                    if col_buf[k] != 0 {
                        found = Some((y_lo + k as i32 + 1) as f32);
                        break;
                    }
                }
                let has_stub = (c.build_lo < y_lo && c.build_hi > y_lo) || (c.deck_lo < y_lo && c.deck_hi > y_lo);
                found.unwrap_or(if has_stub { y_lo as f32 } else { (c.ground_top.min(y_lo)) as f32 })
            };
            inst.rubble_heights[s] = h;
        }
        inst.rubble_heights.as_ptr()
    })
}

/// Whether water is flowing, or may: 1 while the page should keep asking for time.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_flowing() -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).water.flowing() as usize)
}

/// Sends a ball of `kind`, `radius` cells across its half, from a place at a speed (cells a second). Returns how many
/// words tell it, at `bodies_words`: the body born.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_throw(x: f32, y: f32, z: f32, vx: f32, vy: f32, vz: f32, radius: i32, kind: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.throw_ball([x, y, z], [vx, vy, vz], radius, kind as tree::Kind);
        b.out.len()
    })
}

/// What is no longer held round a point comes loose as bodies (after an edit told with `world_edit`). Returns how
/// many words tell it, at `bodies_words`.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_release(x: i32, y: i32, z: i32, radius: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let out_len = {
            let b = begin_out(i);
            b.release([x, y, z], radius);
            b.out.len()
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

// ── Living things (bodies/living.rs, #245): bodies that are kept, and driven from outside the solver. ──

/// Makes a living thing of cells written at `edits_room` (one kind a word, laid out x, then z, then y, `sx * sy * sz`
/// of them) with its low corner at a place. With `take` not zero those cells are taken out of the world as it is
/// born: a thing that stood there as cells gets up. Returns how many words tell it, at `bodies_words` (the cells
/// taken out, the body born); `living_last` is its id, 0 if it could not be made.
#[unsafe(no_mangle)]
pub extern "C" fn living_spawn(sx: u32, sy: u32, sz: u32, x: i32, y: i32, z: i32, take: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let size = [sx as usize, sy as usize, sz as usize];
        let count = size[0].saturating_mul(size[1]).saturating_mul(size[2]);
        let cells: Vec<tree::Kind> = if count <= i.edits.len() { i.edits[..count].iter().map(|&k| k as tree::Kind).collect() } else { Vec::new() };
        reclaim_edits_scratch(&mut i.edits);
        if i.last_focus_xz.is_none() {
            i.last_focus_xz = Some([x, z]);
        }
        let out_len = {
            let b = begin_out(i);
            b.spawn(cells, size, [x, y, z], take != 0);
            b.out.len()
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

/// The id of the thing `living_spawn` last made, 0 if it made none.
#[unsafe(no_mangle)]
pub extern "C" fn living_last() -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).spawned)
}

/// Gives a living thing its motor: `count` numbers written at `edits_room` as the bits of floats (`Live::set`:
/// front, grip, power, top, steer, hover, lift, upright, turns, jump, tough, then x, y, z, reach, steers, drives for
/// each foot, plus optional trailing `sport`, `heavy` traits in `0..1`). Returns 1 if it was taken.
#[unsafe(no_mangle)]
pub extern "C" fn living_motor(id: u32, count: usize) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let numbers: Vec<f32> = i.edits.iter().take(count).map(|&w| f32::from_bits(w as u32)).collect();
        reclaim_edits_scratch(&mut i.edits);
        (numbers.len() == count && moving(i).motor(id, &numbers)) as u32
    })
}

/// Sets a living vehicle's explicit handling traits (`sport`, `heavy` in `0..1`), decoupled from `top` and `wheelbase`.
/// Returns 1 if found and finite.
#[unsafe(no_mangle)]
pub extern "C" fn living_traits(id: u32, sport: f32, heavy: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_traits(id, sport, heavy) as u32)
}

/// Tells a whole living vehicle its intact mass (kg), middle of mass (in its grid's cells, as its feet are) and the
/// moment about each of its own axes through that middle (kg·m²), #1149. A mass or moment of 0 or less, or a middle
/// with any coordinate not finite, is left as its cells give it. They are fitted as a weight over its cells
/// (`bodies::ballast`), so a cut still shifts its middle by what it took. Returns 1 if it took them.
#[unsafe(no_mangle)]
pub extern "C" fn living_mass(id: u32, mass: f32, cx: f32, cy: f32, cz: f32, ix: f32, iy: f32, iz: f32) -> u32 {
    let given = |v: f32| (v.is_finite() && v > 0.0).then_some(v);
    let spec = bodies::ballast::MassSpec {
        mass: given(mass),
        com: [cx, cy, cz].iter().all(|v| v.is_finite()).then_some([cx, cy, cz]),
        moments: [ix, iy, iz].iter().any(|&v| given(v).is_some()).then(|| [ix, iy, iz].map(|v| given(v).unwrap_or(f32::NAN))),
    };
    // The `BORN` it tells is kept for the next delivery, as `bodies_hang_tick`'s records are.
    INSTANCE.with_borrow_mut(|i| {
        let clear = !i.out_pending;
        let b = moving(i);
        if clear {
            b.out.clear();
        }
        let before = b.out.len();
        let took = b.set_mass_spec(id, spec);
        if b.out.len() > before {
            i.out_pending = true;
        }
        took as u32
    })
}

/// Tells a living thing what to do, until it is told again or a second has gone: go, turn and rise from -1 to 1,
/// whether to roll over once and whether to jump. Returns 1 if there is such a thing.
#[unsafe(no_mangle)]
pub extern "C" fn living_drive(id: u32, go: f32, turn: f32, rise: f32, roll: i32, jump: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).drive(id, go, turn, rise, roll != 0, jump != 0) as u32)
}

/// Extra driving state for a living vehicle (#28): nitrous boost (`> 0.5`), rain wetness (`0..1`), and optional
/// explicit surface grip override (`<= 0` uses `city::top`). Keeps `living_drive`'s ABI unchanged. Returns 1 if found.
#[unsafe(no_mangle)]
pub extern "C" fn living_drive_aux(id: u32, boost: f32, wetness: f32, surface_grip: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).drive_aux(id, boost, wetness, surface_grip) as u32)
}

/// Repairs a rolling vehicle's collision hull and wheels lost in crashes. Returns 1 if the vehicle exists.
#[unsafe(no_mangle)]
pub extern "C" fn living_repair(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).repair(id) as u32)
}

/// Whether a blow that would break a rolling vehicle spares it and marks it wrecked instead (#704, a race keeps its
/// driver in the car; LIVE flag 32 tells the page). Returns 1 if it is a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_keep(id: u32, on: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).keep(id, on != 0) as u32)
}

/// Drives a rolling vehicle along a line itself (#712, bodies/pilot.rs): `count` f32 words in the edits room are the
/// line's x, z pairs (the world's cells), held `offset` cells right of it at `speed` cells a second. No words keep its
/// line and change the offset and speed; no words and a negative speed take the pilot off. Returns 1 if it was taken.
#[unsafe(no_mangle)]
pub extern "C" fn living_pilot(id: u32, count: usize, offset: f32, speed: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let line: Vec<f32> = i.edits.iter().take(count).map(|&w| f32::from_bits(w as u32)).collect();
        reclaim_edits_scratch(&mut i.edits);
        (line.len() == count && moving(i).pilot(id, &line, offset, speed)) as u32
    })
}

/// Has a piloted rolling vehicle follow body `lead` `gap` cells behind it along its line (#712, bodies/pilot.rs
/// `Follow`): the pilot's speed is then a cap. A negative gap stops following. Returns 1 if it has a pilot.
#[unsafe(no_mangle)]
pub extern "C" fn living_follow(id: u32, lead: u32, gap: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).follow(id, lead, gap) as u32)
}

/// Sets how much of a rolling vehicle's crumple reserve is spent, `0..1` (#704: a car put back on a race course after
/// a `living_repair` keeps part of its wear). Returns 1 if it is a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_wear(id: u32, wear: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_wear(id, wear) as u32)
}

thread_local! {
    static LIVING_DAMAGE_OUT: RefCell<[u32; bodies::LIVING_DAMAGE_WORDS]> =
        const { RefCell::new([0u32; bodies::LIVING_DAMAGE_WORDS]) };
}

/// Reads a rolling vehicle's physical damage snapshot (`LIVING_DAMAGE_WORDS` u32 words) into `living_damage_ptr()`.
/// Returns `LIVING_DAMAGE_WORDS` if found, 0 otherwise (#1151).
#[unsafe(no_mangle)]
pub extern "C" fn living_damage_get(id: u32) -> u32 {
    let Some(words) = INSTANCE.with_borrow_mut(|i| moving(i).damage_snapshot(id)) else {
        return 0;
    };
    LIVING_DAMAGE_OUT.with_borrow_mut(|out| *out = words);
    bodies::LIVING_DAMAGE_WORDS as u32
}

/// Pointer to the `LIVING_DAMAGE_WORDS` u32 words written by the last `living_damage_get`.
#[unsafe(no_mangle)]
pub extern "C" fn living_damage_ptr() -> *const u32 {
    LIVING_DAMAGE_OUT.with_borrow(|out| out.as_ptr())
}

/// Restores a rolling vehicle's physical damage snapshot from `count` u32 words written into `edits_room` (#1151).
/// Returns 1 on success, 0 if invalid or not a rolling vehicle.
#[unsafe(no_mangle)]
pub extern "C" fn living_damage_set(id: u32, count: usize) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let words: Vec<u32> = i.edits.iter().take(count).map(|&w| w as u32).collect();
        reclaim_edits_scratch(&mut i.edits);
        if words.len() != count {
            return 0;
        }
        let clear = !i.out_pending;
        let (ok, grew) = {
            let b = moving(i);
            if clear {
                b.out.clear();
            }
            let len_before = b.out.len();
            let ok = b.restore_damage(id, &words);
            (ok, b.out.len() > len_before)
        };
        if grew {
            i.out_pending = true;
        }
        ok as u32
    })
}

/// Replays a durable structural cut (`cut_kind` 1=sphere, 2=plane, 3=capsule) on a rolling vehicle using 8 f32
/// parameters written into `edits_room` in `orig_born` local coarse coordinates, without spawning duplicate debris (#1151).
/// Returns how many words were emitted into `bodies_words` (`BORN` + `SKIN_CLIP`), or 0 if nothing was cut.
#[unsafe(no_mangle)]
pub extern "C" fn living_restore_cut(id: u32, cut_kind: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if i.edits.len() < 8 {
            reclaim_edits_scratch(&mut i.edits);
            return 0;
        }
        let mut params = [0.0f32; 8];
        for (slot, &w) in params.iter_mut().zip(i.edits.iter().take(8)) {
            *slot = f32::from_bits(w as u32);
        }
        reclaim_edits_scratch(&mut i.edits);
        let b = begin_out(i);
        b.restore_cut(id, cut_kind, params);
        b.out.len()
    })
}

/// A living thing lives no more: it is a loose body, and cells again where it comes to lie. Returns 1 if there was one.
#[unsafe(no_mangle)]
pub extern "C" fn living_end(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).end(id) as u32)
}

/// Puts a living thing at a place (its middle of mass, in cells) with a turn (a quaternion), still: where it last
/// slept, for a world that is started again. Returns 1 if there is such a thing.
#[unsafe(no_mangle)]
pub extern "C" fn living_place(id: u32, x: f32, y: f32, z: f32, qx: f32, qy: f32, qz: f32, qw: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).place(id, [x, y, z], [qx, qy, qz, qw]) as u32)
}

/// Makes someone's body (bodies/living.rs `figure`): a box so wide, tall and deep with its low corner at a place.
/// Returns how many words tell it, at `bodies_words`; `living_last` is its id. Give it a motor with `living_motor`.
#[unsafe(no_mangle)]
pub extern "C" fn living_figure(x: i32, y: i32, z: i32, wide: u32, tall: u32, deep: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.figure([wide as usize, tall as usize, deep as usize], [x, y, z]);
        b.out.len()
    })
}

/// Tells what goes on legs how to go: the way it faces (radians: its front at cos, 0, sin), forward and to its
/// right from -1 to 1, up and down for what flies, and whether to jump. Held for a second. Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_walk(id: u32, heading: f32, go: f32, side: f32, rise: f32, jump: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).walk(id, heading, go, side, rise, jump != 0) as u32)
}

/// Takes a living thing out of the world at once, leaving nothing. Returns how many words tell it, at `bodies_words`.
#[unsafe(no_mangle)]
pub extern "C" fn living_vanish(id: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.vanish(id);
        b.out.len()
    })
}

/// How a living thing falls (1 as everything does, less slowly, 0 not at all) and how high a wall it climbs when
/// told to go on against it (cells; none for steps only). Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_ways(id: u32, fall: f32, climb: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ways(id, fall, climb) as u32)
}

/// Makes a ghost (bodies/living.rs `ghost`): a box for a body that is moved elsewhere, so that what flies and falls
/// meets it. Returns its id, 0 if it could not be made. Put it where that body is with `living_place`.
#[unsafe(no_mangle)]
pub extern "C" fn living_ghost(x: i32, y: i32, z: i32, wide: u32, tall: u32, deep: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ghost([wide as usize, tall as usize, deep as usize], [x, y, z]))
}

/// A push on a living thing: so much speed added to it at once (cells a second). Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_kick(id: u32, vx: f32, vy: f32, vz: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).kick(id, [vx, vy, vz]) as u32)
}

/// Marks a loose body as one that passes: come to rest it is gone and leaves no cells (a shot, not litter). Its
/// pieces pass too. Returns 1 if there is such a body.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_passing(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).list.iter_mut().find(|b| b.id == id).map(|b| b.passing = true).is_some() as u32)
}

// ── Systemic body carving, environment, joints, ragdolls, ballistics, shockwaves & beams (#166) ──

/// Carves a world-space sphere out of dynamic body `body_id`, updating or splitting it in place.
/// Returns the number of output record words at `bodies_words` (`DUST`, `BROKE`, `BORN`/`GONE`).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_carve_sphere(body_id: u32, x: f32, y: f32, z: f32, r: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.carve_sphere(body_id, [x, y, z], r);
        b.out.len()
    })
}

/// Carves a world-space swept capsule out of dynamic body `body_id`. Returns the `bodies_words` word count.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_carve_capsule(
    body_id: u32,
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
    r: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.carve_capsule(body_id, [ax, ay, az], [bx, by, bz], r);
        b.out.len()
    })
}

/// Slices dynamic body `body_id` along a world-space plane of kerf `thick`. Returns the `bodies_words` word count.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_carve_plane(
    body_id: u32,
    px: f32,
    py: f32,
    pz: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    thick: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.carve_plane(body_id, [px, py, pz], [nx, ny, nz], thick);
        b.out.len()
    })
}

/// Configures global sea plane (`sea_on != 0` sets sea level to `sea_y`) and rain intensity (`0..=1`).
#[unsafe(no_mangle)]
pub extern "C" fn bodies_set_env(sea_on: i32, sea_y: f32, rain: f32) {
    INSTANCE.with_borrow_mut(|i| {
        moving(i).set_env(if sea_on != 0 { Some(sea_y) } else { None }, rain);
    });
}

/// Adds a 1-DOF revolute hinge between bodies `a` and `b` (`0` = static world) at world pivot `(px, py, pz)`
/// along world axis `(ax, ay, az)`, anchored to world cell `(wx, wy, wz)` when one side is static (`i32::MIN` = free).
/// Returns the non-zero joint ID, or `0` if an endpoint body was not found.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_hinge(
    a: u32,
    b: u32,
    px: f32,
    py: f32,
    pz: f32,
    ax: f32,
    ay: f32,
    az: f32,
    wx: i32,
    wy: i32,
    wz: i32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).add_hinge(a, b, [px, py, pz], [ax, ay, az], [wx, wy, wz]))
}

/// Adds a unilateral rope/cable between `a` and `b` (`0` = static world) from world `(ax, ay, az)` to
/// `(bx, by, bz)` with taut length `max_len` and optional `break_force` (`<= 0` = unbreakable). Returns joint ID or `0`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_rope(
    a: u32,
    b: u32,
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
    max_len: f32,
    break_force: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).add_rope(a, b, [ax, ay, az], [bx, by, bz], max_len, break_force))
}

/// Sets the winch reel speed (cells/s; positive reels in, negative pays out) on a distance/rope joint. Returns 1 if set.
#[unsafe(no_mangle)]
pub extern "C" fn joints_set_winch(joint_id: u32, speed: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_winch(joint_id, speed) as u32)
}

/// Removes a joint from the live solver (#412: a grapple's oldest rope evicted, or cables cleared by the page) and
/// wakes the bodies it held, so one left hanging falls. Returns 1 if it was there, 0 if not (or there is no solver).
#[unsafe(no_mangle)]
pub extern "C" fn joints_remove(joint_id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let Some((a, b_id)) = b.joints.get(joint_id).map(|j| (j.body_a, j.body_b)) else { return 0 };
        if !b.joints.remove(joint_id) {
            return 0;
        }
        b.wake_body_id(a);
        b.wake_body_id(b_id);
        1
    })
}

/// Adds a breakable weld between `a` and `b` (`0` = static world) anchored at `(lax, lay, laz)` on `a` and
/// `(lbx, lby, lbz)` on `b`: each from that body's middle of mass in its own frame (world coordinates on a static
/// side), as `MOVES` tells where each body is and how it is turned. It holds them as they are turned now. `break_force` / `break_torque` (`<= 0` =
/// unbreakable); `yield_torque > 0` makes it plastic (it bends past it and stays bent) and `break_bend > 0` is how far
/// (radians) it bends before it snaps. Returns the non-zero joint ID, or `0` if an endpoint body was not found.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_fixed(
    body_a: u32,
    body_b: u32,
    lax: f32,
    lay: f32,
    laz: f32,
    lbx: f32,
    lby: f32,
    lbz: f32,
    break_force: f32,
    break_torque: f32,
    yield_torque: f32,
    break_bend: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        moving(i).add_fixed(body_a, body_b, [lax, lay, laz], [lbx, lby, lbz], break_force, break_torque, yield_torque, break_bend)
    })
}

/// The Cleave: cuts everything in the wedge of the sheet through the eye `(ex, ey, ez)` with normal `(nx, ny, nz)`,
/// from the way `e1` turned `theta` radians toward `e2`, within `reach` cells; what it lifts off the cut hangs, then
/// slides along `(sx, sy, sz)` and tips (move it on with `bodies_hang_tick`). Returns how many words tell it, at
/// `bodies_words` (`EDIT`, `DUST`, `BROKE`/`BORN`).
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_cleave(
    ex: f32,
    ey: f32,
    ez: f32,
    nx: f32,
    ny: f32,
    nz: f32,
    e1x: f32,
    e1y: f32,
    e1z: f32,
    e2x: f32,
    e2y: f32,
    e2z: f32,
    theta: f32,
    reach: f32,
    sx: f32,
    sy: f32,
    sz: f32,
) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        let out_len = {
            let b = begin_out(i);
            b.cleave_wedge([ex, ey, ez], [nx, ny, nz], [e1x, e1y, e1z], [e2x, e2y, e2z], theta, reach, [sx, sy, sz]);
            b.out.len() as i32
        };
        prune_phone_ground_edits(i);
        out_len
    })
}

/// Moves what the Cleave holds (and what is held in orbit) on by `real_dt` seconds of real time, whatever pace the
/// world goes at, and gathers one wall-clock slice of freed pieces. Returns how many bodies still hang; any
/// `EDIT`/`BORN`/`DUST` records emitted here ride out with the next `bodies_advance` / `bodies_flush` word stream.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_hang_tick(real_dt: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        let clear = !i.out_pending;
        let (hanging, grew) = {
            let b = moving(i);
            if clear {
                b.out.clear();
            }
            let len_before = b.out.len();
            let hanging = b.hang_tick(real_dt) as i32;
            (hanging, b.out.len() > len_before)
        };
        if grew {
            i.out_pending = true;
        }
        prune_phone_ground_edits(i);
        hanging
    })
}

/// How many bodies the Cleave holds in the air, and how much it has yet to lift (#254): while this is not 0 the page
/// keeps calling `bodies_hang_tick`, however long the lift takes to gather on a slow machine.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_hanging() -> i32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.hanging() as i32))
}

/// How many cells the last cut freed (#254): all it will lift or bring down, though most is let go on later calls.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_cleft_cells() -> i32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.cleft_cells.min(i32::MAX as usize) as i32))
}

/// Puts body `id` where it was (a rewind resumed): place, turn (quaternion x, y, z, w), velocity and spin, awake.
/// Returns 1 if there is such a body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn bodies_set_pose(
    id: u32,
    px: f32,
    py: f32,
    pz: f32,
    rx: f32,
    ry: f32,
    rz: f32,
    rw: f32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).set_pose(id, [px, py, pz], [rx, ry, rz, rw], [vx, vy, vz], [wx, wy, wz]) as i32)
}

/// Takes hold of up to `max_count` loose bodies within `radius` of `(cx, cy, cz)`, the nearest first (at most
/// `bodies::HOLD` held in all), and carries them round it. Returns how many were taken.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_capture_orbit(cx: f32, cy: f32, cz: f32, radius: f32, max_count: i32) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).capture_orbit([cx, cy, cz], radius, max_count.max(0) as usize) as i32)
}

/// Flings what is held in orbit out from its middle (and along `(dx, dy, dz)`) at about `speed` cells a second, let go
/// `bodies::OUT` a call of `bodies_advance`, the outermost first. Returns how many were flung.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_capture_fling(dx: f32, dy: f32, dz: f32, speed: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| moving(i).capture_fling([dx, dy, dz], speed) as i32)
}

/// Returns the number of currently active (unbroken) joints.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn joints_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.active_count()))
}

/// Spawns a standing 13-bone active ragdoll with feet at `(x, y, z)`. Returns its non-zero ID.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_spawn(x: f32, y: f32, z: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_spawn([x, y, z], 0.0))
}

/// Applies an impact impulse `(ix, iy, iz)` (`kg * cells/s`) and optional `cut_energy` (`> 0` enables Tier-A severing)
/// to bone index `bone` (`0..13`) of ragdoll `id`. Returns 1 if applied.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_hit(id: u32, bone: u32, ix: f32, iy: f32, iz: f32, cut_energy: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_hit(id, bone, [ix, iy, iz], cut_energy) as u32)
}

/// Fires a ballistic projectile of `caliber` (`0` = 9mm, `1` = 5.56mm, `2` = .50 cal, `3` = Shrapnel,
/// `4` = Rocket, `5` = 5.7mm AP, `6` = .338 Sniper) from `(ox, oy, oz)` along `(dx, dy, dz)`. Returns its projectile ID.
#[unsafe(no_mangle)]
pub extern "C" fn ballistics_fire(caliber: u32, ox: f32, oy: f32, oz: f32, dx: f32, dy: f32, dz: f32) -> u32 {
    let cal = match caliber {
        0 => ballistics::Caliber::Pistol9mm,
        1 => ballistics::Caliber::Rifle556,
        2 => ballistics::Caliber::Heavy50Cal,
        3 => ballistics::Caliber::Shrapnel,
        4 => ballistics::Caliber::Rocket,
        5 => ballistics::Caliber::Pistol57,
        6 => ballistics::Caliber::Sniper338,
        _ => ballistics::Caliber::Rifle556,
    };
    INSTANCE.with_borrow_mut(|i| moving(i).ballistics_fire(cal, [ox, oy, oz], [dx, dy, dz]))
}

/// Spawns an occluded delayed blast shockwave and directional shrapnel at `(x, y, z)`.
/// Returns the number of active shockwaves.
#[unsafe(no_mangle)]
pub extern "C" fn shockwave_blast(x: f32, y: f32, z: f32, radius: f32, pressure: f32, shrapnel: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).shockwave_blast([x, y, z], radius, pressure, shrapnel))
}

/// Fires a continuous multi-bounce thermal laser/beam from `(ox, oy, oz)` along `(dx, dy, dz)` with `power` for `dt` s.
/// Returns the number of traced beam segments.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn beams_fire(
    ox: f32,
    oy: f32,
    oz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    power: f32,
    dt: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.beams_fire([ox, oy, oz], [dx, dy, dz], power, dt)
    })
}

/// How many words the last call left at `bodies_words` (#226/#166): what `beams_fire` melted or set alight, whose
/// own answer is its segment count.
#[unsafe(no_mangle)]
pub extern "C" fn bodies_said() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.out.len()))
}

/// Which way is down for a living thing (a way; all zero for the world's own), and whether it clings: walked at a
/// wall its down turns into the wall, and over an edge it turns again. Returns 1 if it is there.
#[unsafe(no_mangle)]
pub extern "C" fn living_down(id: u32, dx: f32, dy: f32, dz: f32, cling: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).down(id, [dx, dy, dz], cling != 0) as u32)
}

// ── Fine-voxel geometry, RLE and vehicle sculptors (fine.rs, #139) ──────────

#[unsafe(no_mangle)]
pub extern "C" fn fine_cells_room(n: usize) -> *mut u16 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.prepare_cells(n)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_cells_ptr() -> *const u16 {
    INSTANCE.with_borrow(|i| i.fine_buf.cells.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_out_cells_ptr() -> *const u16 {
    INSTANCE.with_borrow(|i| i.fine_buf.out_cells.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_bytes_room(n: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.bytes.resize(n, 0);
        i.fine_buf.bytes.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_bytes_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.fine_buf.bytes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_bytes_len() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.bytes.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_palette_room(n: usize) -> *mut u16 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.palette.resize(n, 0);
        i.fine_buf.palette.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_palette_ptr() -> *const u16 {
    INSTANCE.with_borrow(|i| i.fine_buf.palette.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_palette_len() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.palette.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_params_room(n: usize) -> *mut f64 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.params.resize(n, 0.0);
        i.fine_buf.params.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.fine_buf.faces.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_smooth_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.fine_buf.smooth.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_filled() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.filled)
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_swap_out_to_cells() {
    INSTANCE.with_borrow_mut(|i| {
        std::mem::swap(&mut i.fine_buf.cells, &mut i.fine_buf.out_cells);
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_unrun_b64(n: usize) -> i32 {
    INSTANCE.with_borrow_mut(|i| fine::unrun_b64(&mut i.fine_buf, n))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_encode_runs(n: usize, from_out: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let fb = &mut i.fine_buf;
        let src = if from_out != 0 {
            &fb.out_cells[..n.min(fb.out_cells.len())]
        } else {
            &fb.cells[..n.min(fb.cells.len())]
        };
        fine::encode_runs(src, &mut fb.palette, &mut fb.raw_bytes, &mut fb.bytes);
        fb.bytes.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces(w: usize, h: usize, d: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::faces_square(&mut i.fine_buf, w, h, d))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces_smooth(w: usize, h: usize, d: usize, reach: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::faces_with_smooth(&mut i.fine_buf, w, h, d, reach))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_surface_room(n: usize) -> *mut u32 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.surface.resize(n, 0);
        i.fine_buf.surface.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_surface_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.fine_buf.surface.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_surface_len() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.surface.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces_smooth_baked(w: usize, h: usize, d: usize, reach: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::faces_with_smooth_baked(&mut i.fine_buf, w, h, d, reach))
}

/// Releases phone-tier `FineBuf` input/output capacity after JS copies results out (#544).
#[unsafe(no_mangle)]
pub extern "C" fn fine_trim() {
    INSTANCE.with_borrow_mut(|i| i.fine_buf.trim_phone());
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_outside_air(w: usize, h: usize, d: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::outside_air(&mut i.fine_buf, w, h, d))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_out_air_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.fine_buf.out_air.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_decode_surface_b64() -> i32 {
    INSTANCE.with_borrow_mut(|i| fine::decode_surface_b64(&mut i.fine_buf))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_encode_surface_b64() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let fb = &mut i.fine_buf;
        fine::encode_surface_b64(&fb.surface, &mut fb.raw_bytes, &mut fb.bytes);
        fb.bytes.len()
    })
}

// ── True-surface mesh baker (bake.rs, #262) ──────────────────────────────────

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_verts_room(floats: usize) -> *mut f32 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.verts.resize(floats, 0.0);
        i.bake_buf.verts.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_indices_room(count: usize) -> *mut u32 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.indices.resize(count, 0);
        i.bake_buf.indices.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_tri_kinds_room(count: usize) -> *mut u16 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.tri_kinds.resize(count, 0);
        i.bake_buf.tri_kinds.as_mut_ptr()
    })
}

/// Poses and fits `bake_buf.verts` + `bake_buf.indices` into the fine rest coordinate frame
/// without rasterizing 2.5 cm fine voxels (#1213).
/// `flags`: bit 0 = flip_front, bit 1 = symmetrize, bit 2 = largest_component_only.
/// Writes `posed_verts`, `normal_axes`, `size`, and `metrics`. Returns `1` on success, `0` on failure.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_pose(
    long: usize,
    pad: usize,
    up_axis: usize,
    flags: u32,
    fit_tall: f64,
    fit_wide: f64,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.error.clear();
        if let Some(why) = bake::source_size_error(i.bake_buf.verts.len() / 3, i.bake_buf.indices.len() / 3) {
            i.bake_buf.error = why;
            return 0;
        }
        let spec = bake::BakeSpec {
            long,
            pad,
            up_axis,
            flip_front: (flags & 1) != 0,
            symmetrize: (flags & 2) != 0,
            fit_tall,
            fit_wide,
            bilateral_iters: 0,
            crease_cos: 0.72,
            paint_kind: 0,
        };
        let Some(out) = bake::pose_selected_mesh(&i.bake_buf.verts, &i.bake_buf.indices, &spec, (flags & 4) != 0) else {
            return 0;
        };
        i.bake_buf.size = out.size;
        i.bake_buf.posed_verts = out.posed_verts;
        i.bake_buf.normal_axes = out.normal_axes;
        let m = out.metrics;
        i.bake_buf.metrics = [
            out.size[0] as f64,
            out.size[1] as f64,
            out.size[2] as f64,
            m.raw_tall_ratio,
            m.raw_wide_ratio,
            m.final_tall_ratio,
            m.final_wide_ratio,
            m.yaw_deg,
            if m.front_was_plus { 1.0 } else { 0.0 },
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            1.0,
            m.dropped_slivers as f64,
            m.bad_edges as f64,
            0.0,
        ];
        1
    })
}

/// Directly voxelizes `bake_buf.verts` + `bake_buf.indices` (with optional `bake_buf.tri_kinds`)
/// onto a 10 cm coarse core grid `[cw, ch, cd]` (`Body.cells`, #1213).
/// Each vertex maps to coarse coordinates via `v * scale + [ox, oy, oz]`.
/// `flags`: bit 0 = symmetrize across Z, bit 1 = keep single largest 6-connected component.
/// Writes cells into `fine_buf.out_cells`, `fine_buf.out_size`, and coarse metrics into `bake_buf.metrics[0..8]`.
/// Returns `1` on success, `0` on invalid input.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_coarse_core(
    cw: usize,
    ch: usize,
    cd: usize,
    scale: f32,
    ox: f32,
    oy: f32,
    oz: f32,
    mirror_z: f32,
    flags: u32,
    paint_kind: u32,
    interior_kind: u32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.error.clear();
        let Some(out) = bake::voxelize_coarse_mesh(
            &i.bake_buf.verts,
            &i.bake_buf.indices,
            &i.bake_buf.tri_kinds,
            [cw, ch, cd],
            scale,
            [ox, oy, oz],
            mirror_z,
            (flags & 1) != 0,
            (flags & 2) != 0,
            (flags & 4) != 0,
            paint_kind as u16,
            interior_kind as u16,
        ) else {
            i.bake_buf.error = "coarse core voxelization failed (empty or invalid mesh/grid)".to_string();
            return 0;
        };
        i.fine_buf.out_size = out.size;
        i.fine_buf.out_cells = out.cells;
        i.fine_buf.filled = out.filled;
        i.bake_buf.metrics[0] = out.size[0] as f64;
        i.bake_buf.metrics[1] = out.size[1] as f64;
        i.bake_buf.metrics[2] = out.size[2] as f64;
        i.bake_buf.metrics[3] = out.filled as f64;
        i.bake_buf.metrics[4] = if out.leaky { 1.0 } else { 0.0 };
        i.bake_buf.metrics[5] = out.components_before as f64;
        i.bake_buf.metrics[6] = out.components_after as f64;
        i.bake_buf.metrics[7] = out.dropped_cells as f64;
        1
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_uvs_room(floats: usize) -> *mut f32 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.uvs.resize(floats, 0.0);
        i.bake_buf.uvs.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_tex_room(bytes: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.tex_rgba.resize(bytes, 0);
        i.bake_buf.tex_rgba.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_mr_room(bytes: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.mr_rgba.resize(bytes, 0);
        i.bake_buf.mr_rgba.as_mut_ptr()
    })
}

/// Runs the true-surface mesh baker on `bake_buf.verts` and `bake_buf.indices`.
/// `flags`: bit 0 = flip_front, bit 1 = symmetrize, bit 2 = bake only the largest closed component.
/// Writes cells into `fine_buf.out_cells`, surface `[idx, word]` pairs into `fine_buf.surface`,
/// posed vertices into `bake_buf.posed_verts`, and metrics into `bake_buf.metrics`.
/// Returns `1` on success or `0` on invalid input.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_mesh(
    long: usize,
    pad: usize,
    up_axis: usize,
    flags: u32,
    fit_tall: f64,
    fit_wide: f64,
    bilateral_iters: usize,
    crease_cos: f32,
    paint_kind: u32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.error.clear();
        if let Some(why) = bake::source_size_error(i.bake_buf.verts.len() / 3, i.bake_buf.indices.len() / 3) {
            i.bake_buf.error = why;
            return 0;
        }
        let spec = bake::BakeSpec {
            long,
            pad,
            up_axis,
            flip_front: (flags & 1) != 0,
            symmetrize: (flags & 2) != 0,
            fit_tall,
            fit_wide,
            bilateral_iters,
            crease_cos,
            paint_kind: paint_kind as u16,
        };
        let Some(out) = bake::bake_selected_mesh(&i.bake_buf.verts, &i.bake_buf.indices, &spec, (flags & 4) != 0) else {
            return 0;
        };
        i.bake_buf.size = out.size;
        i.bake_buf.posed_verts = out.posed_verts;
        i.bake_buf.normal_axes = out.normal_axes;
        i.fine_buf.out_size = out.size;
        i.fine_buf.out_cells = out.cells;
        i.fine_buf.surface = out.surface;
        i.fine_buf.filled = out.metrics.filled;
        let m = out.metrics;
        i.bake_buf.metrics = [
            out.size[0] as f64,
            out.size[1] as f64,
            out.size[2] as f64,
            m.raw_tall_ratio,
            m.raw_wide_ratio,
            m.final_tall_ratio,
            m.final_wide_ratio,
            m.yaw_deg,
            if m.front_was_plus { 1.0 } else { 0.0 },
            if m.leaky { 1.0 } else { 0.0 },
            m.filled as f64,
            m.surface_corners as f64,
            m.median_off,
            m.p95_off,
            m.sides_alike,
            m.dropped_slivers as f64,
            m.bad_edges as f64,
            0.0,
        ];
        1
    })
}

/// UTF-8 bytes of why the last `bake_mesh` returned 0 (`bake_error_len` long; 0 when the bake gave no reason).
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_error_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.error.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_error_len() -> usize {
    INSTANCE.with_borrow(|i| i.bake_buf.error.len())
}

/// The largest source mesh `bake_mesh` and `hero_topology_room` take (vertices, then triangles below).
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn source_max_vertices() -> usize {
    bake::MAX_SOURCE_VERTS
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn source_max_triangles() -> usize {
    bake::MAX_SOURCE_TRIS
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_posed_verts_ptr() -> *const f32 {
    INSTANCE.with_borrow(|i| i.bake_buf.posed_verts.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_normal_axes_ptr() -> *const [f32; 3] {
    INSTANCE.with_borrow(|i| i.bake_buf.normal_axes.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_metrics_ptr() -> *const f64 {
    INSTANCE.with_borrow(|i| i.bake_buf.metrics.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_raster_views(tex_w: usize, tex_h: usize, mr_w: usize, mr_h: usize, scale: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let bb = &mut i.bake_buf;
        let ok = bake::rasterize_five_views(
            &bb.posed_verts,
            &bb.indices,
            &bb.uvs,
            &bb.tex_rgba,
            tex_w,
            tex_h,
            &bb.mr_rgba,
            mr_w,
            mr_h,
            bb.size,
            scale,
            &mut bb.views_rgba,
            &mut bb.views_mr,
            &mut bb.views_norm,
            &mut bb.view_dims,
        );
        if ok { 1 } else { 0 }
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_views_rgba_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.views_rgba.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_views_mr_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.views_mr.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_views_norm_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.views_norm.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_view_dims_ptr() -> *const usize {
    INSTANCE.with_borrow(|i| i.bake_buf.view_dims.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_coarser(w: usize, h: usize, d: usize, by: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::coarser(&mut i.fine_buf, w, h, d, by))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_sculpt_coupe() -> usize {
    INSTANCE.with_borrow_mut(|i| fine::sculpt_coupe(&mut i.fine_buf))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_sculpt_kart(paint: u32, per: f64) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::sculpt_kart(&mut i.fine_buf, paint as u16, per))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_sculpt_ojai() -> usize {
    INSTANCE.with_borrow_mut(|i| fine::sculpt_ojai(&mut i.fine_buf))
}

// ── Precision 480 Hz sports physics & deterministic rollback (sports.rs, #166) ──

fn sports_world(i: &mut Instance) -> &mut sports::SportsWorld {
    i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()))
}

/// Clears all active sports balls, queued racket swings, impacts, and resets the sports tick counter to 0.
#[unsafe(no_mangle)]
pub extern "C" fn sports_reset() {
    INSTANCE.with_borrow_mut(|i| sports_world(i).reset());
}

/// Sets the whole-cell world origin `[ox, oy, oz]` (10 cm cells) added back when querying world
/// voxels in `sports_step`, `sports_rollback`, and `sports_ball_replay_step`.
#[unsafe(no_mangle)]
pub extern "C" fn sports_set_origin(ox: i32, oy: i32, oz: i32) {
    INSTANCE.with_borrow_mut(|i| sports_world(i).set_origin([ox, oy, oz]));
}

/// Configures the sports court surface (`0` = Hard, `1` = Clay, `2` = Grass) and optional analytical
/// ITF court plane at court-local `ground_y` with regulation net centered at `(net_x, net_z)`
/// (`enabled != 0`). Returns `1` if accepted, `0` if any coordinate is non-finite or out of range.
#[unsafe(no_mangle)]
pub extern "C" fn sports_set_court(
    surface: u32,
    ground_y: f32,
    net_z: f32,
    enabled: u32,
    net_x: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).set_court_at(
            sports::CourtSurface::from_u32(surface),
            net_x,
            ground_y,
            net_z,
            enabled != 0,
        ) as u32
    })
}

/// Spawns a regulation tennis ball at court-local `(x, y, z)` cells with velocity `(vx, vy, vz)`
/// cells/s and spin `(wx, wy, wz)` rad/s. Returns its non-zero id, or `0` if any input is
/// non-finite or out of range.
#[unsafe(no_mangle)]
pub extern "C" fn sports_spawn(
    x: f32,
    y: f32,
    z: f32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).spawn([x, y, z], [vx, vy, vz], [wx, wy, wz]))
}

/// Removes a sports ball by id. Returns 1 if removed, 0 if not found.
#[unsafe(no_mangle)]
pub extern "C" fn sports_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).remove(id) as u32)
}

/// Number of currently active sports balls.
#[unsafe(no_mangle)]
pub extern "C" fn sports_count() -> usize {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(0, |s| s.count()))
}

/// Queues a swept elliptic racket motion (`prev` -> `curr` pose in court-local cells + unit
/// quaternion) spanning one full `1/120 s` tick (`v = (curr - prev) * 120`) for the next
/// `sports_step` tick. Returns `1` if accepted, `0` if any input is non-finite or out of range.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_racket_swing(
    p0x: f32,
    p0y: f32,
    p0z: f32,
    q0x: f32,
    q0y: f32,
    q0z: f32,
    q0w: f32,
    p1x: f32,
    p1y: f32,
    p1z: f32,
    q1x: f32,
    q1y: f32,
    q1z: f32,
    q1w: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let prev = sports::RacketPose {
            center: [p0x, p0y, p0z],
            quat: [q0x, q0y, q0z, q0w],
        };
        let curr = sports::RacketPose {
            center: [p1x, p1y, p1z],
            quat: [q1x, q1y, q1z, q1w],
        };
        if !prev.quat.iter().all(|v| v.is_finite()) || !curr.quat.iter().all(|v| v.is_finite()) {
            return 0;
        }
        let prev = sports::RacketPose::new(prev.center, prev.quat);
        let curr = sports::RacketPose::new(curr.center, curr.quat);
        sports_world(i).queue_racket(sports::RacketSwing::new(prev, curr)) as u32
    })
}

/// Queues a direct deterministic velocity/spin strike on ball `id` for the next `sports_step` tick
/// (used by assisted swings so the hit sits in the rollback input history and replays identically).
/// Returns `1` if accepted, `0` if the ball is missing or any value is non-finite / out of range.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_ball_hit(
    id: u32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
    sweet_spot_offset: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).queue_ball_hit(sports::BallHit {
            ball_id: id,
            vel: [vx, vy, vz],
            spin: [wx, wy, wz],
            sweet_spot_offset,
        }) as u32
    })
}

/// Clears any queued racket swings and direct ball hits waiting for the next `sports_step` tick.
#[unsafe(no_mangle)]
pub extern "C" fn sports_clear_rackets() {
    INSTANCE.with_borrow_mut(|i| sports_world(i).clear_pending_rackets());
}

/// Advances all active sports balls by `ticks` fixed `1/120 s` ticks (`4` × 480 Hz substeps each).
/// When `use_world != 0`, swept-sphere CCD also collides against the solver's 10 cm voxel world
/// offset by `world_origin`, with coplanar face normal welding. Returns the new simulation tick.
#[unsafe(no_mangle)]
pub extern "C" fn sports_step(ticks: u32, use_world: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let sw = i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()));
        if use_world != 0 {
            let origin = sw.world_origin;
            let b = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
            sw.step(ticks, true, |[x, y, z]| {
                match (
                    x.checked_add(origin[0]),
                    y.checked_add(origin[1]),
                    z.checked_add(origin[2]),
                ) {
                    (Some(wx), Some(wy), Some(wz)) => b.ground.kind(wx, wy, wz) != 0,
                    _ => false,
                }
            })
        } else {
            sw.step(ticks, false, |_| false)
        }
    })
}

/// Pointer to packed `ImpactEvent` records from the last `sports_step` call (`20` u32 words each),
/// or null if no impacts occurred.
#[unsafe(no_mangle)]
pub extern "C" fn sports_impacts_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(core::ptr::null(), |s| s.impacts_ptr()))
}

/// Number of packed `ImpactEvent` records produced by the last `sports_step` call.
#[unsafe(no_mangle)]
pub extern "C" fn sports_impacts_count() -> usize {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(0, |s| s.impacts_count()))
}

/// Number of real impacts dropped during the last `sports_step` call due to hitting the buffer cap.
#[unsafe(no_mangle)]
pub extern "C" fn sports_impacts_dropped() -> u32 {
    INSTANCE.with_borrow(|i| i.sports.as_ref().map_or(0, |s| s.impacts_dropped()))
}

/// Writes `[px, py, pz, vx, vy, vz, wx, wy, wz]` (9 `f32` values) for ball `id` and returns its
/// pointer in linear memory, or null if not found.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_read(id: u32) -> *const f32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).read_ball(id).unwrap_or(core::ptr::null()))
}

/// Writes `[px, py, pz, vx, vy, vz, wx, wy, wz]` (9 `f32` values) for ball `id`'s rollback-ring
/// entry at `tick`, or returns null if the ball or tick is not in the ring.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_read_ring(id: u32, tick: u32) -> *const f32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).read_ball_ring(id, tick).unwrap_or(core::ptr::null()))
}

/// Shifts ball `id` and its rollback-ring positions and swings by whole-cell delta `(dx, dy, dz)`.
/// Returns `1` on success, `0` if missing or out of bounds.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_shift(id: u32, dx: i32, dy: i32, dz: i32) -> u32 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).shift_ball_frame(id, [dx, dy, dz]) as u32)
}

/// Snaps a single ball `id` to `(px, py, pz, vx, vy, vz, wx, wy, wz)` and resets only its rollback
/// ring at `snap_tick` without touching `SportsWorld::tick` or any other ball. Returns `1` on
/// success, `0` if missing or invalid.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_ball_snap(
    id: u32,
    snap_tick: u32,
    px: f32,
    py: f32,
    pz: f32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
    mark_server_tick: u32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).snap_ball(
            id,
            snap_tick,
            [px, py, pz],
            [vx, vy, vz],
            [wx, wy, wz],
            mark_server_tick != 0,
        ) as u32
    })
}

/// Queues a swept racket swing for the next single-ball `sports_ball_replay_step` call without
/// touching `pending_rackets` for normal `sports_step` calls. Returns `1` if accepted, `0` otherwise.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_replay_racket_swing(
    p0x: f32,
    p0y: f32,
    p0z: f32,
    q0x: f32,
    q0y: f32,
    q0z: f32,
    q0w: f32,
    p1x: f32,
    p1y: f32,
    p1z: f32,
    q1x: f32,
    q1y: f32,
    q1z: f32,
    q1w: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        if ![q0x, q0y, q0z, q0w, q1x, q1y, q1z, q1w].iter().all(|v| v.is_finite()) {
            return 0;
        }
        let prev = sports::RacketPose::new([p0x, p0y, p0z], [q0x, q0y, q0z, q0w]);
        let curr = sports::RacketPose::new([p1x, p1y, p1z], [q1x, q1y, q1z, q1w]);
        sports_world(i).queue_replay_racket(sports::RacketSwing::new(prev, curr)) as u32
    })
}

/// Queues a direct deterministic velocity/spin strike on ball `id` for the next single-ball
/// `sports_ball_replay_step` call without touching `pending_hits`. Returns `1` if accepted, `0` otherwise.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sports_replay_ball_hit(
    id: u32,
    vx: f32,
    vy: f32,
    vz: f32,
    wx: f32,
    wy: f32,
    wz: f32,
    sweet_spot_offset: f32,
) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        sports_world(i).queue_replay_ball_hit(sports::BallHit {
            ball_id: id,
            vel: [vx, vy, vz],
            spin: [wx, wy, wz],
            sweet_spot_offset,
        }) as u32
    })
}

/// Replays one tick on ball `id` only using swings and direct hits queued via
/// `sports_replay_racket_swing` / `sports_replay_ball_hit`, recording into `id`'s ring at
/// `record_tick` without advancing `SportsWorld::tick` or other balls.
#[unsafe(no_mangle)]
pub extern "C" fn sports_ball_replay_step(id: u32, record_tick: u32, use_world: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let sw = i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()));
        if use_world != 0 {
            let origin = sw.world_origin;
            let b = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
            sw.replay_ball_step(id, record_tick, true, |[x, y, z]| {
                match (
                    x.checked_add(origin[0]),
                    y.checked_add(origin[1]),
                    z.checked_add(origin[2]),
                ) {
                    (Some(wx), Some(wy), Some(wz)) => b.ground.kind(wx, wy, wz) != 0,
                    _ => false,
                }
            }) as u32
        } else {
            sw.replay_ball_step(id, record_tick, false, |_| false) as u32
        }
    })
}

/// Encodes ball `id`'s current state into a lossless 40-byte deterministic wire snapshot and
/// returns its pointer in linear memory, or null if not found.
#[unsafe(no_mangle)]
pub extern "C" fn sports_snapshot_write(id: u32) -> *const u8 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).write_snapshot(id).unwrap_or(core::ptr::null()))
}

/// Returns a mutable pointer to the 40-byte snapshot buffer for writing an incoming server
/// snapshot before calling `sports_rollback`.
#[unsafe(no_mangle)]
pub extern "C" fn sports_snapshot_room() -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| sports_world(i).snap_buf.as_mut_ptr())
}

/// Reconciles ball `id` against the 40-byte authoritative snapshot written at `sports_snapshot_room`.
/// Returns `0` (`ROLLBACK_MATCHED`) if matched, `> 0` for the number of replayed ticks after rewind,
/// `-4` (`ROLLBACK_CORRECTED`) if corrected at `latest_tick` with 0 ticks replayed, `-3` (`ROLLBACK_STALE`)
/// if `server_tick <= last_server_tick`, `-2` (`ROLLBACK_INVALID_SNAPSHOT`) if non-finite/out-of-range,
/// or `-1` (`ROLLBACK_OUT_OF_WINDOW`) if the ball is missing or `server_tick` lies outside the window.
#[unsafe(no_mangle)]
pub extern "C" fn sports_rollback(id: u32, use_world: u32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let sw = i.sports.get_or_insert_with(|| Box::new(sports::SportsWorld::new()));
        if use_world != 0 {
            let origin = sw.world_origin;
            let b = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
            sw.rollback_from_buf(id, true, |[x, y, z]| {
                match (
                    x.checked_add(origin[0]),
                    y.checked_add(origin[1]),
                    z.checked_add(origin[2]),
                ) {
                    (Some(wx), Some(wy), Some(wz)) => b.ground.kind(wx, wy, wz) != 0,
                    _ => false,
                }
            })
        } else {
            sw.rollback_from_buf(id, false, |_| false)
        }
    })
}

// ── Destructible tiled navmesh, HPA* portals, panic flow fields & ORCA/RVO2 crowd avoidance (nav/, #164) ──

/// Clears all cached nav tiles, portals, dirty queue, panic flow field, path output and crowd slots.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_reset() {
    INSTANCE.with_borrow_mut(|i| i.nav.reset())
}

/// Marks nav tiles intersecting `[x0..x1) × [z0..z1)` (fine cells, plus a 1-tile portal margin) dirty.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_mark_dirty(x0: i32, z0: i32, x1: i32, z1: i32) {
    INSTANCE.with_borrow_mut(|i| i.nav.mark_dirty_box([x0, i32::MIN / 2, z0], [x1, i32::MAX / 2, z1]))
}

/// Number of nav tiles currently queued for incremental rebake.
#[unsafe(no_mangle)]
pub extern "C" fn nav_dirty_count() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if let Some(b) = i.bodies.as_ref() {
            i.nav.sync_edits(&b.ground);
        }
        i.nav.cache.dirty_count()
    })
}

/// Number of nav tiles currently held in the tile cache.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_tile_count() -> usize {
    INSTANCE.with_borrow(|i| i.nav.cache.tile_count())
}

/// Number of walkable spans inside cached nav tile `(tx, tz)`, or `0` if not baked.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_tile_spans(tx: i32, tz: i32) -> usize {
    INSTANCE.with_borrow(|i| i.nav.cache.get((tx, tz)).map_or(0, |t| t.spans.len()))
}

/// Number of cross-tile portals attached to cached nav tile `(tx, tz)`, or `0` if not baked.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn nav_tile_portals(tx: i32, tz: i32) -> usize {
    INSTANCE.with_borrow(|i| i.nav.cache.get((tx, tz)).map_or(0, |t| t.portals.len()))
}

/// Sorts dirty nav tiles by squared distance to `(fx, fz)` (fine cells) and incrementally rebakes
/// up to `max_tiles` nearest dirty tiles. Returns the number of tiles rebaked.
#[unsafe(no_mangle)]
pub extern "C" fn nav_rebake_budget(fx: f32, fz: f32, max_tiles: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if !i.explicit_focus && fx.is_finite() && fz.is_finite() {
            i.last_focus_xz = Some([fx.floor() as i32, fz.floor() as i32]);
        }
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        let baked = i.nav.rebake_budget(&mut bodies.ground, fx, fz, max_tiles);
        trim_phone_nav_tiles(i, fx, fz);
        prune_phone_ground_edits(i);
        baked
    })
}

/// The walkers' nav upkeep for one frame (#974): bakes the dirty tile nearest `(fx, fz)`, else the nearest missing
/// tile within `radius_tiles`, a slice at a time, examining about `budget_cells` cells (one sector's slab more at
/// most). A tile is seen only when whole; the old one serves until then. Returns the tiles completed in this call.
#[unsafe(no_mangle)]
pub extern "C" fn nav_upkeep(fx: f32, fz: f32, radius_tiles: i32, budget_cells: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if fx.is_finite() && fz.is_finite() {
            let [x, z] = [fx.floor() as i32, fz.floor() as i32];
            if !i.explicit_focus {
                i.last_focus_xz = Some([x, z]);
            }
            if i.budget.is_some_and(|(tier, ..)| tier == bodies::Tier::Phone) {
                let tile = nav::heightfield::world_to_tile;
                // Keep the panic-flow window and a margin beyond the walking neighborhood.
                i.nav.cache.keep_around(tile(x), tile(z), (radius_tiles.clamp(0, 16) as u32 + 1).max(8));
            }
        }
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        let baked = i.nav.upkeep(&mut bodies.ground, fx, fz, radius_tiles, budget_cells.max(1) as i64);
        trim_phone_nav_tiles(i, fx, fz);
        prune_phone_ground_edits(i);
        baked
    })
}

/// Ensures nav tiles within `radius_tiles` around `(fx, fz)` are baked (up to `max_tiles`, nearest-first).
#[unsafe(no_mangle)]
pub extern "C" fn nav_bake_area(fx: f32, fz: f32, radius_tiles: i32, max_tiles: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        if !i.explicit_focus && fx.is_finite() && fz.is_finite() {
            i.last_focus_xz = Some([fx.floor() as i32, fz.floor() as i32]);
        }
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        let baked = i.nav.bake_area(&mut bodies.ground, fx, fz, radius_tiles, max_tiles);
        trim_phone_nav_tiles(i, fx, fz);
        prune_phone_ground_edits(i);
        baked
    })
}

/// Finds a smoothed multi-layer HPA* path from `(sx, sy, sz)` to `(gx, gy, gz)` (fine cells) under
/// capability `flags` (0 = walk+vault+drop; bit 0 vault, bit 1 drop, bit 2 climb, bit 3 walk-only).
/// Stores `[x, y, z, move_kind]` floats in the path buffer (`nav_path_ptr`, `nav_path_len`) and
/// returns the waypoint count (`0` if unreachable).
#[unsafe(no_mangle)]
pub extern "C" fn nav_find_path(
    sx: f32,
    sy: f32,
    sz: f32,
    gx: f32,
    gy: f32,
    gz: f32,
    flags: u32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        i.nav.find_path(&mut bodies.ground, sx, sy, sz, gx, gy, gz, flags)
    })
}

/// Pointer to the reusable `[x, y, z, move_kind]` f32 waypoint buffer (`nav_path_len() * 4` floats).
#[unsafe(no_mangle)]
pub extern "C" fn nav_path_ptr() -> *const f32 {
    INSTANCE.with_borrow(|i| i.nav.path_out.as_ptr())
}

/// Number of waypoints produced by the last `nav_find_path` call.
#[unsafe(no_mangle)]
pub extern "C" fn nav_path_len() -> usize {
    INSTANCE.with_borrow(|i| i.nav.path_out.len() / 4)
}

/// Clears all panic flow-field threats and resets the field.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_clear() {
    INSTANCE.with_borrow_mut(|i| i.nav.flow.clear())
}

/// Registers a threat source `(x, y, z, radius)` in fine cells for the panic flow field.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_add_threat(x: f32, y: f32, z: f32, radius: f32) {
    INSTANCE.with_borrow_mut(|i| i.nav.flow.add_threat(x, y, z, radius))
}

/// Builds the escape vector field over walkable spans within all registered threat radii.
/// Returns the number of walkable spans with an active escape vector.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_build() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        i.nav.flow_build(&mut bodies.ground)
    })
}

/// Samples the panic escape vector `(dx, dz)` at `(x, y, z)` in O(1), writing `[dx, dz]` to
/// `nav_flow_vec_ptr()`. Returns `1` if inside the escape field, `0` if safe/outside.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_sample(x: f32, y: f32, z: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| i.nav.flow_sample(x, y, z))
}

/// Pointer to the 2-float `[dx, dz]` unit escape vector from the last `nav_flow_sample` call.
#[unsafe(no_mangle)]
pub extern "C" fn nav_flow_vec_ptr() -> *const f32 {
    INSTANCE.with_borrow(|i| i.nav.flow.last_vec.as_ptr())
}

/// Resets all ORCA/RVO2 crowd agent slots and explicit 2D obstacle segments.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_reset() {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.reset())
}

/// Pointer to the contiguous SoA crowd buffer (`10 * 512` f32s: `pos_x, pos_z, pos_y, vel_x,
/// vel_z, pref_vx, pref_vz, radius, max_speed, flags`, each plane stride `512`).
#[unsafe(no_mangle)]
pub extern "C" fn crowd_agents_ptr() -> *mut f32 {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.agents_ptr())
}

/// Maximum number of active agents supported in the SoA crowd buffer (`512`).
#[unsafe(no_mangle)]
pub extern "C" fn crowd_capacity() -> usize {
    nav::rvo::MAX_AGENTS
}

/// Writes one agent slot in the SoA crowd buffer.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn crowd_set_agent(
    idx: usize,
    x: f32,
    y: f32,
    z: f32,
    vx: f32,
    vz: f32,
    pref_vx: f32,
    pref_vz: f32,
    radius: f32,
    max_speed: f32,
    flags: u32,
) {
    INSTANCE.with_borrow_mut(|i| {
        i.nav.crowd.set_agent(idx, x, y, z, vx, vz, pref_vx, pref_vz, radius, max_speed, flags)
    })
}

/// Clears explicit 2D static wall segments in the ORCA/RVO2 crowd solver.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_clear_obstacles() {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.clear_obstacles())
}

/// Adds a 2D static obstacle wall segment `(x0, z0) -> (x1, z1)` to the ORCA/RVO2 crowd solver.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_add_obstacle(x0: f32, z0: f32, x1: f32, z1: f32) {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.add_obstacle(x0, z0, x1, z1))
}

/// Sets the integer fine-cell world origin `(ox, oz)` for local-coordinate crowd simulation.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_set_origin(ox: i32, oz: i32) {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd.set_origin(ox, oz))
}

/// Runs one ORCA/RVO2 avoidance step over agents `0..count.min(512)` with time step `dt` and
/// lookahead `time_horizon`. Updates `vel_x, vel_z` and integrates `pos_x, pos_z` (unless flagged
/// static or velocity-only). Returns the number of agents stepped.
#[unsafe(no_mangle)]
pub extern "C" fn crowd_step(count: usize, dt: f32, time_horizon: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| i.nav.crowd_step(count, dt, time_horizon))
}

// ── EQS-Lite spatial queries & spatial visual/acoustic perception (eqs.rs, perception.rs, #164) ──

/// Pointer to the reusable `[x, y, z, score]` f32 output buffer (`eqs_results_len() * 4` floats).
#[unsafe(no_mangle)]
pub extern "C" fn eqs_results_ptr() -> *const f32 {
    eqs::results_ptr()
}

/// Number of ranked candidates produced by the last `eqs_find_*` query (`0..=32`).
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn eqs_results_len() -> usize {
    eqs::results_len()
}

/// Finds up to 32 scored cover positions within `radius` cells of `(ox, oy, oz)` occluded from
/// threat `(tx, ty, tz)`. Returns the number of results written to `eqs_results_ptr()`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn eqs_find_cover(
    ox: f32,
    oy: f32,
    oz: f32,
    tx: f32,
    ty: f32,
    tz: f32,
    radius: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        i.nav.sync_edits(&bodies.ground);
        eqs::query_cover(&mut i.nav.cache, &mut bodies.ground, ox, oy, oz, tx, ty, tz, radius)
    })
}

/// Finds up to 32 scored rain-shelter positions within `radius` cells of `(ox, oy, oz)` with a
/// solid overhead roof/awning `18..=60` cells above the floor. Returns result count at `eqs_results_ptr()`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn eqs_find_shelter(ox: f32, oy: f32, oz: f32, radius: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        i.nav.sync_edits(&bodies.ground);
        eqs::query_shelter(&mut i.nav.cache, &mut bodies.ground, ox, oy, oz, radius)
    })
}

/// Finds up to 32 scored vantage positions within `[min_range, max_range]` cells of `(tx, ty, tz)`
/// with clear eye-to-head/chest LOS. Returns result count at `eqs_results_ptr()`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn eqs_find_vantage(
    ox: f32,
    oy: f32,
    oz: f32,
    tx: f32,
    ty: f32,
    tz: f32,
    min_range: f32,
    max_range: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        i.nav.sync_edits(&bodies.ground);
        eqs::query_vantage(
            &mut i.nav.cache,
            &mut bodies.ground,
            ox,
            oy,
            oz,
            tx,
            ty,
            tz,
            min_range,
            max_range,
        )
    })
}

/// Fast 3D Amanatides-Woo DDA voxel line-of-sight check between `(ax, ay, az)` and `(bx, by, bz)`.
/// Treats air (`0`), water (`5`), and glass (`11`) as transparent (`kind & 15`). Returns `1` if clear, `0` if blocked.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_los(ax: f32, ay: f32, az: f32, bx: f32, by: f32, bz: f32) -> i32 {
    INSTANCE.with_borrow_mut(|i| {
        perception::has_los(&mut moving(i).ground, [ax, ay, az], [bx, by, bz]) as i32
    })
}

/// Acoustic attenuation (`0.0..=1.0` remaining salience) from `(ax, ay, az)` to `(bx, by, bz)`
/// within `max_radius` cells, combining `(1 - d/R)^1.5` falloff and per-material voxel absorption.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_acoustic_attenuation(
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
    max_radius: f32,
) -> f32 {
    INSTANCE.with_borrow_mut(|i| {
        perception::acoustic_attenuation(&mut moving(i).ground, [ax, ay, az], [bx, by, bz], max_radius)
    })
}

/// Resets the batch spatial vision SoA agent slots and pair output buffer.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_vision_reset() {
    perception::vision_reset();
}

/// Maximum number of agents supported by batch spatial vision (`256`).
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_vision_capacity() -> usize {
    perception::VISION_MAX_AGENTS
}

/// Pointer to the contiguous SoA batch vision input buffer (`6 * 256` f32s: `x, y, z, yaw, lod_ring, flags`).
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_vision_agents_ptr() -> *mut f32 {
    perception::vision_agents_ptr()
}

/// Writes one agent slot in the batch spatial vision SoA buffer.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_vision_set_agent(
    idx: usize,
    x: f32,
    y: f32,
    z: f32,
    yaw: f32,
    lod_ring: f32,
    flags: u32,
) {
    perception::vision_set_agent(idx, x, y, z, yaw, lod_ring, flags);
}

/// Executes one batch spatial vision pass over `0..count.min(256)` agents within `range` cells.
/// Writes directed `(observer_idx, target_idx)` `u32` pairs to `perception_vision_pairs_ptr()` and returns pair count.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_vision_step(count: usize, range: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| perception::vision_step(&mut moving(i).ground, count, range))
}

/// Pointer to the `[obs_0, tgt_0, ...]` `u32` pair buffer produced by the last `perception_vision_step`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_vision_pairs_ptr() -> *const u32 {
    perception::vision_pairs_ptr()
}

/// Number of directed visibility pairs produced by the last `perception_vision_step`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn perception_vision_pairs_len() -> usize {
    perception::vision_pairs_len()
}

// ── Real-time voxel-raytraced destructible acoustics (acoustics.rs, #601) ──

/// Pointer to the reusable 20-float listener room acoustics output buffer (`acoustics_room_len()` floats).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_room_ptr() -> *const f32 {
    acoustics::room_results_ptr()
}

/// Number of `f32` values written by `acoustics_probe_room` (`20`).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_room_len() -> usize {
    acoustics::ROOM_FLOATS
}

/// Casts `32..=64` deterministic Fibonacci rays from listener `(lx, ly, lz)` (fine cells) with
/// camera `yaw` (radians, `0` = north `-z`, `+` clockwise) up to `max_dist` cells through live `Ground`.
/// Writes `[enclosure, mfp_m, rt60_s, hf_damping, wet_gain, er_gain, avg_absorption, slap_echo,
/// tap0..3(delay_s, gain, pan)]` into `acoustics_room_ptr()` and returns `20`.
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_probe_room(
    lx: f32,
    ly: f32,
    lz: f32,
    yaw: f32,
    rays: u32,
    max_dist: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let _ = acoustics::probe_room_with(&mut moving(i).ground, [lx, ly, lz], yaw, rays, max_dist);
    });
    acoustics::ROOM_FLOATS
}

/// Pointer to the reusable 8-float source-to-listener acoustic path output buffer (`acoustics_path_len()` floats).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_path_ptr() -> *const f32 {
    acoustics::path_results_ptr()
}

/// Number of `f32` values written by `acoustics_probe_path` (`8`).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_path_len() -> usize {
    acoustics::PATH_FLOATS
}

/// Evaluates source `(sx, sy, sz)` to listener `(lx, ly, lz)` direct material-weighted voxel
/// transmission and doorway/window/breach diffraction through live `Ground` up to `max_dist` cells.
/// Writes `[transmission, occlusion, diffraction, cutoff_hz, direct_transmission, dir_x, dir_y, dir_z]`
/// into `acoustics_path_ptr()` and returns `8`.
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_probe_path(
    sx: f32,
    sy: f32,
    sz: f32,
    lx: f32,
    ly: f32,
    lz: f32,
    max_dist: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let _ = acoustics::probe_path_with(
            &mut moving(i).ground,
            [sx, sy, sz],
            [lx, ly, lz],
            max_dist,
        );
    });
    acoustics::PATH_FLOATS
}

// ── Wave 2C-1: Systemic physics, contraptions, ragdoll reflexes & multi-sensory AI FFI (#601) ──

const STRESS_CREAK_STRIDE: usize = 10;
const PANCAKE_STRIDE: usize = 6;
const ELECTRIC_ARC_STRIDE: usize = 7;
const STEAM_STRIDE: usize = 5;
const THERMAL_PLUME_STRIDE: usize = 7;
const CABLE_SNAP_STRIDE: usize = 11;
const JOINT_YIELD_STRIDE: usize = 4;
const JOINT_CREAK_STRIDE: usize = 4;
const SENSOR_READING_STRIDE: usize = 3;
const SIGHT_SAMPLE_FLOATS: usize = 5;
const MAX_PERCEPTION_MEDIA: usize = 128;

#[derive(Clone, Copy)]
struct PerceptionMediaVolume {
    pos: [f32; 3],
    radius: f32,
    smoke: f32,
    steam: f32,
}

struct PillarsScratch {
    stress_creaks: Vec<f32>,
    pancakes: Vec<f32>,
    electric_arcs: Vec<f32>,
    elec_sample: [f32; 3],
    steam_events: Vec<f32>,
    updraft_vec: [f32; 3],
    thermal_plumes: Vec<f32>,
    cable_snaps: Vec<f32>,
    joint_yields: Vec<f32>,
    joint_creaks: Vec<f32>,
    sensor_readings: Vec<f32>,
    hand_tip: [f32; 3],
    sight_sample: [f32; SIGHT_SAMPLE_FLOATS],
    perception_media: Vec<PerceptionMediaVolume>,
}

impl PillarsScratch {
    const fn new() -> Self {
        Self {
            stress_creaks: Vec::new(),
            pancakes: Vec::new(),
            electric_arcs: Vec::new(),
            elec_sample: [0.0; 3],
            steam_events: Vec::new(),
            updraft_vec: [0.0; 3],
            thermal_plumes: Vec::new(),
            cable_snaps: Vec::new(),
            joint_yields: Vec::new(),
            joint_creaks: Vec::new(),
            sensor_readings: Vec::new(),
            hand_tip: [0.0; 3],
            sight_sample: [0.0; SIGHT_SAMPLE_FLOATS],
            perception_media: Vec::new(),
        }
    }

    fn clear(&mut self) {
        self.stress_creaks.clear();
        self.pancakes.clear();
        self.electric_arcs.clear();
        self.elec_sample = [0.0; 3];
        self.steam_events.clear();
        self.updraft_vec = [0.0; 3];
        self.thermal_plumes.clear();
        self.cable_snaps.clear();
        self.joint_yields.clear();
        self.joint_creaks.clear();
        self.sensor_readings.clear();
        self.hand_tip = [0.0; 3];
        self.sight_sample = [0.0; SIGHT_SAMPLE_FLOATS];
        self.perception_media.clear();
    }
}

thread_local! {
    static PILLARS_BUF: RefCell<PillarsScratch> = const { RefCell::new(PillarsScratch::new()) };
}

#[inline]
fn failure_mode_code(mode: support::StructuralFailureMode) -> u32 {
    match mode {
        support::StructuralFailureMode::Intact => 0,
        support::StructuralFailureMode::Creaking => 1,
        support::StructuralFailureMode::PlasticYield => 2,
        support::StructuralFailureMode::BrittleShear => 3,
        support::StructuralFailureMode::CompressionCrush => 4,
    }
}

#[inline]
fn cable_kind_from_u32(kind: u32) -> joints::CableKind {
    match kind {
        0 => joints::CableKind::TrolleyWire,
        1 => joints::CableKind::PowerLine,
        2 => joints::CableKind::AwningRope,
        3 => joints::CableKind::GuyCable,
        _ => joints::CableKind::TrolleyWire,
    }
}

#[inline]
fn cable_kind_to_u32(kind: joints::CableKind) -> u32 {
    match kind {
        joints::CableKind::TrolleyWire => 0,
        joints::CableKind::PowerLine => 1,
        joints::CableKind::AwningRope => 2,
        joints::CableKind::GuyCable => 3,
    }
}

#[inline]
fn unit3_or(v: [f32; 3], fallback: [f32; 3]) -> [f32; 3] {
    let len = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    if len.is_finite() && len > 1e-6 {
        [v[0] / len, v[1] / len, v[2] / len]
    } else {
        fallback
    }
}

#[inline]
fn body_rot_of(bodies: &bodies::Bodies, id: u32) -> Option<[f32; 4]> {
    if id == 0 {
        Some([0.0, 0.0, 0.0, 1.0])
    } else {
        bodies.list.iter().find(|b| b.id == id).map(|b| b.rot)
    }
}

#[inline]
fn wake_body(bodies: &mut bodies::Bodies, id: u32) {
    if id != 0 {
        if let Some(b) = bodies.list.iter_mut().find(|b| b.id == id) {
            b.asleep = false;
        }
    }
}

// ── Lane 4A: Structural stress analysis, creaks & pancake crush ──

/// Runs material-weighted structural stress analysis over `[x0..x0+sx, y0..y0+sy, z0..z0+sz)` (clamped to `<= 128`
/// per axis and `<= 262_144` cells). Queues creaks for `stress_creaks_drain()` and returns peak normalized stress.
#[unsafe(no_mangle)]
pub extern "C" fn stress_analyze(x0: i32, y0: i32, z0: i32, sx: u32, sy: u32, sz: u32) -> f32 {
    let (nx, ny, nz) = (sx as usize, sy as usize, sz as usize);
    if nx == 0 || ny == 0 || nz == 0 || nx > 128 || ny > 128 || nz > 128 {
        return 0.0;
    }
    let Some(total) = nx.checked_mul(ny).and_then(|v| v.checked_mul(nz)) else {
        return 0.0;
    };
    if total > 262_144 {
        return 0.0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let field = moving(i).analyze_structural_stress([x0, y0, z0], [nx, ny, nz]);
        if field.max_stress.is_finite() { field.max_stress } else { 0.0 }
    })
}

/// Drains structural stress-creak events into `stress_creaks_ptr()` (stride `10` floats:
/// `[x, y, z, material, stress, cantilever_cells, failure_mode, bend_x, bend_y, bend_z]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn stress_creaks_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_stress_creaks());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.stress_creaks.clear();
            p.stress_creaks.reserve(drained.len() * STRESS_CREAK_STRIDE);
            for ev in &drained {
                p.stress_creaks.extend_from_slice(&[
                    ev.pos[0] as f32,
                    ev.pos[1] as f32,
                    ev.pos[2] as f32,
                    ev.material as f32,
                    ev.stress,
                    ev.cantilever_cells as f32,
                    failure_mode_code(ev.failure_mode) as f32,
                    ev.bend_axis[0],
                    ev.bend_axis[1],
                    ev.bend_axis[2],
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn stress_creaks_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.stress_creaks.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn stress_creaks_stride() -> usize {
    STRESS_CREAK_STRIDE
}

/// Evaluates and commits an upper-floor impact pancaking crush cascade downward from `(x, y, z)`.
/// Queues any resulting `PancakeEvent` for `pancake_drain()` and returns the number of collapsed stages.
#[unsafe(no_mangle)]
pub extern "C" fn pancake_crush(x: i32, y: i32, z: i32, mass_kg: f32, speed: f32, radius: i32) -> usize {
    if !mass_kg.is_finite() || mass_kg <= 0.0 || !speed.is_finite() || speed <= 0.0 {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        let ev = b.apply_pancake_crush([x, y, z], mass_kg, speed, radius);
        ev.stages
    })
}

/// Drains pancake crush events into `pancake_ptr()` (stride `6` floats:
/// `[x, y, z, stages, crushed_cells, target_body_id]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn pancake_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_pancake_events());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.pancakes.clear();
            p.pancakes.reserve(drained.len() * PANCAKE_STRIDE);
            for ev in &drained {
                p.pancakes.extend_from_slice(&[
                    ev.pos[0] as f32,
                    ev.pos[1] as f32,
                    ev.pos[2] as f32,
                    ev.stages as f32,
                    ev.crushed_cells as f32,
                    ev.target_body_id as f32,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pancake_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.pancakes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn pancake_stride() -> usize {
    PANCAKE_STRIDE
}

// ── Lane 4A: Live wires, conductive shallow water & electric arcs ──

/// Registers a live electrical source at world `(x, y, z)` and propagates conduction across shallow water.
/// Returns its non-zero live wire ID, or `0` on invalid input.
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_add(x: f32, y: f32, z: f32, voltage: f32, radius: f32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let id = b.water.add_live_wire([x, y, z], voltage, radius);
        if id != 0 {
            b.water.propagate_electricity(b.sea_level);
        }
        id
    })
}

/// Updates a live wire's world position and active state, re-propagating water conduction. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_update(id: u32, x: f32, y: f32, z: f32, active: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let ok = b.water.update_live_wire(id, [x, y, z], active != 0);
        if ok {
            b.water.propagate_electricity(b.sea_level);
        }
        ok as u32
    })
}

/// Removes a live wire by ID and re-propagates water conduction. Returns `1` if removed.
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let ok = b.water.remove_live_wire(id);
        if ok {
            b.water.propagate_electricity(b.sea_level);
        }
        ok as u32
    })
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn water_live_wire_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.water.live_wires().len()))
}

/// Propagates live-wire electricity across connected shallow-water layers and returns the energized layer count.
#[unsafe(no_mangle)]
pub extern "C" fn water_propagate_electricity() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        b.water.propagate_electricity(b.sea_level);
        b.water.energized_layers()
    })
}

/// Samples electrical hazard intensity (`0..=1`) at world `(x, y, z)`, storing `[intensity, water_conducted, source_id]`
/// at `water_electricity_sample_ptr()` and returning `intensity`.
#[unsafe(no_mangle)]
pub extern "C" fn water_electricity_at(x: f32, y: f32, z: f32) -> f32 {
    let (intensity, water_conducted, src_id) = INSTANCE.with_borrow(|i| {
        i.bodies
            .as_ref()
            .map_or((0.0, false, 0), |b| b.water.electricity_sample(x, y, z, b.sea_level))
    });
    PILLARS_BUF.with_borrow_mut(|p| {
        p.elec_sample = [intensity, if water_conducted { 1.0 } else { 0.0 }, src_id as f32];
    });
    intensity
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn water_electricity_sample_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.elec_sample.as_ptr())
}

/// Drains electrical arc events into `water_electric_arcs_ptr()` (stride `7` floats:
/// `[source_id, x, y, z, intensity, water_conducted, target_body_id]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn water_electric_arcs_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_electric_arcs());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.electric_arcs.clear();
            p.electric_arcs.reserve(drained.len() * ELECTRIC_ARC_STRIDE);
            for ev in &drained {
                p.electric_arcs.extend_from_slice(&[
                    ev.source_id as f32,
                    ev.pos[0],
                    ev.pos[1],
                    ev.pos[2],
                    ev.intensity,
                    if ev.water_conducted { 1.0 } else { 0.0 },
                    ev.target_body_id as f32,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn water_electric_arcs_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.electric_arcs.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn water_electric_arcs_stride() -> usize {
    ELECTRIC_ARC_STRIDE
}

// ── Lane 4A: Water/fire coupled extinguish, steam events & thermal updrafts ──

/// Runs coupled shallow-water / sea / rain fire quenching, recording `SteamEvent`s for `fire_steam_drain()`.
/// Pass `rain_intensity < 0` (or NaN) to use `bodies.rain_intensity`. Returns count of extinguished fire cells.
#[unsafe(no_mangle)]
pub extern "C" fn fire_extinguish_coupled(rain_intensity: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let rain = if rain_intensity.is_finite() && rain_intensity >= 0.0 {
            rain_intensity.clamp(0.0, 1.0)
        } else {
            b.rain_intensity
        };
        let events = b.fire.extinguish_in_water_coupled(&mut b.water, b.sea_level, rain);
        events.len()
    })
}

/// Drains coupled steam burst events into `fire_steam_ptr()` (stride `5` floats:
/// `[x, y, z, intensity, water_evaporated]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn fire_steam_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_steam_events());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.steam_events.clear();
            p.steam_events.reserve(drained.len() * STEAM_STRIDE);
            for ev in &drained {
                p.steam_events.extend_from_slice(&[
                    ev.pos[0],
                    ev.pos[1],
                    ev.pos[2],
                    ev.intensity,
                    ev.water_evaporated,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_steam_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.steam_events.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_steam_stride() -> usize {
    STEAM_STRIDE
}

/// Samples the thermal updraft acceleration vector `[ax, ay, az]` (`cells/s^2`) at world `(x, y, z)`.
/// Returns pointer to `3` `f32`s.
#[unsafe(no_mangle)]
pub extern "C" fn fire_updraft_at(x: f32, y: f32, z: f32) -> *const f32 {
    let acc = INSTANCE.with_borrow(|i| {
        i.bodies.as_ref().map_or([0.0; 3], |b| b.updraft_at([x, y, z]))
    });
    PILLARS_BUF.with_borrow_mut(|p| {
        p.updraft_vec = acc;
        p.updraft_vec.as_ptr()
    })
}

/// Clusters active flames into deterministic rising thermal plumes at `fire_thermal_plumes_ptr()` (stride `7` floats:
/// `[ox, oy, oz, radius, height, strength, cell_count]`). Returns plume count.
#[unsafe(no_mangle)]
pub extern "C" fn fire_thermal_plumes_query() -> usize {
    INSTANCE.with_borrow(|i| {
        let plumes = i.bodies.as_ref().map_or_else(Vec::new, |b| b.thermal_plumes());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.thermal_plumes.clear();
            p.thermal_plumes.reserve(plumes.len() * THERMAL_PLUME_STRIDE);
            for pl in &plumes {
                p.thermal_plumes.extend_from_slice(&[
                    pl.origin[0],
                    pl.origin[1],
                    pl.origin[2],
                    pl.radius,
                    pl.height,
                    pl.strength,
                    pl.cell_count as f32,
                ]);
            }
            plumes.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_thermal_plumes_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.thermal_plumes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fire_thermal_plumes_stride() -> usize {
    THERMAL_PLUME_STRIDE
}

// ── Lane 4A: Breakable XPBD cable spans, severing & snap drain ──

/// Creates a breakable XPBD overhead cable span from `(sx, sy, sz)` to `(ex, ey, ez)` in world cells.
/// `kind`: `0` = TrolleyWire, `1` = PowerLine, `2` = AwningRope, `3` = GuyCable. Returns non-zero cable ID or `0`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn cable_span_add(
    sx: f32,
    sy: f32,
    sz: f32,
    ex: f32,
    ey: f32,
    ez: f32,
    segments: u32,
    kind: u32,
) -> u32 {
    let segs = (segments as usize).clamp(2, 64);
    INSTANCE.with_borrow_mut(|i| {
        moving(i).add_cable_span([sx, sy, sz], [ex, ey, ez], segs, cable_kind_from_u32(kind), None)
    })
}

/// As `cable_span_add`, with voxel anchor cells `(ax, ay, az)` and `(bx, by, bz)` for anchor invalidation.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn cable_span_add_anchored(
    sx: f32,
    sy: f32,
    sz: f32,
    ex: f32,
    ey: f32,
    ez: f32,
    segments: u32,
    kind: u32,
    ax: i32,
    ay: i32,
    az: i32,
    bx: i32,
    by: i32,
    bz: i32,
) -> u32 {
    let segs = (segments as usize).clamp(2, 64);
    INSTANCE.with_borrow_mut(|i| {
        moving(i).add_cable_span(
            [sx, sy, sz],
            [ex, ey, ez],
            segs,
            cable_kind_from_u32(kind),
            Some(([ax, ay, az], [bx, by, bz])),
        )
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn cable_span_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.joints.remove_cable(id) as u32))
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn cable_span_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.cables().len()))
}

/// Severs cable segments within `radius` cells of world `(x, y, z)`. Records snap events for `cable_snaps_drain()`
/// and registers loose energized tips as live electrical sources in `water`. Returns count of severed segments.
#[unsafe(no_mangle)]
pub extern "C" fn cable_sever_at(x: f32, y: f32, z: f32, radius: f32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let severed = b.sever_cables_at([x, y, z], radius);
        if severed > 0 && !b.water.live_wires().is_empty() {
            b.water.propagate_electricity(b.sea_level);
        }
        severed
    })
}

/// Drains cable snap events into `cable_snaps_ptr()` (stride `11` floats:
/// `[chain_id, segment_index, px, py, pz, vx, vy, vz, tension, kind, energized]`). Returns snap count.
#[unsafe(no_mangle)]
pub extern "C" fn cable_snaps_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_cable_snaps());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.cable_snaps.clear();
            p.cable_snaps.reserve(drained.len() * CABLE_SNAP_STRIDE);
            for ev in &drained {
                p.cable_snaps.extend_from_slice(&[
                    ev.chain_id as f32,
                    ev.segment_index as f32,
                    ev.pos[0],
                    ev.pos[1],
                    ev.pos[2],
                    ev.recoil_vel[0],
                    ev.recoil_vel[1],
                    ev.recoil_vel[2],
                    ev.tension,
                    cable_kind_to_u32(ev.kind) as f32,
                    if ev.energized { 1.0 } else { 0.0 },
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn cable_snaps_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.cable_snaps.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn cable_snaps_stride() -> usize {
    CABLE_SNAP_STRIDE
}

// ── Lane 4A: Thrusters, 6-DOF contraption joints & sensors ──

/// Attaches a directional thruster to `body_id` in body-local coordinates (`fuel_seconds <= 0` or non-finite = infinite).
/// Returns non-zero thruster ID, or `0` if body not found or inputs are invalid.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn thruster_add(
    body_id: u32,
    lx: f32,
    ly: f32,
    lz: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    max_thrust: f32,
    throttle: f32,
    fuel_seconds: f32,
) -> u32 {
    if body_id == 0
        || !lx.is_finite()
        || !ly.is_finite()
        || !lz.is_finite()
        || !dx.is_finite()
        || !dy.is_finite()
        || !dz.is_finite()
        || !max_thrust.is_finite()
        || max_thrust <= 0.0
    {
        return 0;
    }
    let dir = unit3_or([dx, dy, dz], [1.0, 0.0, 0.0]);
    let thr = if throttle.is_finite() { throttle.clamp(0.0, 1.0) } else { 0.0 };
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        if !b.list.iter().any(|body| body.id == body_id) {
            return 0;
        }
        let mut thruster = joints::Thruster::new(body_id, [lx, ly, lz], dir, max_thrust).with_throttle(thr);
        if fuel_seconds.is_finite() && fuel_seconds > 0.0 {
            thruster = thruster.with_fuel(fuel_seconds);
        }
        let id = b.joints.add_thruster(thruster);
        if thr > 0.0 {
            wake_body(b, body_id);
        }
        id
    })
}

/// Updates a thruster's throttle (`0..=1`) and wakes its host body when active. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn thruster_set_throttle(id: u32, throttle: f32) -> u32 {
    if !throttle.is_finite() {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| moving(i).set_thruster_throttle(id, throttle) as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn thruster_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.joints.remove_thruster(id) as u32))
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn thruster_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.thrusters().len()))
}

/// Adds a motorized revolute axle between `a` and `b` (`0` = static world) at world `pivot` along world `axis`.
/// Returns non-zero joint ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_axle(
    a: u32,
    b: u32,
    px: f32,
    py: f32,
    pz: f32,
    ax: f32,
    ay: f32,
    az: f32,
    target_vel: f32,
    max_torque: f32,
    break_force: f32,
) -> u32 {
    if (a == 0 && b == 0)
        || !px.is_finite()
        || !py.is_finite()
        || !pz.is_finite()
        || !ax.is_finite()
        || !ay.is_finite()
        || !az.is_finite()
        || !target_vel.is_finite()
        || !max_torque.is_finite()
        || max_torque < 0.0
    {
        return 0;
    }
    let axis = unit3_or([ax, ay, az], [0.0, 1.0, 0.0]);
    INSTANCE.with_borrow_mut(|i| {
        let bodies = moving(i);
        let pivot = bodies.origin.heard([px, py, pz]);
        let local_pt = |id: u32| -> Option<[f32; 3]> {
            if id == 0 {
                Some(pivot)
            } else {
                bodies.list.iter().find(|x| x.id == id).map(|x| {
                    joints::quat_inv_rotate(x.rot, [pivot[0] - x.pos[0], pivot[1] - x.pos[1], pivot[2] - x.pos[2]])
                })
            }
        };
        let local_dir = |id: u32| -> Option<[f32; 3]> {
            if id == 0 {
                Some(axis)
            } else {
                bodies.list.iter().find(|x| x.id == id).map(|x| unit3_or(joints::quat_inv_rotate(x.rot, axis), axis))
            }
        };
        let (Some(la), Some(lb), Some(aa), Some(ab)) = (local_pt(a), local_pt(b), local_dir(a), local_dir(b)) else {
            return 0;
        };
        let mut hj = joints::HingeJoint::new(aa, ab);
        hj.motor = joints::Motor1D::velocity(target_vel, max_torque);
        let mut joint = joints::Joint::hinge(a, b, la, lb, hj);
        if break_force.is_finite() && break_force > 0.0 {
            joint = joint.with_break(break_force, f32::INFINITY);
        }
        let id = bodies.joints.add(joint);
        wake_body(bodies, a);
        wake_body(bodies, b);
        id
    })
}

/// Adds a motorized prismatic piston between `a` and `b` (`0` = static world) along body-A local `axis`.
/// Returns non-zero joint ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_piston(
    a: u32,
    b: u32,
    lax: f32,
    lay: f32,
    laz: f32,
    lbx: f32,
    lby: f32,
    lbz: f32,
    ax: f32,
    ay: f32,
    az: f32,
    min_travel: f32,
    max_travel: f32,
    target_pos: f32,
    max_force: f32,
    break_force: f32,
) -> u32 {
    if (a == 0 && b == 0)
        || ![lax, lay, laz, lbx, lby, lbz, ax, ay, az, min_travel, max_travel, target_pos, max_force]
            .iter()
            .all(|v| v.is_finite())
        || min_travel > max_travel
        || max_force < 0.0
    {
        return 0;
    }
    let axis = unit3_or([ax, ay, az], [1.0, 0.0, 0.0]);
    INSTANCE.with_borrow_mut(|i| {
        let bodies = moving(i);
        let (Some(qa), Some(qb)) = (body_rot_of(bodies, a), body_rot_of(bodies, b)) else {
            return 0;
        };
        let la = if a == 0 { bodies.origin.heard([lax, lay, laz]) } else { [lax, lay, laz] };
        let lb = if b == 0 { bodies.origin.heard([lbx, lby, lbz]) } else { [lbx, lby, lbz] };
        let mut sj = joints::SliderJoint::new(axis);
        sj.rel_rot = joints::quat_mul(joints::quat_conj(qa), qb);
        sj.limits = Some(joints::Limits1D::new(min_travel, max_travel));
        sj.motor = joints::Motor1D::position(target_pos.clamp(min_travel, max_travel), joints::Softness::MOTOR, max_force);
        let mut joint = joints::Joint::slider(a, b, la, lb, sj);
        if break_force.is_finite() && break_force > 0.0 {
            joint = joint.with_break(break_force, f32::INFINITY);
        }
        let id = bodies.joints.add(joint);
        wake_body(bodies, a);
        wake_body(bodies, b);
        id
    })
}

/// Adds an isotropic 6-DOF compliant spring-damper joint between `a` and `b` (`0` = static world).
/// Returns non-zero joint ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn joints_add_spring_6dof(
    a: u32,
    b: u32,
    lax: f32,
    lay: f32,
    laz: f32,
    lbx: f32,
    lby: f32,
    lbz: f32,
    lin_hz: f32,
    lin_zeta: f32,
    ang_hz: f32,
    ang_zeta: f32,
    max_force: f32,
    max_torque: f32,
) -> u32 {
    if (a == 0 && b == 0)
        || ![lax, lay, laz, lbx, lby, lbz, lin_hz, lin_zeta, ang_hz, ang_zeta, max_force, max_torque]
            .iter()
            .all(|v| v.is_finite())
        || max_force < 0.0
        || max_torque < 0.0
    {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let bodies = moving(i);
        let (Some(qa), Some(qb)) = (body_rot_of(bodies, a), body_rot_of(bodies, b)) else {
            return 0;
        };
        let la = if a == 0 { bodies.origin.heard([lax, lay, laz]) } else { [lax, lay, laz] };
        let lb = if b == 0 { bodies.origin.heard([lbx, lby, lbz]) } else { [lbx, lby, lbz] };
        let mut cfg = joints::Spring6DofJoint::isotropic(
            joints::Softness::new(lin_hz.max(0.0), lin_zeta.max(0.0)),
            joints::Softness::new(ang_hz.max(0.0), ang_zeta.max(0.0)),
            max_force,
            max_torque,
        );
        cfg.rel_rot = joints::quat_mul(joints::quat_conj(qa), qb);
        let id = bodies.joints.add(joints::Joint::spring_6dof(a, b, la, lb, cfg));
        wake_body(bodies, a);
        wake_body(bodies, b);
        id
    })
}

/// Configures motor drive on a `Hinge` or `Slider` joint: `mode` `0` = off, `1` = velocity (`target`), `2` = position (`target`).
/// Pass `max_effort < 0` to keep existing effort cap. Returns `1` if updated.
#[unsafe(no_mangle)]
pub extern "C" fn joints_set_motor(joint_id: u32, mode: u32, target: f32, max_effort: f32) -> u32 {
    if mode > 2 || !target.is_finite() || !max_effort.is_finite() {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let Some(bodies) = i.bodies.as_mut() else { return 0 };
        let pair = match bodies.joints.get_mut(joint_id) {
            Some(j) if !j.broken => {
                let motor = match &mut j.kind {
                    joints::JointKind::Hinge(h) => &mut h.motor,
                    joints::JointKind::Slider(s) => &mut s.motor,
                    _ => return 0,
                };
                match mode {
                    0 => {
                        motor.enabled = false;
                    }
                    1 => {
                        motor.enabled = true;
                        motor.target_pos = None;
                        motor.target_vel = target;
                    }
                    2 => {
                        motor.enabled = true;
                        motor.target_pos = Some(target);
                    }
                    _ => return 0,
                }
                if max_effort >= 0.0 {
                    motor.max_effort = max_effort;
                }
                (j.body_a, j.body_b)
            }
            _ => return 0,
        };
        wake_body(bodies, pair.0);
        wake_body(bodies, pair.1);
        1
    })
}

/// Instantaneous normalized load ratio (`>= 1.0` at break/yield) for joint `joint_id`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn joints_stress_ratio(joint_id: u32, dt: f32) -> f32 {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0.0, |b| b.joints.stress_ratio(joint_id, dt)))
}

/// Drains plastic joint yield events into `joints_yields_ptr()` (stride `4` floats:
/// `[joint_id, yielded_angle, delta_angle, torque]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn joints_yields_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_joint_yields());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.joint_yields.clear();
            p.joint_yields.reserve(drained.len() * JOINT_YIELD_STRIDE);
            for ev in &drained {
                p.joint_yields.extend_from_slice(&[
                    ev.joint_id as f32,
                    ev.yielded_angle,
                    ev.delta_angle,
                    ev.torque,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_yields_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.joint_yields.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_yields_stride() -> usize {
    JOINT_YIELD_STRIDE
}

/// Drains joint stress-creak events into `joints_creaks_ptr()` (stride `4` floats:
/// `[joint_id, stress_ratio, force, torque]`). Returns event count.
#[unsafe(no_mangle)]
pub extern "C" fn joints_creaks_drain() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let drained = i.bodies.as_mut().map_or_else(Vec::new, |b| b.drain_joint_creaks());
        PILLARS_BUF.with_borrow_mut(|p| {
            p.joint_creaks.clear();
            p.joint_creaks.reserve(drained.len() * JOINT_CREAK_STRIDE);
            for ev in &drained {
                p.joint_creaks.extend_from_slice(&[
                    ev.joint_id as f32,
                    ev.stress_ratio,
                    ev.force,
                    ev.torque,
                ]);
            }
            drained.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_creaks_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.joint_creaks.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn joints_creaks_stride() -> usize {
    JOINT_CREAK_STRIDE
}

/// Adds a contraption sensor on `body_id` wired to an actuator action.
/// - `kind_tag`: `0` = Proximity (`p0..p2` local_origin, `p3..p5` local_dir, `p6` range, `p7` cone_cos),
///   `1` = Speed (`p0` threshold, `p1` trigger_above!=0, `p2` has_axis!=0, `p3..p5` axis_local),
///   `2` = Altitude (`p0` threshold_y, `p1` trigger_above!=0),
///   `3` = Tilt (`p0` max_tilt_rad).
/// - `action_tag`: `0` = SetThrusterThrottle, `1` = SetMotorVelocity, `2` = SetMotorPosition,
///   `3` = SetWinchSpeed, `4` = BreakJoint.
/// Returns non-zero sensor ID, or `0` on invalid input/missing body.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sensor_add(
    body_id: u32,
    kind_tag: u32,
    p0: f32,
    p1: f32,
    p2: f32,
    p3: f32,
    p4: f32,
    p5: f32,
    p6: f32,
    p7: f32,
    action_tag: u32,
    target_id: u32,
    on_val: f32,
    off_val: f32,
) -> u32 {
    if body_id == 0
        || ![p0, p1, p2, p3, p4, p5, p6, p7, on_val, off_val].iter().all(|v| v.is_finite())
    {
        return 0;
    }
    let kind = match kind_tag {
        0 => {
            if p6 <= 0.0 {
                return 0;
            }
            joints::SensorKind::Proximity {
                local_origin: [p0, p1, p2],
                local_dir: unit3_or([p3, p4, p5], [0.0, 0.0, -1.0]),
                range: p6,
                cone_cos: p7.clamp(-1.0, 1.0),
            }
        }
        1 => joints::SensorKind::Speed {
            threshold: p0.max(0.0),
            axis_local: if p2 != 0.0 { Some(unit3_or([p3, p4, p5], [1.0, 0.0, 0.0])) } else { None },
            trigger_above: p1 != 0.0,
        },
        2 => joints::SensorKind::Altitude {
            threshold_y: p0,
            trigger_above: p1 != 0.0,
        },
        3 => joints::SensorKind::Tilt {
            max_tilt_rad: p0.max(0.0),
        },
        _ => return 0,
    };
    let action = match action_tag {
        0 => joints::SensorAction::SetThrusterThrottle {
            thruster_id: target_id,
            on_throttle: on_val.clamp(0.0, 1.0),
            off_throttle: off_val.clamp(0.0, 1.0),
        },
        1 => joints::SensorAction::SetMotorVelocity {
            joint_id: target_id,
            on_vel: on_val,
            off_vel: off_val,
        },
        2 => joints::SensorAction::SetMotorPosition {
            joint_id: target_id,
            on_pos: on_val,
            off_pos: off_val,
        },
        3 => joints::SensorAction::SetWinchSpeed {
            joint_id: target_id,
            on_speed: on_val,
            off_speed: off_val,
        },
        4 => joints::SensorAction::BreakJoint { joint_id: target_id },
        _ => return 0,
    };
    INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        if !b.list.iter().any(|body| body.id == body_id) {
            return 0;
        }
        b.joints.add_sensor(body_id, kind, action)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sensor_remove(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| i.bodies.as_mut().map_or(0, |b| b.joints.remove_sensor(id) as u32))
}

#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn sensor_count() -> usize {
    INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.joints.sensors().len()))
}

/// Evaluates all enabled contraption sensors against live `Bodies` and `Ground`, applying bound actuator actions
/// and writing `[sensor_id, triggered, value]` records to `sensor_readings_ptr()`. Returns reading count.
#[unsafe(no_mangle)]
pub extern "C" fn sensor_eval_all() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else {
            PILLARS_BUF.with_borrow_mut(|p| p.sensor_readings.clear());
            return 0;
        };
        if b.joints.sensors().is_empty() {
            PILLARS_BUF.with_borrow_mut(|p| p.sensor_readings.clear());
            return 0;
        }
        let solver_bodies: Vec<joints::SolverBody> = b
            .list
            .iter()
            .map(|body| {
                joints::SolverBody::from_local_inertia(
                    body.id,
                    body.pos,
                    body.rot,
                    body.vel,
                    body.spin,
                    body.inv_mass,
                    body.inv_inertia,
                    body.asleep,
                )
            })
            .collect();
        let origin = b.origin;
        let ground = &mut b.ground;
        let readings = b.joints.evaluate_sensors(&solver_bodies, |ray_o, ray_d, max_r| {
            let steps = (max_r * 2.0).ceil().clamp(1.0, 256.0) as i32;
            for k in 1..=steps {
                let s = (k as f32 * 0.5).min(max_r);
                let pt = [ray_o[0] + ray_d[0] * s, ray_o[1] + ray_d[1] * s, ray_o[2] + ray_d[2] * s];
                let c = origin.cell(pt);
                if ground.solid(c[0], c[1], c[2]) {
                    return Some(s);
                }
            }
            None
        });
        PILLARS_BUF.with_borrow_mut(|p| {
            p.sensor_readings.clear();
            p.sensor_readings.reserve(readings.len() * SENSOR_READING_STRIDE);
            for r in &readings {
                p.sensor_readings.extend_from_slice(&[
                    r.sensor_id as f32,
                    if r.triggered { 1.0 } else { 0.0 },
                    r.value,
                ]);
            }
            readings.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn sensor_readings_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.sensor_readings.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn sensor_readings_stride() -> usize {
    SENSOR_READING_STRIDE
}

// ── Lane 4A: Ragdoll PD survival reflex triggers ──

/// Enables all four autonomous PD survival reflexes on ragdoll `id`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_enable_reflexes(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_enable_reflexes(id) as u32)
}

/// Triggers a PD blast-cover survival pose on ragdoll `id` from world `(bx, by, bz)`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_blast_cover(id: u32, bx: f32, by: f32, bz: f32, intensity: f32) -> u32 {
    if !bx.is_finite() || !by.is_finite() || !bz.is_finite() || !intensity.is_finite() || intensity <= 0.0 {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_blast_cover(id, [bx, by, bz], intensity) as u32)
}

/// Attempts to latch hand bone `hand_bone` (`ForearmL = 4` or `ForearmR = 6`) of ragdoll `id` onto world `(ax, ay, az)`.
/// Returns `1` if latched.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_try_grab(id: u32, hand_bone: u32, ax: f32, ay: f32, az: f32) -> u32 {
    let Some(hand) = ragdoll::BoneId::from_index(hand_bone as usize) else {
        return 0;
    };
    if !ax.is_finite() || !ay.is_finite() || !az.is_finite() {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_try_grab(id, hand, [ax, ay, az]) as u32)
}

/// Releases a latched hand anchor (`ForearmL = 4` or `ForearmR = 6`) on ragdoll `id`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_release_grab(id: u32, hand_bone: u32) -> u32 {
    let Some(hand) = ragdoll::BoneId::from_index(hand_bone as usize) else {
        return 0;
    };
    INSTANCE.with_borrow_mut(|i| moving(i).ragdoll_release_grab(id, hand) as u32)
}

/// Initiates procedural prone/supine `GetUp` stand-up recovery on ragdoll `id`. Returns `1` if found.
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_stand_up(id: u32) -> u32 {
    INSTANCE.with_borrow_mut(|i| {
        let Some(b) = i.bodies.as_mut() else { return 0 };
        let Some(active) = b.ragdolls.iter_mut().find(|r| r.id == id) else { return 0 };
        active.ragdoll.begin_get_up();
        active.ragdoll.reflex_state.active = ragdoll::SurvivalReflex::StandingUp;
        1
    })
}

/// Returns the currently active `SurvivalReflex` discriminant for ragdoll `id`
/// (`0` = None, `1` = StumbleRecovery, `2` = BlastCover, `3` = GrabCling, `4` = StandingUp).
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_active_reflex(id: u32) -> u32 {
    INSTANCE.with_borrow(|i| {
        i.bodies
            .as_ref()
            .and_then(|b| b.ragdolls.iter().find(|r| r.id == id))
            .map_or(0, |r| r.ragdoll.active_reflex() as u32)
    })
}

/// Writes world-space `[x, y, z]` of hand bone `hand_bone`'s distal tip on ragdoll `id` and returns its 3-float pointer.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn ragdoll_hand_tip(id: u32, hand_bone: u32) -> *const f32 {
    let tip = ragdoll::BoneId::from_index(hand_bone as usize)
        .and_then(|hand| {
            INSTANCE.with_borrow(|i| {
                let b = i.bodies.as_ref()?;
                let r = b.ragdolls.iter().find(|r| r.id == id)?;
                Some(b.origin.told(r.ragdoll.hand_tip_world(hand)))
            })
        })
        .unwrap_or([0.0; 3]);
    PILLARS_BUF.with_borrow_mut(|p| {
        p.hand_tip = tip;
        p.hand_tip.as_ptr()
    })
}

// ── Lane 5A: Smoke/steam/luminance-aware perception & live-rubble EQS cover ──

/// Clears all transient smoke/steam optical-extinction volumes used by `perception_sample_sight`.
#[unsafe(no_mangle)]
pub extern "C" fn perception_media_clear() {
    PILLARS_BUF.with_borrow_mut(|p| p.perception_media.clear());
}

/// Registers a spherical smoke/steam extinction volume at world `(x, y, z)` with `radius` (cells) and optical depth
/// per cell `smoke_density` / `steam_density`. Returns the current volume count (`0..=128`).
#[unsafe(no_mangle)]
pub extern "C" fn perception_media_add(
    x: f32,
    y: f32,
    z: f32,
    radius: f32,
    smoke_density: f32,
    steam_density: f32,
) -> usize {
    if ![x, y, z, radius, smoke_density, steam_density].iter().all(|v| v.is_finite()) || radius <= 0.0 {
        return PILLARS_BUF.with_borrow(|p| p.perception_media.len());
    }
    PILLARS_BUF.with_borrow_mut(|p| {
        if p.perception_media.len() < MAX_PERCEPTION_MEDIA {
            p.perception_media.push(PerceptionMediaVolume {
                pos: [x, y, z],
                radius: radius.min(256.0),
                smoke: smoke_density.max(0.0),
                steam: steam_density.max(0.0),
            });
        }
        p.perception_media.len()
    })
}

/// Samples visibility (`0..=1`) and optional glass reflection glimpse from `(ax, ay, az)` to `(bx, by, bz)`
/// weighted by target `luminance` (`0..=1`), active fire smoke plumes, and registered smoke/steam media volumes.
/// Writes `[visibility, has_glimpse, gx, gy, gz]` to `perception_sight_sample_ptr()` and returns `visibility`.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn perception_sample_sight(
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
    luminance: f32,
) -> f32 {
    if ![ax, ay, az, bx, by, bz, luminance].iter().all(|v| v.is_finite()) {
        PILLARS_BUF.with_borrow_mut(|p| p.sight_sample = [0.0; SIGHT_SAMPLE_FLOATS]);
        return 0.0;
    }
    let sample = INSTANCE.with_borrow_mut(|i| {
        let b = moving(i);
        let plumes = b.fire.thermal_plumes();
        PILLARS_BUF.with_borrow(|p| {
            let media = &p.perception_media;
            perception::sample_sight(&mut b.ground, [ax, ay, az], [bx, by, bz], luminance, |[cx, cy, cz]| {
                let wx = cx as f32 + 0.5;
                let wy = cy as f32 + 0.5;
                let wz = cz as f32 + 0.5;
                let mut smoke = 0.0f32;
                let mut steam = 0.0f32;
                for pl in &plumes {
                    let dy = wy - pl.origin[1];
                    if dy >= 0.0 && dy <= pl.height {
                        let dx = wx - pl.origin[0];
                        let dz = wz - pl.origin[2];
                        let r = pl.radius * (1.0 + 0.35 * (dy / pl.height.max(1.0)));
                        let d2 = dx * dx + dz * dz;
                        if d2 < r * r {
                            let falloff = 1.0 - (d2 / (r * r));
                            smoke += 0.14 * falloff;
                        }
                    }
                }
                for m in media {
                    let dx = wx - m.pos[0];
                    let dy = wy - m.pos[1];
                    let dz = wz - m.pos[2];
                    let r2 = m.radius * m.radius;
                    let d2 = dx * dx + dy * dy + dz * dz;
                    if d2 < r2 {
                        let falloff = 1.0 - (d2 / r2);
                        smoke += m.smoke * falloff;
                        steam += m.steam * falloff;
                    }
                }
                [smoke, steam]
            })
        })
    });
    PILLARS_BUF.with_borrow_mut(|p| {
        let (has_glimpse, gx, gy, gz) = match sample.glimpse {
            Some([x, y, z]) => (1.0, x as f32, y as f32, z as f32),
            None => (0.0, 0.0, 0.0, 0.0),
        };
        p.sight_sample = [sample.visibility, has_glimpse, gx, gy, gz];
    });
    sample.visibility
}

/// Pointer to `[visibility, has_glimpse, gx, gy, gz]` (`5` floats) from the last `perception_sample_sight`.
#[unsafe(no_mangle)]
pub extern "C" fn perception_sight_sample_ptr() -> *const f32 {
    PILLARS_BUF.with_borrow(|p| p.sight_sample.as_ptr())
}

/// Adapter combining static `Ground`, dynamic/landed `Body` rubble voxels, active fire, and electrified water
/// so `eqs::query_cover` evaluates live dynamic cover and avoids hazardous footing (#601).
struct LiveBodiesWorld<'a> {
    bodies: &'a mut bodies::Bodies,
    nearby_bodies: Vec<usize>,
    nearby_flames: Vec<[i32; 3]>,
}

impl<'a> LiveBodiesWorld<'a> {
    fn new(bodies: &'a mut bodies::Bodies, center: [f32; 3], radius: f32) -> Self {
        let reach = radius.clamp(8.0, 512.0) + 32.0;
        let c_local = bodies.origin.heard(center);
        let mut nearby_bodies = Vec::new();
        for (idx, body) in bodies.list.iter().enumerate() {
            if body.count == 0 || body.live.as_ref().is_some_and(|l| l.ghost || l.figure) {
                continue;
            }
            let dx = body.pos[0] - c_local[0];
            let dy = body.pos[1] - c_local[1];
            let dz = body.pos[2] - c_local[2];
            let max_d = reach + body.radius + 4.0;
            if dx * dx + dy * dy + dz * dz <= max_d * max_d {
                nearby_bodies.push(idx);
            }
        }
        let mut nearby_flames = Vec::new();
        let rx = reach as i32;
        let cx = center[0].floor() as i32;
        let cy = center[1].floor() as i32;
        let cz = center[2].floor() as i32;
        for &fc in bodies.fire.alight.keys() {
            if (fc[0] - cx).abs() <= rx && (fc[1] - cy).abs() <= 96 && (fc[2] - cz).abs() <= rx {
                nearby_flames.push(fc);
            }
        }
        Self { bodies, nearby_bodies, nearby_flames }
    }
}

impl nav::heightfield::VoxelSource for LiveBodiesWorld<'_> {
    #[inline]
    fn kind(&mut self, x: i32, y: i32, z: i32) -> tree::Kind {
        self.bodies.ground.kind(x, y, z)
    }

    fn tile_region(&mut self, tx: i32, tz: i32, y_lo: i32, y_hi: i32) -> Option<support::Region> {
        nav::heightfield::VoxelSource::tile_region(&mut self.bodies.ground, tx, tz, y_lo, y_hi)
    }

    fn tile_region_slab_into(
        &mut self,
        tx: i32,
        tz: i32,
        y0: i32,
        y1: i32,
        low: [i32; 3],
        size: [usize; 3],
        region: &mut Option<support::Region>,
        buf: &mut Vec<tree::Kind>,
    ) -> bool {
        nav::heightfield::VoxelSource::tile_region_slab_into(
            &mut self.bodies.ground, tx, tz, y0, y1, low, size, region, buf,
        )
    }

    fn tile_edited(&mut self, tx: i32, tz: i32) -> bool {
        nav::heightfield::VoxelSource::tile_edited(&mut self.bodies.ground, tx, tz)
    }

    fn fast_bay_spans(
        &mut self,
        tx: i32,
        tz: i32,
        y_lo: i32,
        y_hi: i32,
        min_foot: i32,
    ) -> Option<(Vec<nav::heightfield::NavSpan>, [u8; nav::heightfield::TILE_COL_COUNT])> {
        nav::heightfield::VoxelSource::fast_bay_spans(&mut self.bodies.ground, tx, tz, y_lo, y_hi, min_foot)
    }

    fn tile_y_bounds(&mut self, tx: i32, tz: i32, edit_y: Option<(i32, i32)>) -> (i32, i32) {
        nav::heightfield::VoxelSource::tile_y_bounds(&mut self.bodies.ground, tx, tz, edit_y)
    }

    fn min_foot_y(&self) -> i32 {
        nav::heightfield::VoxelSource::min_foot_y(&self.bodies.ground)
    }
}

impl perception::VoxelQuery for LiveBodiesWorld<'_> {
    #[inline]
    fn is_solid_fast(&mut self, x: i32, y: i32, z: i32) -> bool {
        self.bodies.ground.solid(x, y, z)
    }

    #[inline]
    fn voxel_kind(&mut self, x: i32, y: i32, z: i32) -> tree::Kind {
        self.bodies.ground.kind(x, y, z)
    }

    fn landed_kind(&mut self, cell: [i32; 3]) -> tree::Kind {
        if self.nearby_bodies.is_empty() {
            return 0;
        }
        let p = self.bodies.origin.heard([cell[0] as f32 + 0.5, cell[1] as f32 + 0.5, cell[2] as f32 + 0.5]);
        for &idx in &self.nearby_bodies {
            let Some(b) = self.bodies.list.get(idx) else { continue };
            let rel = [p[0] - b.pos[0], p[1] - b.pos[1], p[2] - b.pos[2]];
            let r = b.radius + 1.0;
            if rel[0] * rel[0] + rel[1] * rel[1] + rel[2] * rel[2] > r * r {
                continue;
            }
            let local = joints::quat_inv_rotate(b.rot, rel);
            let lx = (local[0] + b.com[0]).floor() as i32;
            let ly = (local[1] + b.com[1]).floor() as i32;
            let lz = (local[2] + b.com[2]).floor() as i32;
            if lx >= 0 && ly >= 0 && lz >= 0 {
                let (ux, uy, uz) = (lx as usize, ly as usize, lz as usize);
                if ux < b.size[0] && uy < b.size[1] && uz < b.size[2] {
                    let k = b.cells[ux + b.size[0] * (uz + b.size[2] * uy)];
                    if k != 0 {
                        return k;
                    }
                }
            }
        }
        0
    }

    fn hazardous_footing(&mut self, feet: [i32; 3]) -> bool {
        if self.bodies.water.electricity_at(
            feet[0] as f32 + 0.5,
            feet[1] as f32 + 0.5,
            feet[2] as f32 + 0.5,
            self.bodies.sea_level,
        ) > 0.15
        {
            return true;
        }
        for &fc in &self.nearby_flames {
            let dx = fc[0] - feet[0];
            let dy = fc[1] - feet[1];
            let dz = fc[2] - feet[2];
            if dx * dx + dz * dz <= 9 && (-4..=12).contains(&dy) {
                return true;
            }
        }
        false
    }

    #[inline]
    fn as_ground_mut(&mut self) -> Option<&mut bodies::Ground> {
        Some(&mut self.bodies.ground)
    }
}

/// Finds up to 32 scored cover positions within `radius` cells of `(ox, oy, oz)` occluded from threat `(tx, ty, tz)`,
/// accounting for live landed dynamic rubble/bodies as cover and avoiding fire/electrified-water hazards.
/// Writes `[x, y, z, score]` entries to `eqs_results_ptr()` and returns the result count.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn eqs_find_cover_live(
    ox: f32,
    oy: f32,
    oz: f32,
    tx: f32,
    ty: f32,
    tz: f32,
    radius: f32,
) -> usize {
    if ![ox, oy, oz, tx, ty, tz, radius].iter().all(|v| v.is_finite()) || radius <= 0.0 {
        return 0;
    }
    INSTANCE.with_borrow_mut(|i| {
        let (finer, keep_limit, budget) = (i.scratch.finer, i.keep_limit, i.budget);
        let bodies = i.bodies.get_or_insert_with(|| make_bodies(finer, keep_limit, budget));
        i.nav.sync_edits(&bodies.ground);
        let mut live = LiveBodiesWorld::new(bodies, [ox, oy, oz], radius);
        eqs::query_cover(&mut i.nav.cache, &mut live, ox, oy, oz, tx, ty, tz, radius)
    })
}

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
        let rid = ragdoll_spawn(720.0, y0 as f32, 4070.0);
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
        assert!((stepped - 0.1).abs() < 1e-4 || (stepped - 0.025).abs() < 1e-4, "bodies_advance must report clamped last_dt, got {stepped}");
        world_forget();
    }

    #[test]
    fn sports_and_eqs_exports_respect_world_budget() {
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

        // 1. sports_step
        reset_budget();
        world_budget(2, 12, 37, 9);
        let _ = sports_step(1, 1);
        check_budget("sports_step");

        // 2. sports_ball_replay_step
        reset_budget();
        world_budget(2, 12, 37, 9);
        let _ = sports_ball_replay_step(1, 1, 1);
        check_budget("sports_ball_replay_step");

        // 3. sports_rollback
        reset_budget();
        world_budget(2, 12, 37, 9);
        let _ = sports_rollback(1, 1);
        check_budget("sports_rollback");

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
        // Non-positive dimensions or step must return 0 cleanly.
        assert_eq!(hero_faces(heroes::TRANSAMERICA, 0, -5, 0, -5, 10, 10, 10), 0);
        assert_eq!(hero_faces(heroes::TRANSAMERICA, -10, -5, 0, -5, 10, 10, 10), 0);
        assert_eq!(hero_faces(heroes::TRANSAMERICA, 10, 0, 0, 0, 0, 4, 4), 0);
        assert_eq!(hero_faces(heroes::TRANSAMERICA, 10, 0, 0, 0, -4, 4, 4), 0);
        assert_eq!(hero_faces(heroes::TRANSAMERICA, 10, 0, 0, 0, 4, -4, 4), 0);
        assert_eq!(hero_faces(heroes::TRANSAMERICA, 10, 0, 0, 0, 4, 4, -4), 0);
        // Oversized volume: (512+2)^3 = 135,796,744 > MAX_HERO_FACE_CELLS (67,108,864) must return 0 without allocating.
        assert_eq!(hero_faces(heroes::TRANSAMERICA, 10, -10, 0, -10, 512, 512, 512), 0);
        // Real far-bake landmark call shape (City Hall at step=4, ~23.5M padded cells) must still succeed.
        let r = heroes::reach(heroes::CITY_HALL).expect("City Hall reach");
        let s = 4.0 * 0.1;
        let u0 = (r[0] / s).floor() as i32;
        let y0 = (r[1] / s).floor() as i32;
        let w0 = (r[2] / s).floor() as i32;
        let nu = (r[3] / s).ceil() as i32 - u0;
        let ny = (r[4] / s).ceil() as i32 - y0;
        let nw = (r[5] / s).ceil() as i32 - w0;
        assert!(hero_faces(heroes::CITY_HALL, 4, u0, y0, w0, nu, ny, nw) > 0, "City Hall far-bake shape must emit faces");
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
        let npc_cells = vec![kinds::kind(kinds::STEEL, kinds::OWN) as i32; 8];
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
                    240 + (batch as i32 % 8),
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
        assert_eq!(living_mass(id, 900.0, 11.0, 3.0, 5.0, 0.0, 0.0, 0.0), 1);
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
        let rid = ragdoll_spawn(60.0, gy, 1820.0);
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
}
