//! What a sector outside the resident ring held before any edit. Working it
//! out asks the survey and the landmarks for every column: 5 to 15 ms in a
//! detailed tower. A fire or a falling building writes to the same few
//! sectors hundreds of times, so the answer is kept until the survey changes
//! (#2443).
use super::{FastMap, Key, codec::*, mutation::{Image, index}};
use crate::{
    Scratch,
    kinds::FINE,
    tree::Kind,
    world_source::{self, PlaceOriginFrame, WorldSourceKind},
};
use std::cell::RefCell;

/// The bytes kept: a tenth of the arena the device opened, 11 MB of a phone's 112. A tower's sector is mostly air
/// and whole bricks, and takes about 100 KB. A burning tower was worked out 525 times with 24 MB, 2,262 with 12 and
/// 6,764 with 8, where rockets waited 3 s again (#2443).
const fn share(arena_words: usize) -> usize {
    let bytes = arena_words * 4 / 10;
    if bytes < 4 << 20 { 4 << 20 } else if bytes > 24 << 20 { 24 << 20 } else { bytes }
}

/// All that the answer depends on beside the key. The origin is asked for itself: `world_source::reset` moves it
/// without a new pack generation.
#[derive(Clone, Copy, PartialEq)]
struct Source {
    packs: u32,
    kind: WorldSourceKind,
    origin: PlaceOriginFrame,
}

impl Source {
    fn now() -> Self {
        Self { packs: crate::bay::pack_gen(), kind: world_source::active_kind(), origin: world_source::origin() }
    }
}

#[derive(Default)]
struct Kept {
    whole: Vec<(u16, Kind)>,
    mixed: Vec<(u16, [Kind; 64])>,
    fine: Vec<(u16, Image)>,
    bytes: usize,
    used: u64,
}

/// Rubble floors live at once (`SLABS` on the page).
const FLOORS: usize = 16;

/// Which of the cells a rubble floor looks through the survey fills, as far as it has been asked: for each of the
/// floor's columns, a bit a cell from `base` up, asked and solid.
pub(super) struct FloorCells {
    base: i32,
    cells: Vec<[u64; 2]>,
}

impl FloorCells {
    const WORDS: usize = 4;

    pub fn solid(&mut self, column: usize, y: i32, survey: impl FnOnce() -> bool) -> bool {
        let at = (y - self.base) as usize;
        let [asked, solid] = &mut self.cells[column * Self::WORDS + (at >> 6)];
        let bit = 1u64 << (at & 63);
        if *asked & bit == 0 {
            *asked |= bit;
            if survey() {
                *solid |= bit;
            }
        }
        *solid & bit != 0
    }
}

#[derive(Default)]
struct Pristine {
    source: Option<Source>,
    sectors: FastMap<(Key, bool), Kept>,
    floors: std::collections::VecDeque<([i32; 3], FloorCells)>,
    bytes: usize,
    clock: u64,
}

thread_local! {
    static MOST: std::cell::Cell<usize> = const { std::cell::Cell::new(share(0)) };
    static PRISTINE: RefCell<Pristine> = Default::default();
}

impl Pristine {
    /// Forgets everything if the survey is not the one it came from.
    fn renew(&mut self) {
        let source = Some(Source::now());
        if self.source != source {
            *self = Self { source, ..Default::default() };
        }
    }
}

impl Kept {
    fn of(s: &Scratch) -> Self {
        let mut kept = Self::default();
        for id in 0..4096 {
            let cells: [Kind; 64] = std::array::from_fn(|bit| s.cells[index(id, bit)]);
            if cells.iter().any(|k| k & FINE != 0) {
                let image = Image::read(s, id);
                kept.bytes += size_of::<(u16, Image)>() + image.fine.iter().map(|f| size_of_val(f) + 4 * f.2.len()).sum::<usize>();
                kept.fine.push((id as u16, image));
            } else if cells.iter().any(|&k| k != cells[0]) {
                kept.mixed.push((id as u16, cells));
            } else if cells[0] != 0 {
                kept.whole.push((id as u16, cells[0]));
            }
        }
        kept.whole.shrink_to_fit();
        kept.mixed.shrink_to_fit();
        kept.bytes += size_of::<Self>() + kept.whole.len() * size_of::<(u16, Kind)>() + kept.mixed.len() * size_of::<(u16, [Kind; 64])>();
        kept
    }

    fn load(&self, s: &mut Scratch) {
        for &(id, k) in &self.whole {
            let [x, y, z] = brick_xyz(id as usize);
            for b in 0..4 {
                for c in 0..4 {
                    let at = crate::tree::at(4 * x, 4 * y + b, 4 * z + c);
                    s.cells[at..at + 4].fill(k);
                }
            }
        }
        for (id, cells) in &self.mixed {
            for (bit, &k) in cells.iter().enumerate() {
                s.cells[index(*id as usize, bit)] = k;
            }
        }
        for (id, image) in &self.fine {
            image.load(s, *id as usize);
        }
    }
}

/// A world of this arena opens: whatever another kept is let go.
pub(super) fn open(arena_words: usize) {
    MOST.set(share(arena_words));
    PRISTINE.take();
}

/// The sectors kept and their bytes, and the most there may be.
#[cfg(test)]
pub(super) fn kept() -> (usize, usize, usize) {
    PRISTINE.with_borrow(|p| (p.sectors.len(), p.bytes, MOST.get()))
}

/// `crate::fill` without edits, from memory where the same sector was asked for before.
pub(super) fn fill(s: &mut Scratch, key: Key) {
    PRISTINE.with_borrow_mut(|p| {
        p.renew();
        p.clock += 1;
        let id = (key, s.finer && s.fine_detail);
        if let Some(kept) = p.sectors.get_mut(&id) {
            kept.used = p.clock;
            s.start(key.x, key.y, key.z, key.level);
            kept.load(s);
            return;
        }
        crate::fill(s, key.x, key.y, key.z, key.level, &[]);
        let kept = Kept { used: p.clock, ..Kept::of(s) };
        p.bytes += kept.bytes;
        p.sectors.insert(id, kept);
        while p.bytes > MOST.get() && p.sectors.len() > 1 {
            let Some((&old, _)) = p.sectors.iter().min_by_key(|(_, k)| k.used) else { break };
            p.bytes -= p.sectors.remove(&old).map_or(0, |k| k.bytes);
        }
    });
}

/// The survey's cells under and over the rubble floor of 64 x 64 columns at `x0`, `z0`, from `base` up.
pub(super) fn with_floor(x0: i32, z0: i32, base: i32, f: impl FnOnce(&mut FloorCells)) {
    PRISTINE.with_borrow_mut(|p| {
        p.renew();
        let key = [x0, z0, base];
        let mut floor = match p.floors.iter().position(|(k, _)| *k == key).and_then(|i| p.floors.remove(i)) {
            Some((_, floor)) => floor,
            None => FloorCells { base, cells: vec![[0; 2]; 64 * 64 * FloorCells::WORDS] },
        };
        f(&mut floor);
        p.floors.push_back((key, floor));
        if p.floors.len() > FLOORS {
            p.floors.pop_front();
        }
    });
}
