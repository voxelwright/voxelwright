//! Crane booms the lidar flight caught over roofs (#1825).
//!
//! The survey keeps the highest return in each sample, so a lattice boom hanging over a building is stored as its
//! roof and drawn solid down to the ground: a green wedge 50 m high on San Bruno Avenue. A boom is told from what
//! belongs on a building by all of these together:
//! - narrow: 3 m to either side the roof is at least 6 m lower (a tower's edge or a wide step has no second side);
//! - long and steadily climbing (a stack or a mast is compact, a sign or a wall is level);
//! - over a roof that does not climb with it (the sloping edges of the Transamerica Pyramid do climb).
//!
//! Two tiles that share an edge both hold the samples 8 m to either side of it, and nothing more of each other. A boom
//! across the edge is judged on those alone, so that both take it down or both leave it.
//!
//! Where the samples beside it are the ground (an outline over a building site or a pier), it comes down to the lowest
//! roof there can be: a hole there would be filled from what still stands, such as the next crane.
use super::{CANOPY, NONE};

/// Least drop to both sides of a boom's sample, and the least rise of its highest one, in 10 cm cells.
const SIDE_DROP: i32 = 60;
const LEAST_RISE: i32 = 200;
/// The least a roof stands over the ground: `bay::repair` takes a lower sample for a hole in the scan.
const LEAST_ROOF: i32 = 22;
/// What is joined to a found boom and stands this far over the roof beside it is the rest of the crane, as long as it
/// is no further than a storey or two from the sample it is joined by.
const CRANE_OVER: i32 = 40;
const CRANE_JOIN: i32 = 60;
/// The survey can miss the last metre before a boom's tip. Across such a gap, what stands `LEAST_RISE` over the roof and
/// up to this much over the sample before the gap is the crane too.
const CRANE_TIP: i32 = 100;

#[derive(Default)]
pub(super) struct BoomScratch {
    drop: Vec<i16>,
    overlap: Vec<i16>,
    queue: Vec<u32>,
    /// What each sample's part of a boom across an edge was judged, for the edges along z and along x: 0 where there
    /// is none, `LEFT`, or `LEFT` + 1 + the line's place in `lines`.
    judged: [Vec<u8>; 2],
    lines: Vec<Line>,
}

const LEFT: u8 = 1;

thread_local! {
    static SCRATCH: std::cell::RefCell<BoomScratch> = std::cell::RefCell::new(BoomScratch::default());
}

/// The line a boom runs along: a point of it in samples, and its direction.
#[derive(Clone, Copy)]
struct Line {
    at: [f32; 2],
    dir: [f32; 2],
}

impl Line {
    /// How far along the line a sample is, and how far to the side.
    fn place(&self, i: i32, j: i32) -> (f32, f32) {
        let (x, z) = (i as f32 - self.at[0], j as f32 - self.at[1]);
        (x * self.dir[0] + z * self.dir[1], z * self.dir[0] - x * self.dir[1])
    }
}

/// Lowers every crane boom over a roof to the roof beside it. `margin` is how many samples the
/// tile holds past each of its edges, `ground` the ground's height at a sample. Returns how many it found.
pub(super) fn lower_booms(top: &mut [i16], class: &[u8], tw: usize, tstep: i32, margin: usize, ground: impl Fn(i32, i32) -> i32) -> usize {
    if !(1..=20).contains(&tstep) {
        return 0;
    }
    let r = (30 + tstep - 1) / tstep;
    let ru = r as usize;
    if tw <= ru * 2 {
        return 0;
    }
    SCRATCH.with(|cell| {
        let sc = &mut *cell.borrow_mut();
        let n = tw * tw;
        sc.drop.clear();
        sc.drop.resize(n, 0);
        let roof = |top: &[i16], k: usize| if class[k] & CANOPY == 0 { top[k] } else { NONE };
        let full = [0, tw, 0, tw];
        let drop_at = |i: usize, j: usize, held: [usize; 4]| {
            let k = j * tw + i;
            let v = roof(top, k);
            if v == NONE {
                return 0;
            }
            let (left, right) = (i >= held[0] + ru, i + ru < held[1]);
            let (up, down) = (j >= held[2] + ru, j + ru < held[3]);
            let mut most = 0;
            let mut pair = |a: usize, b: usize| {
                let (a, b) = (roof(top, a), roof(top, b));
                if a != NONE && b != NONE {
                    most = most.max(i32::from(v) - i32::from(a.max(b)));
                }
            };
            if left && right { pair(k - ru, k + ru); }
            if up && down {
                pair(k - ru * tw, k + ru * tw);
                if left && right {
                    pair(k - ru * tw - ru, k + ru * tw + ru);
                    pair(k - ru * tw + ru, k + ru * tw - ru);
                }
            }
            most
        };
        // At 0.5 m a boom is several samples wide, so every other one tells whether the tile has anything to look at.
        let skip = if tstep <= 5 { 2 } else { 1 };
        let meets_edge = |i: usize, j: usize| margin > ru && margin < tw
            && [i, j].into_iter().any(|v| v.abs_diff(margin) <= 1 || v.abs_diff(tw - margin) <= 1);
        if !(0..tw).step_by(skip).any(|j| (0..tw).step_by(skip).any(|i| {
            let drop = drop_at(i, j, full);
            drop >= LEAST_RISE || (drop >= SIDE_DROP && meets_edge(i, j))
        })) {
            return 0;
        }
        for j in 0..tw {
            for i in 0..tw {
                let most = drop_at(i, j, full);
                if most >= SIDE_DROP {
                    sc.drop[j * tw + i] = most.min(i32::from(i16::MAX)) as i16;
                }
            }
        }
        judge_edges(top, sc, tw, tstep, margin, ru, drop_at);
        let mut found = 0;
        for k in 0..n {
            if sc.drop[k] <= 0 || (i32::from(sc.drop[k]) < LEAST_RISE && !sc.judged.iter().any(|axis| axis[k] > LEFT)) {
                continue;
            }
            gather(&mut sc.drop, &mut sc.queue, tw, k, [0, tw, 0, tw]);
            let line = match across(&sc.queue, &sc.judged, tw, margin) {
                Some(judged) => judged.map(|at| sc.lines[at]),
                None => boom_line(top, &sc.drop, &sc.queue, tw, tstep, false),
            };
            for &q in &sc.queue {
                sc.drop[q as usize] = 0;
            }
            if let Some(line) = line {
                lower(top, class, &line, &sc.queue, tw, tstep, &ground);
                found += 1;
            }
        }
        found
    })
}

/// Use the full overlap. Near its ends only pairs parallel to the edge have
/// both flanks in view. Discarding those samples can hide the high end of
/// a diagonal boom at its first crossing but leave it visible at the next.
fn judge_edges(top: &[i16], sc: &mut BoomScratch, tw: usize, tstep: i32, margin: usize, ru: usize,
    drop_at: impl Fn(usize, usize, [usize; 4]) -> i32) {
    sc.lines.clear();
    for axis in 0..2 {
        sc.judged[axis].clear();
        sc.judged[axis].resize(tw * tw, 0);
        if margin <= ru || tw <= margin * 2 {
            continue;
        }
        for edge in [margin, tw - margin] {
            let on_edge = |i: usize| if axis == 0 { i * tw + edge } else { edge * tw + i };
            if !(0..tw).any(|i| sc.drop[on_edge(i)] > 0) {
                continue;
            }
            let (from, to) = (edge - margin, edge + margin);
            let held = if axis == 0 { [from, to, 0, tw] } else { [0, tw, from, to] };
            // Only the strip in `held` is read by gather. Reuse its storage between edges.
            sc.overlap.resize(tw * tw, 0);
            for j in held[2]..held[3] {
                for i in held[0]..held[1] {
                    let k = j * tw + i;
                    let drop = if sc.drop[k] > 0 { drop_at(i, j, held) } else { 0 };
                    sc.overlap[k] = if drop >= SIDE_DROP { drop.min(i32::from(i16::MAX)) as i16 } else { 0 };
                }
            }
            for j in held[2]..held[3] {
                for i in held[0]..held[1] {
                    let k = j * tw + i;
                    if sc.overlap[k] <= 0 {
                        continue;
                    }
                    gather(&mut sc.overlap, &mut sc.queue, tw, k, held);
                    let along = |q: u32| if axis == 0 { q as usize % tw } else { q as usize / tw };
                    if !(sc.queue.iter().any(|&q| along(q) < edge) && sc.queue.iter().any(|&q| along(q) >= edge)) {
                        continue;
                    }
                    let mut judged = LEFT;
                    // A low end crossing one edge can run out of the shared strip
                    // before the high end crosses a second edge. Require the full
                    // 6 m climb in view if the 20 m rise is clipped.
                    let high = sc.queue.iter().any(|&q| i32::from(sc.overlap[q as usize]) <= -LEAST_RISE);
                    let clipped = sc.queue.iter().any(|&q| along(q) == from || along(q) + 1 == to);
                    if (high || clipped)
                        && let Some(line) = boom_line(top, &sc.overlap, &sc.queue, tw, tstep, true)
                        && sc.lines.len() < 200
                    {
                        sc.lines.push(line);
                        judged = LEFT + sc.lines.len() as u8;
                    }
                    for &q in &sc.queue { sc.judged[axis][q as usize] = judged; }
                }
            }
        }
    }
}

/// For a group that crosses an edge of the tile, what was judged there: the line of the boom if every crossing is one.
/// `None` for a group that crosses no edge.
fn across(group: &[u32], judged: &[Vec<u8>; 2], tw: usize, margin: usize) -> Option<Option<usize>> {
    let mut line = None;
    for (axis, judged) in judged.iter().enumerate() {
        for edge in [margin, tw - margin] {
            let along = |q: u32| if axis == 0 { q as usize % tw } else { q as usize / tw };
            if margin == 0 || !(group.iter().any(|&q| along(q) < edge) && group.iter().any(|&q| along(q) >= edge)) {
                continue;
            }
            for &q in group.iter().filter(|&&q| along(q) == edge || along(q) + 1 == edge) {
                if judged[q as usize] <= LEFT {
                    return Some(None);
                }
                line = line.or(Some(Some((judged[q as usize] - LEFT - 1) as usize)));
            }
        }
    }
    line
}

/// Collects the narrow samples joined to `first` in `queue`, marking each by turning its drop negative. It keeps to the
/// columns and rows `held`: from, to, from, to.
fn gather(drop: &mut [i16], queue: &mut Vec<u32>, tw: usize, first: usize, held: [usize; 4]) {
    queue.clear();
    queue.push(first as u32);
    drop[first] = -drop[first];
    let mut head = 0;
    while head < queue.len() {
        let k = queue[head] as usize;
        head += 1;
        for j in (k / tw).saturating_sub(1).max(held[2])..(k / tw + 2).min(held[3]) {
            for i in (k % tw).saturating_sub(1).max(held[0])..(k % tw + 2).min(held[1]) {
                let q = j * tw + i;
                if drop[q] > 0 {
                    drop[q] = -drop[q];
                    queue.push(q as u32);
                }
            }
        }
    }
}

/// The line of a group of narrow samples, if the group is a boom: 16 m long and 6 m of climb, or for the `part` of one
/// that both tiles at an edge hold, 6 m long and as steep.
fn boom_line(top: &[i16], drop: &[i16], group: &[u32], tw: usize, tstep: i32, part: bool) -> Option<Line> {
    let m = tstep as f32 * 0.1;
    let count = group.len() as f32;
    let least = if part { 6.0 } else { 16.0 };
    // A group too small to be a boom a metre wide needs no fitting.
    if count * m * m < least {
        return None;
    }
    let place = |k: u32| ((k as usize % tw) as f32, (k as usize / tw) as f32);
    let (mut x, mut z) = (0.0, 0.0);
    for &k in group {
        let (i, j) = place(k);
        x += i;
        z += j;
    }
    let at = [x / count, z / count];
    let (mut xx, mut xz, mut zz) = (0.0f32, 0.0f32, 0.0f32);
    for &k in group {
        let (i, j) = place(k);
        let (i, j) = (i - at[0], j - at[1]);
        xx += i * i;
        xz += i * j;
        zz += j * j;
    }
    // The long axis of the group: the larger eigenvector of its spread.
    let half = (xx - zz) * 0.5;
    let turn = (half * half + xz * xz).sqrt();
    let (dx, dz) = if half >= 0.0 { (half + turn, xz) } else { (xz, turn - half) };
    let len = (dx * dx + dz * dz).sqrt();
    if len <= 0.0 {
        return None;
    }
    let line = Line { at, dir: [dx / len, dz / len] };
    let mut reach = [0.0f32, 0.0f32];
    let (mut ss, mut sh, mut sf, mut h_sum, mut f_sum) = (0.0f32, 0.0f32, 0.0f32, 0.0f32, 0.0f32);
    for &k in group {
        h_sum += f32::from(top[k as usize]);
        f_sum += f32::from(top[k as usize]) + f32::from(drop[k as usize]); // `drop` is negative in a gathered group
    }
    let (h_mean, f_mean) = (h_sum / count, f_sum / count);
    let mut hh = 0.0f32;
    for &k in group {
        let (s, _) = line.place((k as usize % tw) as i32, (k as usize / tw) as i32);
        reach = [reach[0].min(s), reach[1].max(s)];
        let h = f32::from(top[k as usize]);
        let f = h + f32::from(drop[k as usize]) - f_mean;
        ss += s * s;
        sh += s * (h - h_mean);
        sf += s * f;
        hh += (h - h_mean) * (h - h_mean);
    }
    let long = (reach[1] - reach[0] + 1.0) * m;
    let wide = count * m * m / long;
    let climb = (sh / ss).abs() * (reach[1] - reach[0]);
    let high = group.iter().any(|&q| i32::from(drop[q as usize]) <= -LEAST_RISE);
    let climbs = climb >= SIDE_DROP as f32 * if part && high { long / 16.0 } else { 1.0 };
    let steady = sh * sh >= 0.81 * ss * hh; // correlation of height and place >= 0.9
    let level_roof = sf.abs() <= 0.2 * sh.abs();
    (long >= least && wide <= 5.0 && long >= 1.5 * wide && climbs && steady && level_roof).then_some(line)
}

/// Puts a crane down to the roof beside it: the boom, which is `group`, and what is joined to it along its line.
fn lower(top: &mut [i16], class: &[u8], line: &Line, group: &[u32], tw: usize, tstep: i32, ground: &impl Fn(i32, i32) -> i32) {
    let per_m = 10.0 / tstep as f32;
    let (body, beside, past, stretch) = (4.0 * per_m, 7.0 * per_m, 12.0 * per_m, 2.0 * per_m);
    let place = |k: usize| line.place((k % tw) as i32, (k / tw) as i32);
    let (mut s0, mut s1) = (f32::MAX, f32::MIN);
    let mut taken = vec![false; top.len()];
    for &k in group {
        let (s, _) = place(k as usize);
        (s0, s1) = (s0.min(s), s1.max(s));
        taken[k as usize] = true;
    }
    (s0, s1) = (s0 - past, s1 + past);
    let there = |k: usize| top[k] != NONE && class[k] & CANOPY == 0;
    // The roof to each side, by stretches of 2 m counted from the line's own middle, each read 2 m up and down the line.
    let first = (s0 / stretch).floor() as i32;
    let count = ((s1 / stretch).floor() as i32 - first + 1) as usize;
    let mut flanks: Vec<[Vec<i16>; 2]> = vec![Default::default(); count];
    for k in (0..top.len()).filter(|&k| there(k) && !taken[k]) {
        let (s, d) = place(k);
        if s < s0 - stretch || s > s1 + stretch || d.abs() <= body || d.abs() > beside {
            continue;
        }
        let at = (s / stretch).floor() as i32 - first;
        for near in at - 1..=at + 1 {
            if let Some(flank) = usize::try_from(near).ok().and_then(|near| flanks.get_mut(near)) {
                flank[usize::from(d > 0.0)].push(top[k]);
            }
        }
    }
    let roofs: Vec<[Option<i16>; 2]> = flanks.iter_mut().map(|sides| sides.each_mut().map(|side| {
        let mid = side.len() / 2;
        (side.len() >= 4).then(|| *side.select_nth_unstable(mid).1)
    })).collect();
    let roof_at = |k: usize| {
        let (s, d) = place(k);
        let sides = roofs.get(usize::try_from((s / stretch).floor() as i32 - first).ok()?)?;
        let high = sides.iter().flatten().max().copied()?;
        Some((high, sides[usize::from(d > 0.0)].unwrap_or(high)))
    };
    let gap = 1 + (per_m as usize).max(1); // samples to the far side of a gap of a metre
    let mut crane = group.to_vec();
    let mut head = 0;
    while head < crane.len() {
        let k = crane[head] as usize;
        let boom = head < group.len();
        head += 1;
        for j in (k / tw).saturating_sub(gap)..=(k / tw + gap).min(tw - 1) {
            for i in (k % tw).saturating_sub(gap)..=(k % tw + gap).min(tw - 1) {
                let q = j * tw + i;
                let (s, d) = place(q);
                if taken[q] || !there(q) || d.abs() > body || s < s0 || s > s1 {
                    continue;
                }
                let up = i32::from(top[q]) - i32::from(top[k]);
                let beside = i.abs_diff(k % tw) <= 1 && j.abs_diff(k / tw) <= 1;
                let (joined, least) = if beside { (boom || up.abs() <= CRANE_JOIN, CRANE_OVER) } else { ((0..=CRANE_TIP).contains(&up), LEAST_RISE) };
                if joined && roof_at(q).is_some_and(|(high, _)| i32::from(top[q]) > i32::from(high) + least) {
                    taken[q] = true;
                    crane.push(q as u32);
                }
            }
        }
    }
    let edits: Vec<(usize, i16)> = crane.iter().filter_map(|&k| {
        let k = k as usize;
        let (_, roof) = roof_at(k)?;
        let least = ground((k % tw) as i32, (k / tw) as i32) + LEAST_ROOF;
        Some((k, i32::from(roof).max(least).min(i32::from(top[k])) as i16))
    }).collect();
    for (k, v) in edits {
        top[k] = v;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TW: usize = 80;

    /// A flat roof at 200 with `stands(i, j)` over it where that is higher.
    fn roof(stands: impl Fn(i32, i32) -> i16) -> Vec<i16> {
        (0..TW * TW).map(|k| stands((k % TW) as i32, (k / TW) as i32).max(200)).collect()
    }

    fn run(top: &mut [i16]) -> usize {
        lower_booms(top, &vec![0; TW * TW], TW, 5, 0, |_, _| 100)
    }

    /// 25 m long, 2 m wide, climbing from 6 m to 50 m over the roof across the grid's diagonal, on a 4 m cab.
    fn crane() -> Vec<i16> {
        roof(|i, j| {
            if (8..16).contains(&i) && (8..16).contains(&j) { return 300; }
            if (i - j).abs() <= 2 && (14..50).contains(&i) { (260 + (i - 14) * 12) as i16 } else { 200 }
        })
    }

    #[test]
    fn a_crane_on_open_ground_leaves_the_lowest_roof() {
        let mut top = crane();
        assert_eq!(lower_booms(&mut top, &vec![0; TW * TW], TW, 5, 0, |_, _| 190), 1);
        assert_eq!(top.iter().max(), Some(&212));
    }

    #[test]
    fn a_crane_boom_comes_down_to_the_roof() {
        let mut top = crane();
        assert!(top.iter().any(|&h| h > 600));
        assert_eq!(run(&mut top), 1);
        assert_eq!(top.iter().max(), Some(&200), "part of the crane was left standing");
    }

    #[test]
    fn what_belongs_on_a_roof_stays() {
        let kept: [(&str, Vec<i16>); 6] = [
            ("a stepped roof", roof(|i, _| (200 + i / 16 * 70) as i16)),
            ("a narrow stair of decks between higher ones", roof(|i, j| if (30..36).contains(&j) { (200 + i / 16 * 70) as i16 } else { (260 + i / 16 * 70) as i16 })),
            ("a chimney stack", roof(|i, j| if (38..43).contains(&i) && (38..43).contains(&j) { 600 } else { 200 })),
            ("a long level sign", roof(|i, j| if (10..60).contains(&i) && (38..41).contains(&j) { 420 } else { 200 })),
            ("a pyramid", roof(|i, j| (1400 - 40 * (i - 40).abs().max((j - 40).abs())) as i16)),
            ("a steep gable", roof(|_, j| (500 - 8 * (j - 40).abs()) as i16)),
        ];
        for (name, before) in kept {
            let mut after = before.clone();
            assert_eq!(run(&mut after), 0, "{name} was taken for a boom");
            assert_eq!(after, before, "{name} changed");
        }
    }

    /// Two tiles of 60 samples side by side, each with the 16 past its edges, over a roof that is 200 high.
    fn two_tiles(stands: impl Fn(i32, i32) -> i16) -> [Vec<i16>; 2] {
        const W: i32 = 92;
        [0, 60].map(|from| {
            let mut top: Vec<i16> = (0..W * W).map(|k| stands(from + k % W, k / W).max(200)).collect();
            lower_booms(&mut top, &vec![0; (W * W) as usize], W as usize, 5, 16, |_, _| 100);
            top
        })
    }

    #[test]
    fn both_tiles_at_an_edge_do_the_same_with_a_boom() {
        // The edge is at 76. A boom 25 m long ends `past` samples over it, so the second tile holds only its tip.
        for past in -6..24 {
            for width in [3, 5] {
                let tiles = two_tiles(|i, j| {
                    let s = i - (26 + past);
                    if (0..50).contains(&s) && (40..40 + width).contains(&j) { (300 + 3 * s) as i16 } else { 200 }
                });
                // As drawn, each tile up to the edge: the boom is whole, or gone.
                let drawn = |i: usize| if i < 76 { tiles[0][41 * 92 + i] } else { tiles[1][41 * 92 + i - 60] };
                let left = (26 + past..76 + past).filter(|&i| drawn(i as usize) > 200).count();
                assert!(left == 0 || left == 50, "a boom {past} past the edge, {width} wide, was cut: {left} of 50 left");
                assert!(left == 0 || (1..4).contains(&past), "a boom {past} past the edge, {width} wide, was left");
            }
        }
        let tip = two_tiles(|i, j| if (30..84).contains(&i) && (40..45).contains(&j) { (300 + 3 * (i - 30)) as i16 } else { 200 });
        assert!(tip.iter().flatten().all(|&h| h == 200), "a boom 4 m past the edge was left");
    }

    #[test]
    fn diagonal_boom_crosses_two_edges_without_leaving_a_cliff() {
        // Four 30 m tiles meet at (0, 0). Only the upper end of the boom
        // reaches 20 m above the roof. The lower crossing sees it in the margin.
        const W: usize = 92;
        for offset in [30, 33, 35, 39, 41] {
            for (x0, z0) in [(-60, -60), (0, -60), (-60, 0), (0, 0)] {
                let mut top = vec![200; W * W];
                for (k, v) in top.iter_mut().enumerate() {
                    let x = x0 + (k % W) as i32 - 16;
                    let z = z0 + (k / W) as i32 - 16;
                    if (-38..2).contains(&x) && (x + offset - z).abs() <= 4 {
                        *v = (300 + 5 * (x + 38)) as i16;
                    }
                }
                lower_booms(&mut top, &vec![0; W * W], W, 5, 16, |_, _| 100);
                for z in 16..76 {
                    for x in 16..76 {
                        assert_eq!(top[z * W + x], 200, "offset {offset}, tile {x0},{z0} at {x},{z}");
                    }
                }
            }
        }
    }

    /// The boom on San Bruno Avenue ends in a block 2.5 m wide, past a metre of plain roof and 8 m higher.
    #[test]
    fn the_tip_of_a_boom_comes_down_with_it() {
        let mut top = crane();
        let end = top[49 * TW + 49];
        for j in 0..5 { for i in 0..5 { top[(52 + j) * TW + 52 + i] = end + 82; } }
        assert_eq!(run(&mut top), 1);
        assert_eq!(top.iter().max(), Some(&200), "the tip was left standing");
    }

    #[test]
    fn a_stack_behind_a_boom_stays() {
        let mut top = crane();
        for j in 0..6 { for i in 0..6 { top[(62 + j) * TW + 62 + i] = 290; } }
        let before = top.clone();
        assert_eq!(run(&mut top), 1);
        for j in 62..68 { for i in 62..68 { assert_eq!(top[j * TW + i], before[j * TW + i], "stack at {i}, {j}"); } }
        assert!(top.iter().all(|&h| h == 200 || h == 290));
    }
}
