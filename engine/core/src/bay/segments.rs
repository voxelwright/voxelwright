//! Private L0 frontage experiment. Keep the same optional tail on the cook
//! worker's output so every core reads the same directed intervals.
use super::{Building, Pack, Probe, frontage};

const ROW_BYTES: usize = 12 * 4;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub(super) enum Use {
    Fallback,
    Shop,
    Garage,
    Loading,
    Lobby,
    Home,
}

#[derive(Clone, Copy)]
pub(super) struct Segment {
    pub edge: usize,
    pub parent: i32,
    pub lo: i32,
    pub hi: i32,
    pub entrance: Option<i32>,
    pub grade: i32,
    pub usage: Use,
    pub category: u8,
    pub year: i32,
    pub land: u8,
    pub height: i32,
    pub confidence: u8,
    pub clipped: bool, // Any fitted display or reservation on this edge.
    pub display: Option<Display>,
    pub threshold: Option<Threshold>,
    pub family: Family,
}

#[derive(Clone, Copy)]
pub(super) struct Threshold {
    pub center: f32,
    pub half: f32,
    pub grade: i32,
}

impl Pack {
    pub(super) fn read_segments(&mut self, tail: &[u8]) -> Option<()> {
        self.segments.clear(); // BAYC packs may reuse an earlier allocation.
        if tail.is_empty() {
            return Some(());
        }
        if self.gstep != 10 || self.tstep != 5 || tail.get(..4)? != b"SFF1" {
            return None;
        }
        let count = u32::from_le_bytes(tail.get(4..8)?.try_into().ok()?) as usize;
        let rows = tail.get(8..)?;
        if count == 0 || count.checked_mul(ROW_BYTES)? != rows.len() {
            return None;
        }
        // Both cursors advance only. A segment must name a real edge of its
        // parent, even on the closing side of an inner ring.
        let mut buildings = self.buildings.iter();
        let mut end = 0;
        let mut parent = 0;
        // Bound the entire synchronous fit by the work of reading the tile's
        // raster and outlines. A per-shop limit alone allows many proposals
        // to rescan the same long ring before load can return.
        let mut work = self.class.len().checked_add(self.verts.len())?;
        let mut outline = 0;
        for row in rows.as_chunks::<ROW_BYTES>().0 {
            let word = |i: usize| i32::from_le_bytes([row[i], row[i + 1], row[i + 2], row[i + 3]]);
            let edge = usize::try_from(word(0)).ok()?;
            let (lo, hi, door) = (word(8), word(12), word(16));
            let len = *self.edge_len.get(edge)?;
            if !len.is_finite()
                || lo < 0
                || lo >= hi
                || hi > len.floor() as i32
                || (door != -1 && !(lo..hi).contains(&door))
                || self
                    .segments
                    .last()
                    .is_some_and(|p| edge < p.edge || (edge == p.edge && lo < p.hi))
            {
                return None;
            }
            while edge >= end {
                let b = buildings.next()?;
                // Cooked dimensions are unpacked i32s. The trial fits
                // sashes and samples grade during load, before any probe.
                if edge < b.first
                    || b.first < end
                    || !(20..=765).contains(&b.storey)
                    || !(16..=255).contains(&b.module)
                    || i16::try_from(b.base).is_err()
                    || i16::try_from(b.eave_med).is_err()
                    || b.seed > 255
                {
                    return None;
                }
                end = b.first.checked_add(b.count)?;
                outline = b.count;
                // The cook writes these exact floats. Check once per outline
                // before a cached length can control the pavement scan.
                if edge < end {
                    let walls = self.verts.get(b.first..end)?;
                    let cached = self.edge_len.get(b.first..end)?;
                    if self.cooked && super::wall_lengths(walls).ne(cached.iter().copied()) {
                        return None;
                    }
                    // A period alone can add coping to a previously bare
                    // building. Budget the outline test and window modules
                    // for every newly eligible street edge, once per building.
                    if !b.home && b.ground_floor != 1 && b.special == 0 && b.storey <= 60 {
                        for (wall, &length) in walls.iter().zip(cached) {
                            if wall[2] & 2 != 0 && length >= 1. {
                                let modules = (length / b.module as f32).floor().max(1.) as usize;
                                work = work.checked_sub(outline)?.checked_sub(modules)?;
                            }
                        }
                    }
                }
                parent = word(4);
            }
            if parent <= 0
                || word(4) != parent
                || i16::try_from(word(20)).is_err()
                || !(0..=22).contains(&word(28))
                || !(0..=9999).contains(&word(32))
                || !(0..=5).contains(&word(36))
                || !(0..=i16::MAX as i32).contains(&word(40))
                || !(0..=2).contains(&word(44))
            {
                return None;
            }
            let usage = match word(24) {
                0 => Use::Fallback,
                1 => Use::Shop,
                2 => Use::Garage,
                3 => Use::Loading,
                4 => Use::Lobby,
                5 => Use::Home,
                _ => return None,
            };
            // Charge each potential point-in-polygon or closing-edge lookup
            // by the size of its parent, plus the pavement scan for a shop.
            if usage == Use::Shop && word(44) != 0 {
                // A single tenant on a short commercial wall can inherit
                // its full width. A diagonal crosses at most two cells per
                // unit of distance, plus the two endpoints.
                let span = if frontage::sections(len) == 1.0 {
                    len.ceil() as usize
                } else {
                    (hi - lo) as usize
                };
                work = work
                    .checked_sub(outline)?
                    .checked_sub(span.checked_mul(2)?)?
                    .checked_sub(2)?;
            } else if matches!(usage, Use::Garage | Use::Home) && door != -1 {
                work = work.checked_sub(outline)?;
            }
            self.segments.push(Segment {
                edge,
                parent,
                lo,
                hi,
                entrance: (door != -1).then_some(door),
                grade: word(20),
                usage,
                category: word(28) as u8,
                year: word(32),
                land: word(36) as u8,
                height: word(40),
                confidence: word(44) as u8,
                clipped: false,
                display: None,
                threshold: None,
                family: Family::Legacy,
            });
        }
        Some(())
    }

    pub(super) fn segment_bytes(&self) -> usize {
        if self.segments.is_empty() {
            0
        } else {
            8 + self.segments.len() * ROW_BYTES
        }
    }

    pub(super) fn write_segments(&self, out: &mut Vec<u8>) {
        if self.segments.is_empty() {
            return;
        }
        out.extend(b"SFF1");
        out.extend((self.segments.len() as u32).to_le_bytes());
        for s in &self.segments {
            for word in [
                s.edge as i32,
                s.parent,
                s.lo,
                s.hi,
                s.entrance.unwrap_or(-1),
                s.grade,
                s.usage as i32,
                s.category.into(),
                s.year,
                s.land.into(),
                s.height,
                s.confidence.into(),
            ] {
                out.extend(word.to_le_bytes());
            }
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum Family {
    #[default]
    Legacy,
    Quiet,
    Victorian,
    Edwardian,
    Stucco,
    Masonry,
    Modern,
}

impl Family {
    /// Whether a string course runs along each upper floor.
    pub(super) fn belted(self) -> bool {
        !matches!(self, Family::Modern | Family::Masonry | Family::Quiet)
    }

    /// Whether the roof edge is a deep bracketed cornice, not a plain coping.
    pub(super) fn bracketed(self) -> bool {
        matches!(self, Family::Legacy | Family::Victorian)
    }

    // The building owns the period, even when a side has no shops. Use only
    // dimensions and evidence that are the same on both copies of a tile seam.
    fn fit(b: &Building, rows: &[Segment]) -> Self {
        // A gap can have a known parent and no tenant evidence. Never
        // let the arrival of a cafe change the storeys above it.
        let Some(s) = rows.first() else {
            return Self::Quiet;
        };
        // Landmark forms, tall halls and measured glazing already own
        // their section. Tenant metadata cannot redesign those walls.
        if b.special != 0 || b.storey > 60 || b.glass.is_some() {
            return Self::Legacy;
        }
        if !(35..=4000).contains(&s.height)
            || !(1850..=2026).contains(&s.year)
            || s.land == 0
            || rows
                .iter()
                .any(|r| (r.year, r.land, r.height) != (s.year, s.land, s.height))
        {
            return Self::Quiet;
        }
        let width = (0..2)
            .map(|i| b.high[i].abs_diff(b.low[i]))
            .min()
            .unwrap_or_default();
        match (s.land, s.year) {
            (1..=5, 1970..) if width >= 35 => Self::Modern,
            (3 | 4, ..=1969) if width >= 40 => Self::Masonry,
            (1 | 2, year)
                if b.home && (40..=300).contains(&width) && (50..=180).contains(&s.height) =>
            {
                match year {
                    ..=1905 => Self::Victorian,
                    1906..=1919 => Self::Edwardian,
                    1920..=1949 if s.height <= 130 => Self::Stucco,
                    _ => Self::Quiet,
                }
            }
            _ => Self::Quiet,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Display {
    pub lo: f32,
    pub hi: f32,
    pub entrance: Option<f32>, // measured from the fitted left pier
    pub canopy: bool,
}

#[cfg(test)]
thread_local! {
    pub(super) static CLIP_VISITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// The loader enforces sorted, non-overlapping raw intervals. Each probe
// searches for its own slice instead of rescanning a long wall.
fn intersecting(rows: &[Segment], left: f32, right: f32) -> &[Segment] {
    let first = rows.partition_point(|s| s.hi as f32 <= left);
    let rest = &rows[first..];
    &rest[..rest.partition_point(|s| (s.lo as f32) < right)]
}

pub(super) fn nearby(rows: &[Segment], long: f32, left: f32, right: f32) -> &[Segment] {
    // On a one-section wall only, a fitted shop can extend beyond its
    // raw interval. There are fewer than 75 cells on such a wall.
    if frontage::sections(long) == 1.0 {
        rows
    } else {
        intersecting(rows, left, right)
    }
}

// Keep the largest unclaimed piece of each existing commercial bay, using
// the same endpoints in the sampled wall and the street plane. A bay can
// keep one display. Thin remnants become piers instead of clipped doors.
pub(super) fn remaining(rows: &[Segment], left: f32, right: f32) -> Option<(f32, f32)> {
    let mut start = left;
    let mut best = (left, left);
    for s in intersecting(rows, left, right) {
        #[cfg(test)]
        CLIP_VISITS.set(CLIP_VISITS.get() + 1);
        if !s.replaces_run() || !s.overlaps(left, right) {
            continue;
        }
        let (end, resume) = s.span();
        if end - start > best.1 - best.0 {
            best = (start, end);
        }
        start = start.max(resume);
    }
    if right - start > best.1 - best.0 {
        best = (start, right);
    }
    (best.1 - best.0 >= 22.).then_some(best)
}

impl Segment {
    pub fn replaces_run(&self) -> bool {
        self.display.is_some()
            || matches!(
                self.usage,
                Use::Garage | Use::Loading | Use::Lobby | Use::Home
            )
    }

    // A reservation can cover a parcel with no known entrance. A located
    // threshold must still meet the walk immediately outside the actual door.
    fn fit_entry(&self, pack: &Pack, b: &Building) -> Option<Threshold> {
        let point = self.entrance?;
        let p = Probe {
            side: self.edge as u32,
            looks: pack.verts[self.edge][2],
            long: pack.edge_len[self.edge],
            ..Default::default()
        };
        let eave = super::street_faces::edge_eave(p.looks, b.eave_med);
        let (center, half, clearance) = match self.usage {
            Use::Home => {
                let spec = super::stoop_spec(b, &p, eave - b.base)?;
                (spec.center, spec.half_w + 2.5, frontage::STOOP_CLEARANCE)
            }
            Use::Garage if p.looks >> 24 & 4 != 0 => {
                let (u, half) = frontage::garage_span(p.long);
                (u, half, frontage::GARAGE_CLEARANCE)
            }
            _ => return None,
        };
        if !(self.lo as f32..self.hi as f32).contains(&center) {
            return None;
        }
        let (a, c) = frontage::wall_edge(pack, b, &p);
        let t = center / p.long;
        let axis = |i: usize| a[i] + ((c[i] - a[i]) as f32 * t).round() as i32;
        let walk = pack.ground(axis(0), axis(1));
        // Preserve the walk when a correction would bury the retained door
        // in the eave, even if the survey point is close to its centre.
        let grade = if (center - point as f32).abs() <= 1.
            && (walk - self.grade).abs() <= 6
            && eave - self.grade >= clearance
        {
            self.grade
        } else {
            walk
        };
        Some(Threshold {
            center,
            half,
            grade,
        })
    }

    // A lone shop can inherit a wider existing display. Subtract its
    // fitted extent everywhere, so it cannot also leave a second display.
    pub fn span(&self) -> (f32, f32) {
        self.display
            .map_or((self.lo as f32, self.hi as f32), |d| (d.lo, d.hi))
    }

    pub fn overlaps(&self, left: f32, right: f32) -> bool {
        let (lo, hi) = self.span();
        lo < right && hi > left
    }

    // Evaluate a proposal once, before it reaches either the cell generator
    // or the street planes. A missed reservation must never bisect an entry.
    fn fit_shop(&self, pack: &Pack, b: &Building, single: bool) -> Option<Display> {
        let side = self.edge;
        let long = pack.edge_len[side];
        let looks = pack.verts[side][2];
        let eave = super::street_faces::edge_eave(looks, b.eave_med);
        if self.usage != Use::Shop
            || self.confidence == 0
            || b.special != 0
            || b.storey > 60
            || looks & 3 != 3
            || self.hi - self.lo < 22
            // A display longer than the entire ground grid's diagonal
            // cannot have its pavement verified by this tile.
            || (self.hi - self.lo) as f32 > ((pack.gw - 1) * pack.gstep) as f32 * std::f32::consts::SQRT_2
            || eave < self.grade + 40
        {
            return None;
        }
        let mut p = Probe {
            side: side as u32,
            looks,
            long,
            ..Default::default()
        };
        if looks >> 24 & 8 != 0 {
            // front() still cuts a flat door on a wall too short for a stoop.
            let (center, half) = super::stoop_spec(b, &p, eave - b.base).map_or_else(
                || (frontage::paired_entry(long), frontage::ENTRY_HALF),
                |entry| (entry.center, entry.half_w + 3.65),
            );
            if self.overlaps(center - half, center + half) {
                return None;
            }
        }
        if looks >> 24 & 4 != 0 {
            let (u, half) = frontage::garage_span(long);
            if self.overlaps(u - half, u + half) {
                return None;
            }
        }
        p.along = frontage::garage_center(b, &p);
        if self.overlaps(p.along - 16., p.along + 16.)
            && frontage::house(pack, b, &p).garage.is_some()
        {
            return None;
        }
        let (a, c) = frontage::wall_edge(pack, b, &p);
        let dx = (c[0] - a[0]) as f32 / long;
        let dz = (c[1] - a[1]) as f32 / long;
        let point = |u: f32, d: f32| {
            (
                a[0] + (dx * u + dz * d).floor() as i32,
                a[1] + (dz * u - dx * d).floor() as i32,
            )
        };
        // Keep the existing uninterrupted display where the wall already
        // fits exactly one shop. A place locates its door. Its point width
        // cannot shrink the existing canopy or imply a new party wall.
        let (lo, hi) = if single
            && b.ground_floor == 1
            && looks >> 24 & 12 == 0
            && frontage::sections(long) == 1.0
        {
            (0., long)
        } else {
            (self.lo as f32, self.hi as f32)
        };
        let mid = (lo + hi) * 0.5;
        let (x, z) = point(mid, 3.);
        let out = if pack.point_inside(b, x, z) {
            -12.
        } else {
            12.
        };
        // A full eight-cell opening must clear both three-cell piers.
        // Keep the shop with its ordinary layout if the point clips a pier.
        let door = self
            .entrance
            .map(|u| u as f32)
            .filter(|&u| u - lo >= 7. && hi - u >= 7.);
        let (x, z) = point(door.unwrap_or(mid), 0.);
        if (pack.ground(x, z) - self.grade).abs() > 6 {
            return None;
        }
        // The walk is sampled at integer columns. A grid-spacing stride
        // misses peaks both at grid knots and inside diagonal patches.
        if super::street_faces::crosses::<true>((dx * lo, dz * lo), (dx * hi, dz * hi), |x, z| {
            pack.ground(a[0] + x, a[1] + z) > self.grade + 6
        }) {
            return None;
        }
        let canopy = [lo, mid, hi].into_iter().all(|u| {
            let (x, z) = point(u, out);
            pack.ground(x, z) <= self.grade + 3
                && pack
                    .cell(x, z)
                    .is_some_and(|i| pack.class[i] & 7 != super::ROAD)
        });
        Some(Display {
            lo,
            hi,
            entrance: door.map(|u| u - lo),
            canopy,
        })
    }
}

impl Pack {
    pub(super) fn segments_for(&self, first: usize, count: usize) -> &[Segment] {
        let start = self.segments.partition_point(|s| s.edge < first);
        let rest = &self.segments[start..];
        &rest[..rest.partition_point(|s| s.edge < first + count)]
    }

    pub(super) fn fit_segments(&mut self) {
        if self.segments.is_empty() {
            return;
        }
        let mut rows = std::mem::take(&mut self.segments);
        let mut rest = rows.as_mut_slice();
        for b in &self.buildings {
            let n = rest.partition_point(|s| s.edge < b.first + b.count);
            let (here, next) = rest.split_at_mut(n);
            if b.stands() && !here.is_empty() {
                let family = Family::fit(b, here);
                for edge in here.chunk_by_mut(|a, b| a.edge == b.edge) {
                    let single = edge.iter().filter(|s| s.usage != Use::Fallback).count() == 1;
                    for s in edge.iter_mut() {
                        s.family = family;
                        s.display = s.fit_shop(self, b, single);
                        s.threshold = s.fit_entry(self, b);
                    }
                    let clipped = edge.iter().any(Segment::replaces_run);
                    for s in edge {
                        s.clipped = clipped;
                    }
                }
            }
            rest = next;
            if rest.is_empty() {
                break;
            }
        }
        self.segments = rows;
    }
}
