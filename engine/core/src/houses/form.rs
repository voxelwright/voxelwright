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

pub fn encode<'a>(forms: impl Iterator<Item = (u32, &'a Form)>) -> Vec<u8> {
    let told: Vec<Vec<u8>> = forms.map(|(house, form)| form.encode(house)).collect();
    let mut out = b"HSV1".to_vec();
    out.extend((told.len() as u32).to_le_bytes());
    out.extend(told.into_iter().flatten());
    out
}
