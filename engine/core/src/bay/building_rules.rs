//! Optional rules sections for ordinary survey buildings (#2580): measured tower massing (`TWR1`)
//! and chosen floor plans (`BPL1`). Little endian, absolute world decimetres in memory.
//!
//! ```text
//! 'TWR1'  u32 towers, ascending by key
//! tower   u64 key (`houses::record::key`)   i16 base   u16 root corners   u8 tiers
//!         root corner  u16 x - west | flags << 11   u16 z - north
//!         tier         u8 parent (255: none)   u8 corners   u16 top - base   corners as u16 x - west, u16 z - north
//! 'BPL1'  u32 plans, ascending by key
//! plan    u64 key   u64 outline   i16 floor   u16 (roof - floor) | 0x8000 when a core follows
//!         core         u16 x - west   u16 z - north
//! ```
//! A root keeps the survey's corners exactly: order, repeats, holes and the low three flags (4 ends a ring).
//! Tier 0 is the root itself. Every later tier is one simple ring inside its parent, apart from its siblings.
//! Any unsound row refuses its whole section, and the encoders refuse whatever the decoders would.

use crate::houses::record;

const TOWERS: &[u8; 4] = b"TWR1";
const PLANS: &[u8; 4] = b"BPL1";
const MAX_TOWERS: usize = 4096;
/// The offline fitter can produce several batches, but the installed city gets one plan section.
pub const MAX_PLANS: usize = 1 << 18;
const MAX_TIERS: usize = 8;
const MAX_ROOT: usize = 512;
const MAX_RING: usize = 64;
/// Corners in a whole section, roots and tiers together. Bounds the ring checks a hostile file can ask for.
const MAX_CORNERS: usize = 1 << 15;
const TOWER_BYTES: usize = 13;
const PLAN_BYTES: usize = 20;
const NO_PARENT: u8 = 255;
const HAS_CORE: u16 = 1 << 15;
const RING_END: i32 = 4;
/// How high a base or floor may stand, and how far a roof may rise above it.
const FEET: std::ops::RangeInclusive<i32> = -500..=5000;
const RISE: std::ops::RangeInclusive<i32> = 1..=4096;
/// A key clamps corners to 21 bits and sides to 11. A field at its clamp can stand for many buildings.
const REACH: i32 = (1 << 20) - 1;
const LONGEST: i32 = 2046;

type Point = [i32; 2];
type Edge = (Point, Point);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tower {
    pub key: u64,
    pub base: i32,
    /// The survey's corners: x, z and the low three flags.
    pub root: Vec<[i32; 3]>,
    /// First the root's own roof, then every setback after its parent.
    pub tiers: Vec<Tier>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tier {
    pub parent: Option<usize>,
    pub top: i32,
    /// Empty only for tier 0, which reuses the root with its holes.
    pub ring: Vec<[i32; 2]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlanRecord {
    pub key: u64,
    /// `outline` of the corners the plan was made for.
    pub outline: u64,
    pub floor: i32,
    pub roof: i32,
    /// The stair's centre column, or None for the plan's own choice. Under
    /// 1.8 m from a street wall it marks a door there instead (`plan::fit`).
    pub core: Option<[i32; 2]>,
}

/// FNV-1a of x, z and the low three flags of every corner in the order given. The last corner always ends a ring.
/// Eaves, cornices and paint in the higher bits do not count.
pub fn outline(verts: &[[i32; 3]]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for (i, &[x, z, flags]) in verts.iter().enumerate() {
        let end = if i + 1 == verts.len() { RING_END } else { 0 };
        let looks = [((flags | end) & 7) as u8];
        for byte in x.to_le_bytes().into_iter().chain(z.to_le_bytes()).chain(looks) {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3);
        }
    }
    hash
}

/// The west and north corner and the size in a key, or None where a field is empty or at its clamp.
pub(super) fn bounds(key: u64) -> Option<(Point, Point)> {
    let field = |shift: u32, bits: u32| (key >> shift & ((1 << bits) - 1)) as i32;
    let low = [field(43, 21) - (1 << 20), field(22, 21) - (1 << 20)];
    let size = [field(11, 11), field(0, 11)];
    let sound = (0..2).all(|i| {
        low[i] >= -REACH && (1..=LONGEST).contains(&size[i]) && low[i] + size[i] < REACH
    });
    sound.then_some((low, size))
}

fn edges(ring: &[Point]) -> impl Iterator<Item = Edge> + '_ {
    ring.iter().copied().zip(ring.iter().copied().cycle().skip(1))
}

fn cross([x, z]: Point, [u, v]: Point, [a, b]: Point) -> i64 {
    i64::from(u - x) * i64::from(b - z) - i64::from(v - z) * i64::from(a - x)
}

fn on((a, b): Edge, p: Point) -> bool {
    cross(a, b, p) == 0 && (0..2).all(|i| (a[i].min(b[i])..=a[i].max(b[i])).contains(&p[i]))
}

fn crosses((a, b): Edge, (c, d): Edge) -> bool {
    cross(a, b, c).signum() * cross(a, b, d).signum() < 0 && cross(c, d, a).signum() * cross(c, d, b).signum() < 0
}

/// No repeated corner, fold, touch or crossing. Corners along a straight wall are fine.
fn simple(ring: &[Point]) -> bool {
    let n = ring.len();
    let sides: Vec<Edge> = edges(ring).collect();
    n >= 3
        && (0..n).all(|i| {
            (i + 1..n).all(|j| {
                let (e, f) = (sides[i], sides[j]);
                if j == i + 1 {
                    !on(e, f.1) && !on(f, e.0)
                } else if i == 0 && j + 1 == n {
                    !on(e, f.0) && !on(f, e.1)
                } else {
                    !crosses(e, f) && !on(e, f.0) && !on(e, f.1) && !on(f, e.0) && !on(f, e.1)
                }
            })
        })
}

/// Whether a point, given in half units, lies inside a ring and off its walls.
fn strictly_inside(ring: &[Point], p: Point) -> bool {
    let mut inside = false;
    for (a, b) in edges(ring) {
        let (a, b) = (a.map(|v| 2 * v), b.map(|v| 2 * v));
        if on((a, b), p) {
            return false;
        }
        if (a[1] > p[1]) != (b[1] > p[1]) && (cross(a, b, p) > 0) == (b[1] > a[1]) {
            inside = !inside;
        }
    }
    inside
}

/// Where a simple ring lies against a region of closed rings read even-odd: wholly in it, wholly out of it, or None
/// where one of the region's walls runs through the ring. Shared walls count as neither.
fn placed(ring: &[Point], region: &[Edge]) -> Option<bool> {
    let mut contacts = Vec::new();
    for &(a, b) in region.iter().filter(|(a, b)| a != b) {
        contacts.clear();
        contacts.extend([a, b]);
        for (c, d) in edges(ring) {
            if crosses((a, b), (c, d)) {
                return None;
            }
            if on((a, b), c) {
                contacts.push(c);
            }
        }
        // Between two contacts a wall is all in, all out or all along the ring. Its middle tells which.
        contacts.sort_unstable();
        contacts.dedup();
        if contacts.windows(2).any(|p| strictly_inside(ring, [p[0][0] + p[1][0], p[0][1] + p[1][1]])) {
            return None;
        }
    }
    // No wall runs through the ring, so one spot in it speaks for all. Take the spot just right of its leftmost wall
    // half a unit below its north end, where no corner lies, and count the region's walls up to there.
    let north = ring.iter().map(|p| p[1]).min()?;
    let meets = |(a, b): Edge| -> Option<(i64, i64)> {
        let (a, b) = if a[1] < b[1] { (a, b) } else { (b, a) };
        (a[1] <= north && north < b[1]).then(|| {
            let tall = 2 * i64::from(b[1] - a[1]);
            let down = 2 * i64::from(north - a[1]) + 1;
            (i64::from(a[0]) * tall + down * i64::from(b[0] - a[0]), tall)
        })
    };
    let left = edges(ring).filter_map(meets).min_by(|p, q| (p.0 * q.1).cmp(&(q.0 * p.1)))?;
    Some(region.iter().filter_map(|&e| meets(e)).filter(|w| w.0 * left.1 <= left.0 * w.1).count() % 2 == 1)
}

fn sound_root(tower: &Tower) -> Option<Vec<Edge>> {
    let root = &tower.root;
    if !(3..=MAX_ROOT).contains(&root.len()) || root.last()?[2] & RING_END == 0 {
        return None;
    }
    // Reach first: the key adds to these numbers and takes them from each other.
    let near = |v: i32| (-REACH..=REACH).contains(&v);
    if root.iter().any(|&[x, z, flags]| !near(x) || !near(z) || !(0..8).contains(&flags)) {
        return None;
    }
    let side = |i: usize| root.iter().map(move |v| v[i]);
    let low = [side(0).min()?, side(1).min()?];
    let high = [side(0).max()?, side(1).max()?];
    bounds(tower.key)?;
    if (0..2).any(|i| high[i] - low[i] > LONGEST) || record::key(low, high) != tower.key {
        return None;
    }
    let mut walls = Vec::with_capacity(root.len());
    for ring in root.split_inclusive(|v| v[2] & RING_END != 0) {
        let ring: Vec<Point> = ring.iter().map(|v| [v[0], v[1]]).collect();
        // The first ring is the building's own. A survey can close a courtyard down to nothing.
        let flat = edges(&ring).map(|(a, b)| cross(ring[0], a, b)).sum::<i64>() == 0;
        if ring.len() < 3 || (walls.is_empty() && flat) {
            return None;
        }
        walls.extend(edges(&ring));
    }
    Some(walls)
}

fn sound_tower(tower: &Tower) -> bool {
    let Some(walls) = sound_root(tower) else { return false };
    let tiers = &tower.tiers;
    let Some(first) = tiers.first() else { return false };
    if !FEET.contains(&tower.base) || tiers.len() > MAX_TIERS || first.parent.is_some() || !first.ring.is_empty() {
        return false;
    }
    if tiers.iter().any(|t| t.top.checked_sub(tower.base).is_none_or(|rise| !RISE.contains(&rise))) {
        return false;
    }
    tiers.iter().enumerate().skip(1).all(|(i, tier)| {
        let Some(p) = tier.parent.filter(|&p| p < i && tiers[p].top < tier.top) else { return false };
        // Reach before geometry, so no difference of two corners can overflow.
        if tier.ring.len() > MAX_RING
            || tier.ring.iter().flatten().any(|v| !(-REACH..=REACH).contains(v))
            || !simple(&tier.ring)
        {
            return false;
        }
        // A parent is already inside the root and clear of its holes, so its own ring is the whole question.
        let inside = if p == 0 {
            placed(&tier.ring, &walls)
        } else {
            placed(&tier.ring, &edges(&tiers[p].ring).collect::<Vec<_>>())
        };
        inside == Some(true)
            && tiers[1..i].iter().filter(|t| t.parent == Some(p)).all(|t| {
                placed(&tier.ring, &edges(&t.ring).collect::<Vec<_>>()) == Some(false)
            })
    })
}

pub(super) fn sound_plan(plan: &PlanRecord) -> bool {
    let Some((low, size)) = bounds(plan.key) else { return false };
    FEET.contains(&plan.floor)
        && plan.roof.checked_sub(plan.floor).is_some_and(|rise| RISE.contains(&rise))
        && plan.core.is_none_or(|c| (0..2).all(|i| (low[i]..low[i] + size[i]).contains(&c[i])))
}

fn corners(tower: &Tower) -> usize {
    tower.root.len() + tower.tiers.iter().map(|t| t.ring.len()).sum::<usize>()
}

/// Bytes still to read. Every read is checked.
struct Wire<'a>(&'a [u8]);

impl Wire<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk()?;
        self.0 = rest;
        Some(*head)
    }

    fn u16(&mut self) -> Option<u16> {
        self.take().map(u16::from_le_bytes)
    }

    fn u64(&mut self) -> Option<u64> {
        self.take().map(u64::from_le_bytes)
    }

    fn height(&mut self) -> Option<i32> {
        self.take().map(|b| i32::from(i16::from_le_bytes(b)))
    }

    /// A section's count, refused before any room is made where the rows cannot be there.
    fn count(&mut self, magic: &[u8; 4], most: usize, least_bytes: usize) -> Option<usize> {
        if self.take::<4>()? != *magic {
            return None;
        }
        let n = u32::from_le_bytes(self.take()?) as usize;
        (n <= most && n.checked_mul(least_bytes)? <= self.0.len()).then_some(n)
    }
}

/// Reads a leading `TWR1` section and returns what follows it.
pub fn decode_towers(bytes: &[u8]) -> Option<(Vec<Tower>, &[u8])> {
    let mut wire = Wire(bytes);
    let n = wire.count(TOWERS, MAX_TOWERS, TOWER_BYTES)?;
    let mut out: Vec<Tower> = Vec::with_capacity(n);
    let mut held = 0;
    for _ in 0..n {
        let key = wire.u64()?;
        let ([west, north], _) = bounds(key)?;
        let base = wire.height()?;
        let root_corners = usize::from(wire.u16()?);
        let [tier_count] = wire.take()?;
        if root_corners > MAX_ROOT || usize::from(tier_count) > MAX_TIERS {
            return None;
        }
        let mut root = Vec::with_capacity(root_corners);
        for _ in 0..root_corners {
            let (x, z) = (i32::from(wire.u16()?), i32::from(wire.u16()?));
            // The flags' own range check refuses the two bits above them.
            root.push([west + (x & 0x7ff), north + z, x >> 11]);
        }
        let mut tiers = Vec::with_capacity(usize::from(tier_count));
        for _ in 0..tier_count {
            let [parent, ring_corners] = wire.take()?;
            let top = base + i32::from(wire.u16()?);
            if usize::from(ring_corners) > MAX_RING {
                return None;
            }
            let mut ring = Vec::with_capacity(usize::from(ring_corners));
            for _ in 0..ring_corners {
                ring.push([west + i32::from(wire.u16()?), north + i32::from(wire.u16()?)]);
            }
            tiers.push(Tier { parent: (parent != NO_PARENT).then_some(usize::from(parent)), top, ring });
        }
        let tower = Tower { key, base, root, tiers };
        held += corners(&tower);
        if held > MAX_CORNERS || out.last().is_some_and(|p| p.key >= key) || !sound_tower(&tower) {
            return None;
        }
        out.push(tower);
    }
    Some((out, wire.0))
}

/// Reads a leading `BPL1` section and returns what follows it.
pub fn decode_plans(bytes: &[u8]) -> Option<(Vec<PlanRecord>, &[u8])> {
    let mut wire = Wire(bytes);
    let n = wire.count(PLANS, MAX_PLANS, PLAN_BYTES)?;
    let mut out: Vec<PlanRecord> = Vec::with_capacity(n);
    for _ in 0..n {
        let key = wire.u64()?;
        let ([west, north], _) = bounds(key)?;
        let outline = wire.u64()?;
        let floor = wire.height()?;
        let rise = wire.u16()?;
        let core = if rise & HAS_CORE != 0 {
            Some([west + i32::from(wire.u16()?), north + i32::from(wire.u16()?)])
        } else {
            None
        };
        let plan = PlanRecord { key, outline, floor, roof: floor + i32::from(rise & !HAS_CORE), core };
        if out.last().is_some_and(|p| p.key >= key) || !sound_plan(&plan) {
            return None;
        }
        out.push(plan);
    }
    Some((out, wire.0))
}

fn put(out: &mut Vec<u8>, v: i32) -> Option<()> {
    out.extend(u16::try_from(v).ok()?.to_le_bytes());
    Some(())
}

/// Writes a `TWR1` section, or None where `decode_towers` would refuse it. Rows must already ascend by key.
pub fn encode_towers(towers: &[Tower]) -> Option<Vec<u8>> {
    if towers.len() > MAX_TOWERS
        || towers.iter().map(corners).sum::<usize>() > MAX_CORNERS
        || !towers.is_sorted_by(|a, b| a.key < b.key)
        || !towers.iter().all(sound_tower)
    {
        return None;
    }
    let mut out = TOWERS.to_vec();
    out.extend(u32::try_from(towers.len()).ok()?.to_le_bytes());
    for t in towers {
        let ([west, north], _) = bounds(t.key)?;
        out.extend(t.key.to_le_bytes());
        out.extend(i16::try_from(t.base).ok()?.to_le_bytes());
        out.extend(u16::try_from(t.root.len()).ok()?.to_le_bytes());
        out.push(u8::try_from(t.tiers.len()).ok()?);
        for &[x, z, flags] in &t.root {
            put(&mut out, (x - west) | flags << 11)?;
            put(&mut out, z - north)?;
        }
        for tier in &t.tiers {
            out.push(tier.parent.map_or(Some(NO_PARENT), |p| u8::try_from(p).ok())?);
            out.push(u8::try_from(tier.ring.len()).ok()?);
            put(&mut out, tier.top - t.base)?;
            for &[x, z] in &tier.ring {
                put(&mut out, x - west)?;
                put(&mut out, z - north)?;
            }
        }
    }
    Some(out)
}

/// Writes a `BPL1` section, or None where `decode_plans` would refuse it. Rows must already ascend by key.
pub fn encode_plans(plans: &[PlanRecord]) -> Option<Vec<u8>> {
    if plans.len() > MAX_PLANS || !plans.is_sorted_by(|a, b| a.key < b.key) || !plans.iter().all(sound_plan) {
        return None;
    }
    let mut out = PLANS.to_vec();
    out.extend(u32::try_from(plans.len()).ok()?.to_le_bytes());
    for p in plans {
        let ([west, north], _) = bounds(p.key)?;
        out.extend(p.key.to_le_bytes());
        out.extend(p.outline.to_le_bytes());
        out.extend(i16::try_from(p.floor).ok()?.to_le_bytes());
        put(&mut out, (p.roof - p.floor) | if p.core.is_some() { i32::from(HAS_CORE) } else { 0 })?;
        if let Some([x, z]) = p.core {
            put(&mut out, x - west)?;
            put(&mut out, z - north)?;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 60 x 40 block with a courtyard, a repeated corner, a corner along a straight wall and street flags.
    fn block(x: i32, z: i32) -> Vec<[i32; 3]> {
        [
            [0, 0, 3], [30, 0, 3], [60, 0, 1], [60, 0, 1], [60, 40, 0], [0, 40, 5],
            [20, 10, 1], [20, 20, 1], [30, 20, 0], [30, 10, 4],
        ].map(|[u, v, f]| [x + u, z + v, f]).to_vec()
    }

    fn rect(x: i32, z: i32, [u, v, a, b]: [i32; 4]) -> Vec<[i32; 2]> {
        vec![[x + u, z + v], [x + a, z + v], [x + a, z + b], [x + u, z + b]]
    }

    fn tower(x: i32, z: i32) -> Tower {
        let tier = |parent, top, ring| Tier { parent, top, ring };
        Tower {
            key: record::key([x, z], [x + 60, z + 40]),
            base: -12,
            root: block(x, z),
            tiers: vec![
                tier(None, 40, vec![]),
                // Along the outer walls and one side of the courtyard.
                tier(Some(0), 200, rect(x, z, [30, 0, 60, 40])),
                // Along its sibling's edge and under the courtyard.
                tier(Some(0), 90, rect(x, z, [0, 20, 30, 40])),
                tier(Some(1), 400, rect(x, z, [35, 5, 60, 30])),
            ],
        }
    }

    fn towers() -> Vec<Tower> {
        let mut all = vec![tower(502_276, 666_151), tower(-700, -900), tower(-700, 10)];
        all.sort_by_key(|t| t.key);
        all
    }

    fn plans() -> Vec<PlanRecord> {
        let mut all: Vec<_> = [([-700, -900], None), ([5, 5], Some([5, 44])), ([502_276, 666_151], Some([502_335, 666_151]))]
            .into_iter()
            .map(|([x, z], core)| PlanRecord {
                key: record::key([x, z], [x + 60, z + 40]),
                outline: outline(&block(x, z)),
                floor: -4,
                roof: 131,
                core,
            })
            .collect();
        all.sort_by_key(|p| p.key);
        all
    }

    fn one(change: impl FnOnce(&mut Tower)) -> bool {
        let mut t = tower(1000, 2000);
        change(&mut t);
        encode_towers(&[t]).is_some()
    }

    #[test]
    fn sections_round_trip_in_either_order_and_hand_back_what_follows() {
        let (t, p) = (encode_towers(&towers()).unwrap(), encode_plans(&plans()).unwrap());
        assert_eq!(t.len(), 8 + 3 * (13 + 10 * 4 + 4 * 4 + 12 * 4));
        assert_eq!(p.len(), 8 + 3 * 20 + 2 * 4);

        let joined = [&t[..], &p, b"HTUN"].concat();
        let (got, rest) = decode_towers(&joined).unwrap();
        assert_eq!(got, towers());
        assert_eq!(decode_plans(rest), Some((plans(), &b"HTUN"[..])));

        let joined = [&p[..], &t].concat();
        let (got, rest) = decode_plans(&joined).unwrap();
        assert_eq!(got, plans());
        assert_eq!(decode_towers(rest), Some((towers(), &b""[..])));

        assert!(decode_towers(&p).is_none() && decode_plans(&t).is_none(), "a section answers only to its own magic");
        assert_eq!(decode_towers(b"TWR1\0\0\0\0x"), Some((vec![], &b"x"[..])));
        assert_eq!(decode_plans(b"BPL1\0\0\0\0"), Some((vec![], &b""[..])));
    }

    #[test]
    fn every_truncation_is_refused() {
        let (t, p) = (encode_towers(&towers()).unwrap(), encode_plans(&plans()).unwrap());
        assert!((0..t.len()).all(|n| decode_towers(&t[..n]).is_none()));
        assert!((0..p.len()).all(|n| decode_plans(&p[..n]).is_none()));
    }

    /// Every value of every byte: refused, or a section that says exactly what its bytes say.
    #[test]
    fn a_corrupt_byte_never_panics_or_decodes_loosely() {
        let (mut t, mut p) = (encode_towers(&towers()[..2]).unwrap(), encode_plans(&plans()).unwrap());
        for i in 0..t.len() {
            let was = t[i];
            for v in 0..=255 {
                t[i] = v;
                if let Some((got, rest)) = decode_towers(&t) {
                    assert_eq!([&encode_towers(&got).unwrap(), rest].concat(), t, "byte {i} as {v}");
                }
            }
            t[i] = was;
        }
        for i in 0..p.len() {
            let was = p[i];
            for v in 0..=255 {
                p[i] = v;
                if let Some((got, rest)) = decode_plans(&p) {
                    assert_eq!([&encode_plans(&got).unwrap(), rest].concat(), p, "byte {i} as {v}");
                }
            }
            p[i] = was;
        }
    }

    #[test]
    fn counts_past_the_bytes_or_the_limits_are_refused() {
        for n in [1, MAX_TOWERS as u32 + 1, u32::MAX] {
            let head = |magic: &[u8]| [magic, &n.to_le_bytes(), &[0; 12]].concat();
            assert!(decode_towers(&head(TOWERS)).is_none());
            assert!(decode_plans(&head(PLANS)).is_none());
        }
        let row = |i: i32| PlanRecord { key: record::key([i, 0], [i + 9, 9]), outline: 7, floor: 0, roof: 30, core: None };
        // The city's own size passes. One row over the limit does not, on either side.
        let city: Vec<_> = (0..184_379).map(row).collect();
        let wire = encode_plans(&city).unwrap();
        assert_eq!(wire.len(), 8 + 184_379 * 20);
        assert!(decode_plans(&wire).is_some_and(|(got, rest)| got == city && rest.is_empty()));
        assert!(encode_plans(&(0..=MAX_PLANS as i32).map(row).collect::<Vec<_>>()).is_none());

        // The expected number of towers fits. The corner budget stops short of the most rows of the largest root.
        let many = |n: i32| (0..n).map(|i| tower(i * 100, 0)).collect::<Vec<_>>();
        assert!(encode_towers(&many(400)).is_some_and(|w| decode_towers(&w).is_some_and(|(got, _)| got.len() == 400)));
        let wire = encode_towers(&many(1489)).unwrap();
        assert!(encode_towers(&many(1490)).is_none());
        let next = encode_towers(&[tower(148_900, 0)]).unwrap();
        let mut over = [&wire[..], &next[8..]].concat();
        over[4..8].copy_from_slice(&1490u32.to_le_bytes());
        assert!(decode_towers(&wire).is_some() && decode_towers(&over).is_none());
    }

    #[test]
    fn rows_must_ascend_without_repeats() {
        let (a, b) = (tower(100, 0), tower(200, 0));
        assert!(encode_towers(&[b.clone(), a.clone()]).is_none() && encode_towers(&[a.clone(), a.clone()]).is_none());
        let [w, v] = [&a, &b].map(|t| encode_towers(std::slice::from_ref(t)).unwrap()[8..].to_vec());
        let file = |rows: [&[u8]; 2]| [&b"TWR1\x02\0\0\0"[..], rows[0], rows[1]].concat();
        assert!(decode_towers(&file([&w, &v])).is_some());
        assert!(decode_towers(&file([&v, &w])).is_none() && decode_towers(&file([&w, &w])).is_none());

        let all = plans();
        assert!(encode_plans(&[all[1], all[0]]).is_none() && encode_plans(&[all[0]; 2]).is_none());
        let [w, v] = [0, 1].map(|i| encode_plans(&all[i..=i]).unwrap()[8..].to_vec());
        let file = |rows: [&[u8]; 2]| [&b"BPL1\x02\0\0\0"[..], rows[0], rows[1]].concat();
        assert!(decode_plans(&file([&w, &v])).is_some());
        assert!(decode_plans(&file([&v, &w])).is_none() && decode_plans(&file([&w, &w])).is_none());
    }

    #[test]
    fn a_root_must_be_the_outline_its_key_names() {
        assert!(one(|_| {}));
        assert!(one(|t| t.tiers.truncate(1)), "a plain slab is a tower too");
        assert!(!one(|t| t.key += 1));
        assert!(!one(|t| t.root[4][1] += 1), "bounds moved past the key");
        assert!(!one(|t| t.root[9][2] = 0), "last ring left open");
        assert!(!one(|t| t.root[0][2] = 8) && !one(|t| t.root[0][2] = -1), "eave bits belong to the survey");
        assert!(!one(|t| t.root[7][2] = 4), "two-corner ring");
        assert!(!one(|t| t.root.clear()));
        let repeated = |n: usize| one(|t| t.root.splice(..0, vec![[1000, 2000, 1]; n - 10]).for_each(drop));
        assert!(repeated(MAX_ROOT) && !repeated(MAX_ROOT + 1));
        // Flat, but with bounds that fit its key.
        assert!(!one(|t| {
            t.root = vec![[1000, 2000, 1], [1030, 2020, 1], [1060, 2040, 4]];
            t.tiers.truncate(1);
        }));
        for v in [i32::MIN, i32::MAX, REACH + 1, -REACH - 1] {
            assert!(!one(|t| t.root[0][0] = v) && !one(|t| t.root[0][1] = v));
            assert!(!one(|t| t.tiers[1].ring[0][0] = v) && !one(|t| t.tiers[1].ring[0][1] = v));
        }
    }

    #[test]
    fn keys_at_their_clamp_are_refused() {
        let square = |x: i32, z: i32, w: i32, d: i32| {
            let key = record::key([x, z], [x + w, z + d]);
            let root = vec![[x, z, 1], [x + w, z, 1], [x + w, z + d, 1], [x, z + d, 5]];
            let t = Tower { key, base: 0, root, tiers: vec![Tier { parent: None, top: 9, ring: vec![] }] };
            let p = PlanRecord { key, outline: 0, floor: 0, roof: 9, core: None };
            let (t, p) = (encode_towers(&[t]).is_some(), encode_plans(&[p]).is_some());
            assert_eq!(t, p, "both sections agree on {x} {z} {w} {d}");
            t
        };
        assert!(square(-REACH, -REACH, LONGEST, LONGEST) && square(REACH - 11, REACH - 11, 10, 10));
        assert!(!square(-REACH - 1, 0, 9, 9) && !square(0, -REACH - 1, 9, 9));
        assert!(!square(REACH - 9, 0, 10, 10) && !square(0, REACH - 9, 10, 10));
        // A side of 2,047 and one of 9,000 share a key.
        assert_eq!(record::key([0, 0], [2047, 9]), record::key([0, 0], [9000, 9]));
        assert!(!square(0, 0, 2047, 9) && !square(0, 0, 9000, 9) && !square(0, 0, 9, 2047) && !square(0, 0, 0, 9));
    }

    #[test]
    fn tiers_climb_inside_their_parents() {
        let with = |ring: Vec<[i32; 2]>| one(|t| {
            t.tiers.truncate(1);
            t.tiers.push(Tier { parent: Some(0), top: 90, ring });
        });
        let r = |b| rect(1000, 2000, b);
        assert!(with(r([30, 0, 60, 40])) && with(r([0, 20, 60, 40])), "shared walls, in line with the courtyard");
        let mut back = r([30, 0, 60, 40]);
        back.reverse();
        assert!(with(back), "either way round");
        assert!(!with(r([20, 10, 30, 20])), "exactly the courtyard");
        assert!(!with(r([22, 12, 28, 18])), "in the courtyard");
        assert!(!with(r([10, 5, 40, 30])), "around the courtyard");
        assert!(!with(r([25, 0, 60, 40])) && !with(r([0, 0, 60, 40])), "through the courtyard");
        assert!(!with(r([30, 0, 61, 40])) && !with(r([30, -1, 60, 40])), "past the outer wall");
        assert!(!with(r([70, 0, 80, 40])), "elsewhere");
        assert!(!with(vec![]) && !with(r([0, 20, 60, 40])[..2].to_vec()));
        assert!(!with(r([0, 20, 0, 40])) && !with(vec![[1000, 2020], [1030, 2020], [1060, 2020]]), "no area");
        assert!(!with(vec![[1032, 2002], [1058, 2030], [1058, 2002], [1032, 2030]]), "bow tie");
        assert!(!with(vec![[1032, 2002], [1058, 2002], [1058, 2002], [1058, 2030]]), "repeated corner");
        assert!(!with(vec![[1032, 2002], [1058, 2002], [1040, 2002], [1040, 2030]]), "fold");
        assert!(with(vec![[1032, 2002], [1040, 2002], [1058, 2002], [1040, 2030]]), "corner along a wall");
        // Its corners stand on the courtyard's west wall, half of it over the courtyard.
        assert!(!with(vec![[1020, 2011], [1022, 2012], [1020, 2013], [1018, 2012]]), "astride a wall");
        // Corners a cell apart along its north wall, then down its east one.
        let strip = |n: i32| with((0..n - 1).map(|i| [1000 + i.min(60), 2030 + (i - 60).max(0)]).chain([[1000, 2040]]).collect());
        assert!(strip(MAX_RING as i32) && !strip(MAX_RING as i32 + 1));

        assert!(!one(|t| t.tiers.clear()));
        assert!(!one(|t| t.tiers[0].parent = Some(0)) && !one(|t| t.tiers[0].ring = r([30, 0, 60, 40])));
        assert!(!one(|t| t.tiers[1].parent = None) && !one(|t| t.tiers[1].parent = Some(1)));
        assert!(!one(|t| t.tiers[1].parent = Some(3)) && !one(|t| t.tiers[1].parent = Some(usize::MAX)));
        assert!(!one(|t| {
            t.tiers.swap(1, 3);
            t.tiers[1].parent = Some(3);
        }), "listed before its parent");
        assert!(!one(|t| t.tiers[3].parent = Some(2)), "inside the root, outside its parent");
        assert!(!one(|t| t.tiers[2].ring = r([0, 20, 31, 40])), "over its sibling");
        assert!(!one(|t| t.tiers[2].ring = t.tiers[1].ring.clone()), "the same as its sibling");
        assert!(!one(|t| t.tiers[2].ring = r([32, 2, 40, 9])), "in its sibling");
        assert!(!one(|t| t.tiers[1].top = 40) && !one(|t| t.tiers[3].top = 200), "level with its parent");
        assert!(!one(|t| t.tiers[0].top = t.base));
        let stack = |n: i32| one(|t| {
            t.tiers.truncate(1);
            for i in 1..n {
                t.tiers.push(Tier { parent: Some(i as usize - 1), top: 40 + i, ring: r([30 + i, i, 60, 40 - i]) });
            }
        });
        assert!(stack(MAX_TIERS as i32) && !stack(MAX_TIERS as i32 + 1));
    }

    /// A chord between two of the parent's corners can leave it without crossing a wall.
    #[test]
    fn a_chord_over_a_notch_is_refused() {
        let notch = |ring: Vec<[i32; 2]>| {
            let root = vec![[0, 0, 1], [20, 10, 1], [40, 0, 1], [40, 40, 1], [0, 40, 5]];
            let tiers = vec![Tier { parent: None, top: 30, ring: vec![] }, Tier { parent: Some(0), top: 60, ring }];
            encode_towers(&[Tower { key: record::key([0, 0], [40, 40]), base: 0, root, tiers }]).is_some()
        };
        assert!(!notch(vec![[0, 0], [40, 0], [40, 40], [0, 40]]));
        assert!(!notch(vec![[0, 0], [40, 0], [20, 10]]), "the notch itself");
        assert!(notch(vec![[0, 0], [20, 10], [40, 0], [40, 40], [0, 40]]) && notch(vec![[0, 10], [40, 10], [40, 40], [0, 40]]));
    }

    #[test]
    fn heights_and_cores_must_be_plausible() {
        for (base, top, fits) in [
            (*FEET.start(), 0, true), (*FEET.start() - 1, 0, false), (*FEET.end(), 5001, true), (*FEET.end() + 1, 5002, false),
            (0, 4096, true), (0, 4097, false), (0, 0, false), (10, 9, false),
            (i32::MIN, i32::MAX, false), (i32::MAX, i32::MIN, false), (0, i32::MAX, false), (5000, i32::MIN, false),
        ] {
            assert_eq!(one(|t| (t.base, t.tiers) = (base, vec![Tier { parent: None, top, ring: vec![] }])), fits, "tower {base} {top}");
            assert_eq!(encode_plans(&[PlanRecord { floor: base, roof: top, ..plans()[0] }]).is_some(), fits, "plan {base} {top}");
        }
        let core = |x, z| {
            let plan = PlanRecord { key: record::key([5, 5], [65, 45]), core: Some([x, z]), ..plans()[0] };
            encode_plans(&[plan]).is_some()
        };
        assert!(core(5, 5) && core(64, 44));
        assert!(!core(65, 44) && !core(64, 45) && !core(4, 5) && !core(5, 4) && !core(i32::MIN, i32::MAX));
    }

    #[test]
    fn an_outline_reads_corners_rings_and_street_bits_in_order() {
        let verts = block(502_276, 666_151);
        let told = outline(&verts);
        // Pinned: offline writers and old files hold these numbers.
        assert_eq!(outline(&[]), 0xcbf2_9ce4_8422_2325);
        assert_eq!(outline(&[[1, -2, 3], [i32::MAX, i32::MIN, 0]]), 0x336e_ed29_a5e2_4502);

        let changed = |change: fn(&mut Vec<[i32; 3]>)| {
            let mut v = verts.clone();
            change(&mut v);
            outline(&v) != told
        };
        assert!(!changed(|v| v.iter_mut().for_each(|c| c[2] |= !7)), "eaves, cornices and paint");
        assert!(!changed(|v| v[9][2] &= !4), "the last ring ends by itself");
        assert!(changed(|v| v[5][2] &= !4), "an inner ring does not");
        assert!(changed(|v| v[1][2] ^= 1) && changed(|v| v[1][2] ^= 2));
        assert!(changed(|v| v[2][0] += 1) && changed(|v| v[2][1] -= 1));
        assert!(changed(|v| v[..5].rotate_left(1)) && changed(|v| v.swap(0, 1)));
        assert!(changed(|v| { v.remove(3); }) && changed(|v| { v.remove(1); }), "repeated and in-line corners count");
    }
}
