//! Whether what a wide box left standing still hangs together with the earth (#3198).
//!
//! A wide box (`far`) takes its own sides and bottom for ground, so what reaches one is held whatever is past it. Of a
//! monument wider than the box the tips stayed in the air that way once its middle had gone. So each piece that only the faces
//! held, next to what a box let go, is followed from block to block as far as it goes. Where that comes to the earth it is
//! left alone, however far its stuff reaches: it was made so. Where it ends first, a box is asked about its lowest end.
use super::*;

/// How many pieces wait to be followed.
pub(super) const WAITS: usize = 32;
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

/// A sector as it is followed through. Of one all air or all earth nothing more is kept.
enum SectorBlocks {
    Air,
    Earth,
    Mixed(Box<Blocks64>),
}

/// A piece on its way to be followed. Places are in blocks of four cells.
pub(super) struct Followed {
    from: [i32; 3],
    sectors: Map<[i32; 3], SectorBlocks>,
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
        self.sectors.capacity() * std::mem::size_of::<([i32; 3], SectorBlocks)>()
            + self.sectors.values().filter(|s| matches!(s, SectorBlocks::Mixed(_))).count() * std::mem::size_of::<Blocks64>()
            + self.next.capacity() * std::mem::size_of::<[i32; 3]>()
    }

    /// Since when it has to know what the world changed: from when it was begun, until it is told.
    pub(super) fn read_since(&self) -> Option<u64> {
        (self.ask.is_none() && !self.sectors.is_empty()).then_some(self.edit_gen)
    }
}

impl Bodies {
    /// Has what is at a cell followed, soon. Answers whether there was room to.
    pub(super) fn trace_hold(&mut self, at: [i32; 3]) -> bool {
        let from = at.map(|v| v.div_euclid(support::BLOCK as i32));
        if self.followed.iter().any(|f| f.from == from && f.ask.is_none()) {
            return true;
        }
        let room = self.followed.len() < WAITS;
        if room {
            self.followed.push(Followed::new(from, self.ground.edit_gen, 0));
        }
        room
    }

    /// A box known to be asked about something loose had to make room. What is left of it is asked about once there is room
    /// again: a phone has two boxes, and a slab can go on in more.
    pub(super) fn ask_later(&mut self, at: [i32; 3], from_y: i32) {
        let low = Self::far_low(at);
        if let Some((_, from)) = self.followed.iter_mut().filter_map(|f| f.ask.as_mut()).find(|(at, _)| Self::far_low(*at) == low) {
            *from = (*from).min(from_y);
        } else if self.followed.len() < WAITS {
            let from = at.map(|v| v.div_euclid(support::BLOCK as i32));
            self.followed.push(Followed {
                from, sectors: Map::default(), next: Vec::new(), lowest: from, box_: (from, from), edit_gen: self.ground.edit_gen, again: 0, ask: Some((at, from_y)),
            });
        }
    }

    /// Whether a phone holds the blocks of a support job or of a wide box, and so has no room for what is followed.
    pub(super) fn blocks_held(&self) -> bool {
        self.tier == Tier::Phone && (self.far_waits_for_support() || self.far.iter().any(|f| f.blocks.is_some() || f.found.is_some()))
    }

    /// Follows the first that waits through at most `most` dense sectors more. Answers whether it went through any.
    pub(super) fn trace_hold_slice(&mut self, most: usize) -> bool {
        // One done waits for a wide box. It pushes out none that is there.
        if self.far.len() < self.far_cap()
            && let Some((k, (at, from_y))) = self.followed.iter().enumerate().find_map(|(k, f)| Some((k, f.ask?)))
        {
            self.followed.remove(k);
            let low = Self::far_low(at);
            self.schedule_far_from(low, at, 32, false, true, from_y);
            // Pushed out itself before it is done, it comes back here.
            if let Some(f) = self.far.iter_mut().find(|f| f.low == low && !f.display_only) {
                f.rest_at.get_or_insert(at);
            }
        }
        // A phone holds the blocks of one thing at a time: not these beside a support job's or a wide box's.
        if self.blocks_held() {
            return false;
        }
        let Some(k) = self.followed.iter().position(|f| f.ask.is_none()) else { return false };
        let mut f = self.followed.remove(k);
        if f.sectors.is_empty() {
            // (It waited till now, and has read nothing.)
            f.edit_gen = self.ground.edit_gen;
        }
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
            let sector = match f.sectors.get_mut(&key) {
                Some(SectorBlocks::Mixed(sector)) => sector,
                Some(SectorBlocks::Air) => continue,
                Some(SectorBlocks::Earth) | None => break true,
            };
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
                match f.sectors.get_mut(&to.map(|v| v.div_euclid(ACROSS as i32))) {
                    Some(SectorBlocks::Mixed(s)) => {
                        let (i, bit) = Blocks64::bit(to);
                        if s.earth[i] & bit == 0 && (s.built[i] & bit == 0 || s.seen[i] & bit != 0 || s.queued[i] & bit != 0) {
                            continue;
                        }
                        s.queued[i] |= bit;
                    }
                    Some(SectorBlocks::Air) => continue,
                    Some(SectorBlocks::Earth) | None => {}
                }
                f.next.push(to);
            }
        };
        if !stands {
            // (Gone since, or nothing there: nothing to ask about.)
            if !f.sectors.values().all(|s| !matches!(s, SectorBlocks::Mixed(s) if s.seen.iter().any(|&w| w != 0))) {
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
        self.prune_ground_mutations();
        made > 0
    }

    /// One sector in blocks, and whether it took a full scan.
    fn blocks_of(&mut self, key: [i32; 3]) -> (SectorBlocks, bool) {
        let region = Region::new(key.map(|v| v * SIDE as i32), [ACROSS; 3]);
        let count = vec![0; region.cells.len()];
        let mut blocks = support::Blocks { region, count, by: support::BLOCK };
        let dense = self.ground.sample_sector_blocks4(key, 0, 0, 0, false, &mut blocks);
        if blocks.count.iter().all(|&n| n == 0) {
            let earth = blocks.region.cells.iter().filter(|&&k| support::is_ground(k)).count();
            if earth == 0 { return (SectorBlocks::Air, dense); }
            if earth == blocks.count.len() { return (SectorBlocks::Earth, dense); }
        }
        let mut out = Box::new(Blocks64 { built: [0; 64], earth: [0; 64], seen: [0; 64], queued: [0; 64] });
        for (i, (&kind, &count)) in blocks.region.cells.iter().zip(&blocks.count).enumerate() {
            let bit = 1 << (i % 64);
            if count > 0 { out.built[i / 64] |= bit; }
            else if support::is_ground(kind) { out.earth[i / 64] |= bit; }
        }
        (SectorBlocks::Mixed(out), dense)
    }
}
