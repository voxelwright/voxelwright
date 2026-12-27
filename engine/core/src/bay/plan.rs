//! On-demand interiors of ordinary survey buildings. Fit once to one complete
//! footprint. The query still owns column membership, local roofs and facades.

use super::{Building, CONCRETE, Kind, PLASTER, Probe, grey, kind, upper_storey_band};

const DECK: Kind = kind(CONCRETE, grey(5));
const WALL: Kind = kind(PLASTER, grey(2));
pub(super) const CLEAR: i32 = 24;
const LANDING: f64 = 14.0;
const ROOM: f64 = 32.0;
/// A stored centre nearer than this to a street wall marks a door in it. No
/// stair can stand there, so the two readings never meet.
const MARK: f64 = 18.0;
/// The nearest a door's middle comes to either end of its wall.
const JAMB: f64 = 11.0;

type Point = [f64; 2];

/// Local u follows the selected street edge and d points into the building.
/// The origin is the front of the two flights, midway between their lanes.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Frame {
    origin: Point,
    along: Point,
    inward: Point,
}

impl Frame {
    fn local(&self, [x, z]: Point) -> Point {
        let (x, z) = (x - self.origin[0], z - self.origin[1]);
        [
            x * self.along[0] + z * self.along[1],
            x * self.inward[0] + z * self.inward[1],
        ]
    }

    fn world(&self, u: f64, d: f64) -> Point {
        std::array::from_fn(|i| self.origin[i] + u * self.along[i] + d * self.inward[i])
    }

    fn column(&self, u: f64, d: f64) -> [i32; 2] {
        self.world(u, d).map(|v| v.floor() as i32)
    }
}

fn edges(verts: &[[i32; 3]]) -> impl Iterator<Item = (usize, Point, Point)> {
    let mut start = 0;
    verts.iter().enumerate().map(move |(i, a)| {
        let end = a[2] & 4 != 0 || i + 1 == verts.len();
        let b = verts[if end { start } else { i + 1 }];
        if end {
            start = i + 1;
        }
        (i, [a[0] as f64, a[1] as f64], [b[0] as f64, b[1] as f64])
    })
}

/// Reject any boundary entering the rectangle, including a hole entirely
/// enclosed by it. All accepted boxes overlap the checked interior landing.
fn clear(edges: &[(Point, Point)], u: [f64; 2], d: [f64; 2], skip: Option<usize>) -> bool {
    edges.iter().enumerate().all(|(i, &([x, z], [a, b]))| {
        if Some(i) == skip
            || x.max(a) < u[0]
            || x.min(a) > u[1]
            || z.max(b) < d[0]
            || z.min(b) > d[1]
        {
            return true;
        }
        // Last separating axis is perpendicular to this edge.
        let side = |p: f64, q: f64| (p - x) * (b - z) - (q - z) * (a - x);
        let corners = [
            side(u[0], d[0]),
            side(u[1], d[0]),
            side(u[0], d[1]),
            side(u[1], d[1]),
        ];
        corners.iter().all(|&v| v > 0.) || corners.iter().all(|&v| v < 0.)
    })
}

#[derive(Debug, PartialEq)]
pub(super) struct Plan {
    frame: Frame,
    side: usize,
    door: Point,
    ground: i32,
    first: i32,
    pitch: i32,
    top: i32,
    roof: i32,
    run: i32,
    // Room counts to the left and right of the approach and the stair.
    front: [i32; 2],
    rear: [i32; 2],
}

/// Ground is the last solid landing cell. Count only complete, occupiable
/// window bands. A raised entrance may consume the lowest upper band.
fn levels(b: &Building, front: &Probe, ground: i32, roof: i32) -> Option<(i32, i32, i32)> {
    if !b.stands() || b.special != 0 || roof - ground < CLEAR || b.storey < 1 {
        return None;
    }
    let (mut first, pitch, count) = if b.traits.floors > 0 {
        if b.traits.floors == 1 {
            return Some((roof, CLEAR, 0));
        }
        let band = upper_storey_band(b, front, roof - b.base)?;
        (b.base + band.y0, band.storey, band.count)
    } else {
        (b.base + b.storey, b.storey, (roof - b.base) / b.storey)
    };
    let skip = ((ground + CLEAR - first).max(0) + pitch - 1) / pitch;
    first += skip * pitch;
    let top = (count - skip)
        .min((roof - CLEAR - first).div_euclid(pitch) + 1)
        .max(0);
    if top > 0 && (pitch < CLEAR || first - ground > 64 || pitch > 60) {
        return None;
    }
    Some((first, pitch, top))
}

/// Optional offline search. A driveway, an old bay, or a second row of
/// buildings can block a central door. Move the whole stair parallel to
/// the street rather than cutting a second opening through the room banks.
/// Return integer centres, since that is all a tile gets at load time.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn alternative_cores(b: &Building, verts: &[[i32; 3]], roof: i32) -> Vec<[i32; 2]> {
    let mut cores = Vec::new();
    let Some(outer) = verts.split_inclusive(|v| v[2] & 4 != 0).next() else { return cores };
    let area: f64 = edges(outer).map(|(_, [x, z], [a, b])| x * b - z * a).sum();
    let middle = std::array::from_fn(|i| (b.low[i] as f64 + b.high[i] as f64) * 0.5);
    for (side, a, c) in edges(outer) {
        let looks = outer[side][2];
        let (dx, dz) = (c[0] - a[0], c[1] - a[1]);
        let len = dx.hypot(dz);
        if looks & 2 == 0 || len < 22. {
            continue;
        }
        let along = [dx / len, dz / len];
        let edge = Frame { origin: a, along, inward: [-along[1] * area.signum(), along[0] * area.signum()] };
        let p = Probe { looks, side: (b.first + side) as u32, long: len as f32, ..Default::default() };
        let Some((first, pitch, top)) = levels(b, &p, b.base, roof) else { continue };
        let depth = 21. + 0.5 * f64::from(flight_run(b.base, first, pitch, top));
        let mid = edge.local(middle)[1];
        let portal = super::stoop_spec(b, &p, roof - b.base)
            .map_or_else(|| super::frontage::paired_entry(len as f32), |v| v.center);
        let quarter = (len * 0.25).max(20.).min(len / 2.);
        for d in [depth, mid.max(depth + 10.)] {
            for u in [f64::from(portal), quarter, len - quarter, len * 0.5, 21., len - 21.] {
                let at = edge.column(u, d);
                if !cores.contains(&at) {
                    cores.push(at);
                    if cores.len() == 36 {
                        return cores;
                    }
                }
            }
        }
    }
    cores
}

/// Doors for the offline search to try where the stair cannot stand behind a
/// clear stretch of wall. Walls with a recorded entry come first, then the
/// longest, and on each the places nearest its painted door. A row holds the
/// marks for one door: each decimetre of depth is another way to place the
/// stair (`shaft`), so the rules still carry one point.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn door_marks(b: &Building, verts: &[[i32; 3]], roof: i32) -> Vec<[[i32; 2]; MARK as usize]> {
    let Some(outer) = verts.split_inclusive(|v| v[2] & 4 != 0).next() else { return Vec::new() };
    let mut walls = fronts(outer);
    walls.sort_by_key(|f| outer[f.side][2] >> 24 & 8 == 0);
    let mut doors = Vec::new();
    for Front { side, edge, len } in walls {
        let p = Probe { looks: outer[side][2], side: (b.first + side) as u32, long: len as f32, ..Default::default() };
        let portal = super::stoop_spec(b, &p, roof - b.base)
            .map_or_else(|| super::frontage::paired_entry(len as f32), |v| v.center);
        let n = ((len - 2. * JAMB) / 3.).ceil().clamp(1., 48.);
        let mut along: Vec<f64> = (0..=n as i32).map(|i| JAMB + (len - 2. * JAMB) * f64::from(i) / n).collect();
        along.sort_by(|a, c| (a - f64::from(portal)).abs().total_cmp(&(c - f64::from(portal)).abs()));
        // On a skew wall the column under a point can lie in the next row.
        let mark = |u: f64, way: usize| {
            let [x, z] = edge.column(u, way as f64 + 0.5);
            let off = |at: &[i32; 2]| {
                let [v, d] = edge.local(at.map(|i| f64::from(i) + 0.5));
                (d.floor() != way as f64, (v - u).abs())
            };
            (0..9)
                .map(|i| [x + i % 3 - 1, z + i / 3 - 1])
                .min_by(|a, c| off(a).partial_cmp(&off(c)).unwrap())
                .unwrap()
        };
        doors.extend(along.into_iter().map(|u| std::array::from_fn(|way| mark(u, way))));
    }
    doors
}

/// The floors over the entrance if the roof held its height everywhere.
#[cfg(not(target_arch = "wasm32"))]
pub(super) fn storeys(b: &Building, verts: &[[i32; 3]], floor: i32, roof: i32) -> usize {
    let Some(outer) = verts.split_inclusive(|v| v[2] & 4 != 0).next() else { return 0 };
    let over = |f: Front| levels(b, &Probe { looks: outer[f.side][2], ..Default::default() }, floor, roof);
    fronts(outer).into_iter().filter_map(over).map(|(_, _, top)| top as usize).max().unwrap_or(0)
}

fn flight_run(floor_y: i32, first: i32, pitch: i32, top: i32) -> i32 {
    // Equal tread boundaries on every tier keep the vertical gap at least
    // the smaller floor pitch even when the entrance storey is taller.
    if top > 0 { 4 * (((first - floor_y).max(pitch) + 3) / 4) } else { 0 }
}

/// One street wall of the outer ring, measured from its first corner.
struct Front {
    side: usize,
    edge: Frame,
    len: f64,
}

/// Every street wall a door fits in, the longest first.
fn fronts(outer: &[[i32; 3]]) -> Vec<Front> {
    let area: f64 = edges(outer).map(|(_, [x, z], [a, b])| x * b - z * a).sum();
    let mut fronts: Vec<_> = edges(outer)
        .filter(|(i, _, _)| area != 0. && outer[*i][2] & 2 != 0)
        .map(|(side, a, c)| {
            let (dx, dz) = (c[0] - a[0], c[1] - a[1]);
            let len = (dx * dx + dz * dz).sqrt();
            let along = [dx / len, dz / len];
            let inward = [-along[1] * area.signum(), along[0] * area.signum()];
            Front { side, edge: Frame { origin: a, along, inward }, len }
        })
        .filter(|f| f.len >= 22.)
        .collect();
    fronts.sort_by(|a, b| b.len.total_cmp(&a.len));
    fronts
}

/// Where the flights start for a door at `door` along its wall. `way` orders
/// the search: from the street, the rear or the middle, and in each row from
/// the door or from either end. From 9 up it may take a place that leaves no
/// aisle round the stair. Then the caller has to prove that the rooms
/// connect (`Plan::reach`). All lengths are in the wall's own frame.
fn shaft(lot: &[(Point, Point)], side: usize, door: f64, run: i32, way: usize) -> Option<Point> {
    let reach = |axis: usize| {
        lot.iter().fold([f64::INFINITY, f64::NEG_INFINITY], |[lo, hi], (p, _)| [lo.min(p[axis]), hi.max(p[axis])])
    };
    let ([low, high], [_, back]) = (reach(0), reach(1));
    let steps = |from: f64, to: f64| (0..).map(move |i| from + 4. * f64::from(i)).take_while(move |&v| v <= to);
    let mut deep: Vec<f64> = steps(19., back - 19. - f64::from(run)).collect();
    match way / 3 % 3 {
        0 => (),
        1 => deep.reverse(),
        _ => {
            let mid = (back - f64::from(run)) * 0.5;
            deep.sort_by(|a, b| (a - mid).abs().total_cmp(&(b - mid).abs()));
        }
    }
    // Rows start from the door so that its own hall is always one of them.
    let first = door - 4. * ((door - low - 19.) / 4.).floor();
    let mut across: Vec<f64> = steps(first, high - 19.).collect();
    match way % 3 {
        0 => across.sort_by(|a, b| (a - door).abs().total_cmp(&(b - door).abs())),
        1 => (),
        _ => across.reverse(),
    }
    let mut local = Vec::with_capacity(lot.len());
    for &z in &deep {
        for &x in &across {
            local.clear();
            local.extend(lot.iter().map(|(a, b)| ([a[0] - x, a[1] - z], [b[0] - x, b[1] - z])));
            let at = [door - x, -z];
            if stands(&local, side, at, run) && (way >= 9 || passes(&local, run)) {
                return Some([x, z]);
            }
        }
    }
    None
}

/// Use only this building's vertex slice, starting at local side zero.
/// A supplied stair centre is binding, and so is a door marked in a wall.
/// The caller checks local roof heights.
pub(super) fn fit(
    b: &Building,
    verts: &[[i32; 3]],
    floor_y: i32,
    roof_y: i32,
    core: Option<[i32; 2]>,
) -> Option<Plan> {
    if verts.len() != b.count || verts.len() < 3 {
        return None;
    }
    let outer = verts.split_inclusive(|v| v[2] & 4 != 0).next()?;
    let mut fronts = fronts(outer);
    let centre = core.map_or_else(
        || std::array::from_fn(|i| (b.low[i] as f64 + b.high[i] as f64) * 0.5),
        |v| v.map(|x| x as f64 + 0.5),
    );
    let mut mark = None;
    if core.is_some() {
        for (i, f) in fronts.iter().enumerate() {
            let [u, d] = f.edge.local(centre);
            if (0.0..=f.len).contains(&u) && (0.0..mark.map_or(MARK, |(_, _, old)| old)).contains(&d) {
                mark = Some((i, u, d));
            }
        }
    }
    if let Some((i, _, _)) = mark {
        fronts = vec![fronts.swap_remove(i)];
    }
    for Front { side, edge, len } in fronts {
        let front = Probe {
            looks: outer[side][2],
            ..Default::default()
        };
        let Some((first, pitch, top)) = levels(b, &front, floor_y, roof_y) else {
            continue;
        };
        let run = flight_run(floor_y, first, pitch, top);
        let done = |frame, door, (front, rear)| Plan {
            frame,
            side,
            door,
            ground: floor_y,
            first,
            pitch,
            top,
            roof: roof_y,
            run,
            front,
            rear,
        };
        if let Some((_, u, d)) = mark {
            let lot: Vec<_> = edges(verts).map(|(_, a, b)| (edge.local(a), edge.local(b))).collect();
            let u = u.clamp(JAMB, len - JAMB);
            let [x, z] = shaft(&lot, side, u, run, d as usize)?;
            let frame = Frame { origin: edge.world(x, z), ..edge };
            let door = [u - x, -z];
            let local: Vec<_> = edges(verts).map(|(_, a, b)| (frame.local(a), frame.local(b))).collect();
            return Some(done(frame, door, banks(&local, door[0])));
        }
        let [u, d] = edge.local(centre);
        let half = run as f64 * 0.5;
        let near = half + 19.;
        let candidates = [
            [u, d],
            [len * 0.5, d.max(near)],
            [len * 0.5, near],
            [len * 0.25, near],
            [len * 0.75, near],
        ];
        for &[x, z] in &candidates[..if core.is_some() { 1 } else { candidates.len() }] {
            if z < near {
                continue;
            }
            let frame = Frame {
                origin: edge.world(x, z - half),
                ..edge
            };
            let door = [x.clamp(JAMB, len - JAMB) - x, half - z];
            let local: Vec<_> = edges(verts)
                .map(|(_, a, b)| (frame.local(a), frame.local(b)))
                .collect();
            let Some((front, rear)) = layout(&local, side, door, run) else {
                continue;
            };
            return Some(done(frame, door, (front, rear)));
        }
    }
    None
}

fn layout(edges: &[(Point, Point)], side: usize, door: Point, run: i32) -> Option<([i32; 2], [i32; 2])> {
    (stands(edges, side, door, run) && passes(edges, run)).then(|| banks(edges, door[0]))
}

/// Prove inside by even-odd crossing at (0,0), then check the entire stair,
/// the lateral landing and the straight approach to one edge.
fn stands(edges: &[(Point, Point)], side: usize, [u, d]: Point, run: i32) -> bool {
    let inside = edges
        .iter()
        .filter(|&&([x, z], [a, b])| (z > 0.) != (b > 0.) && x - z * (a - x) / (b - z) > 0.)
        .count()
        % 2
        == 1;
    inside
        && clear(edges, [-19., 19.], [-18., run as f64 + 19.], None)
        && clear(
            edges,
            [(u - 10.).min(-19.), (u + 10.).max(19.)],
            [-18., 4.],
            None,
        )
        && clear(edges, [u - 10., u + 10.], [d - 0.1, -4.], Some(side))
}

/// A well can fit while sealing off the back of a narrow lot. Require
/// a 12 dm aisle outside one shaft wall and around the rear, with shell
/// clearance. The room banks start outside this aisle at |u| = 27.
fn passes(edges: &[(Point, Point)], run: i32) -> bool {
    run == 0
        || [[-31., 19.], [-19., 31.]]
            .into_iter()
            .any(|span| clear(edges, span, [-18., run as f64 + 32.], None))
}

/// Rooms beside the approach at `u` and beside the stair.
fn banks(edges: &[(Point, Point)], u: f64) -> ([i32; 2], [i32; 2]) {
    // Grow whole rooms only. Each opens onto the approach or onto a side
    // aisle that meets the landing. Leave irregular remnants open.
    let bank = |origin: f64, sign: f64, start: f64, dir: f64, width: f64| {
        let end = origin + sign * width;
        let span = [origin.min(end) - 4., origin.max(end) + 4.];
        let mut n = 0;
        loop {
            let next = start + dir * ROOM * (n + 1) as f64;
            if !clear(edges, span, [next.min(-7.) - 4., next.max(-7.) + 4.], None) {
                break;
            }
            n += 1;
        }
        n
    };
    let sides = [-1., 1.];
    (
        sides.map(|sign| bank(u, sign, -LANDING, -1., 38.)),
        sides.map(|sign| bank(0., sign, 0., 1., 57.)),
    )
}

impl Plan {
    /// Number of partitioned rooms on a complete floor.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn room_count(&self) -> usize {
        self.front.into_iter().chain(self.rear).sum::<i32>() as usize
    }

    /// The vertex flags include the edge eave but not the resolved shop
    /// belt or house lintel. Check a decorated probe before accepting it.
    pub(super) fn matches_front(&self, b: &Building, front: &Probe) -> bool {
        levels(b, front, self.ground, self.roof) == Some((self.first, self.pitch, self.top))
    }

    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(super) fn top_floor(&self) -> i32 {
        self.top
    }

    /// The street and the rear of a wing can have different ground and
    /// ceiling heights. Only the occupied rows can have clear sash glass.
    pub(super) fn occupied_at(&self, y: i32) -> bool {
        self.ground < y && y < self.roof
    }

    pub(super) fn floor_y(&self, floor: i32) -> Option<i32> {
        match floor {
            0 => Some(self.ground),
            n if n > 0 && n <= self.top => Some(self.first + (n - 1) * self.pitch),
            _ => None,
        }
    }

    /// Local edge index and first column just inside that edge.
    pub(super) fn entrance(&self) -> (usize, [i32; 2]) {
        (
            self.side,
            self.frame.column(self.door[0], self.door[1] + 0.8),
        )
    }

    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(super) fn stair_centre(&self) -> [i32; 2] {
        self.frame.column(0., self.run as f64 * 0.5)
    }

    /// Of the places on a floor with 70 cm of clear width, the share a player
    /// can walk to from the stair without squeezing through less. `far` is a
    /// column's distance from the walls, or None outside this building.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn reach(&self, floor: i32, low: [i32; 2], high: [i32; 2], far: impl Fn(i32, i32) -> Option<f32>) -> f64 {
        let Some(y) = self.floor_y(floor) else { return 0. };
        let [w, h] = [0, 1].map(|i| (high[i] - low[i] + 1).max(1) as usize);
        let at = |x: i32, z: i32| {
            let [i, j] = [x - low[0], z - low[1]];
            ((0..w as i32).contains(&i) && (0..h as i32).contains(&j)).then(|| j as usize * w + i as usize)
        };
        let columns = || (low[1]..=high[1]).flat_map(|z| (low[0]..=high[0]).map(move |x| (x, z)));
        let open: Vec<bool> = columns()
            .map(|(x, z)| {
                far(x, z).is_some_and(|far| {
                    far >= 3. && self.cell(x, y, z, 1, far) == Some(DECK) && self.cell(x, y + 9, z, 1, far) == Some(0)
                })
            })
            .collect();
        let mut free: Vec<bool> = columns()
            .map(|(x, z)| (z - 3..=z + 3).all(|k| (x - 3..=x + 3).all(|i| at(i, k).is_some_and(|n| open[n]))))
            .collect();
        let all = free.iter().filter(|&&v| v).count();
        let [x, z] = self.route()[2];
        let mut next = vec![(x, z)];
        let mut found = 0;
        while let Some((x, z)) = next.pop() {
            if at(x, z).is_some_and(|n| std::mem::take(&mut free[n])) {
                found += 1;
                next.extend([(x - 1, z), (x + 1, z), (x, z - 1), (x, z + 1)]);
            }
        }
        found as f64 / all.max(1) as f64
    }

    /// The two legs from the inside edge of the sill to the landing.
    /// Keep a metre of clear width, including the turn in a skew lot.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn hall_bounds(&self) -> [[Point; 4]; 2] {
        let [u, d] = self.door;
        let rect = |left, right, front, back| [
            self.frame.world(left, front),
            self.frame.world(right, front),
            self.frame.world(right, back),
            self.frame.world(left, back),
        ];
        [
            rect(u - 5., u + 5., d + 3., -2.),
            rect(u.min(0.) - 5., u.max(0.) + 5., -12., -2.),
        ]
    }

    /// Padded rectangle around both landings and the flights in world dm.
    /// The caller checks the entire enclosed area against local setbacks.
    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(super) fn stair_bounds(&self) -> [[f64; 2]; 4] {
        let back = self.run as f64 + 19.;
        [
            self.frame.world(-19., -18.),
            self.frame.world(19., -18.),
            self.frame.world(19., back),
            self.frame.world(-19., back),
        ]
    }

    /// Follow on foot from the door through the ground hall. Repeat points
    /// 2..=6 for each ascent. Each lane reaches the same half-landing.
    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(super) fn route(&self) -> [[i32; 2]; 7] {
        let turn = self.run as f64 + 7.;
        let at = |u, d| self.frame.column(u, d);
        [
            self.entrance().1,
            at(self.door[0], -7.),
            at(0., -7.),
            at(-7., -7.),
            at(-7., turn),
            at(7., turn),
            at(7., -7.),
        ]
    }

    /// Top of a tread in the open shaft. Two 1.2 m lanes, each with a
    /// 40 cm going and at most 20 cm rise. The rear platform spans both.
    fn tread(&self, floor: i32, u: f64, d: f64) -> i32 {
        let low = self.floor_y(floor).unwrap();
        let high = self.floor_y(floor + 1).unwrap();
        let n = self.run / 4;
        let i = if d >= self.run as f64 {
            n
        } else {
            let t = (d as i32) / 4 + 1;
            if u < 0. { t } else { 2 * n - t }
        };
        low + (high - low) * i / (2 * n)
    }

    /// Caller samples only owned columns below the local roof. None keeps
    /// the shell, including at coarse scales. Some(0) is traversable air.
    pub(super) fn cell(&self, x: i32, y: i32, z: i32, size: i32, far: f32) -> Option<Kind> {
        if size != 1 || y < self.ground || y >= self.roof {
            return None;
        }
        let [u, d] = self.frame.local([x as f64 + 0.5, z as f64 + 0.5]);
        let h = y - self.ground;
        if far < 3. {
            if (u - self.door[0]).abs() >= 6. || (d - self.door[1]).abs() > 3.5 || h > 21 {
                return None;
            }
            return Some(if h == 0 { DECK } else { 0 });
        }
        if h == 0 {
            return Some(DECK);
        }
        let level = if y < self.first {
            0
        } else {
            ((y - self.first) / self.pitch + 1).min(self.top)
        };
        let run = self.run as f64;
        if self.top > 0 && u.abs() < 15. && d >= 0. && d < run + 16. {
            if u.abs() >= 13. || d >= run + 14. || (d < run && u.abs() < 1.) {
                return Some(DECK);
            }
            // Close the unused up lane at the highest landing. Below the
            // first flight the foundation carries all treads to ground.
            if level == self.top && u < 0. && d < 2. {
                return Some(DECK);
            }
            let floor = level.min(self.top - 1);
            let tread = self.tread(floor, u, d);
            let solid = y <= tread && (floor == 0 || tread - y <= 2);
            return Some(if solid { DECK } else { 0 });
        }
        if level < self.top && self.floor_y(level + 1)? - y <= 1 || self.floor_y(level)? == y {
            return Some(DECK);
        }
        let height = y - self.floor_y(level)?;
        let partition = |across: f64, depth: f64, inner: f64, counts: [i32; 2]| {
            let width = across.abs() - inner;
            let length = ROOM * counts[usize::from(across >= 0.)] as f64;
            if !(0.0..30.).contains(&width) || !(0.0..length).contains(&depth) {
                return false;
            }
            let pos = depth % ROOM;
            width >= 28.
                || pos < 2.
                || depth >= length - 2.
                || (width < 2. && (height > 21 || !(10.0..22.).contains(&pos)))
        };
        Some(
            if partition(u - self.door[0], -d - LANDING, 8., self.front)
                || partition(u, d, 27., self.rear)
            {
                WALL
            } else {
                0
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn building() -> Building {
        Building {
            first: 71,
            form: None,
            count: 4,
            wall: kind(PLASTER, grey(4)),
            trim: kind(CONCRETE, grey(3)),
            glass: None,
            storey: 32,
            module: 24,
            home: true,
            special: 0,
            ground_floor: 0,
            seed: 4,
            base: -10,
            has_surveyed_bays: false,
            guessed_wall: false,
            eave_med: 86,
            low: [-80, -96],
            high: [80, 96],
            traits: Default::default(),
        }
    }

    const BLOCK: [[i32; 3]; 4] = [[-80, -96, 3], [80, -96, 0], [80, 96, 0], [-80, 96, 4]];

    // Sample the walker's path one column at a time without using tread()
    // to find the floor. At each step require support within a 20 cm rise
    // and headroom across a 50 cm envelope, including the turn and return.
    fn walk(plan: &Plan, probe: impl Fn(i32, i32) -> Option<f32>) {
        let route = plan.route();
        let mut points = route[..3].to_vec();
        for _ in 0..plan.top_floor() {
            points.extend_from_slice(&route[3..]);
            points.push(route[2]);
        }
        let mut foot = plan.floor_y(0).unwrap();
        for reverse in [false, true] {
            for pair in points.windows(2) {
                let [x, z] = pair[0];
                let dx = pair[1][0] - x;
                let dz = pair[1][1] - z;
                let n = dx.abs().max(dz.abs()).max(1);
                for j in 0..=n {
                    let x = x + (dx as f64 * j as f64 / n as f64).round() as i32;
                    let z = z + (dz as f64 * j as f64 / n as f64).round() as i32;
                    let far = probe(x, z).expect("centre must stay on this lot");
                    foot = (foot - 2..=foot + 2)
                        .rev()
                        .find(|&y| plan.cell(x, y, z, 1, far) == Some(DECK))
                        .unwrap_or_else(|| panic!("lost footing at {x} {foot} {z}"));
                    for i in x - 2..=x + 2 {
                        for k in z - 2..=z + 2 {
                            let Some(far) = probe(i, k) else {
                                assert!(
                                    (x - route[0][0]).abs() <= 4 && (z - route[0][1]).abs() <= 4
                                );
                                continue;
                            };
                            for y in foot + 3..=foot + 19 {
                                assert_eq!(
                                    plan.cell(i, y, k, 1, far),
                                    Some(0),
                                    "blocked at {i} {y} {k} near {x} {foot} {z}"
                                );
                            }
                        }
                    }
                }
            }
            assert_eq!(
                Some(foot),
                plan.floor_y(if reverse { 0 } else { plan.top_floor() })
            );
            points.reverse();
        }
    }

    fn rectangular(x: i32, z: i32) -> Option<f32> {
        let edge = (x + 80).min(79 - x).min(z + 96).min(95 - z);
        (edge >= 0).then_some(edge as f32 + 0.5)
    }

    #[test]
    fn ordinary_interior() {
        let p = fit(&building(), &BLOCK, -10, 86, None).unwrap();
        assert_eq!(p.top_floor(), 2);
        assert_eq!(p.entrance(), (0, [0, -96]));
        assert_eq!(p.stair_centre(), [0, 0]);
        assert_eq!(
            p.stair_bounds(),
            [[-19., -34.], [19., -34.], [19., 35.], [-19., 35.]]
        );
        assert_eq!(p.floor_y(1), Some(22));
        assert_eq!(p.floor_y(3), None);
        walk(&p, rectangular);
        for x in -80..80 {
            for y in -10..86 {
                let expected = match (x, y) {
                    (-6..=5, -10) => Some(DECK),
                    (-6..=5, -9..=11) => Some(0),
                    _ => None,
                };
                assert_eq!(p.cell(x, y, -96, 1, 0.5), expected);
            }
        }
        for (y, want) in [
            (-11, None),
            (20, Some(0)),
            (21, Some(DECK)),
            (22, Some(DECK)),
            (23, Some(0)),
            (86, None),
        ] {
            assert_eq!(p.cell(0, y, -40, 1, 40.), want);
            assert_eq!(p.cell(0, y, -40, 2, 40.), None);
        }
        // Fully open 1.2 m passage through both cells of a room wall.
        for floor in 0..=2 {
            let y = p.floor_y(floor).unwrap();
            for x in 8..10 {
                for dz in 0..32 {
                    assert_eq!(
                        p.cell(x, y + 18, -31 - dz, 1, 30.),
                        Some(if (10..22).contains(&dz) { 0 } else { WALL })
                    );
                    assert_eq!(p.cell(x, y + 22, -31 - dz, 1, 30.), Some(WALL));
                }
            }
        }
    }

    #[test]
    fn measured_core_never_moves_or_crosses_a_yard() {
        let mut b = building();
        let mut verts = BLOCK.to_vec();
        verts.extend([[6, -62, 0], [7, -62, 0], [7, -61, 0], [6, -61, 4]]);
        b.count = verts.len();
        assert!(fit(&b, &verts, -10, 86, Some([0, 0])).is_none());
        assert!(fit(&b, &verts, -10, 86, Some([-74, 0])).is_none());
        let p = fit(&b, &verts, -10, 86, Some([32, 0])).unwrap();
        assert_eq!(p.stair_centre(), [32, 0]);
        walk(&p, rectangular);
        verts[4..].copy_from_slice(&[[9, 1, 0], [10, 1, 0], [10, 2, 0], [9, 2, 4]]);
        assert!(fit(&b, &verts, -10, 86, Some([0, 0])).is_none());
        assert!(fit(&b, &BLOCK, -10, 86, None).is_none());
    }

    #[test]
    fn raised_arc_entrance_and_minimum_pitch() {
        let mut b = building();
        b.traits.floors = 5;
        b.traits.upper_base = 45;
        b.storey = 24;
        b.eave_med = b.base + 45 + 4 * 24;
        let p = fit(&b, &BLOCK, -7, b.eave_med, None).unwrap();
        let band = upper_storey_band(&b, &Probe::default(), b.eave_med - b.base).unwrap();
        for floor in 1..=4 {
            assert_eq!(
                band.resolve(p.floor_y(floor).unwrap() - b.base),
                Some((floor, 0, 45 + (floor - 1) * 24))
            );
        }
        walk(&p, rectangular);
        let raised = fit(&b, &BLOCK, 20, b.eave_med, None).unwrap();
        assert_eq!(raised.floor_y(1), Some(59));
        walk(&raised, rectangular);
    }

    #[test]
    fn rotated_reverse_ring_with_an_offset_approach() {
        let mut b = building();
        let verts = [
            [-126, 18, 0],
            [18, 126, 0],
            [126, -18, 0],
            [-18, -126, 0],
            [-54, -78, 7],
        ];
        b.count = verts.len();
        let p = fit(&b, &verts, -10, 86, Some([20, -20])).unwrap();
        assert_eq!(p.entrance().0, 4);
        let pack = crate::bay::Pack {
            verts: verts.to_vec(),
            edge_len: crate::bay::wall_lengths(&verts).collect(),
            ..Default::default()
        };
        b.first = 0;
        walk(&p, |x, z| {
            let q = pack.probe(&b, x, z);
            q.inside.then_some(q.far)
        });
    }

    #[test]
    fn one_level_or_no_safe_fit() {
        let mut b = building();
        b.traits.floors = 1;
        let p = fit(&b, &BLOCK, -10, 22, None).unwrap();
        assert_eq!(p.top_floor(), 0);
        assert_eq!(p.cell(0, 0, 0, 1, 70.), Some(0));
        assert!(fit(&b, &BLOCK, 0, 23, None).is_none());
        let mut blind = BLOCK;
        blind[0][2] = 1;
        assert!(fit(&b, &blind, -10, 22, None).is_none());
    }

    #[test]
    fn damaged_landing_holds_except_for_the_cut_out_piece() {
        use crate::support::{Region, loose};
        let p = fit(&building(), &BLOCK, -10, 86, None).unwrap();
        let mut region = Region::new([-20, -10, -35], [40, 70, 70]);
        for y in 0..70 {
            for z in 0..70 {
                for x in 0..40 {
                    let i = region.at(x, y, z);
                    region.cells[i] = p
                        .cell(x as i32 - 20, y as i32 - 10, z as i32 - 35, 1, 48.)
                        .unwrap();
                }
            }
        }
        assert!(!loose(&region).into_iter().any(|v| v));
        // Cut through the two-cell slab around a 3 x 3 patch in front
        // of the stair. The adjacent landing and the stair still stand.
        for y in 31..=32 {
            for z in 8..13 {
                for x in 18..23 {
                    if x == 18 || x == 22 || z == 8 || z == 12 {
                        let i = region.at(x, y, z);
                        assert_eq!(region.cells[i], DECK);
                        region.cells[i] = 0;
                    }
                }
            }
        }
        let detached = loose(&region);
        assert!(detached[region.at(20, 32, 10)]);
        assert_eq!(detached.into_iter().filter(|&v| v).count(), 18);
    }

    #[test]
    fn tall_legacy_windows_and_last_landing() {
        let mut b = building();
        b.storey = 35;
        b.eave_med = b.base + 55 * b.storey;
        let p = fit(&b, &BLOCK, b.base, b.eave_med, Some([0, 0])).unwrap();
        assert_eq!(p.top_floor(), 54);
        for n in 1..=p.top_floor() {
            let y = p.floor_y(n).unwrap();
            assert_eq!(y, b.base + n * b.storey);
            // A full landing at the front, open well behind it. Only
            // the last storey closes off the absent upward flight.
            assert_eq!(p.cell(-7, y, -24, 1, 60.), Some(DECK));
            assert_eq!(
                p.cell(-7, y + 8, -18, 1, 60.),
                Some(if n == 54 { DECK } else { 0 })
            );
            assert_eq!(p.cell(7, y + 8, -18, 1, 60.), Some(0));
        }
    }

    #[test]
    fn slabs_match_the_selected_edges_surveyed_eave() {
        let mut b = building();
        b.traits.floors = 3;
        b.traits.upper_base = 32;
        let mut verts = BLOCK;
        verts[0][2] |= 128 | ((b.base + 111) << 8);
        let p = fit(&b, &verts, b.base, b.base + 111, None).unwrap();
        let probe = Probe {
            looks: verts[p.entrance().0][2],
            ..Default::default()
        };
        let band = upper_storey_band(&b, &probe, 111).unwrap();
        assert_eq!(band.storey, 39);
        assert!(p.matches_front(&b, &probe));
        let mut uphill = probe;
        uphill.house.lintel = Some(47);
        assert!(!p.matches_front(&b, &uphill));
        assert_eq!(band.y0, 33); // The spare cell sits below the two equal bands.
        assert_eq!(p.floor_y(2), Some(b.base + band.y0 + band.storey));
        assert_eq!(p.cell(0, b.base + 64, -92, 1, 3.5), Some(0));
        walk(&p, rectangular);
    }

    #[test]
    fn stair_must_leave_a_way_to_the_back() {
        let mut b = building();
        let mut narrow = BLOCK;
        for v in &mut narrow {
            v[0] /= 4;
        }
        b.low[0] = -20;
        b.high[0] = 20;
        assert!(fit(&b, &narrow, b.base, b.eave_med, None).is_none());

        // A standing player must reach both banks of rooms and the rear
        // through the landing, with a five-cell-wide clear path.
        let p = fit(&building(), &BLOCK, -10, 86, None).unwrap();
        for floor in 0..=p.top_floor() {
            let y = p.floor_y(floor).unwrap();
            let mut seen = std::collections::HashSet::new();
            let mut open = vec![p.route()[2]];
            while let Some([x, z]) = open.pop() {
                if !seen.insert([x, z]) {
                    continue;
                }
                let clear = (x - 2..=x + 2).all(|i| {
                    (z - 2..=z + 2).all(|k| {
                        let Some(far) = rectangular(i, k) else {
                            return false;
                        };
                        p.cell(i, y, k, 1, far) == Some(DECK)
                            && p.cell(i, y + 9, k, 1, far) == Some(0)
                    })
                });
                if clear {
                    open.extend([[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]]);
                }
            }
            for [u, d] in [
                [0., 55.],
                [42., 16.],
                [-42., 16.],
                [22., -30.],
                [-22., -30.],
            ] {
                assert!(seen.contains(&p.frame.column(u, d)));
            }
        }
    }
    /// Columns are 10 cm from the wall outwards for a rectangle on the origin.
    fn within(half: [i32; 2], x: i32, z: i32) -> Option<f32> {
        let edge = (x + half[0]).min(half[0] - 1 - x).min(z + half[1]).min(half[1] - 1 - z);
        (edge >= 0).then_some(edge as f32 + 0.5)
    }

    #[test]
    fn a_door_marked_in_the_wall_stays_there_and_the_stair_moves() {
        let b = building();
        let mut stairs = std::collections::HashSet::new();
        for way in 0..MARK as i32 {
            // The wall runs along z = -96. The garage would take its middle.
            let p = fit(&b, &BLOCK, -10, 86, Some([-66, -96 + way])).expect("a deep block has room behind any door");
            assert_eq!(p.entrance(), (0, [-66, -96]), "way {way}");
            assert_eq!(p.top_floor(), 2);
            stairs.insert(p.stair_centre());
            walk(&p, rectangular);
            if way < 9 {
                for floor in 0..=p.top_floor() {
                    assert!(p.reach(floor, b.low, b.high, rectangular) > 0.95, "way {way} floor {floor}");
                }
            }
        }
        assert!(stairs.len() >= 8, "the depth of a mark chooses among real alternatives");
    }

    #[test]
    fn a_stair_across_a_narrow_lot_must_stand_at_the_back() {
        let mut b = building();
        let half = [22, 96];
        (b.low, b.high) = ([-22, -96], half);
        let lot = [[-22, -96, 3], [22, -96, 0], [22, 96, 0], [-22, 96, 4]];
        let open = |p: &Plan| {
            (0..=p.top_floor()).map(|n| p.reach(n, b.low, b.high, |x, z| within(half, x, z))).fold(1., f64::min)
        };
        // No aisle fits, so none of the first nine offers one.
        assert!((0..9).all(|way| fit(&b, &lot, -10, 86, Some([0, -96 + way])).is_none()));
        let front = fit(&b, &lot, -10, 86, Some([0, -96 + 9])).unwrap();
        assert!(open(&front) < 0.6, "it walls off the rooms behind it");
        let back = fit(&b, &lot, -10, 86, Some([0, -96 + 12])).unwrap();
        assert!(open(&back) > 0.95);
        assert_eq!(back.top_floor(), 2);
        walk(&back, |x, z| within(half, x, z));
    }

    #[test]
    fn a_mark_is_never_taken_for_a_stair_nor_a_stair_for_a_mark() {
        let b = building();
        for z in -96..96 {
            let Some(p) = fit(&b, &BLOCK, -10, 86, Some([10, z])) else { continue };
            assert_eq!(p.stair_centre() == [10, z], z >= -96 + MARK as i32, "at {z}");
        }
        for mark in door_marks(&b, &BLOCK, 86).into_iter().flatten().collect::<Vec<_>>() {
            let p = fit(&b, &BLOCK, -10, 86, Some(mark)).unwrap();
            assert!((p.entrance().1[0] - mark[0]).abs() <= 1);
        }
    }
}
