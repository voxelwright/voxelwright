//! Crane booms the lidar flight caught over roofs (#1825).
//!
//! The survey keeps the highest return in each sample, so a lattice boom hanging over a building is stored as its
//! roof and drawn solid down to the ground: a green wedge 50 m high on San Bruno Avenue. A boom is told from what
//! belongs on a building by all of these together:
//! - narrow: 3 m to either side the roof is at least 6 m lower (a tower's edge or a wide step has no second side);
//! - long and steadily climbing (a stack or a mast is compact, a sign or a wall is level);
//! - over a roof that does not climb with it (the sloping edges of the Transamerica Pyramid do climb).
//!
//! Where the samples beside it are the ground (an outline over a building site or a pier), it comes down to the lowest
//! roof there can be: a hole there would be filled from what still stands, such as the next crane.
use super::{CANOPY, NONE};

/// Least drop to both sides of a boom's sample, and the least rise of its highest one, in 10 cm cells.
const SIDE_DROP: i32 = 60;
const LEAST_RISE: i32 = 200;
/// The least a roof stands over the ground: `bay::repair` takes a lower sample for a hole in the scan.
const LEAST_ROOF: i32 = 22;
/// What stands this far over the roof beside a found boom is the rest of the crane.
const CRANE_OVER: i32 = 40;

#[derive(Default)]
pub(super) struct BoomScratch {
    drop: Vec<i16>,
    queue: Vec<u32>,
    flank: [Vec<i16>; 2],
}

thread_local! {
    static SCRATCH: std::cell::RefCell<BoomScratch> = std::cell::RefCell::new(BoomScratch::default());
}

/// The line a boom runs along: a point of it in samples, its direction, and how far it reaches both ways.
struct Line {
    at: [f32; 2],
    dir: [f32; 2],
    reach: [f32; 2],
}

impl Line {
    /// How far along the line a sample is, and how far to the side.
    fn place(&self, i: i32, j: i32) -> (f32, f32) {
        let (x, z) = (i as f32 - self.at[0], j as f32 - self.at[1]);
        (x * self.dir[0] + z * self.dir[1], z * self.dir[0] - x * self.dir[1])
    }
}

/// Lowers every crane boom over a roof to the roof beside it. `ground` is the ground's height at a sample. Returns
/// how many it found.
pub(super) fn lower_booms(top: &mut [i16], class: &[u8], tw: usize, tstep: i32, ground: impl Fn(i32, i32) -> i32) -> usize {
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
        let drop_at = |top: &[i16], i: usize, j: usize| {
            let k = j * tw + i;
            let v = roof(top, k);
            if v == NONE {
                return 0;
            }
            let (left, right) = (i >= ru, i + ru < tw);
            let (up, down) = (j >= ru, j + ru < tw);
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
        if !(0..tw).step_by(skip).any(|j| (0..tw).step_by(skip).any(|i| drop_at(top, i, j) >= LEAST_RISE)) {
            return 0;
        }
        for j in 0..tw {
            for i in 0..tw {
                let most = drop_at(top, i, j);
                if most >= SIDE_DROP {
                    sc.drop[j * tw + i] = most.min(i32::from(i16::MAX)) as i16;
                }
            }
        }
        let mut found = 0;
        for k in 0..n {
            if i32::from(sc.drop[k]) < LEAST_RISE {
                continue;
            }
            gather(&mut sc.drop, &mut sc.queue, tw, k);
            let line = boom_line(top, &sc.drop, &sc.queue, tw, tstep);
            for &q in &sc.queue {
                sc.drop[q as usize] = 0;
            }
            if let Some(line) = line {
                lower(top, class, &line, sc, tw, tstep, &ground);
                found += 1;
            }
        }
        found
    })
}

/// Collects the narrow samples joined to `first` in `queue`, marking each by turning its drop negative.
fn gather(drop: &mut [i16], queue: &mut Vec<u32>, tw: usize, first: usize) {
    queue.clear();
    queue.push(first as u32);
    drop[first] = -drop[first];
    let mut head = 0;
    while head < queue.len() {
        let k = queue[head] as usize;
        head += 1;
        for j in (k / tw).saturating_sub(1)..=(k / tw + 1).min(tw - 1) {
            for i in (k % tw).saturating_sub(1)..=(k % tw + 1).min(tw - 1) {
                let q = j * tw + i;
                if drop[q] > 0 {
                    drop[q] = -drop[q];
                    queue.push(q as u32);
                }
            }
        }
    }
}

/// The line of a group of narrow samples, if the group is a boom.
fn boom_line(top: &[i16], drop: &[i16], group: &[u32], tw: usize, tstep: i32) -> Option<Line> {
    let m = tstep as f32 * 0.1;
    let count = group.len() as f32;
    // Width 5 m at most and 8 m long at least: a group too small to be one needs no fitting.
    if count * m * m < 8.0 {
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
    let mut line = Line { at, dir: [dx / len, dz / len], reach: [0.0, 0.0] };
    let (mut ss, mut sh, mut sf, mut h_sum, mut f_sum) = (0.0f32, 0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let mut border = false;
    for &k in group {
        let (i, j) = (k as usize % tw, k as usize / tw);
        border |= i == 0 || j == 0 || i + 1 == tw || j + 1 == tw;
        h_sum += f32::from(top[k as usize]);
        f_sum += f32::from(top[k as usize]) + f32::from(drop[k as usize]); // `drop` is negative in a gathered group
    }
    let (h_mean, f_mean) = (h_sum / count, f_sum / count);
    let mut hh = 0.0f32;
    for &k in group {
        let (s, _) = line.place((k as usize % tw) as i32, (k as usize / tw) as i32);
        line.reach = [line.reach[0].min(s), line.reach[1].max(s)];
        let h = f32::from(top[k as usize]);
        let f = h + f32::from(drop[k as usize]) - f_mean;
        ss += s * s;
        sh += s * (h - h_mean);
        sf += s * f;
        hh += (h - h_mean) * (h - h_mean);
    }
    let long = (line.reach[1] - line.reach[0] + 1.0) * m;
    let wide = count * m * m / long;
    let climb = (sh / ss).abs() * (line.reach[1] - line.reach[0]);
    // A tile's 8 m margin holds at least that much of a boom that reaches into the tile itself.
    let least = if border { 8.0 } else { 16.0 };
    let steady = sh * sh >= 0.81 * ss * hh; // correlation of height and place >= 0.9
    let level_roof = sf.abs() <= 0.2 * sh.abs();
    (long >= least && wide <= 5.0 && climb >= SIDE_DROP as f32 && steady && level_roof).then_some(line)
}

/// Puts the crane along `line` down to the roof beside it: the boom, and past its ends the cab and the tip.
fn lower(top: &mut [i16], class: &[u8], line: &Line, sc: &mut BoomScratch, tw: usize, tstep: i32, ground: &impl Fn(i32, i32) -> i32) {
    let per_m = 10.0 / tstep as f32;
    let (body, beside, past) = (4.0 * per_m, 8.0 * per_m, 12.0 * per_m);
    let (s0, s1) = (line.reach[0] - past, line.reach[1] + past);
    let ends = [s0, s1].map(|s| [line.at[0] + line.dir[0] * s, line.at[1] + line.dir[1] * s]);
    let span = |a: usize| {
        let lo = (ends[0][a].min(ends[1][a]) - beside).floor().max(0.0) as i32;
        let hi = (ends[0][a].max(ends[1][a]) + beside).ceil().min(tw as f32 - 1.0) as i32;
        (lo, hi)
    };
    let ((i0, i1), (j0, j1)) = (span(0), span(1));
    let steps = ((s1 - s0) / (2.0 * per_m)).ceil() as i32;
    // Read every stretch's roof before any is lowered: each is 2 m long and looks 4 m up and down the line.
    let mut edits: Vec<(usize, i16)> = Vec::new();
    for step in 0..steps {
        let from = s0 + step as f32 * 2.0 * per_m;
        let to = from + 2.0 * per_m;
        for f in &mut sc.flank { f.clear(); }
        for j in j0..=j1 {
            for i in i0..=i1 {
                let k = j as usize * tw + i as usize;
                let (s, d) = line.place(i, j);
                if top[k] != NONE && class[k] & CANOPY == 0 && d.abs() > body && d.abs() <= beside
                    && s >= from - 4.0 * per_m && s < to + 4.0 * per_m
                {
                    sc.flank[usize::from(d > 0.0)].push(top[k]);
                }
            }
        }
        let mut side = [None; 2];
        for (f, out) in sc.flank.iter_mut().zip(&mut side) {
            if f.len() >= 4 {
                let mid = f.len() / 2;
                *out = Some(*f.select_nth_unstable(mid).1);
            }
        }
        let Some(high) = side.iter().flatten().max().copied() else { continue };
        for j in j0..=j1 {
            for i in i0..=i1 {
                let k = j as usize * tw + i as usize;
                let (s, d) = line.place(i, j);
                if top[k] == NONE || class[k] & CANOPY != 0 || d.abs() > body || s < from || s >= to {
                    continue;
                }
                if i32::from(top[k]) > i32::from(high) + CRANE_OVER {
                    let beside = i32::from(side[usize::from(d > 0.0)].unwrap_or(high));
                    let least = (ground(i, j) + LEAST_ROOF).min(i32::from(top[k]));
                    edits.push((k, beside.max(least) as i16));
                }
            }
        }
    }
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
        lower_booms(top, &vec![0; TW * TW], TW, 5, |_, _| 100)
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
        assert_eq!(lower_booms(&mut top, &vec![0; TW * TW], TW, 5, |_, _| 190), 1);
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
}
