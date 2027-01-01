//! Whether what a wide box left standing still hangs together with the earth (#3198).
//!
//! A wide box (`far`) takes its own sides and bottom for ground, so what reaches one is held whatever is past it. Of a
//! monument wider than the box the tips stayed in the air that way once its middle had gone. So each piece that only the faces
//! held, next to what a box let go, is followed from block to block as far as it goes. Where that comes to the earth it is
//! left alone, however far its stuff reaches: it was made so. Where it ends first, a box is asked about its lowest end.
use super::*;

/// How many pieces wait to be followed.
const WAITS: usize = 32;
/// The most sectors one is followed through. What goes on further is taken to stand.
const SECTORS: usize = 192;
/// How many times one is followed again where the world changed under it.
const AGAIN: u8 = 3;

/// The blocks of four cells of one sector, a bit for each.
struct Blocks64 {
    built: [u64; ACROSS * ACROSS * ACROSS / 64],
    earth: [u64; ACROSS * ACROSS * ACROSS / 64],
    seen: [u64; ACROSS * ACROSS * ACROSS / 64],
    queued: [u64; ACROSS * ACROSS * ACROSS / 64],
}

impl Blocks64 {
    /// The word and the bit of a block in its sector.
    fn bit(at: [i32; 3]) -> (usize, u64) {
        let [x, y, z] = at.map(|v| v.rem_euclid(ACROSS as i32) as usize);
        ((y * ACROSS + z) / 4, 1 << ((z % 4) * ACROSS + x))
    }
}

/// A piece on its way to be followed. Places are in blocks of four cells.
pub(super) struct Followed {
    from: [i32; 3],
    sectors: Map<[i32; 3], Box<Blocks64>>,
    next: Vec<[i32; 3]>,
    lowest: [i32; 3],
    box_: ([i32; 3], [i32; 3]),
    edit_gen: u64,
    again: u8,
    /// Nothing holds it. It waits for a wide box to be free, to be asked about at this place, from this height up.
    ask: Option<([i32; 3], i32)>,
}

impl Followed {
    fn new(from: [i32; 3], edit_gen: u64, again: u8) -> Self {
        Self { from, sectors: Map::default(), next: vec![from], lowest: from, box_: (from, from), edit_gen, again, ask: None }
    }

    pub(super) fn heap_bytes(&self) -> usize {
        self.sectors.capacity() * (std::mem::size_of::<([i32; 3], usize)>()) + self.sectors.len() * std::mem::size_of::<Blocks64>() + self.next.capacity() * 12
    }
}

impl Bodies {
    /// Has what is at a cell followed, soon.
    pub(super) fn trace_hold(&mut self, at: [i32; 3]) {
        let from = at.map(|v| v.div_euclid(support::BLOCK as i32));
        if self.followed.len() < WAITS && !self.followed.iter().any(|f| f.from == from && f.ask.is_none()) {
            self.followed.push(Followed::new(from, self.ground.edit_gen, 0));
        }
    }

    /// A box that was on its way up what it knew to be loose had to make room. The rest of it is asked about once there is
    /// room again: a phone has two boxes, and a slab can go on in more.
    pub(super) fn ask_later(&mut self, at: [i32; 3], from_y: i32) {
        if self.followed.len() < WAITS {
            let mut rest = Followed::new(at.map(|v| v.div_euclid(support::BLOCK as i32)), self.ground.edit_gen, 0);
            rest.ask = Some((at, from_y));
            self.followed.push(rest);
        }
    }

    /// Follows the first that waits through at most `most` dense sectors more. Answers whether it went through any.
    pub(super) fn trace_hold_slice(&mut self, most: usize) -> bool {
        // One done waits for a wide box. It pushes out none that is there.
        if self.far.len() < self.far_cap()
            && let Some((k, (at, from_y))) = self.followed.iter().enumerate().find_map(|(k, f)| Some((k, f.ask?)))
        {
            self.followed.remove(k);
            self.schedule_far_from(Self::far_low(at), at, 32, false, true, from_y);
        }
        let Some(k) = self.followed.iter().position(|f| f.ask.is_none()) else { return false };
        let mut f = self.followed.remove(k);
        let mut made = 0;
        let stands = loop {
            let Some(at) = f.next.pop() else { break false };
            let key = at.map(|v| v.div_euclid(ACROSS as i32));
            if !f.sectors.contains_key(&key) {
                if f.sectors.len() >= SECTORS {
                    break true;
                }
                if made >= most {
                    f.next.push(at);
                    self.followed.insert(k, f);
                    return true;
                }
                let (sector, dense) = self.blocks_of(key);
                made += usize::from(dense);
                f.sectors.insert(key, sector);
            }
            let (i, bit) = Blocks64::bit(at);
            let Some(sector) = f.sectors.get_mut(&key) else { break true };
            if sector.earth[i] & bit != 0 {
                break true;
            }
            if sector.built[i] & bit == 0 || sector.seen[i] & bit != 0 {
                continue;
            }
            sector.seen[i] |= bit;
            if (at[1], at[2], at[0]) < (f.lowest[1], f.lowest[2], f.lowest[0]) {
                f.lowest = at;
            }
            f.box_ = (std::array::from_fn(|a| f.box_.0[a].min(at[a])), std::array::from_fn(|a| f.box_.1[a].max(at[a])));
            // Down comes off first: what stands is mostly found to in a few sectors. What its sector tells already is not
            // queued, so a block waits once.
            for by in [[0, 1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1], [0, -1, 0]] {
                let to: [i32; 3] = std::array::from_fn(|a| at[a] + by[a]);
                if let Some(s) = f.sectors.get_mut(&to.map(|v| v.div_euclid(ACROSS as i32))) {
                    let (i, bit) = Blocks64::bit(to);
                    if s.earth[i] & bit == 0 && (s.built[i] & bit == 0 || s.seen[i] & bit != 0 || s.queued[i] & bit != 0) {
                        continue;
                    }
                    s.queued[i] |= bit;
                }
                f.next.push(to);
            }
        };
        if !stands {
            // (Gone since, or nothing there: nothing to ask about.)
            if !f.sectors.values().all(|s| s.seen.iter().all(|&w| w == 0)) {
                f.ask = Some((f.lowest.map(|v| v * support::BLOCK as i32 + support::BLOCK as i32 / 2), i32::MIN));
                f.sectors = Map::default();
                f.next = Vec::new();
                self.followed.insert(k, f);
            }
        } else if f.again < AGAIN && self.ground.edit_gen != f.edit_gen {
            // What it stood on may have gone while it was followed.
            let by = support::BLOCK as i32;
            if self.ground.changed_since(f.edit_gen, f.box_.0.map(|v| (v - 1) * by), f.box_.1.map(|v| (v + 2) * by)) {
                self.followed.push(Followed::new(f.from, self.ground.edit_gen, f.again + 1));
            }
        }
        made > 0
    }

    /// One sector in blocks, and whether it took a full scan.
    fn blocks_of(&mut self, key: [i32; 3]) -> (Box<Blocks64>, bool) {
        let region = Region::new(key.map(|v| v * SIDE as i32), [ACROSS; 3]);
        let count = vec![0; region.cells.len()];
        let mut blocks = support::Blocks { region, count, by: support::BLOCK };
        let dense = self.ground.sample_sector_blocks4(key, 0, 0, 0, false, &mut blocks);
        let mut out = Box::new(Blocks64 { built: [0; 64], earth: [0; 64], seen: [0; 64], queued: [0; 64] });
        for (i, (&kind, &count)) in blocks.region.cells.iter().zip(&blocks.count).enumerate() {
            let bit = 1 << (i % 64);
            if count > 0 { out.built[i / 64] |= bit; }
            else if support::is_ground(kind) { out.earth[i / 64] |= bit; }
        }
        (out, dense)
    }
}
