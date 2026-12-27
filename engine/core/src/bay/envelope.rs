//! Measured terraces and shafts belonging to an ordinary survey building.
//! The whole outline is fitted offline. Never infer a second roof from the
//! smaller raster visible to a neighbouring tile.
use super::building_rules::{Tier, Tower};
use super::*;
use std::mem::size_of_val;
use std::rc::Rc;

/// One shared set of tiers per measured building in this world. Repeating a
/// survey row on several tiles does not copy rings or generate any storeys.
#[derive(Default)]
pub(super) struct Forms {
    pub(super) towers: Vec<Rc<Shape>>,
}

pub(super) struct Shape {
    pub(super) source: Tower,
    sides: Vec<Band>,
    pub(super) cap: i32,
}

struct Band {
    low: [i32; 2],
    high: [i32; 2],
    verts: Vec<[i32; 3]>,
    lengths: Vec<f32>,
}

/// The highest containing band and the exposed faces along that chain.
/// Eight bands fit in one mask. Interior columns need no per-cell edge search.
#[derive(Clone, Copy, Default)]
pub(super) struct Stack {
    highest: u8,
    faces: u8,
}

pub(super) struct Form {
    pub(super) tower: Rc<Shape>,
}

impl Band {
    fn new(tier: &Tier) -> Self {
        let mut low = [i32::MAX; 2];
        let mut high = [i32::MIN; 2];
        let mut verts = Vec::with_capacity(tier.ring.len());
        let mut lengths = Vec::with_capacity(tier.ring.len());
        for (i, &[x, z]) in tier.ring.iter().enumerate() {
            let [u, v] = tier.ring[(i + 1) % tier.ring.len()];
            low = [low[0].min(x), low[1].min(z)];
            high = [high[0].max(x), high[1].max(z)];
            verts.push([x, z, 3]);
            lengths.push(((u - x) as f32).hypot((v - z) as f32));
        }
        Self { low, high, verts, lengths }
    }

    fn probe(&self, x: i32, z: i32, index: usize) -> Probe {
        // Number an upper side relative to the building, independent of
        // where copies of the survey appear in each pack's vertex array.
        Pack::ring_probe(&self.verts, &self.lengths, 512 + index * 64, x, z)
    }
}

impl Shape {
    pub(super) fn new(source: Tower) -> Self {
        let cap = source.tiers.iter().map(|t| t.top).max().unwrap_or(source.base);
        let sides = source.tiers.iter().map(Band::new).collect();
        Self { source, sides, cap }
    }

    fn matches(&self, b: &Building, verts: &[[i32; 3]]) -> bool {
        // The cook may extend a street across two collinear edges. Ownership
        // depends on the exact ordered geometry and courtyard cuts, not paint.
        self.source.base == b.base
            && self.source.root.len() == verts.len()
            && self
                .source
                .root
                .iter()
                .zip(verts)
                .enumerate()
                .all(|(i, (a, v))| a[0] == v[0] && a[1] == v[1] && (i + 1 == verts.len() || (a[2] ^ v[2]) & 4 == 0))
    }

    /// Only called after the original survey outline has claimed the column.
    pub(super) fn stack(&self, x: i32, z: i32, size: i32) -> (i32, Stack) {
        let tiers = &self.source.tiers;
        let mut stack = Stack::default();
        for (i, band) in self.sides.iter().enumerate().skip(1) {
            if tiers[i].parent != Some(usize::from(stack.highest))
                || x < band.low[0]
                || z < band.low[1]
                || x >= band.high[0]
                || z >= band.high[1]
            {
                continue;
            }
            let p = band.probe(x, z, i);
            if p.inside {
                stack.highest = i as u8;
                if p.far < (3. * size as f32).max(ROOF_LIP) {
                    stack.faces |= 1 << i;
                }
            }
        }
        (tiers[usize::from(stack.highest)].top, stack)
    }

    /// Return a physical upper wall only in its own vertical band. A smaller
    /// penthouse sitting above a shaft must never punch windows through the
    /// lower floor. The remaining volume is the building's interior.
    pub(super) fn surface(
        &self,
        b: &Building,
        stack: Stack,
        x: i32,
        mid: i32,
        z: i32,
        size: i32,
        roof: i32,
    ) -> Option<Kind> {
        if mid <= self.source.tiers[0].top {
            return None;
        }
        let mut i = usize::from(stack.highest);
        while let Some(parent) = self.source.tiers[i].parent {
            let foot = self.source.tiers[parent].top;
            if mid > foot {
                let top = self.source.tiers[i].top;
                let wall = stack.faces & (1 << i) != 0;
                let probe = || self.sides[i].probe(x, z, i);
                if mid > roof - size {
                    let far = if wall { probe().far } else { f32::MAX };
                    return Some(kind(ROOFING, style_c_deck(grey(5), b, far, size)));
                }
                if !wall || size > 8 {
                    return None;
                }
                let p = probe();
                if p.far >= 3. * size as f32 {
                    return None;
                }
                if top - foot < 24 || mid < b.base + b.storey || mid <= foot + 3 {
                    return Some(b.wall);
                }
                return Some(front(b, &p, mid - b.base, top - b.base, mid - b.base, p.far, size, false));
            }
            i = parent;
        }
        None
    }
}

impl Forms {
    pub(super) fn set_towers(&mut self, rows: Vec<Tower>) {
        self.towers = rows.into_iter().map(|row| Rc::new(Shape::new(row))).collect();
    }

    pub(super) fn is_empty(&self) -> bool {
        self.towers.is_empty()
    }

    pub(super) fn owns(&self, key: u64) -> bool {
        self.tower(key).is_some()
    }

    fn tower(&self, key: u64) -> Option<&Rc<Shape>> {
        self.towers.binary_search_by_key(&key, |s| s.source.key).ok().map(|i| &self.towers[i])
    }

    pub(super) fn heap_bytes(&self) -> usize {
        self.towers.capacity() * size_of::<Rc<Shape>>()
            + self
                .towers
                .iter()
                .map(|s| {
                    size_of::<Shape>()
                        + size_of_val(s.source.root.as_slice())
                        + size_of_val(s.source.tiers.as_slice())
                        + size_of_val(s.sides.as_slice())
                        + s.source.tiers.iter().map(|t| size_of_val(t.ring.as_slice())).sum::<usize>()
                        + s.sides
                            .iter()
                            .map(|b| size_of_val(b.verts.as_slice()) + size_of_val(b.lengths.as_slice()))
                            .sum::<usize>()
                })
                .sum::<usize>()
    }
}

impl Building {
    #[inline]
    pub(super) fn tower(&self) -> Option<&Shape> {
        self.form.as_ref().map(|form| form.tower.as_ref())
    }
}

impl Pack {
    /// Original bounds stay intact. A taller measured shaft can still be
    /// streamed and hit even if this tile saw only a lower podium.
    #[inline]
    pub(super) fn high(&self, block: usize) -> i32 {
        i32::from(self.highs[block].max(self.form_caps.get(block).copied().unwrap_or(NONE)))
    }

    pub(super) fn apply_forms(&mut self, forms: &Forms) {
        self.form_caps.clear();
        for b in &mut self.buildings {
            b.form = None;
            if !b.stands() || matches!(b.special, 1 | 2) || forms.is_empty() {
                continue;
            }
            let key = crate::houses::record::key(b.low, b.high);
            let verts = &self.verts[b.first..b.first + b.count];
            let Some(tower) = forms.tower(key).filter(|s| s.matches(b, verts)) else { continue };
            b.form = Some(Box::new(Form { tower: Rc::clone(tower) }));
            if self.bw <= 0 {
                continue;
            }
            let block = |d: i32| (d >> BLOCK).clamp(0, self.bw - 1);
            self.form_caps.resize(self.highs.len(), NONE);
            for bz in block(b.low[1] - self.gz0 - OUT)..=block(b.high[1] - self.gz0 + OUT) {
                for bx in block(b.low[0] - self.gx0 - OUT)..=block(b.high[0] - self.gx0 + OUT) {
                    let k = (bz * self.bw + bx) as usize;
                    self.form_caps[k] = self.form_caps[k].max(tower.cap as i16);
                }
            }
        }
    }
}
