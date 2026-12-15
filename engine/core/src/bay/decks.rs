//! Flat decks on a roof of several levels (#1825).
//!
//! `roofs::fit_building` takes a roof with one main deck. A block with a lower wing, a raised middle and a dozen
//! skylights has none, and used to keep its lidar scan: every deck a patchwork of 10 cm terraces, every box a crumbling
//! heap. Most of such a roof still lies at a few heights. This finds them and gives each deck its one height. What
//! stands on a deck and is 1.5 m square or more stays, as a level box or one with a single sloping top, and so does a
//! 1 m box that stands a metre clear of every deck it touches. Nothing that is of one height over such a square is moved. What levels do not explain (a dome, a mansard, a pitched wing) stays as scanned.
use super::NONE;

/// How far a sample of a deck may lie from its height, in 10 cm cells.
const JOIN: i32 = 3;
/// How much a flat roof may fall from one side to the other.
const DRAIN: i32 = 5;
/// How far a box only 1 m square must stand over every deck beside it to be more than a smear between them.
const CLEAR: i32 = 10;
/// How far two samples side by side on one thing may differ; more is the edge of another thing.
const STEP: i32 = 6;
/// The furthest a sample may move. More than this is the edge of a tower, and where that runs is not decided here.
const MOST_MOVE: i32 = 30;
const MOST_LEVELS: usize = 12;
/// A sample that belongs to nothing yet, one that keeps its scanned height, and one outside the roof.
const LOOSE: u8 = 253;
const KEEP: u8 = 254;
const OUT: u8 = 255;

#[derive(Default)]
pub(super) struct DeckScratch {
    counts: Vec<u32>,
    label: Vec<u8>,
    next: Vec<u8>,
    seen: Vec<bool>,
    group: Vec<u32>,
    heights: Vec<i16>,
    scan: Vec<i16>,
}

/// Levels the decks of a roof in place. `heights` is the repaired scan of a `w` wide outline window, NONE where there
/// is no roof. Returns whether the roof is one of levels.
pub(super) fn level_decks(heights: &mut [i16], w: usize, tstep: i32, sc: &mut DeckScratch) -> bool {
    let (mut lo, mut hi, mut total) = (i16::MAX, i16::MIN, 0u32);
    for &v in heights.iter().filter(|&&v| v != NONE) {
        lo = lo.min(v);
        hi = hi.max(v);
        total += 1;
    }
    // Under 40 square metres a level is too few samples to tell from a slope.
    let a_metre = 100 / (tstep * tstep);
    if total < (40 * a_metre) as u32 {
        return false;
    }
    let mut decks = find_levels(heights, i32::from(lo), i32::from(hi), total, sc);
    if decks.is_empty() {
        return false;
    }
    sc.scan.clear();
    sc.scan.extend_from_slice(heights);
    sc.label.clear();
    sc.label.extend(heights.iter().map(|&v| {
        if v == NONE { return OUT; }
        let near = decks.iter().enumerate().map(|(at, &l)| ((i32::from(v) - l).abs(), at)).min();
        near.filter(|&(off, _)| off <= JOIN).map_or(LOOSE, |(_, at)| at as u8)
    }));
    if !keep_slopes(heights, w, &decks, total, sc) {
        return false;
    }
    let box_least = (9 * a_metre / 4).max(4) as usize; // 1.5 m square
    each_patch(w, sc, |l| l < LOOSE, |_, _| true, |group, label, _| {
        if group.len() < box_least || !is_wide(3, group, w, label) {
            for &k in group { label[k as usize] = LOOSE; }
        }
    });
    // Two boxes that touch are two things: a patch ends where the scan steps.
    let scan = std::mem::take(&mut sc.scan);
    let one_thing = |a: usize, b: usize| (i32::from(scan[a]) - i32::from(scan[b])).abs() <= STEP;
    each_patch(w, sc, |l| l == LOOSE, one_thing, |group, label, sorted| {
        if (group.len() >= box_least && is_wide(3, group, w, label))
            || (is_wide(2, group, w, label) && stands_clear(heights, w, group, label, sorted, &decks)) {
            settle_box(heights, w, group, label, sorted, &mut decks);
        }
    });
    absorb(heights, w, &decks, sc);
    straighten(w, sc);
    // A long shed roof climbs a metre over so many samples that each band looks like a deck. It is not one: more than a
    // few of its samples lie off the height it would get.
    each_patch(w, sc, |l| l < LOOSE, |_, _| true, |group, label, _| {
        let level = decks[label[group[0] as usize] as usize];
        let off = group.iter().filter(|&&k| (i32::from(heights[k as usize]) - level).abs() > DRAIN).count();
        if off * 6 > group.len() {
            for &k in group { label[k as usize] = KEEP; }
        }
    });
    for ((v, &l), &scanned) in heights.iter_mut().zip(&sc.label).zip(&scan) {
        if l < LOOSE {
            *v = decks[l as usize] as i16;
        }
        // The planes of sloping tops are held to it as well.
        if (i32::from(*v) - i32::from(scanned)).abs() > MOST_MOVE {
            *v = scanned;
        }
    }
    keep_things(heights, &scan, w, sc);
    sc.scan = scan;
    true
}

/// Gives back its scan to every thing the decks would have taken: samples of one height over 1.5 m square that moved
/// more than `STEP`, or over 1 m square that moved `CLEAR`, and what is joined to them and moved as they did.
fn keep_things(heights: &mut [i16], scan: &[i16], w: usize, sc: &mut DeckScratch) {
    let n = heights.len();
    let moved = |heights: &[i16], k: usize| if scan[k] == NONE { 0 } else { (i32::from(heights[k]) - i32::from(scan[k])).abs() };
    sc.group.clear();
    sc.seen.clear();
    sc.seen.resize(n, false);
    for (side, least) in [(3, STEP + 1), (2, CLEAR)] {
        for k in 0..n {
            if moved(heights, k) < least || k % w + side > w || k + (side - 1) * w >= n {
                continue;
            }
            let square = || (0..side * side).map(|at| k + at / side * w + at % side);
            let (lo, hi) = square().fold((i16::MAX, i16::MIN), |(lo, hi), q| (lo.min(scan[q]), hi.max(scan[q])));
            if i32::from(hi) - i32::from(lo) <= STEP && square().all(|q| moved(heights, q) >= least) {
                for q in square() {
                    if !sc.seen[q] {
                        sc.seen[q] = true;
                        sc.group.push(q as u32);
                    }
                }
            }
        }
    }
    let mut head = 0;
    while head < sc.group.len() {
        let k = sc.group[head] as usize;
        head += 1;
        for q in beside(k, w, n).into_iter().flatten() {
            if !sc.seen[q] && moved(heights, q) > STEP && (i32::from(scan[q]) - i32::from(scan[k])).abs() <= STEP {
                sc.seen[q] = true;
                sc.group.push(q as u32);
            }
        }
    }
    for &k in &sc.group { heights[k as usize] = scan[k as usize]; }
}

/// The heights the roof's samples crowd round, most crowded first.
fn find_levels(heights: &[i16], lo: i32, hi: i32, total: u32, sc: &mut DeckScratch) -> Vec<i32> {
    let span = hi - lo + 1;
    sc.counts.clear();
    sc.counts.resize(span as usize, 0);
    for &v in heights.iter().filter(|&&v| v != NONE) {
        sc.counts[(i32::from(v) - lo) as usize] += 1;
    }
    let reach = |at: i32, by: i32| (at - by).max(0) as usize..=(at + by).min(span - 1) as usize;
    let mut levels = Vec::new();
    while levels.len() < MOST_LEVELS {
        let crest = |at: i32| sc.counts[reach(at, 1)].iter().sum::<u32>();
        let Some(at) = (0..span).max_by_key(|&at| (crest(at), sc.counts[at as usize], -at)) else { break };
        let held: u32 = sc.counts[reach(at, JOIN)].iter().sum();
        if held * 50 < total {
            break;
        }
        let mut below = 0;
        let middle = reach(at, JOIN).find(|&h| { below += sc.counts[h]; below * 2 >= held });
        levels.push(lo + middle.map_or(at, |h| h as i32));
        sc.counts[reach(at, JOIN)].fill(0);
    }
    levels
}

/// Levels that run into each other without a step are one surface: a deck that drains if they lie within `DRAIN`, which
/// takes its commonest height, and otherwise a slope, whose samples keep theirs.
/// Returns whether at least half the roof is left to level.
fn keep_slopes(heights: &[i16], w: usize, decks: &[i32], total: u32, sc: &mut DeckScratch) -> bool {
    let n = heights.len();
    let mut meet = [[(0u32, 0u32); MOST_LEVELS]; MOST_LEVELS]; // pairs of samples that meet, and those without a step
    // A step has level roof on both sides of it; a slope goes on climbing, however steep.
    let stepped = |k: usize, q: usize, before: Option<usize>, after: Option<usize>| {
        let h = |k: usize| i32::from(heights[k]);
        let rise = (h(q) - h(k)).abs();
        let level = |a: usize, b: Option<usize>| b.is_none_or(|b| heights[b] == NONE || (h(a) - h(b)).abs() * 2 < rise);
        rise > 2 && level(k, before) && level(q, after)
    };
    for k in 0..n {
        let (a, i) = (sc.label[k], k % w);
        let right = (i + 1 < w).then(|| (k + 1, (i > 0).then(|| k - 1), (i + 2 < w).then_some(k + 2)));
        let down = (k + w < n).then(|| (k + w, k.checked_sub(w), (k + 2 * w < n).then_some(k + 2 * w)));
        for (q, before, after) in [right, down].into_iter().flatten() {
            let b = sc.label[q];
            if a < LOOSE && b < LOOSE && a != b {
                let m = &mut meet[a.min(b) as usize][a.max(b) as usize];
                m.0 += 1;
                m.1 += u32::from(!stepped(k, q, before, after));
            }
        }
    }
    let mut held = [0u32; MOST_LEVELS];
    for &l in sc.label.iter().filter(|&&l| l < LOOSE) { held[l as usize] += 1; }
    // Levels come most crowded first, so a deck that drains is named after its commonest height.
    let smooth = |a: usize, b: usize| {
        let (all, smooth) = meet[a.min(b)][a.max(b)];
        if all >= 12 && smooth * 2 > all { u64::from(smooth) } else { 0 }
    };
    let mut run: [usize; MOST_LEVELS] = std::array::from_fn(|l| l);
    for a in 0..decks.len() {
        for b in a + 1..decks.len() {
            if run[a] == a && run[b] == b && (decks[a] - decks[b]).abs() <= DRAIN && smooth(a, b).pow(2) * 4 > u64::from(held[b]) {
                run[b] = a;
            }
        }
    }
    // The bands of a slope meet along their whole length; a deck and the sloping side of a skylight only here and there.
    // Each side is judged by the size of its whole deck: a small band at a deck's edge does not make the deck a slope.
    let mut size = [0u32; MOST_LEVELS];
    for l in 0..decks.len() { size[run[l]] += held[l]; }
    let mut slope = [false; MOST_LEVELS];
    for a in 0..decks.len() {
        for b in a + 1..decks.len() {
            if run[a] != run[b] {
                let along = smooth(a, b).pow(2);
                for r in [run[a], run[b]] { slope[r] |= along > u64::from(size[r]); }
            }
        }
    }
    let mut level = 0;
    for l in &mut sc.label {
        if *l < LOOSE {
            let r = run[*l as usize];
            if slope[r] { *l = KEEP } else { *l = r as u8; level += 1 }
        }
    }
    level * 2 >= total
}

/// Runs `on` for each patch of one label that `wanted` picks, connected where `joined` holds for neighbours, with its samples and a buffer to sort in.
fn each_patch(w: usize, sc: &mut DeckScratch, wanted: impl Fn(u8) -> bool, joined: impl Fn(usize, usize) -> bool, mut on: impl FnMut(&[u32], &mut [u8], &mut Vec<i16>)) {
    let n = sc.label.len();
    sc.seen.clear();
    sc.seen.resize(n, false);
    for first in 0..n {
        let l = sc.label[first];
        if sc.seen[first] || !wanted(l) {
            continue;
        }
        sc.group.clear();
        sc.group.push(first as u32);
        sc.seen[first] = true;
        let mut head = 0;
        while head < sc.group.len() {
            let k = sc.group[head] as usize;
            head += 1;
            for q in beside(k, w, n).into_iter().flatten() {
                if sc.label[q] == l && !sc.seen[q] && joined(k, q) {
                    sc.seen[q] = true;
                    sc.group.push(q as u32);
                }
            }
        }
        on(&sc.group, &mut sc.label, &mut sc.heights);
    }
}

/// Whether a patch holds a full square of `side` samples somewhere: a strip is an edge, not a thing.
fn is_wide(side: usize, group: &[u32], w: usize, label: &[u8]) -> bool {
    let l = label[group[0] as usize];
    group.iter().any(|&k| {
        let k = k as usize;
        k % w + side <= w && k + (side - 1) * w < label.len()
            && (0..side).all(|j| label[k + j * w..][..side].iter().all(|&m| m == l))
    })
}

/// Whether the middle height of a patch is `CLEAR` over every deck it touches.
fn stands_clear(heights: &[i16], w: usize, group: &[u32], label: &[u8], sorted: &mut Vec<i16>, decks: &[i32]) -> bool {
    sorted.clear();
    sorted.extend(group.iter().map(|&k| heights[k as usize]));
    sorted.sort_unstable();
    let middle = i32::from(sorted[sorted.len() / 2]);
    let round = group.iter().flat_map(|&k| beside(k as usize, w, label.len())).flatten().map(|q| label[q]);
    round.filter(|&l| l < LOOSE).map(|l| decks[l as usize]).max().is_some_and(|deck| middle - deck >= CLEAR)
}

/// A patch between the decks that is big enough to be a thing: one height if it is level, one plane if it slopes as
/// one, its scan if neither.
fn settle_box(heights: &mut [i16], w: usize, group: &[u32], label: &mut [u8], sorted: &mut Vec<i16>, decks: &mut Vec<i32>) {
    sorted.clear();
    sorted.extend(group.iter().map(|&k| heights[k as usize]));
    sorted.sort_unstable();
    let at = |part: usize| i32::from(sorted[sorted.len() * part / 100]);
    if at(85) - at(15) <= 8 && decks.len() < LOOSE as usize {
        for &k in group { label[k as usize] = decks.len() as u8; }
        decks.push(at(50));
        return;
    }
    for &k in group { label[k as usize] = KEEP; }
    let count = group.len() as f32;
    let place = |k: u32| ((k as usize % w) as f32, (k as usize / w) as f32, f32::from(heights[k as usize]));
    let sum = group.iter().map(|&k| place(k)).fold((0.0, 0.0, 0.0), |a, b| (a.0 + b.0, a.1 + b.1, a.2 + b.2));
    let mid = (sum.0 / count, sum.1 / count, sum.2 / count);
    let (mut xx, mut xz, mut zz, mut xh, mut zh) = (0.0f32, 0.0f32, 0.0f32, 0.0f32, 0.0f32);
    for &k in group {
        let (x, z, h) = place(k);
        let (x, z, h) = (x - mid.0, z - mid.1, h - mid.2);
        xx += x * x;
        xz += x * z;
        zz += z * z;
        xh += x * h;
        zh += z * h;
    }
    let det = xx * zz - xz * xz;
    if det <= 1.0 {
        return;
    }
    let (sx, sz) = ((xh * zz - zh * xz) / det, (zh * xx - xh * xz) / det);
    let plane = |k: u32| { let (x, z, _) = place(k); mid.2 + sx * (x - mid.0) + sz * (z - mid.1) };
    let off = group.iter().map(|&k| (place(k).2 - plane(k)).abs()).sum::<f32>() / count;
    if off <= 3.0 {
        let made: Vec<i16> = group.iter().map(|&k| plane(k).round() as i16).collect();
        for (&k, v) in group.iter().zip(made) { heights[k as usize] = v; }
    }
}

/// Gives every loose sample to the patch beside it whose height is closest to its own, from the edges inwards.
fn absorb(heights: &[i16], w: usize, decks: &[i32], sc: &mut DeckScratch) {
    let n = heights.len();
    loop {
        sc.next.clear();
        sc.next.extend_from_slice(&sc.label);
        let mut changed = false;
        for k in 0..n {
            if sc.label[k] != LOOSE {
                continue;
            }
            let own = i32::from(heights[k]);
            let best = beside(k, w, n).into_iter().flatten().filter_map(|q| match sc.label[q] {
                OUT | LOOSE => None,
                KEEP => Some(((own - i32::from(heights[q])).abs(), KEEP)),
                l => Some(((own - decks[l as usize]).abs(), l)),
            }).min();
            if let Some((_, l)) = best {
                sc.next[k] = l;
                changed = true;
            }
        }
        std::mem::swap(&mut sc.label, &mut sc.next);
        if !changed {
            return;
        }
    }
}

/// Takes single teeth off the decks' edges: a sample six of whose eight neighbours are one other patch joins it.
fn straighten(w: usize, sc: &mut DeckScratch) {
    let n = sc.label.len();
    for _ in 0..2 {
        sc.next.clear();
        sc.next.extend_from_slice(&sc.label);
        for k in w + 1..n.saturating_sub(w + 1) {
            let i = k % w;
            if i == 0 || i + 1 == w || sc.label[k] >= LOOSE {
                continue;
            }
            let round = [k - w - 1, k - w, k - w + 1, k - 1, k + 1, k + w - 1, k + w, k + w + 1].map(|q| sc.label[q]);
            for &l in &round[..3] {
                if l != sc.label[k] && l < LOOSE && round.iter().filter(|&&o| o == l).count() >= 6 {
                    sc.next[k] = l;
                }
            }
        }
        std::mem::swap(&mut sc.label, &mut sc.next);
    }
}

fn beside(k: usize, w: usize, n: usize) -> [Option<usize>; 4] {
    let i = k % w;
    [(i > 0).then(|| k - 1), (i + 1 < w).then(|| k + 1), k.checked_sub(w), (k + w < n).then_some(k + w)]
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 60;

    /// A 30 m square roof, its scan off by up to 20 cm either way as the lidar's is.
    fn scan(at: impl Fn(i32, i32) -> i32) -> Vec<i16> {
        (0..W * W).map(|k| {
            let (i, j) = ((k % W) as i32, (k / W) as i32);
            (at(i, j) + [0, 0, 1, 0, -1, 0, 2, 0, -1, 0, 0, 1, -2][(i * 7 + j * 5) as usize % 13]) as i16
        }).collect()
    }

    fn heights(roof: &[i16]) -> std::collections::BTreeSet<i16> { roof.iter().copied().collect() }

    #[test]
    fn each_deck_of_a_stepped_roof_is_level_and_stays_where_it_was() {
        let stepped = |i: i32, j: i32| if i < 25 { 210 } else if i < 48 { 240 } else if j < 30 { 265 } else { 285 };
        let mut roof = scan(stepped);
        assert!(level_decks(&mut roof, W, 5, &mut DeckScratch::default()));
        for (k, &v) in roof.iter().enumerate() {
            assert_eq!(i32::from(v), stepped((k % W) as i32, (k / W) as i32), "sample {k}");
        }
    }

    #[test]
    fn a_deck_that_drains_is_one_level_beside_another() {
        let mut roof = scan(|i, j| if i < 30 { 210 + j / 10 } else { 240 });
        assert!(level_decks(&mut roof, W, 5, &mut DeckScratch::default()));
        assert_eq!(heights(&roof).len(), 2, "{:?}", heights(&roof));
    }

    #[test]
    fn boxes_stay_and_crumbs_go() {
        let mut roof = scan(|i, j| {
            let deck = if i < 30 { 210 } else { 240 };
            if (5..9).contains(&i) && (5..9).contains(&j) { return 232; } // a 2 m skylight
            if (40..44).contains(&i) && (20..26).contains(&j) { return 275; } // a stair house
            if (16..21).contains(&i) && (20..25).contains(&j) { return 218 + (i - 16) * 5; } // a skylight with a sloping top
            if (14..16).contains(&i) && (40..42).contains(&j) { return 216; } // a low 1 m vent
            if (50..52).contains(&i) && (50..52).contains(&j) { return 255; } // a tall one
            deck
        });
        assert!(level_decks(&mut roof, W, 5, &mut DeckScratch::default()));
        let level: Vec<i16> = roof.iter().enumerate().filter(|(k, _)| !((16..21).contains(&(k % W)) && (20..25).contains(&(k / W)))).map(|(_, &v)| v).collect();
        assert_eq!(heights(&level), [210, 232, 240, 255, 275].into());
        for i in 16..21 {
            let row: Vec<i16> = (20..25).map(|j| roof[j * W + i]).collect();
            assert!(row.iter().all(|&v| (v - row[0]).abs() <= 1 && (i32::from(v) - 218 - (i as i32 - 16) * 5).abs() <= 2), "sloping top {row:?}");
        }
    }

    #[test]
    fn a_thin_tall_thing_is_not_pulled_down() {
        let mut roof = scan(|i, j| if (20, 30) == (i, j) { 290 } else if i < 30 { 210 } else { 240 });
        assert!(level_decks(&mut roof, W, 5, &mut DeckScratch::default()));
        assert!(roof[30 * W + 20] >= 288);
        assert_eq!(heights(&roof).len(), 3, "{:?}", heights(&roof));
    }

    #[test]
    fn a_raised_part_of_a_thing_stays() {
        // A 4 m plant room 1.5 m over its deck, with a 1.5 m square 1.4 m higher in its corner.
        let before = scan(|i, j| {
            if (12..15).contains(&i) && (12..15).contains(&j) { return 240; }
            if (12..20).contains(&i) && (12..20).contains(&j) { return 226; }
            if i < 30 { 211 } else { 290 }
        });
        let mut roof = before.clone();
        assert!(level_decks(&mut roof, W, 5, &mut DeckScratch::default()));
        for j in 12..20 { for i in 12..20 {
            let k = j * W + i;
            assert!((roof[k] - before[k]).abs() <= 4, "sample {i}, {j} went from {} to {}", before[k], roof[k]);
        } }
    }

    #[test]
    fn a_box_on_a_sloping_top_stays_and_nothing_moves_more_than_3_m() {
        // A 20 by 30 m top on an 80 m roof, climbing 8 m, with 2.5 m square plant 6.5 m over it.
        const WIDE: usize = 160;
        let plant = |i: usize, j: usize| (37..42).contains(&i) && (27..32).contains(&j);
        let before: Vec<i16> = (0..WIDE * WIDE).map(|k| {
            let (i, j) = (k % WIDE, k / WIDE);
            let top = if (10..50).contains(&i) && (10..70).contains(&j) { 300 + 2 * (i - 10) } else if i < 80 { 200 } else { 240 };
            (top + if plant(i, j) { 65 } else { 0 }) as i16
        }).collect();
        let mut roof = before.clone();
        assert!(level_decks(&mut roof, WIDE, 5, &mut DeckScratch::default()));
        for (k, (a, b)) in roof.iter().zip(&before).enumerate() {
            let most = if plant(k % WIDE, k / WIDE) { 6 } else { 30 };
            assert!((a - b).abs() <= most, "sample {}, {} went from {b} to {a}", k % WIDE, k / WIDE);
        }
    }

    #[test]
    fn a_roof_of_many_meeting_bands_does_not_overflow() {
        let mut roof: Vec<i16> = (0..200 * 200).map(|k| if (k % 200 + k / 200) % 2 == 0 { 200 } else { 204 }).collect();
        level_decks(&mut roof, 200, 5, &mut DeckScratch::default());
        assert!(roof.iter().all(|&h| (200..=204).contains(&h)));
    }

    #[test]
    fn a_roof_that_is_not_levels_is_left_as_scanned() {
        let shapes: [(&str, Vec<i16>); 5] = [
            ("a gable", scan(|_, j| 320 - 4 * (j - 30).abs())),
            ("a dome", scan(|i, j| 400 - ((i - 30) * (i - 30) + (j - 30) * (j - 30)) / 8)),
            ("a gable beside a deck", scan(|i, j| if i < 20 { 200 } else { 320 - 4 * (j - 30).abs() })),
            ("a ramp", scan(|i, _| 200 + i)),
            ("a long shed roof", scan(|i, _| 200 + i / 4)),
        ];
        for (name, before) in shapes {
            let mut after = before.clone();
            level_decks(&mut after, W, 5, &mut DeckScratch::default());
            assert_eq!(after, before, "{name}");
        }
    }
}
