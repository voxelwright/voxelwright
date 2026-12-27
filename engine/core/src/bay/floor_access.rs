//! Offline test of the stair landing on every installed floor. The fitter and
//! this check use the same 70 cm wide path. Here all 19 cells of headroom
//! come from the finished world, including the old entrance recess and steps.

use super::*;

/// At 100 positions per square metre, even a small room on a very
/// large floor must not disappear into a percentage rounded to one.
pub const ROOM: usize = 200;
/// Minimum floor for a further storey, in cells: 20 square metres. Only
/// floor under somebody who can stand there and walk to the rest of it
/// counts. Survey height alone would also count a chimney or the top of a
/// gable, and a slit nobody fits into is no floor however long it is.
pub const STOREY: usize = 2_000;

#[derive(Clone, Copy, Default, Debug, Eq, PartialEq)]
pub struct Area {
    pub cells: usize,
    pub low: [i32; 2],
    pub high: [i32; 2],
}

impl Area {
    fn add(&mut self, point: [i32; 2]) {
        if self.cells == 0 {
            self.low = point;
            self.high = point;
        } else {
            self.low = [self.low[0].min(point[0]), self.low[1].min(point[1])];
            self.high = [self.high[0].max(point[0]), self.high[1].max(point[1])];
        }
        self.cells += 1;
    }
}

#[derive(Default, Debug, Eq, PartialEq)]
pub struct Floor {
    pub clear: usize,
    pub reached: usize,
    pub detached: Area,
}

impl Floor {
    pub fn share(&self) -> f64 {
        self.reached as f64 / self.clear.max(1) as f64
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct Inspection {
    pub floors: Vec<Floor>,
    /// First row above the plan, and the most floor that one connected
    /// patch of existing shell over it has for a complete storey. This is
    /// the floor itself, not the middles of the bodies as in `Floor`.
    pub roof: i32,
    pub above: Area,
    /// Inside the footprint but owned by another object at this sample.
    pub obscured: usize,
}

/// The middle of every place where a 7 by 7 cell body can stand. All of them
/// are at least three columns from an edge.
fn standing(width: usize, open: &[bool]) -> Vec<bool> {
    let mut free = vec![false; open.len()];
    if width < 7 || open.len() / width < 7 {
        return free;
    }
    // Horizontal clearance, followed by vertical clearance of those runs.
    let mut line = vec![false; open.len()];
    for (row, dst) in open.chunks_exact(width).zip(line.chunks_exact_mut(width)) {
        let mut run = 0;
        for (i, &air) in row.iter().enumerate() {
            run = if air { run + 1 } else { 0 };
            if run >= 7 {
                dst[i - 3] = true;
            }
        }
    }
    let mut run = vec![0; width];
    for (i, &clear) in line.iter().enumerate() {
        let n = &mut run[i % width];
        *n = if clear { *n + 1 } else { 0 };
        if *n >= 7 {
            free[i - 3 * width] = true;
        }
    }
    free
}

/// Take every place that a body can walk to from the first one.
fn walk(free: &mut [bool], width: usize, first: usize, mut each: impl FnMut(usize)) {
    let mut stack = vec![first];
    while let Some(n) = stack.pop() {
        if std::mem::take(&mut free[n]) {
            each(n);
            stack.extend([n - 1, n + 1, n - width, n + width]);
        }
    }
}

fn point(low: [i32; 2], width: usize, n: usize) -> [i32; 2] {
    [low[0] + (n % width) as i32, low[1] + (n / width) as i32]
}

/// Count the places a body can stand, and those it can reach. The open mask
/// includes the landing, but does not assume it is clear. A missing seed
/// reaches zero.
pub(super) fn connected(low: [i32; 2], width: usize, open: &[bool], start: Option<[i32; 2]>, inspect: bool) -> Floor {
    let mut free = standing(width, open);
    let mut result = Floor { clear: free.iter().filter(|&&v| v).count(), ..Floor::default() };
    if result.clear == 0 {
        return result;
    }
    let visit = |first: usize, free: &mut [bool]| {
        let mut area = Area::default();
        walk(free, width, first, |n| area.add(point(low, width, n)));
        area
    };
    if let Some([x, z]) = start {
        let (i, j) = ((x - low[0]) as usize, (z - low[1]) as usize);
        if i < width && j < open.len() / width {
            result.reached = visit(j * width + i, &mut free).cells;
        }
    }
    if inspect && result.reached < result.clear {
        for n in 0..free.len() {
            if free[n] {
                let area = visit(n, &mut free);
                if area.cells > result.detached.cells {
                    result.detached = area;
                }
            }
        }
    }
    result
}

/// The most floor under one connected patch of places to stand. Every cell
/// that a body there covers counts once, so walls add nothing, and neither
/// does a gap that is too narrow to stand in.
pub(super) fn largest_floor(low: [i32; 2], width: usize, open: &[bool]) -> Area {
    let mut free = standing(width, open);
    let mut covered = vec![0u32; open.len()];
    let mut patch = 0;
    let mut largest = Area::default();
    for first in 0..free.len() {
        if !free[first] {
            continue;
        }
        patch += 1;
        let mut area = Area::default();
        walk(&mut free, width, first, |n| {
            for row in (n - 3 * width - 3..).step_by(width).take(7) {
                for cell in row..row + 7 {
                    if std::mem::replace(&mut covered[cell], patch) != patch {
                        area.add(point(low, width, cell));
                    }
                }
            }
        });
        if area.cells > largest.cells {
            largest = area;
        }
    }
    largest
}

pub(super) fn inspect(packs: &[Pack], key: u64) -> Result<Inspection, &'static str> {
    inspect_with(packs, key, |c, x, y, z| kind_outside_tunnels(c, x, y, z, 1))
}

pub(super) fn inspect_with(
    packs: &[Pack],
    key: u64,
    read: impl Fn(&Column, i32, i32, i32) -> Kind,
) -> Result<Inspection, &'static str> {
    let mut copies = Vec::new();
    for pack in packs {
        let mut matching = pack
            .buildings
            .iter()
            .filter(|b| crate::houses::record::key(b.low, b.high) == key);
        if let Some(b) = matching.next() {
            if matching.next().is_some() {
                return Err("duplicate-key");
            }
            copies.push((pack, b));
        }
    }
    let &(home, b) = copies.first().ok_or("missing")?;
    let plan = &b.rooms().ok_or("unfitted")?.plan;
    for &(_, other) in &copies {
        if !other.stands()
            || other.over_tunnel()
            || other.low != b.low
            || other.high != b.high
            || other.rooms().is_none_or(|rooms| &rooms.plan != plan)
        {
            return Err("copy-layout");
        }
    }
    let [w, h] = [0, 1].map(|i| (b.high[i] - b.low[i] + 1) as usize);
    let count = w.checked_mul(h).filter(|&n| n > 0).ok_or("extent")?;
    let mut result = Inspection {
        floors: Vec::new(),
        roof: plan.ceiling(),
        above: Area::default(),
        obscured: 0,
    };
    let route = plan.route()[2];
    let heights: Vec<_> = (0..=plan.top_floor()).map(|n| plan.floor_y(n).unwrap()).collect();
    // Keep one mask per floor. On very large buildings read the same columns
    // again in batches, never a volume of every cell up to the roof.
    let batch = (32 * 1024 * 1024 / count).max(1);
    let mut over = vec![false; count];
    for (part, floors) in heights.chunks(batch).enumerate() {
        let mut clear = vec![vec![false; count]; floors.len()];
        for (n, above) in over.iter_mut().enumerate() {
            let x = b.low[0] + (n % w) as i32;
            let z = b.low[1] + (n / w) as i32;
            if part == 0 && !packs.iter().any(|p| p.holds(x, z)) && home.probe(b, x, z).inside {
                return Err("missing-coverage");
            }
            let c = column(packs, x, z, 1);
            let (owner, face, roof) = match &c.what {
                What::In(other, face, roof, false) if copies.iter().any(|&(_, mine)| std::ptr::eq(*other, mine)) => {
                    (*other, face, roof)
                }
                _ => {
                    if part == 0 && home.probe(b, x, z).inside {
                        result.obscured += 1;
                    }
                    continue;
                }
            };
            if face.far < 3. {
                continue;
            }
            // Under a crown that also leaves out its upper walls, which stand over the foot of each step.
            let top = roof.ceiling(owner, face).min(roof.lower_roof.saturating_add(1)).min(wall_survey::crown_shell(owner, roof));
            let wall = |y| {
                owner
                    .tower()
                    .is_some_and(|shape| shape.surface(owner, roof.stack, x, y, z, 1, roof.roof).is_some())
            };
            if part == 0 && top >= result.roof + plan::CLEAR && !wall(result.roof) && !wall(result.roof + plan::CLEAR - 1) {
                *above = true;
            }
            for (&y, mask) in floors.iter().zip(&mut clear) {
                if y + 19 >= top || wall(y) || wall(y + 19) || !plan.deck(x, y, z, face.far) {
                    continue;
                }
                mask[n] = read(&c, x, y, z) != 0 && (1..=19).all(|dy| read(&c, x, y + dy, z) == 0);
            }
        }
        for open in clear {
            result.floors.push(connected(b.low, w, &open, Some(route), true));
        }
    }
    if over.iter().any(|&v| v) {
        result.above = largest_floor(b.low, w, &over);
    }
    Ok(result)
}
