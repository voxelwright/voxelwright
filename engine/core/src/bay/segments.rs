//! Private L0 frontage experiment. Keep the same optional tail on the cook
//! worker's output so every core reads the same directed intervals.
use super::Pack;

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
        for row in rows.chunks_exact(ROW_BYTES) {
            let word = |i: usize| i32::from_le_bytes([row[i], row[i + 1], row[i + 2], row[i + 3]]);
            let edge = usize::try_from(word(0)).ok()?;
            let (lo, hi, door) = (word(8), word(12), word(16));
            let len = *self.edge_len.get(edge)?;
            if !len.is_finite()
                || lo < 0
                || lo >= hi
                || hi > len.ceil() as i32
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
                if edge < b.first || b.first < end {
                    return None;
                }
                end = b.first.checked_add(b.count)?;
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
            self.segments.push(Segment {
                edge,
                parent,
                lo,
                hi,
                entrance: (door != -1).then_some(door),
                grade: word(20),
                usage: match word(24) {
                    0 => Use::Fallback,
                    1 => Use::Shop,
                    2 => Use::Garage,
                    3 => Use::Loading,
                    4 => Use::Lobby,
                    5 => Use::Home,
                    _ => return None,
                },
                category: word(28) as u8,
                year: word(32),
                land: word(36) as u8,
                height: word(40),
                confidence: word(44) as u8,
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
