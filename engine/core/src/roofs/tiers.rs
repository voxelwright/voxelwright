//! Offline tower massing. All coordinates are absolute decimetres. Input is
//! one contiguous, world-aligned 5 dm top grid, stitched before masking.
type Point = [i32; 2];
type Ring = Vec<Point>;

#[derive(Clone, Copy, PartialEq)]
pub enum Method {
    Podium,
    Crown,
    CrownBand,
}

pub struct Survey {
    pub base: i32,
    pub rings: Vec<Ring>,
    pub origin: Point, // sample indices, not dm
    pub width: usize,
    pub heights: Vec<i16>,
}

#[derive(Debug, PartialEq)]
pub struct Tier {
    pub parent: Option<usize>,
    pub top: i32,
    pub ring: Ring, // empty only for the unmodified foundation, including holes
}

type Result<T> = std::result::Result<T, &'static str>;
const MIN_PATCH: usize = 36; // 9 square metres
const MAX_TIERS: usize = 8;

fn edges(r: &[Point]) -> impl Iterator<Item = (Point, Point)> + '_ {
    r.iter().copied().zip(r.iter().copied().cycle().skip(1))
}
fn cross([x, z]: Point, [u, v]: Point, [a, b]: Point) -> i64 {
    i64::from(u - x) * i64::from(b - z) - i64::from(v - z) * i64::from(a - x)
}
fn on(a: Point, b: Point, p: Point) -> bool {
    cross(a, b, p) == 0 && (0..2).all(|i| (a[i].min(b[i])..=a[i].max(b[i])).contains(&p[i]))
}
fn crosses(a: Point, b: Point, c: Point, d: Point) -> bool {
    cross(a, b, c).signum() * cross(a, b, d).signum() < 0 && cross(c, d, a).signum() * cross(c, d, b).signum() < 0
}

fn canonical(r: &mut Ring) -> Result<()> {
    r.dedup();
    if r.first() == r.last() {
        r.pop();
    }
    while r.len() >= 3 {
        let n = r.len();
        let Some(i) = (0..n).find(|&i| cross(r[(i + n - 1) % n], r[i], r[(i + 1) % n]) == 0) else {
            break;
        };
        if !on(r[(i + n - 1) % n], r[(i + 1) % n], r[i]) {
            return Err("folded boundary");
        }
        r.remove(i);
    }
    if r.len() < 3 {
        return Err("degenerate boundary");
    }
    if r.iter().collect::<std::collections::BTreeSet<_>>().len() != r.len() {
        return Err("repeated boundary vertex");
    }
    for (a, b) in edges(r) {
        for (c, d) in edges(r) {
            if (a, b) != (c, d) && b != c && d != a && (on(a, b, c) || on(a, b, d) || crosses(a, b, c, d)) {
                return Err("self intersection");
            }
        }
    }
    if edges(r).map(|(a, b)| cross(r[0], a, b)).sum::<i64>() < 0 {
        r.reverse()
    }
    Ok(())
}

// Query coordinates doubled so both sample centres and segment midpoints
// are exact. Half-open convention matches the source survey point test.
fn inside(r: &[Point], p: Point) -> bool {
    let mut hit = false;
    for ([x, z], [u, v]) in edges(r) {
        if (2 * z > p[1]) != (2 * v > p[1]) {
            let side = cross([2 * x, 2 * z], [2 * u, 2 * v], p);
            if (v > z && side > 0) || (v < z && side < 0) {
                hit = !hit
            }
        }
    }
    hit
}

fn disjoint(r: &[Point], s: &[Point]) -> bool {
    !inside(r, s[0].map(|v| 2 * v))
        && !inside(s, r[0].map(|v| 2 * v))
        && edges(r).all(|(a, b)| edges(s).all(|(c, d)| !crosses(a, b, c, d) && !on(a, b, c) && !on(c, d, a)))
}

// A chord between two legal corners can still bridge an exterior notch.
// Split at every contact and test each open interval, allowing shared walls.
fn contained(child: &[Point], parent: &[Point]) -> bool {
    edges(child).all(|(a, b)| {
        let mut contacts = vec![a, b];
        for (c, d) in edges(parent) {
            if crosses(a, b, c, d) {
                return false;
            }
            if on(a, b, c) {
                contacts.push(c)
            }
        }
        contacts.sort_unstable();
        contacts.dedup();
        contacts.windows(2).all(|p| {
            let mid = [p[0][0] + p[1][0], p[0][1] + p[1][1]];
            inside(parent, mid) || edges(parent).any(|(c, d)| on(c, d, p[0]) && on(c, d, p[1]))
        })
    })
}

impl Survey {
    pub fn centre(&self, i: usize) -> Point {
        [
            10 * (self.origin[0] + (i % self.width) as i32) + 5,
            10 * (self.origin[1] + (i / self.width) as i32) + 5,
        ]
    }

    // Exclude double claims before fitting. Keep the one-metre apron for
    // detecting high returns which continue onto an adjacent building.
    fn exclude(&mut self, neighbours: &[Vec<Ring>]) -> Result<()> {
        if neighbours
            .iter()
            .any(|n| n.is_empty() || n.iter().flatten().flatten().any(|v| v.unsigned_abs() > 10_000_000))
        {
            return Err("invalid neighbour");
        }
        if neighbours.is_empty() {
            return Ok(());
        }
        let mut owned = vec![false; self.heights.len()];
        for (i, flag) in owned.iter_mut().enumerate() {
            let p = self.centre(i);
            *flag = neighbours
                .iter()
                .any(|n| inside(&n[0], p) && !n[1..].iter().any(|r| inside(r, p)));
        }
        // A thin strip following a neighbouring deck can be survey bleed.
        // Require substantial contact relative to the elevated area. A
        // broad tower can share a wall without being part of its neighbour.
        let mut contacts = 0;
        let mut elevated = 0;
        let exclusive = |i: usize| {
            let p = self.centre(i);
            !owned[i]
                && inside(&self.rings[0], p)
                && !self.rings[1..].iter().any(|r| inside(r, p))
                && (16..=4000).contains(&(i32::from(self.heights[i]) - self.base))
        };
        let mut levels: Vec<_> = self
            .samples()
            .filter(|&i| exclusive(i))
            .map(|i| self.heights[i])
            .collect();
        if levels.is_empty() {
            return Err("no exclusive returns");
        }
        levels.sort_unstable();
        let low = i32::from(levels[levels.len() / 5]);
        for i in self.samples() {
            let y = i32::from(self.heights[i]);
            if !exclusive(i) || y <= low + 25 {
                continue;
            }
            elevated += 1;
            if self
                .near(i, 2)
                .any(|j| owned[j] && (i32::from(self.heights[j]) - y).abs() <= 6)
            {
                contacts += 1;
            }
        }
        if contacts >= 20 && contacts * 5 >= elevated {
            return Err("upper level continues across shared wall");
        }
        for (y, shared) in self.heights.iter_mut().zip(owned) {
            if shared {
                *y = i16::MIN
            }
        }
        Ok(())
    }

    pub fn validate(&mut self, neighbours: &[Vec<Ring>]) -> Result<()> {
        if !(1..=512).contains(&self.width)
            || !self.heights.len().is_multiple_of(self.width)
            || !(1..=512).contains(&(self.heights.len() / self.width))
            || self.origin.iter().any(|v| v.unsigned_abs() > 2_000_000)
            || self.rings.is_empty()
            || self.rings.iter().map(Vec::len).sum::<usize>() > 512
            || self.rings.len() > 32
            || !(-5000..=20000).contains(&self.base)
        {
            return Err("invalid survey bounds");
        }
        for r in &mut self.rings {
            for &[x, z] in r.iter() {
                if !(5 * self.origin[0]..=5 * (self.origin[0] + self.width as i32)).contains(&x)
                    || !(5 * self.origin[1]..=5 * (self.origin[1] + (self.heights.len() / self.width) as i32))
                        .contains(&z)
                {
                    return Err("incomplete crop");
                }
            }
            canonical(r)?;
        }
        for (i, h) in self.rings.iter().enumerate().skip(1) {
            if !contained(h, &self.rings[0])
                || self.rings[1..i].iter().any(|s| !disjoint(s, h))
                || edges(h).any(|(a, b)| edges(&self.rings[0]).any(|(c, d)| on(a, b, c) || on(c, d, a)))
            {
                return Err("invalid courtyard");
            }
        }
        self.exclude(neighbours)?;
        let mut total = 0;
        let mut missing = vec![false; self.heights.len()];
        for i in 0..self.heights.len() {
            let p = self.centre(i);
            if inside(&self.rings[0], p) && !self.rings[1..].iter().any(|r| inside(r, p)) {
                total += 1;
                let rise = i32::from(self.heights[i]) - self.base;
                if (16..=4000).contains(&rise) {
                    continue;
                }
                missing[i] = true;
            }
            self.heights[i] = i16::MIN;
        }
        if (0..missing.len()).any(|i| missing[i] && self.near(i, 1).filter(|&j| missing[j]).count() == 9) {
            return Err("unobserved interior patch");
        }
        if total < MIN_PATCH || self.samples().count() * 10 < total * 9 {
            return Err("insufficient roof coverage");
        }
        Ok(())
    }

    pub fn samples(&self) -> impl Iterator<Item = usize> + '_ {
        (0..self.heights.len()).filter(|&i| self.heights[i] != i16::MIN)
    }

    // Only broad patches vote for levels. A narrow band at a party wall
    // can have a very convincing histogram, but no interior at that height.
    fn plateau(&self, indices: &[usize]) -> Result<(i32, i32)> {
        let mut hist = vec![0usize; 4001];
        for &i in indices {
            let y = i32::from(self.heights[i]);
            let support = self
                .near(i, 2)
                .filter(|&j| (i32::from(self.heights[j]) - y).abs() <= 10)
                .count();
            if support >= 12 {
                hist[(y - self.base) as usize] += 1
            }
        }
        let mut peaks = vec![];
        loop {
            let mut count = 0;
            let mut best = (0, 0);
            for (i, &n) in hist.iter().enumerate() {
                count += n;
                if i >= 17 {
                    count -= hist[i - 17]
                }
                if i >= 16 && count > best.0 {
                    best = (count, i - 8)
                }
            }
            if best.0 < (indices.len() / 16).max(MIN_PATCH / 2) {
                break;
            }
            let mut target = best.0 / 2;
            let mut peak = best.1 - 8;
            while target >= hist[peak] {
                target -= hist[peak];
                peak += 1
            }
            peaks.push(peak);
            if peaks.len() > MAX_TIERS {
                return Err("too many plateaus");
            }
            hist[peak.saturating_sub(24)..=4000.min(peak + 24)].fill(0);
        }
        peaks.sort_unstable();
        let top = *peaks.first().ok_or("no coherent level")? as i32 + self.base;
        let threshold = peaks
            .get(1)
            .map_or(top + 28, |&n| top + ((n as i32 + self.base - top) / 2).max(20));
        Ok((top, threshold))
    }

    pub fn near(&self, i: usize, r: usize) -> impl Iterator<Item = usize> + '_ {
        let w = self.width;
        let (x, z) = (i % w, i / w);
        (z.saturating_sub(r)..=(z + r).min(self.heights.len() / w - 1))
            .flat_map(move |j| (x.saturating_sub(r)..=(x + r).min(w - 1)).map(move |k| j * w + k))
    }

    // A crown has one broad deck. Find the most populated two-metre
    // interval and anchor its height to the densest measured deck within it.
    fn crown_level(&self, method: Method, indices: &[usize]) -> Result<(i32, i32)> {
        let mut y: Vec<_> = indices.iter().map(|&i| i32::from(self.heights[i])).collect();
        y.sort_unstable();
        let (mut first, mut best) = (0, 0..0);
        for last in 0..y.len() {
            while y[last] - y[first] > 20 {
                first += 1
            }
            if last + 1 - first > best.len() {
                best = first..last + 1
            }
        }
        if best.len() * 100 < 43 * y.len() || best.len() < MIN_PATCH / 2 {
            return Err("no dominant crown level");
        }
        let band = &y[best];
        // A parapet or sparse plant near the edge of the interval must
        // not pull a broad level roof up. Prefer the median of a tight
        // (±30 cm) cluster when it covers at least half of this band.
        let mut deck = 0..0;
        let mut start = 0;
        for end in 0..band.len() {
            while band[end] - band[start] > 6 {
                start += 1;
            }
            if end + 1 - start > deck.len() {
                deck = start..end + 1
            }
        }
        let mid = band[band.len() / 2];
        let top = if method == Method::CrownBand {
            // For a split band, centre the tolerance interval only as
            // far as a small adjustment to the observed median allows.
            mid.clamp(band[band.len() - 1] - 10, band[0] + 10)
                .clamp(mid - 3, mid + 3)
        } else if deck.len() * 2 >= band.len() {
            let measured = band[deck.start + deck.len() / 2];
            mid.clamp(measured - 2, measured + 2)
        } else {
            mid
        };
        if y[y.len() / 10] < top - 35 {
            return Err("lower roof beneath crown");
        }
        Ok((top, top + 18))
    }

    fn build(
        &self,
        method: Method,
        indices: &[usize],
        parent: Option<usize>,
        ring: Ring,
        tiers: &mut Vec<Tier>,
    ) -> Result<()> {
        if tiers.len() >= MAX_TIERS {
            return Err("too many tiers");
        }
        let crown = method != Method::Podium;
        let (top, threshold) = if crown {
            self.crown_level(method, indices)?
        } else {
            self.plateau(indices)?
        };
        if parent.is_some_and(|p| top < tiers[p].top + if crown { 18 } else { 25 }) {
            return Err("indistinct levels");
        }
        let index = tiers.len();
        tiers.push(Tier { top, ring, parent });
        // Grow connected upper masks separately. A roof box or isolated
        // spike must not drag the bounds of the tower towards it.
        let mut high = vec![false; self.heights.len()];
        for &i in indices {
            high[i] = i32::from(self.heights[i]) >= threshold;
        }
        let mut todo = vec![false; high.len()];
        for &i in indices {
            todo[i] = high[i] && self.near(i, 2).filter(|&j| high[j]).count() >= 14;
        }
        for &i in indices {
            if !todo[i] {
                continue;
            }
            todo[i] = false;
            let mut patch = vec![i];
            let mut cursor = 0;
            while cursor < patch.len() {
                for j in self.near(patch[cursor], 1) {
                    if std::mem::take(&mut todo[j]) {
                        patch.push(j)
                    }
                }
                cursor += 1;
            }
            if patch.len() < MIN_PATCH || patch.len() * (if crown { 100 } else { 40 }) < indices.len() {
                continue;
            }
            let outline = if parent.is_some() {
                &tiers[index].ring
            } else {
                &self.rings[0]
            };
            let child = match self.envelope(outline, &patch, indices, &high) {
                Err(_) if crown && patch.len() * 20 < indices.len() => continue,
                result => result?,
            };
            if self.rings[1..].iter().any(|hole| !disjoint(&child, hole)) {
                return Err("setback crosses courtyard");
            }
            if tiers
                .iter()
                .any(|t| t.parent == Some(index) && !disjoint(&child, &t.ring))
            {
                return Err("overlapping shafts");
            }
            let mut covered: Vec<_> = indices
                .iter()
                .copied()
                .filter(|&j| inside(&child, self.centre(j)))
                .collect();
            let common = covered.iter().filter(|&&j| high[j]).count();
            let retained = patch.iter().filter(|&&j| inside(&child, self.centre(j))).count();
            if common * 10 < covered.len() * (if crown { 7 } else { 8 }) || retained * 10 < patch.len() * 8 {
                if crown && patch.len() * 20 < indices.len() {
                    continue;
                }
                return Err("weak setback support");
            }
            covered.retain(|&j| high[j]);
            self.build(method, &covered, Some(index), child, tiers)?;
        }
        Ok(())
    }

    fn envelope(&self, parent: &[Point], patch: &[usize], indices: &[usize], high: &[bool]) -> Result<Ring> {
        let (a, b) = edges(parent)
            .max_by_key(|(a, b)| (b[0] - a[0]).pow(2) + (b[1] - a[1]).pow(2))
            .unwrap();
        let [x, z] = [b[0] - a[0], b[1] - a[1]];
        let length = f64::from(x * x + z * z).sqrt();
        let mut ring = parent.to_vec();
        let mut fringe = vec![false; high.len()];
        for &i in patch {
            for j in self.near(i, 2) {
                fringe[j] = true
            }
        }
        for axis in [[x, z], [-z, x], [-x, -z], [z, -x]] {
            let project =
                |[u, v]: Point| f64::from((u - 2 * a[0]) * axis[0] + (v - 2 * a[1]) * axis[1]) / (2.0 * length);
            // For each wall choose a cut that keeps measured roof and
            // rejects lower returns. Only count samples near this component.
            let mut votes = std::collections::BTreeMap::<i32, i32>::new();
            for &i in indices {
                if fringe[i] {
                    let q = project(self.centre(i)).round() as i32;
                    *votes.entry(q).or_default() += if high[i] { 1 } else { -2 };
                }
            }
            let mut spine: Vec<_> = patch.iter().map(|&i| project(self.centre(i)).round() as i32).collect();
            spine.sort_unstable();
            let min = spine[spine.len() * 9 / 10];
            let mut score = 0;
            let mut best = (i32::MIN, 0);
            for (&q, &v) in &votes {
                score += v;
                if q >= min && score > best.0 {
                    best = (score, q)
                }
            }
            let limit = f64::from(best.1) + 2.5;
            if limit - f64::from(spine[0]) < 22.0 {
                return Err("narrow upper strip");
            }
            let distance = |p: Point| project(p.map(|v| 2 * v)) - limit;
            if ring.iter().any(|&p| distance(p) > 2.0) {
                ring = clip(&ring, distance)?;
            }
        }
        // Drop sub-cell kinks only when the chord cuts inward and changes
        // the line by at most a decimetre. Keep actual surveyed notches.
        let mut i = 0;
        while ring.len() > 3 && i < ring.len() {
            let p = ring[(i + ring.len() - 1) % ring.len()];
            let q = ring[(i + 1) % ring.len()];
            let twice = cross(p, ring[i], q);
            if (0..2).all(|k| (p[k].min(q[k]) - 1..=p[k].max(q[k]) + 1).contains(&ring[i][k]))
                && twice > 0
                && twice * twice <= i64::from((q[0] - p[0]).pow(2) + (q[1] - p[1]).pow(2))
            {
                ring.remove(i);
            } else {
                i += 1
            }
        }
        canonical(&mut ring)?;
        if ring.len() > 32 {
            return Err("complex setback");
        }
        if !contained(&ring, parent) {
            return Err("setback exceeds parent");
        }
        Ok(ring)
    }

    pub fn fit(&self, method: Method) -> Result<Vec<Tier>> {
        let indices: Vec<_> = self.samples().collect();
        let mut tiers = Vec::new();
        self.build(method, &indices, None, vec![], &mut tiers)?;
        // Do not lose a real shaft by averaging it into a wide deck.
        // An entire 2 x 2 m patch wrong by five metres is a different mass.
        if method != Method::Podium {
            let mut missed = vec![0; self.heights.len()];
            for &i in &indices {
                missed[i] = (predict(&tiers, self.centre(i)) - i32::from(self.heights[i])).abs();
            }
            for &i in &indices {
                for (side, error) in [(4, 50), (8, 20)] {
                    if missed[i] >= error
                        && i % self.width + side <= self.width
                        && i + (side - 1) * self.width + side <= missed.len()
                        && (0..side).all(|j| {
                            missed[i + j * self.width..i + j * self.width + side]
                                .iter()
                                .all(|&v| v >= error)
                        })
                    {
                        return Err("missing structural step");
                    }
                }
            }
        }
        Ok(tiers)
    }
}

// Clip a survey wall to a measured face. Rounding an intersection to the
// nearest dm can put it outside the support. Choose the nearest inward
// lattice point and recheck complete containment after all cuts.
fn clip(r: &[Point], distance: impl Fn(Point) -> f64) -> Result<Ring> {
    let mut out = vec![];
    for (a, b) in edges(r) {
        let (da, db) = (distance(a), distance(b));
        if da <= 0.0 {
            out.push(a)
        }
        if (da <= 0.0) != (db <= 0.0) {
            let t = da / (da - db);
            let [x, z] = [0, 1].map(|i| f64::from(a[i]) + t * f64::from(b[i] - a[i]));
            let mut best = None;
            for u in x.floor() as i32 - 1..=x.ceil() as i32 + 1 {
                for v in z.floor() as i32 - 1..=z.ceil() as i32 + 1 {
                    let p = [u, v];
                    let score = (f64::from(u) - x).powi(2) + (f64::from(v) - z).powi(2);
                    if cross(a, b, p) >= 0 && distance(p) <= 0.0 && best.is_none_or(|(d, _)| score < d) {
                        best = Some((score, p));
                    }
                }
            }
            out.push(best.ok_or("unrepresentable cut")?.1);
        }
    }
    canonical(&mut out)?;
    Ok(out)
}

pub fn predict(tiers: &[Tier], centre: Point) -> i32 {
    tiers
        .iter()
        .rev()
        .find(|t| t.parent.is_none() || inside(&t.ring, centre))
        .unwrap()
        .top
}

#[cfg(test)]
mod tests {
    use super::*;
    fn grid(ring: Ring, f: impl Fn(i32, i32) -> i16) -> Survey {
        let mut s = Survey {
            base: 120,
            origin: [-40, -40],
            width: 80,
            rings: vec![ring],
            heights: vec![0; 6400],
        };
        for i in 0..6400 {
            let [x, z] = s.centre(i);
            s.heights[i] = f(x, z);
        }
        s
    }
    fn square(n: i32) -> Ring {
        vec![[-n, -n], [n, -n], [n, n], [-n, n]]
    }

    #[test]
    fn flat_with_hole_and_high_neighbour() {
        let mut s = grid(square(180), |x, z| {
            if x.abs().max(z.abs()) < 80 || x >= 350 {
                900
            } else {
                567
            }
        });
        s.rings.push(square(40));
        s.validate(&[]).unwrap();
        assert_eq!(s.samples().count(), 72 * 72 - 16 * 16);
        assert_eq!(
            s.fit(Method::Podium),
            Ok(vec![Tier {
                parent: None,
                top: 567,
                ring: vec![]
            }])
        );
    }

    #[test]
    fn rotated_setback_across_tile_seams() {
        let mut s = grid(vec![[0, -200], [200, 0], [0, 200], [-200, 0]], |x, z| {
            if (x + z).abs() < 200 && (x - z).abs() < 240 {
                610
            } else {
                192
            }
        });
        s.validate(&[]).unwrap();
        let t = s.fit(Method::Podium).unwrap();
        assert_eq!(t.len(), 2);
        assert_eq!((t[0].top, t[1].top, t[1].parent), (192, 610, Some(0)));
        assert_eq!(t[1].ring.len(), 4);
        assert!(
            s.samples()
                .filter(|&i| predict(&t, s.centre(i)) != i32::from(s.heights[i]))
                .count()
                < 100
        );
    }

    #[test]
    fn twin_shafts_and_nested_terrace() {
        let mut s = grid(square(195), |x, z| match (x, z.abs()) {
            (-300..=-100, 0..=200) => 555,
            (160..=240, 0..=100) => 691,
            (100..=300, 0..=200) => 600,
            _ => 218,
        });
        s.validate(&[]).unwrap();
        let t = s.fit(Method::Podium).unwrap();
        assert_eq!(t.len(), 4);
        let cap = t.iter().find(|t| t.top == 691).unwrap();
        assert_eq!(t[cap.parent.unwrap()].top, 600);
        assert_eq!(predict(&t, [0, 0]), 218);
    }

    #[test]
    fn notch_cannot_be_bridged() {
        let parent = vec![
            [0, 0],
            [100, 0],
            [100, 100],
            [60, 100],
            [60, 50],
            [40, 50],
            [40, 100],
            [0, 100],
        ];
        assert!(!contained(&[[0, 0], [100, 0], [100, 100], [0, 100]], &parent));
        assert!(contained(&[[0, 0], [100, 0], [100, 50], [0, 50]], &parent));
    }

    #[test]
    fn retracing_the_same_ring_is_invalid() {
        let mut ring = square(100);
        ring.extend(square(100));
        ring.extend(square(100));
        assert!(grid(ring, |_, _| 480).validate(&[]).is_err());
    }

    #[test]
    fn malformed_or_missing() {
        for ring in [vec![], vec![[0, 0], [50, 50], [0, 50], [50, 0]], square(201)] {
            assert!(grid(ring, |_, _| 500).validate(&[]).is_err());
        }
        assert!(grid(square(100), |_, _| i16::MIN).validate(&[]).is_err());
    }

    #[test]
    fn void_or_concave_upper_mask_is_not_filled() {
        let mut s = grid(
            square(180),
            |x, z| if x.abs().max(z.abs()) < 30 { i16::MIN } else { 532 },
        );
        assert!(s.validate(&[]).is_err());
        let mut s = grid(square(180), |x, z| {
            if x.abs().max(z.abs()) < 220 && (x < -90 || z < -90) {
                550
            } else {
                220
            }
        });
        s.validate(&[]).unwrap();
        assert!(s.fit(Method::Podium).is_err());
    }

    #[test]
    fn noisy_flat_and_spikes_do_not_get_extra_floors() {
        let mut s = grid(square(180), |x, z| {
            if x.abs().max(z.abs()) < 20 {
                812
            } else {
                463 + ((x + z).rem_euclid(7) - 3) as i16
            }
        });
        s.validate(&[]).unwrap();
        let model = s.fit(Method::Podium).unwrap();
        assert_eq!(model.len(), 1);
        assert_eq!(model[0].top, 463);
        assert_eq!(model, s.fit(Method::Podium).unwrap());
    }

    #[test]
    fn adjacent_three_metre_strip_is_not_a_tower() {
        let mut s = grid(square(160), |x, _| if x > 260 { 600 } else { 300 });
        let other = vec![vec![[160, -160], [200, -160], [200, 160], [160, 160]]];
        assert_eq!(s.validate(&[other]), Err("upper level continues across shared wall"));
    }

    #[test]
    fn calibrated_crown_and_plant_keep_the_survey() {
        let mut s = grid(square(160), |x, z| {
            if x.abs() < 60 && z.abs() < 100 {
                602
            } else if x.abs().max(z.abs()) > 290 {
                583
            } else {
                570
            }
        });
        s.validate(&[]).unwrap();
        let t = s.fit(Method::Crown).unwrap();
        assert!(t[0].ring.is_empty());
        assert_eq!(t.len(), 2);
        assert_eq!(t[0].top, 570);
        assert_eq!(t[1].top, 602);
    }

    #[test]
    fn crown_cannot_erase_a_lower_wing() {
        let mut s = grid(square(160), |x, _| if x < -200 { 190 } else { 708 });
        s.validate(&[]).unwrap();
        assert!(s.fit(Method::Crown).is_err());
        assert!(s.fit(Method::CrownBand).is_err());
    }

    #[test]
    fn broad_shaft_can_share_a_wall_with_a_neighbour() {
        let mut s = grid(square(160), |x, _| if x > 0 { 600 } else { 300 });
        let other = vec![vec![[160, -160], [200, -160], [200, 160], [160, 160]]];
        s.validate(&[other]).unwrap();
        assert_eq!(s.fit(Method::Podium).unwrap().len(), 2);
    }

    #[test]
    fn parapet_does_not_raise_a_measured_level() {
        let mut s = grid(square(160), |x, z| if x.abs().max(z.abs()) >= 270 { 515 } else { 500 });
        s.validate(&[]).unwrap();
        let t = s.fit(Method::Crown).unwrap();
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].top, 500);
        assert_eq!(s.fit(Method::CrownBand).unwrap()[0].top, 503);
    }
}
