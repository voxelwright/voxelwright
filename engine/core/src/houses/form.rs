//! What a survey tells of a building that is more than a plain lot (`HSV1`, behind the houses in their pack): the outline it
//! stands on, and the upright masses it is made of. A style designs the building; these are only its measure.
//!
//! ```text
//! 'HSV1'  u32 forms
//! form    u32 which house   u16 storeys (0: by the style)
//!         u16 storey, street storey, bay (cm; 0: by the style)   u8 glass, frame, accent (0: by the style)   u8 variant
//!         u8 rings   u8 volumes
//! ring    u8 loops, then of each: u8 corners, then of each corner
//!         i16 a, o (quarter cells)   i16 ground (cm over the foot)   u16 blind (dm over the foot) | street << 15
//! volume  u8 ring   u8 use   i16 top (dm over the foot)
//! ```
//! The first ring is the outline. A loop runs with the building on the side `o` grows to where `a` does, its courts the other
//! way about. What a corner says of the ground, the neighbour and the street holds for the wall from it to the next.

use super::heads::{Head, Roofs};
use super::record::{BACK, FRONT, LEFT, RIGHT, Site};

pub const MOST_CORNERS: usize = 160;
pub const MOST_VOLUMES: usize = 24;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Corner {
    /// Quarter cells of the house's frame.
    pub at: [i16; 2],
    /// The ground there, cm over the foot.
    pub ground: i16,
    /// How high a neighbour stands against the wall from here, dm over the foot.
    pub blind: u16,
    /// Whether that wall is on a street.
    pub street: bool,
}

/// One wall of a ring: from its corner along `way`, the building on its `inward` side.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Edge {
    pub from: [f32; 2],
    pub way: [f32; 2],
    pub inward: [f32; 2],
    pub long: f32,
    /// The ground at its two ends, quarter cells.
    pub ground: [f32; 2],
    pub blind: f32,
    pub street: bool,
    /// How far it turns at its two ends, as the sine: over 0 where the building's corner stands out.
    pub turns: [f32; 2],
}

impl Edge {
    pub fn at(&self, t: f32) -> [f32; 2] {
        [self.from[0] + self.way[0] * t, self.from[1] + self.way[1] * t]
    }

    pub fn ground_at(&self, t: f32) -> f32 {
        self.ground[0] + (self.ground[1] - self.ground[0]) * (t / self.long).clamp(0.0, 1.0)
    }
}

/// An outline and its courts.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ring {
    pub loops: Vec<Vec<Corner>>,
    /// Every side: from, to, and one over its length squared.
    sides: Vec<[f32; 5]>,
}

impl Ring {
    /// None where it is no outline: under three corners to a loop, or a side of no length.
    pub fn new(mut loops: Vec<Vec<Corner>>) -> Option<Self> {
        if loops.is_empty() || loops.iter().map(Vec::len).sum::<usize>() > MOST_CORNERS {
            return None;
        }
        let mut sides = Vec::new();
        for (n, corners) in loops.iter_mut().enumerate() {
            if corners.len() < 3 {
                return None;
            }
            let area: i64 = turns(corners).map(|(p, q)| i64::from(p.at[0]) * i64::from(q.at[1]) - i64::from(q.at[0]) * i64::from(p.at[1])).sum();
            if area == 0 || (area > 0) != (n == 0) {
                return None;
            }
            for (p, q) in turns(corners) {
                let ([a, o], [b, e]) = (p.at.map(f32::from), q.at.map(f32::from));
                let long = (b - a).powi(2) + (e - o).powi(2);
                if long == 0.0 {
                    return None;
                }
                sides.push([a, o, b, e, 1.0 / long]);
            }
        }
        Some(Self { loops, sides })
    }

    /// How far inside it a place is; less than 0 outside.
    #[inline]
    pub fn deep(&self, a: f32, o: f32) -> f32 {
        let mut near = f32::INFINITY;
        let mut within = false;
        for &[a0, o0, a1, o1, over] in &self.sides {
            let (da, d_o) = (a1 - a0, o1 - o0);
            let t = (((a - a0) * da + (o - o0) * d_o) * over).clamp(0.0, 1.0);
            near = near.min((a - a0 - da * t).powi(2) + (o - o0 - d_o * t).powi(2));
            if (o0 > o) != (o1 > o) && a < a0 + da * (o - o0) / d_o {
                within = !within;
            }
        }
        if within { near.sqrt() } else { -near.sqrt() }
    }

    pub fn holds(&self, [a, o]: [f32; 2]) -> bool {
        self.deep(a, o) > 0.0
    }

    pub fn bounds(&self) -> ([i16; 2], [i16; 2]) {
        self.loops.iter().flatten().fold(([i16::MAX; 2], [i16::MIN; 2]), |(lo, hi), c| {
            ([lo[0].min(c.at[0]), lo[1].min(c.at[1])], [hi[0].max(c.at[0]), hi[1].max(c.at[1])])
        })
    }

    /// Square quarter cells, courts taken off.
    pub fn area(&self) -> f32 {
        self.sides.iter().map(|&[a, o, b, e, _]| a * e - b * o).sum::<f32>() * 0.5
    }

    pub fn edges(&self) -> Vec<Edge> {
        let mut out = Vec::with_capacity(self.sides.len());
        for corners in &self.loops {
            let n = corners.len();
            let way = |i: usize| {
                let ([a, o], [b, e]) = (corners[i % n].at.map(f32::from), corners[(i + 1) % n].at.map(f32::from));
                let long = (b - a).hypot(e - o);
                ([(b - a) / long, (e - o) / long], long)
            };
            for (i, c) in corners.iter().enumerate() {
                let ((own, long), (last, _), (next, _)) = (way(i), way(i + n - 1), way(i + 1));
                let turn = |p: [f32; 2], q: [f32; 2]| p[0] * q[1] - p[1] * q[0];
                out.push(Edge {
                    from: c.at.map(f32::from),
                    way: own,
                    inward: [-own[1], own[0]],
                    long,
                    ground: [c.ground, corners[(i + 1) % n].ground].map(|g| f32::from(g) * 0.4),
                    blind: f32::from(c.blind) * 4.0,
                    street: c.street,
                    turns: [turn(last, own), turn(own, next)],
                });
            }
        }
        out
    }

    /// How far along a side, for each step in from it, it meets the next one at its two ends when both are moved in.
    pub fn meets(&self, e: &Edge) -> [f32; 2] {
        let near = |p: [f32; 2], q: [f32; 2]| (p[0] - q[0]).abs() + (p[1] - q[1]).abs() < 1.0;
        let slip = |p: [f32; 2], q: [f32; 2]| {
            let cross = p[0] * q[1] - p[1] * q[0];
            if cross.abs() < 0.05 { 0.0 } else { ((1.0 - (p[0] * q[0] + p[1] * q[1])) / cross).clamp(-3.0, 3.0) }
        };
        let edges = self.edges();
        let last = edges.iter().find(|l| near(l.at(l.long), e.from)).map_or(0.0, |l| slip(l.way, e.way));
        let next = edges.iter().find(|n| near(n.from, e.at(e.long))).map_or(0.0, |n| slip(e.way, n.way));
        [last, next]
    }

    /// The same ring drawn in by `by` on every side, or let out where that is less than 0. None where nothing is left of it.
    pub fn inset(&self, by: f32) -> Option<Self> {
        let edges = self.edges();
        let mut at = 0;
        let mut loops = Vec::new();
        for corners in &self.loops {
            let n = corners.len();
            let own = &edges[at..at + n];
            at += n;
            loops.push((0..n).map(|i| {
                let (e, f) = (&own[(i + n - 1) % n], &own[i]);
                // Where the two sides meet once both are moved in.
                let cross = e.way[0] * f.way[1] - e.way[1] * f.way[0];
                let slip = if cross.abs() < 0.05 { 0.0 } else { (1.0 - (e.way[0] * f.way[0] + e.way[1] * f.way[1])) / cross };
                let slip = slip.clamp(-3.0, 3.0);
                Corner { at: [0, 1].map(|k| (f.from[k] + (f.inward[k] + f.way[k] * slip) * by).round().clamp(-32_000.0, 32_000.0) as i16), ..corners[i] }
            }).collect());
        }
        let ring = Self::new(loops)?;
        // A side that has turned about has met the one across from it.
        let sound = by <= 0.0 || edges.iter().zip(ring.edges()).all(|(a, b)| a.way[0] * b.way[0] + a.way[1] * b.way[1] > 0.0);
        sound.then_some(ring)
    }

    pub fn heap_bytes(&self) -> usize {
        self.sides.capacity() * size_of::<[f32; 5]>() + self.loops.iter().map(|l| l.capacity() * size_of::<Corner>()).sum::<usize>()
    }
}

fn turns(corners: &[Corner]) -> impl Iterator<Item = (&Corner, &Corner)> {
    corners.iter().zip(corners.iter().cycle().skip(1))
}

/// What a mass is for.
#[repr(u8)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Use {
    /// Storeys with people in them.
    #[default]
    Rooms = 0,
    /// Machines on a roof, behind walls with no windows.
    Plant = 1,
    /// A mast or a chimney.
    Mast = 2,
}

/// An upright mass from the ground to `top`. Where two of them share ground the higher one is seen over the lower.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Volume {
    pub ring: u8,
    pub usage: Use,
    /// dm over the foot.
    pub top: i16,
}

/// What was seen or written down of its look: 0 leaves it to the style.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Look {
    pub storeys: u16,
    /// cm: a storey, the one at the street, and from window to window.
    pub storey: u16,
    pub street: u16,
    pub bay: u16,
    /// Swatches of the palette.
    pub glass: u8,
    pub frame: u8,
    pub accent: u8,
    /// Which of its style's designs it is.
    pub variant: u8,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Form {
    pub look: Look,
    pub rings: Vec<Ring>,
    pub volumes: Vec<Volume>,
}

impl Form {
    pub fn new(look: Look, rings: Vec<Ring>, volumes: Vec<Volume>) -> Option<Self> {
        let sound = !rings.is_empty() && !volumes.is_empty() && volumes.len() <= MOST_VOLUMES
            && volumes.iter().all(|v| usize::from(v.ring) < rings.len() && (10..=8000).contains(&v.top))
            && volumes.iter().any(|v| v.usage == Use::Rooms)
            && [look.glass, look.frame, look.accent].iter().all(|&c| c <= super::record::MAX_WALL_CI);
        sound.then_some(Self { look, rings, volumes })
    }

    /// The rectangle a record without a form stands on, as high as it says.
    pub fn plain(site: &Site, high: i16) -> Self {
        let (w, d) = (site.width, site.depth);
        let ground = |side: usize, t: i16| (site.ground(side, f32::from(t)) * 2.5) as i16;
        let corner = |a, o, side: usize, t: i16| Corner {
            at: [a, o], ground: ground(side, t), blind: if site.on_street(side) { 0 } else { (high / 4) as u16 }, street: site.on_street(side),
        };
        let outline = vec![corner(0, 0, FRONT, 0), corner(w, 0, RIGHT, 0), corner(w, d, BACK, w), corner(0, d, LEFT, d)];
        Self { look: Look::default(), rings: Ring::new(vec![outline]).into_iter().collect(), volumes: vec![Volume { ring: 0, usage: Use::Rooms, top: high / 4 }] }
    }

    pub fn encode(&self, house: u32) -> Vec<u8> {
        let mut out = house.to_le_bytes().to_vec();
        let l = &self.look;
        for v in [l.storeys, l.storey, l.street, l.bay] {
            out.extend(v.to_le_bytes());
        }
        out.extend([l.glass, l.frame, l.accent, l.variant, self.rings.len() as u8, self.volumes.len() as u8]);
        for ring in &self.rings {
            out.push(ring.loops.len() as u8);
            for corners in &ring.loops {
                out.push(corners.len() as u8);
                for c in corners {
                    for v in [c.at[0], c.at[1], c.ground] {
                        out.extend(v.to_le_bytes());
                    }
                    out.extend((c.blind.min(0x7FFF) | u16::from(c.street) << 15).to_le_bytes());
                }
            }
        }
        for v in &self.volumes {
            out.extend([v.ring, v.usage as u8]);
            out.extend(v.top.to_le_bytes());
        }
        out
    }

    fn read(from: &mut &[u8]) -> Option<(usize, Self)> {
        let house = u32::from_le_bytes(take(from)?) as usize;
        let mut long = || Some(u16::from_le_bytes(take(from)?));
        let [storeys, storey, street, bay] = [long()?, long()?, long()?, long()?];
        let [glass, frame, accent, variant, rings, volumes] = take(from)?;
        let mut all = Vec::with_capacity(usize::from(rings));
        for _ in 0..rings {
            let [loops] = take(from)?;
            let mut told = Vec::with_capacity(usize::from(loops));
            for _ in 0..loops {
                let [corners] = take(from)?;
                told.push((0..corners).map(|_| {
                    let mut v = || Some(i16::from_le_bytes(take(from)?));
                    let (at, ground, wall) = ([v()?, v()?], v()?, v()? as u16);
                    Some(Corner { at, ground, blind: wall & 0x7FFF, street: wall >> 15 != 0 })
                }).collect::<Option<Vec<_>>>()?);
            }
            all.push(Ring::new(told)?);
        }
        let volumes = (0..volumes).map(|_| {
            let [ring, usage] = take(from)?;
            let usage = match usage { 0 => Use::Rooms, 1 => Use::Plant, 2 => Use::Mast, _ => return None };
            Some(Volume { ring, usage, top: i16::from_le_bytes(take(from)?) })
        }).collect::<Option<Vec<_>>>()?;
        Some((house, Self::new(Look { storeys, storey, street, bay, glass, frame, accent, variant }, all, volumes)?))
    }

    pub fn heap_bytes(&self) -> usize {
        self.rings.iter().map(Ring::heap_bytes).sum::<usize>() + self.rings.capacity() * size_of::<Ring>() + self.volumes.capacity() * size_of::<Volume>()
    }
}

fn take<const N: usize>(from: &mut &[u8]) -> Option<[u8; N]> {
    let (head, rest) = from.split_first_chunk::<N>()?;
    *from = rest;
    Some(*head)
}

/// The forms of a section at the start of `bytes`, each with the number of its house, and what is behind them.
pub fn decode_prefix(bytes: &[u8]) -> Option<(Vec<(usize, Form)>, &[u8])> {
    let mut rest = bytes.strip_prefix(b"HSV1")?;
    let n = u32::from_le_bytes(take(&mut rest)?) as usize;
    if n > super::record::MAX_HOUSES {
        return None;
    }
    let mut forms = Vec::with_capacity(n.min(rest.len() / 16));
    for _ in 0..n {
        let form = Form::read(&mut rest)?;
        if forms.last().is_some_and(|(last, _)| *last >= form.0) {
            return None;
        }
        forms.push(form);
    }
    Some((forms, rest))
}

/// Validates an `HSV1` section in place without decoding `Form`/`Ring` allocations, returning
/// sorted `(house_idx, byte_offset_from_section_start)` pairs, total section byte length, and trailing bytes.
pub(crate) fn validate_and_index(bytes: &[u8]) -> Option<(Vec<(u32, u32)>, usize, &[u8])> {
    let base = bytes.as_ptr() as usize;
    let mut rest = bytes.strip_prefix(b"HSV1")?;
    let n = u32::from_le_bytes(take(&mut rest)?) as usize;
    if n > super::record::MAX_HOUSES {
        return None;
    }
    let mut index = Vec::with_capacity(n.min(rest.len() / 16));
    let mut prev_house: Option<u32> = None;
    for _ in 0..n {
        let off = (rest.as_ptr() as usize) - base;
        let off_u32 = u32::try_from(off).ok()?;
        let house = u32::from_le_bytes(take(&mut rest)?);
        if prev_house.is_some_and(|last| last >= house) {
            return None;
        }
        prev_house = Some(house);
        // storeys, storey, street, bay (8 bytes)
        let _look_u16: [u8; 8] = take(&mut rest)?;
        let [glass, frame, accent, _variant, rings, volumes] = take(&mut rest)?;
        if rings == 0
            || volumes == 0
            || usize::from(volumes) > MOST_VOLUMES
            || glass > super::record::MAX_WALL_CI
            || frame > super::record::MAX_WALL_CI
            || accent > super::record::MAX_WALL_CI
        {
            return None;
        }
        for _ in 0..rings {
            let [loops] = take(&mut rest)?;
            if loops == 0 {
                return None;
            }
            let mut total_corners = 0usize;
            for loop_idx in 0..loops {
                let [corners] = take(&mut rest)?;
                let c_n = usize::from(corners);
                if c_n < 3 {
                    return None;
                }
                total_corners += c_n;
                if total_corners > MOST_CORNERS {
                    return None;
                }
                let byte_len = c_n * 8;
                let (raw_corners, next) = rest.split_at_checked(byte_len)?;
                rest = next;
                let mut area: i64 = 0;
                let corner_at = |ci: usize| -> [i16; 2] {
                    let o = ci * 8;
                    [
                        i16::from_le_bytes([raw_corners[o], raw_corners[o + 1]]),
                        i16::from_le_bytes([raw_corners[o + 2], raw_corners[o + 3]]),
                    ]
                };
                let first = corner_at(0);
                let mut prev = first;
                for ci in 1..c_n {
                    let cur = corner_at(ci);
                    if prev == cur {
                        return None;
                    }
                    area += i64::from(prev[0]) * i64::from(cur[1]) - i64::from(cur[0]) * i64::from(prev[1]);
                    prev = cur;
                }
                if prev == first {
                    return None;
                }
                area += i64::from(prev[0]) * i64::from(first[1]) - i64::from(first[0]) * i64::from(prev[1]);
                if area == 0 || (area > 0) != (loop_idx == 0) {
                    return None;
                }
            }
        }
        let mut any_rooms = false;
        for _ in 0..volumes {
            let [ring, usage] = take(&mut rest)?;
            let top = i16::from_le_bytes(take(&mut rest)?);
            if usage > 2 || ring >= rings || !(10..=8000).contains(&top) {
                return None;
            }
            if usage == 0 {
                any_rooms = true;
            }
        }
        if !any_rooms {
            return None;
        }
        index.push((house, off_u32));
    }
    let section_len = bytes.len() - rest.len();
    Some((index, section_len, rest))
}

/// Decodes one `Form` from its validated byte offset inside an `HSV1` section.
pub(crate) fn decode_at(hsv_section: &[u8], off: u32) -> Option<(usize, Form)> {
    let mut slice = hsv_section.get(off as usize..)?;
    Form::read(&mut slice)
}

/// Scans all corners of all rings of the form at `off` without allocating, returning `([min_a, min_o], [max_a, max_o])`.
pub(crate) fn raw_bounds(hsv_section: &[u8], off: u32) -> Option<([i16; 2], [i16; 2])> {
    let mut rest = hsv_section.get(off as usize..)?;
    // house (4) + 4*u16 (8) + glass,frame,accent,variant (4) = 16 bytes
    let _head: [u8; 16] = take(&mut rest)?;
    let [rings, _volumes] = take(&mut rest)?;
    let (mut lo, mut hi) = ([i16::MAX; 2], [i16::MIN; 2]);
    for _ in 0..rings {
        let [loops] = take(&mut rest)?;
        for _ in 0..loops {
            let [corners] = take(&mut rest)?;
            let byte_len = usize::from(corners) * 8;
            let (raw, next) = rest.split_at_checked(byte_len)?;
            rest = next;
            for c in raw.as_chunks::<8>().0 {
                let a = i16::from_le_bytes([c[0], c[1]]);
                let o = i16::from_le_bytes([c[2], c[3]]);
                lo[0] = lo[0].min(a);
                lo[1] = lo[1].min(o);
                hi[0] = hi[0].max(a);
                hi[1] = hi[1].max(o);
            }
        }
    }
    Some((lo, hi))
}

/// Evaluates `Ring::deep(a, o)` directly on ring 0's raw bytes at `off` with zero allocations.
pub(crate) fn raw_deep_ring0(hsv_section: &[u8], off: u32, a: f32, o: f32) -> Option<f32> {
    let mut rest = hsv_section.get(off as usize..)?;
    let _head: [u8; 16] = take(&mut rest)?;
    let [rings, _volumes] = take(&mut rest)?;
    if rings == 0 {
        return None;
    }
    let [loops] = take(&mut rest)?;
    let mut near = f32::INFINITY;
    let mut within = false;
    for _ in 0..loops {
        let [corners] = take(&mut rest)?;
        let c_n = usize::from(corners);
        let (raw, next) = rest.split_at_checked(c_n * 8)?;
        rest = next;
        let corner_f = |ci: usize| -> (f32, f32) {
            let k = ci * 8;
            (
                f32::from(i16::from_le_bytes([raw[k], raw[k + 1]])),
                f32::from(i16::from_le_bytes([raw[k + 2], raw[k + 3]])),
            )
        };
        let (fa, fo) = corner_f(0);
        let (mut a0, mut o0) = (fa, fo);
        for ci in 1..=c_n {
            let (a1, o1) = if ci < c_n { corner_f(ci) } else { (fa, fo) };
            let (da, d_o) = (a1 - a0, o1 - o0);
            let over = 1.0 / (da * da + d_o * d_o);
            let t = (((a - a0) * da + (o - o0) * d_o) * over).clamp(0.0, 1.0);
            near = near.min((a - a0 - da * t).powi(2) + (o - o0 - d_o * t).powi(2));
            if (o0 > o) != (o1 > o) && a < a0 + da * (o - o0) / d_o {
                within = !within;
            }
            a0 = a1;
            o0 = o1;
        }
    }
    Some(if within { near.sqrt() } else { -near.sqrt() })
}

/// Emits `Site::lot_lines` for ring 0 directly into `out` from raw `HSV1` bytes (zero `Form`/`Vec` allocs).
pub(crate) fn raw_ring0_lot_lines_into(
    hsv_section: &[u8],
    offset: u32,
    corner: [i32; 2],
    turn: i32,
    out: &mut Vec<super::record::LotLine>,
) -> bool {
    let Some(mut rest) = hsv_section.get(offset as usize..) else { return false };
    let Some(_head) = take::<16>(&mut rest) else { return false };
    let Some([rings, _volumes]) = take::<2>(&mut rest) else { return false };
    if rings == 0 {
        return false;
    }
    let Some([loops]) = take::<1>(&mut rest) else { return false };
    let (s, c) = (turn as f32 * 1e-6).sin_cos();
    let (along, back) = ([c, s], [-s, c]);
    let at = |a: f32, o: f32| [0, 1].map(|i| corner[i] as f32 * 0.1 + along[i] * a + back[i] * o);
    let turned = |v: [f32; 2]| [0, 1].map(|i| along[i] * v[0] + back[i] * v[1]);
    out.clear();
    for _ in 0..loops {
        let Some([corners]) = take::<1>(&mut rest) else { out.clear(); return false };
        let c_n = usize::from(corners);
        let Some((raw, next)) = rest.split_at_checked(c_n * 8) else { out.clear(); return false };
        rest = next;
        out.reserve(c_n);
        let pt = |ci: usize| -> ([f32; 2], bool) {
            let k = ci * 8;
            let a = f32::from(i16::from_le_bytes([raw[k], raw[k + 1]]));
            let o = f32::from(i16::from_le_bytes([raw[k + 2], raw[k + 3]]));
            let wall = u16::from_le_bytes([raw[k + 6], raw[k + 7]]);
            ([a, o], wall >> 15 != 0)
        };
        for i in 0..c_n {
            let ([a, o], street) = pt(i);
            let ([b, e], _) = pt((i + 1) % c_n);
            let long = (b - a).hypot(e - o);
            let own = [(b - a) / long, (e - o) / long];
            let inward = [-own[1], own[0]];
            out.push(super::record::LotLine {
                from: at(a * 0.25, o * 0.25),
                way: turned(own),
                inward: turned(inward),
                long: long * 0.25,
                street,
            });
        }
    }
    true
}

/// Evaluates `Ring::deep(a, o)` on a single raw ring byte slice (starting at `loops: u8`), zero allocations.
fn raw_deep_ring_slice(mut rest: &[u8], a: f32, o: f32) -> Option<f32> {
    let [loops] = take(&mut rest)?;
    let mut near = f32::INFINITY;
    let mut within = false;
    for _ in 0..loops {
        let [corners] = take(&mut rest)?;
        let c_n = usize::from(corners);
        let (raw, next) = rest.split_at_checked(c_n * 8)?;
        rest = next;
        let corner_f = |ci: usize| -> (f32, f32) {
            let k = ci * 8;
            (
                f32::from(i16::from_le_bytes([raw[k], raw[k + 1]])),
                f32::from(i16::from_le_bytes([raw[k + 2], raw[k + 3]])),
            )
        };
        let (fa, fo) = corner_f(0);
        let (mut a0, mut o0) = (fa, fo);
        for ci in 1..=c_n {
            let (a1, o1) = if ci < c_n { corner_f(ci) } else { (fa, fo) };
            let (da, d_o) = (a1 - a0, o1 - o0);
            let over = 1.0 / (da * da + d_o * d_o);
            let t = (((a - a0) * da + (o - o0) * d_o) * over).clamp(0.0, 1.0);
            near = near.min((a - a0 - da * t).powi(2) + (o - o0 - d_o * t).powi(2));
            if (o0 > o) != (o1 > o) && a < a0 + da * (o - o0) / d_o {
                within = !within;
            }
            a0 = a1;
            o0 = o1;
        }
    }
    Some(if within { near.sqrt() } else { -near.sqrt() })
}

/// True when every corner of `ring_slice` lies within `flush_q` quarter cells of `under_slice` (matches `general.rs`).
fn raw_ring_over(ring_slice: &[u8], under_slice: &[u8], flush_q: f32) -> bool {
    let mut rest = ring_slice;
    let Some([loops]) = take::<1>(&mut rest) else { return false };
    for _ in 0..loops {
        let Some([corners]) = take::<1>(&mut rest) else { return false };
        let c_n = usize::from(corners);
        let Some((raw, next)) = rest.split_at_checked(c_n * 8) else { return false };
        rest = next;
        for c in raw.as_chunks::<8>().0 {
            let a = f32::from(i16::from_le_bytes([c[0], c[1]]));
            let o = f32::from(i16::from_le_bytes([c[2], c[3]]));
            if raw_deep_ring_slice(under_slice, a, o).is_none_or(|d| d <= -flush_q) {
                return false;
            }
        }
    }
    true
}

/// One outer wall or slope of a roof, for the page to draw whole where the world's cells are great: its middle from the corner of a
/// field, half its length (10 cm cells), which way it faces, from what height to what (10 cm over the sea), and what it is:
/// - `slope == 0.0`: a wall with a flat parapet that ends at `top`.
/// - `slope == -1.0`: one that ends in a cornice, a gable or an eave.
/// - `slope <= -4.0`: either of those two, and where its uprights stand (`general::Bars::code`).
/// - `slope > 0.0`: a roof that rises inward from `base` at the eave to `top`, this much for each cell in (100 more: in tiles).
#[derive(Clone, Copy, Debug)]
pub(crate) struct FarWall {
    pub x: f32,
    pub z: f32,
    pub half: f32,
    pub n: [f32; 2],
    pub base: f32,
    pub top: f32,
    pub slope: f32,
    /// What the page draws on it for itself (`general::Lines`).
    pub lines: Option<[f32; super::general::LINES]>,
    /// The box the page draws at its top, or the machine that this is and no wall.
    pub head: Option<Head>,
}

impl FarWall {
    #[allow(clippy::too_many_arguments)]
    pub fn new(x: f32, z: f32, half: f32, n: [f32; 2], base: f32, top: f32, slope: f32) -> Self {
        Self { x, z, half, n, base, top, slope, lines: None, head: None }
    }
}

/// Emits every outer wall (and hipped roof slope) of every non-mast volume of an `HSV1` form directly from raw bytes
/// (zero heap allocations), in 10 cm world cells relative to `field_corner` in XZ.
#[allow(clippy::too_many_arguments)]
pub(crate) fn raw_volume_walls(
    hsv_section: &[u8],
    offset: u32,
    corner: [i32; 2],
    turn: i32,
    foot: i32,
    style: u8,
    trade: u8,
    seed: u32,
    field_corner: [i32; 2],
    min_len: f32,
    bars: Option<&super::general::Bars>,
    roofs: Option<&Roofs>,
    mut emit: impl FnMut(FarWall),
) -> bool {
    let Some(mut rest) = hsv_section.get(offset as usize..) else { return false };
    let Some(head) = take::<16>(&mut rest) else { return false };
    let variant = head[15];
    let Some([rings_u8, vols_u8]) = take::<2>(&mut rest) else { return false };
    let (rings_n, vols_n) = (usize::from(rings_u8), usize::from(vols_u8));
    if rings_n == 0 || rings_n > 64 || vols_n == 0 || vols_n > MOST_VOLUMES {
        return false;
    }
    let mut ring_spans = [(0usize, 0usize); 64];
    let mut min_ground_cm = 0i16;
    let mut ring0_loops = 0u8;
    let mut ring0_edges = 0usize;
    let mut ring0_area = 0.0f32;
    let mut ring0_perim = 0.0f32;
    for (ri, span) in ring_spans[..rings_n].iter_mut().enumerate() {
        let start = hsv_section.len() - rest.len();
        let Some([loops]) = take::<1>(&mut rest) else { return false };
        if ri == 0 {
            ring0_loops = loops;
        }
        for _ in 0..loops {
            let Some([corners]) = take::<1>(&mut rest) else { return false };
            let c_n = usize::from(corners);
            let Some((raw, next)) = rest.split_at_checked(c_n * 8) else { return false };
            rest = next;
            if ri == 0 {
                ring0_edges += c_n;
                for ci in 0..c_n {
                    let k = ci * 8;
                    let a0 = f32::from(i16::from_le_bytes([raw[k], raw[k + 1]]));
                    let o0 = f32::from(i16::from_le_bytes([raw[k + 2], raw[k + 3]]));
                    let g = i16::from_le_bytes([raw[k + 4], raw[k + 5]]);
                    min_ground_cm = min_ground_cm.min(g);
                    let kn = ((ci + 1) % c_n) * 8;
                    let a1 = f32::from(i16::from_le_bytes([raw[kn], raw[kn + 1]]));
                    let o1 = f32::from(i16::from_le_bytes([raw[kn + 2], raw[kn + 3]]));
                    ring0_area += a0 * o1 - a1 * o0;
                    ring0_perim += (a1 - a0).hypot(o1 - o0);
                }
            }
        }
        let end = hsv_section.len() - rest.len();
        *span = (start, end);
    }
    ring0_area *= 0.5;
    // (ring, usage, top_dm)
    let mut vols = [(0u8, 0u8, 0i16); MOST_VOLUMES];
    let mut max_any_top = 0i16;
    for v in &mut vols[..vols_n] {
        let Some([ring, usage]) = take::<2>(&mut rest) else { return false };
        let Some(top_b) = take::<2>(&mut rest) else { return false };
        if usize::from(ring) >= rings_n {
            return false;
        }
        let top_v = i16::from_le_bytes(top_b);
        max_any_top = max_any_top.max(top_v);
        *v = (ring, usage, top_v);
    }
    vols[..vols_n].sort_unstable_by_key(|&(_, usage, top)| (top, usage));

    let ground_foot = i32::from(min_ground_cm.min(0)) / 10 - 12;
    let mut vols_foot = [0i32; MOST_VOLUMES];
    let mut vols_top = [0i32; MOST_VOLUMES];
    // (The same to a quarter cell, which is what is drawn.)
    let mut vols_top_q = [0i32; MOST_VOLUMES];
    let mut max_rooms_top = i32::MIN;
    for i in 0..vols_n {
        let (ring_i, usage_i, top_i) = vols[i];
        let mut top_dm = i32::from(top_i);
        let mut top_q = top_dm * 4;
        if usage_i == 0 && let Some(b) = bars {
            // (Its deck is at a floor, whatever the survey has.)
            (top_dm, top_q) = (b.deck(top_dm), b.deck_q(top_dm));
        }
        if usage_i == 2 {
            vols_foot[i] = ground_foot;
            vols_top[i] = top_dm;
            vols_top_q[i] = top_q;
            continue;
        }
        let (rs, re) = ring_spans[usize::from(ring_i)];
        let ring_slice = &hsv_section[rs..re];
        let mut best_foot: Option<i32> = None;
        let mut best_foot_q = 0;
        for j in 0..i {
            let (ring_j, usage_j, _) = vols[j];
            if usage_j == 2 || vols_top[j] >= top_dm {
                continue;
            }
            let supported = if ring_j == ring_i {
                true
            } else {
                let (us, ue) = ring_spans[usize::from(ring_j)];
                raw_ring_over(ring_slice, &hsv_section[us..ue], 10.0)
            };
            if supported {
                best_foot = Some(best_foot.map_or(vols_top[j], |p| p.max(vols_top[j])));
                best_foot_q = best_foot_q.max(vols_top_q[j]);
            }
        }
        let f_dm = best_foot.unwrap_or(ground_foot);
        if usage_i == 1 && f_dm > 0 {
            top_dm = top_dm.max(f_dm + 15);
            top_q = top_q.max(best_foot_q + 60);
        }
        if usage_i == 0 {
            max_rooms_top = max_rooms_top.max(top_dm);
        }
        vols_foot[i] = f_dm;
        vols_top[i] = top_dm;
        vols_top_q[i] = top_q;
    }

    // Exact crown & wall/tank classification matching `towers::design` and `general::is_wall` without allocating.
    let is_wall = ring0_area * 2.0 < ring0_perim * 48.0;
    let house_style = super::record::HouseStyle::from_u8(style).unwrap_or(super::record::HouseStyle::Edwardian);
    let house_trade = super::record::HouseTrade::from_u8(trade).unwrap_or(super::record::HouseTrade::Grocery);
    let ground_use = super::towers::ground_for(house_style, house_trade);
    let home = matches!(ground_use, super::towers::Ground::Home { .. });
    let is_tank = ground_use == super::towers::Ground::Works
        && ring0_loops == 1
        && ring0_edges >= 8
        && 4.0 * std::f32::consts::PI * ring0_area > 0.92 * ring0_perim * ring0_perim
        && max_any_top < 160;
    let choice = |what: u32| (crate::hash::hash(seed as i32, what as i32, 0x5EED) >> 8) as f32 / (1u32 << 24) as f32;
    use super::towers::Crown;
    let (top_crown, step_crown, sides_open) = if is_tank {
        (Crown::Parapet(12), Crown::Parapet(12), false)
    } else {
        match house_style {
            super::record::HouseStyle::Edwardian
            | super::record::HouseStyle::VictorianFlat
            | super::record::HouseStyle::StuccoApartment
            | super::record::HouseStyle::ModernFlat
                if home =>
            {
                let old = matches!(
                    house_style,
                    super::record::HouseStyle::VictorianFlat | super::record::HouseStyle::Edwardian
                );
                (if old { Crown::Cornice(18) } else { Crown::Parapet(18) }, Crown::Parapet(16), false)
            }
            super::record::HouseStyle::SteppedMasonry
            | super::record::HouseStyle::Edwardian
            | super::record::HouseStyle::VictorianFlat
            | super::record::HouseStyle::BrickCommercial
            | super::record::HouseStyle::StuccoApartment => {
                (Crown::Cornice(30), Crown::Cornice(12), false)
            }
            super::record::HouseStyle::PostwarGrid | super::record::HouseStyle::ModernFlat => {
                (Crown::Parapet(28), Crown::Parapet(28), true)
            }
            super::record::HouseStyle::DarkOffice => (Crown::Parapet(40), Crown::Parapet(30), true),
            super::record::HouseStyle::PostmodernStone => {
                let v = if variant != 0 { variant } else { 1 + (choice(62) * 2.0) as u8 };
                let c = if v == 1 {
                    Crown::Parapet(90)
                } else if choice(66) < 0.4 {
                    Crown::Hip(90, 260)
                } else {
                    Crown::Cornice(14)
                };
                (c, Crown::Parapet(34), true)
            }
            super::record::HouseStyle::GlassCurtain => (Crown::Screen(110), Crown::Parapet(40), true),
            super::record::HouseStyle::ResidentialSlab => (Crown::Parapet(40), Crown::Parapet(40), true),
            super::record::HouseStyle::Works => (Crown::Parapet(26), Crown::Parapet(20), false),
        }
    };

    let (s, c) = (turn as f32 * 1e-6).sin_cos();
    let (along, back) = ([c, s], [-s, c]);
    let ox = (corner[0] - field_corner[0] * 10) as f32 * 0.1;
    let oz = (corner[1] - field_corner[1] * 10) as f32 * 0.1;
    let lines = bars.and_then(|b| b.told(foot));

    // Emit each ring's merged vertical spans (with exact parapet/crown metadata) plus any hipped roof slopes.
    // Span tuple: (base_dm, top_dm, top_crown_kind: 0=flat parapet, 1=cornice on non-party, 2=hip, hip_pitch, hip_high_dm)
    for (ri, &(rs, re)) in ring_spans[..rings_n].iter().enumerate() {
        let mut spans = [(0.0f32, 0.0f32, 0u8, 0.0f32, 0.0f32); MOST_VOLUMES];
        let mut rooms = [false; MOST_VOLUMES];
        let mut heads = [None; MOST_VOLUMES];
        let mut span_n = 0usize;
        for i in 0..vols_n {
            let (ring_i, usage_i, _) = vols[i];
            if usize::from(ring_i) != ri || usage_i == 2 {
                continue;
            }
            let b_y = (foot + vols_foot[i]) as f32;
            let base_top = foot as f32 + vols_top_q[i] as f32 * 0.25;
            let crown = if vols_top[i] >= max_rooms_top { top_crown } else { step_crown };
            let head = roofs.filter(|_| !is_wall).and_then(|r| r.head((usage_i == 0).then_some(crown), vols_top[i] >= max_rooms_top));
            let (t_y, c_kind, hip_slope, hip_high) = if is_wall {
                (base_top, 0u8, 0.0, 0.0)
            } else if usage_i == 1 {
                (base_top + 2.0, 0u8, 0.0, 0.0) // plant parapet = 8 q = 2.0 dm
            } else {
                match crown {
                    Crown::Parapet(h) | Crown::Screen(h) => (base_top + f32::from(h) * 0.25, 0u8, 0.0, 0.0),
                    Crown::Cornice(_) => (base_top + 6.5, 1u8, 0.0, 0.0),
                    Crown::Hip(pitch, high) => (base_top, 2u8, f32::from(pitch) * 0.01, f32::from(high) * 0.25),
                }
            };
            if span_n > 0 && b_y <= spans[span_n - 1].1 + 1.0 {
                let last = &mut spans[span_n - 1];
                last.0 = last.0.min(b_y);
                rooms[span_n - 1] |= usage_i == 0;
                if t_y >= last.1 {
                    last.1 = t_y;
                    last.2 = c_kind;
                    last.3 = hip_slope;
                    last.4 = hip_high;
                    heads[span_n - 1] = head;
                }
            } else {
                spans[span_n] = (b_y, t_y, c_kind, hip_slope, hip_high);
                rooms[span_n] = usage_i == 0;
                heads[span_n] = head;
                span_n += 1;
            }
        }
        if span_n == 0 {
            continue;
        }
        let mut r_rest = &hsv_section[rs..re];
        let Some([loops]) = take::<1>(&mut r_rest) else { return false };
        for li in 0..loops {
            let Some([corners]) = take::<1>(&mut r_rest) else { return false };
            let c_n = usize::from(corners);
            let Some((raw, next)) = r_rest.split_at_checked(c_n * 8) else { return false };
            r_rest = next;
            let pt = |ci: usize| -> (f32, f32, bool, u16) {
                let k = ci * 8;
                let wall = u16::from_le_bytes([raw[k + 6], raw[k + 7]]);
                (
                    f32::from(i16::from_le_bytes([raw[k], raw[k + 1]])),
                    f32::from(i16::from_le_bytes([raw[k + 2], raw[k + 3]])),
                    wall >> 15 != 0,
                    wall & 0x7fff,
                )
            };
            for ci in 0..c_n {
                let (a0, o0, street, blind) = pt(ci);
                let (a1, o1, _, _) = pt((ci + 1) % c_n);
                let (da, d_o) = (a1 - a0, o1 - o0);
                let long_q = da.hypot(d_o);
                let long_dm = long_q * 0.25;
                if long_dm < min_len {
                    continue;
                }
                let inv = 1.0 / long_q;
                let (wx, wo) = (da * inv, d_o * inv);
                // `inward` is `[-wo, wx]` in `(a, o)`, so outward is `[wo, -wx]`.
                let n = [along[0] * wo - back[0] * wx, along[1] * wo - back[1] * wx];
                let (ma, mo) = ((a0 + a1) * 0.125, (o0 + o1) * 0.125);
                let mx = ox + along[0] * ma + back[0] * mo;
                let mz = oz + along[1] * ma + back[1] * mo;
                let half = long_dm * 0.5;
                let party = !street && !sides_open && blind > 0;
                for ((&(b_y, t_y, c_kind, hip_slope, hip_high), &rooms), head) in spans[..span_n].iter().zip(&rooms).zip(&heads).map(|((s, r), h)| ((s, r), *h)) {
                    let wall_flag = match c_kind {
                        0 => 0.0,
                        1 if party => 0.0,
                        _ => -1.0,
                    };
                    let code = bars.filter(|_| rooms && !party).and_then(|b| b.code([a0, o0], [a1, o1], wall_flag < 0.0));
                    emit(FarWall { lines: code.and(lines), head, ..FarWall::new(mx, mz, half, n, b_y, t_y, code.unwrap_or(wall_flag)) });
                    if c_kind == 2 && li == 0 && hip_slope > 0.0 && hip_high > 0.0 {
                        emit(FarWall::new(mx, mz, half, n, t_y, t_y + hip_high, hip_slope));
                    }
                }
            }
        }
    }
    if let Some(roofs) = roofs {
        roofs.stood(foot as f32, |a, o| (ox + along[0] * a + back[0] * o, oz + along[1] * a + back[1] * o), [along, back], emit);
    }
    true
}

pub fn encode<'a>(forms: impl Iterator<Item = (u32, &'a Form)>) -> Vec<u8> {
    let told: Vec<Vec<u8>> = forms.map(|(house, form)| form.encode(house)).collect();
    let mut out = b"HSV1".to_vec();
    out.extend((told.len() as u32).to_le_bytes());
    out.extend(told.into_iter().flatten());
    out
}
