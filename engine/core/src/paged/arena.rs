//! One binding. 12 KiB pages can change role when empty. A page holds only
//! fixed-size slots, so no brick, palette, or directory needs a contiguous run
//! spanning pages. The shadow is committed lazily up to the GPU budget.
use super::{
    Error,
    surface::{PALETTE_WORDS, palette},
};
use crate::tree::hash_words;
const PAGE: usize = 3072;
pub(super) const ROOT: usize = 4 + 64 * 4 + 64;
const SIZES: [usize; 10] = [4, 6, 8, 16, 24, 32, 64, 96, 288, ROOT];
const NONE: u32 = u32::MAX;
const CACHE_BITS: u32 = 20;
const CACHE_SIZE: usize = 1 << CACHE_BITS;
const CACHE_MASK: u32 = CACHE_SIZE as u32 - 1;
const _: () = assert!(ROOT < 1 << 9);

#[derive(Default)]
struct Slot {
    refs: u32,
    // 3 bits for role, 9 for length, 20 for the direct-map bucket.
    // Zero means unshared. The live shadow costs eight bytes per slot.
    cache_key: u32,
}

struct Page {
    words: Box<[u32]>,
    slots: Vec<Slot>,
    class: usize,
    used: usize,
    free: u32,
    partial: usize,
    dirty: std::ops::Range<usize>,
}

impl Page {
    fn new() -> Self {
        Self {
            words: vec![0; PAGE].into_boxed_slice(),
            slots: Vec::new(),
            class: 0,
            used: 0,
            free: NONE,
            partial: 0,
            dirty: 0..0,
        }
    }
    fn width(&self) -> usize {
        SIZES[self.class]
    }
}

#[derive(Clone, Copy)]
pub(super) enum Share {
    Directory,
    Brick,
    Attr,
    Side,
    Table,
    Fine,
}

/// Three words for each dirty interval to stage before publishing the boxes.
#[repr(C)]
pub struct Upload {
    pub dst: u32,
    pub src: *const u32,
    pub words: u32,
}

pub(super) struct Arena {
    pages: Vec<Page>,
    unused: Vec<usize>,
    partial: [Vec<usize>; SIZES.len()],
    max_pages: usize,
    // A bounded direct-mapped interning cache. Hash collisions can only miss.
    // The slot bytes always decide equality, and the last owner unlinks it.
    cache: Box<[u32]>,
    dirty: Vec<usize>,
    pub staged_words: usize,
    /// Zero permits the first answer to make progress even when oversized.
    pub staging_limit: usize,
    palette_dirty: bool,
    pub uploads: Vec<Upload>,
    pub used: usize,
    pub hits: usize,
    pub by_role: [usize; 6],
}

/// What an address no page holds reads as: an empty directory, table, brick or block.
static AIR: [u32; ROOT] = [0; ROOT];

/// The page and the word in it. Nothing for an address in the palette, null included.
#[inline]
fn split(at: u32) -> Option<(usize, usize)> {
    let w = (at as usize).checked_sub(PALETTE_WORDS)?;
    Some((w / PAGE, w % PAGE))
}

impl Arena {
    pub fn new(words: usize) -> Self {
        let max_pages = words.min(1 << 28).saturating_sub(PALETTE_WORDS) / PAGE;
        let cache = (words / 32).clamp(1024, CACHE_SIZE).next_power_of_two();
        Self {
            pages: Vec::new(),
            unused: Vec::new(),
            partial: Default::default(),
            max_pages,
            cache: vec![0; cache].into_boxed_slice(),
            dirty: Vec::new(),
            palette_dirty: true,
            staged_words: PALETTE_WORDS,
            staging_limit: 0,
            uploads: Vec::new(),
            used: 0,
            hits: 0,
            by_role: [0; 6],
        }
    }

    pub fn committed(&self) -> usize {
        PALETTE_WORDS + (self.pages.len() - self.unused.len()) * PAGE
    }

    /// The slot's words. Total, because a trap here would end the worker: an address no page holds is air.
    #[inline]
    pub fn read(&self, at: u32) -> &[u32] {
        split(at)
            .and_then(|(p, i)| {
                let page = self.pages.get(p)?;
                page.words.get(i..i + page.width())
            })
            .unwrap_or(&AIR)
    }

    /// The page and the slot in it that start at an address, if one does and is owned.
    fn owned(&self, at: u32) -> Option<(usize, usize)> {
        let (p, i) = split(at)?;
        let page = self.pages.get(p)?;
        let slot = i / page.width();
        (i % page.width() == 0 && page.slots.get(slot)?.refs != 0).then_some((p, slot))
    }

    /// Exact number of pointers in a compact mid, excluding slot padding.
    pub fn table_len(&self, at: u32) -> usize {
        let Some((p, slot)) = self.owned(at) else { return 0 };
        let key = self.pages[p].slots[slot].cache_key;
        debug_assert_eq!(key >> (CACHE_BITS + 9), Share::Table as u32);
        (key >> CACHE_BITS & 511) as usize
    }

    pub fn retain(&mut self, at: u32) {
        if let Some((p, slot)) = self.owned(at) {
            self.pages[p].slots[slot].refs += 1;
        }
    }

    pub fn last(&self, at: u32) -> bool {
        self.owned(at).is_some_and(|(p, slot)| self.pages[p].slots[slot].refs == 1)
    }

    fn open(&mut self, class: usize) -> Result<usize, Error> {
        let p = if let Some(p) = self.unused.pop() {
            p
        } else {
            if self.pages.len() == self.max_pages {
                return Err(Error::Full);
            }
            self.pages.push(Page::new());
            self.pages.len() - 1
        };
        let page = &mut self.pages[p];
        page.class = class;
        page.partial = self.partial[class].len();
        self.partial[class].push(p);
        page.free = NONE;
        page.slots.clear();
        page.slots.reserve_exact(PAGE / page.width());
        Ok(p)
    }

    /// A hit gives the caller one reference, just like a new slot. The boolean
    /// says whether ownership of any nested references must be transferred.
    pub fn put(&mut self, data: &[u32], share: Share) -> Result<(u32, bool), Error> {
        let fits = |n: usize| n >= data.len() && (n != 6 || !matches!(share, Share::Side));
        let mut class = SIZES.iter().position(|&n| fits(n)).ok_or(Error::Invalid)?;
        let cache_key = if matches!(share, Share::Directory) {
            0
        } else {
            let h = hash_words(data) ^ (share as u32).wrapping_mul(0x9e37_79b9);
            let i = h as usize & (self.cache.len() - 1);
            let key = (((share as u32) << 9 | data.len() as u32) << CACHE_BITS) | i as u32;
            let at = self.cache[i];
            if let Some((p, slot)) = self.owned(at)
                && self.pages[p].slots[slot].cache_key == key
                && self.read(at).starts_with(data)
            {
                self.retain(at);
                self.hits += 1;
                return Ok((at, false));
            }
            key
        };
        // At the hard cap a single rim eviction can release a directory
        // slot without emptying its page. Use the smallest compatible spare
        // slot. Charge its full width and keep sideband pointers aligned.
        if self.partial[class].is_empty() && self.unused.is_empty() && self.pages.len() == self.max_pages {
            class =
                (class + 1..SIZES.len()).find(|&i| fits(SIZES[i]) && !self.partial[i].is_empty()).ok_or(Error::Full)?;
        }
        // Admission accounts for the dirty interval the ring will copy,
        // including gaps between writes, before changing the free list.
        if self.staging_limit != 0 {
            let mut extra = data.len();
            if let Some(&p) = self.partial[class].last() {
                let page = &self.pages[p];
                if !page.dirty.is_empty() {
                    let start = if page.free == NONE { page.slots.len() * page.width() } else { page.free as usize };
                    extra =
                        page.dirty.start.saturating_sub(start) + (start + data.len()).saturating_sub(page.dirty.end);
                }
            }
            if self.staged_words + extra > self.staging_limit {
                return Err(Error::Budget);
            }
        }
        let p = match self.partial[class].last() {
            Some(&p) => p,
            None => self.open(class)?,
        };
        let page = &mut self.pages[p];
        let width = page.width();
        let offset = if page.free == NONE {
            let i = page.slots.len() * width;
            page.slots.push(Slot::default());
            i
        } else {
            let i = page.free as usize;
            page.free = page.words[i];
            i
        };
        page.used += 1;
        if page.used == PAGE / width {
            self.partial[class].pop();
        }
        self.used += width;
        self.by_role[share as usize] += width;
        let addr = (PALETTE_WORDS + p * PAGE + offset) as u32;
        if cache_key != 0 {
            self.cache[(cache_key & CACHE_MASK) as usize] = addr;
        }
        page.slots[offset / width] = Slot { refs: 1, cache_key };
        let end = offset + data.len();
        page.words[offset..end].copy_from_slice(data);
        // Charge the union of the dirty ranges, including the gaps the ring
        // copies. An empty page can be recycled before its queued flush.
        if page.dirty.is_empty() {
            self.dirty.push(p);
            page.dirty = offset..end;
        } else if page.used == 1 {
            page.dirty = offset..end;
        } else {
            self.staged_words -= page.dirty.len();
            page.dirty.start = page.dirty.start.min(offset);
            page.dirty.end = page.dirty.end.max(end);
        }
        self.staged_words += page.dirty.len();
        Ok((addr, true))
    }

    pub fn release(&mut self, at: u32) {
        let Some((p, slot)) = self.owned(at) else { return };
        let page = &mut self.pages[p];
        let width = page.width();
        let i = slot * width;
        let slot = &mut page.slots[slot];
        slot.refs -= 1;
        if slot.refs != 0 {
            return;
        }
        let bucket = (slot.cache_key & CACHE_MASK) as usize;
        if slot.cache_key != 0 && self.cache[bucket] == at {
            self.cache[bucket] = 0;
        }
        self.used -= width;
        self.by_role[(slot.cache_key >> (CACHE_BITS + 9)) as usize] -= width;
        let list = &mut self.partial[page.class];
        if page.used == PAGE / width {
            page.partial = list.len();
            list.push(p);
        }
        page.used -= 1;
        page.words[i] = page.free;
        page.free = i as u32;
        if page.used == 0 {
            self.staged_words -= page.dirty.len();
            let pos = page.partial;
            list.swap_remove(pos);
            if let Some(&other) = list.get(pos) {
                self.pages[other].partial = pos;
            }
            self.unused.push(p);
        }
    }

    // No allocation or write on idle frames. All intervals refer to stable
    // page storage until the next mutation. No JS view survives such a call.
    pub fn flush(&mut self) {
        self.uploads.clear();
        self.staged_words = 0;
        if self.palette_dirty {
            self.uploads.push(Upload { dst: 0, src: palette().as_ptr(), words: PALETTE_WORDS as u32 });
            self.palette_dirty = false;
        }
        for p in self.dirty.drain(..) {
            let page = &mut self.pages[p];
            let range = std::mem::take(&mut page.dirty);
            if page.used == 0 {
                continue;
            }
            self.uploads.push(Upload {
                dst: (PALETTE_WORDS + p * PAGE + range.start) as u32,
                src: page.words[range.start..].as_ptr(),
                words: range.len() as u32,
            });
        }
    }
}
