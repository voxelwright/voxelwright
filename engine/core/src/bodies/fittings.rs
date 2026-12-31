//! Architectural fittings (#2647). Only confirmed ground holds an anchor.
//! Once detached the same shape moves as a whole, even when the blast
//! already took some of its cells, or the standing sign had no proxy.
//! Only a room built into the front takes a fitting off without a fall.
use super::*;
use crate::fittings::{self as registry, POS_SCALE, PlacedFitting, Proxy, Sort};

/// In FELLED.how, distinguish a fitting ID in word 1 from a furniture type.
const FITTING: u32 = 1 << 8;
/// How many places where rooms were built have their houses' fittings asked for in one step.
const PLACES_A_STEP: usize = 4;

impl PlacedFitting {
    fn at(&self) -> [i32; 3] {
        self.pos32.map(|v| v.div_euclid(POS_SCALE))
    }

    fn anchor_bounds(&self) -> ([i32; 3], [i32; 3]) {
        let [a0, y0, a1, y1] = self.anchor.map(i32::from);
        let wall = self.wall();
        let p = wall.cell(2 * a0 + 1, y0, -1);
        let q = wall.cell(2 * a1 - 1, y1 - 1, -1);
        ([0, 1, 2].map(|i| p[i].min(q[i])), [0, 1, 2].map(|i| p[i].max(q[i]) + 1))
    }

    pub(crate) fn anchor_edited(&self, ground: &Ground) -> bool {
        let (lo, hi) = self.anchor_bounds();
        ground.edited_box(lo, hi.map(|v| v - 1))
    }

    /// Whether edits took more than half of the wall that held it. Only a cell that an edit reached can be lost:
    /// one that was open from the start (a cell the ground does not know as wall, on a turned front or on a square
    /// of the city that is still coming in) never held it, so it cannot let go of it either (#2580).
    pub(crate) fn unsupported(&self, ground: &mut Ground) -> bool {
        if !self.anchor_edited(ground) { return false; }
        let [stands, lost, _] = self.anchor_cells(ground);
        lost > stands
    }

    /// Whether the wall behind it is there at all: what a generator promises for every fitting it hangs.
    #[cfg(test)]
    pub(crate) fn on_wall(&self, ground: &mut Ground) -> bool {
        let [stands, lost, never] = self.anchor_cells(ground);
        stands >= lost + never
    }

    /// Whether rooms alone took more than half of the wall that held it: a garage's bay or a showroom, which the page
    /// builds into a front as boxes. Whoever built it took the sign down first (#2844). Nobody shot it off.
    fn made_way(&self, ground: &mut Ground) -> bool {
        let (mut built, mut others) = (0, 0);
        self.each_anchor(ground, |ground, at, stands| match if stands { Some(false) } else { ground.cleared_to_build(at) } {
            Some(true) => built += 1,
            Some(false) => others += 1,
            None => {}
        });
        built > others
    }

    /// The cells it is fixed to: how many stand, how many an edit took, how many were never wall.
    fn anchor_cells(&self, ground: &mut Ground) -> [u32; 3] {
        let mut cells = [0; 3];
        self.each_anchor(ground, |ground, at, stands| {
            cells[if stands { 0 } else if ground.edited_box(at, at) { 1 } else { 2 }] += 1;
        });
        cells
    }

    fn each_anchor(&self, ground: &mut Ground, mut visit: impl FnMut(&Ground, [i32; 3], bool)) {
        let [a0, y0, a1, y1] = self.anchor.map(i32::from);
        let wall = self.wall();
        // Half-open rectangle, half a cell behind the fixing line. At an
        // oblique wall neighbouring samples can land on the same column.
        let mut last = None;
        for a in a0..a1 {
            let [x, y, z] = wall.cell(2 * a + 1, y0, -1);
            if last == Some([x, z]) { continue; }
            last = Some([x, z]);
            for dy in 0..y1 - y0 {
                // A blast can heap loose rubble right back into the cut.
                // It no longer belongs to the wall. Ignore predicted holes too.
                let at = [x, y + dy, z];
                let kind = ground.kind_unpredicted_no_alloc(x, y + dy, z);
                visit(ground, at, kind != 0 && !rubble(kind));
            }
        }
    }

    fn weight(&self) -> f32 {
        // A cloth canopy with its light frame weighs at most 12 kg.
        let kg = self.mass.max(1);
        f32::from(if self.sort == Sort::Awning { kg.min(12) } else { kg })
    }

    fn body_kind(&self) -> Kind {
        let iron = matches!(self.sort, Sort::FireEscape | Sort::Railing | Sort::Bracket);
        let preferred = self.kinds[if iron { 2 } else { 0 }];
        if preferred != 0 { return preferred; }
        self.kinds.into_iter().find(|&k| k != 0).unwrap_or(crate::kinds::kind(crate::kinds::STEEL, 0))
    }
}

impl Bodies {
    /// The page or the server built this into the world. Where boxes of it made room, what hung on the wall there is
    /// looked at. (A core that only draws is told too and never looks: it keeps a mark a sector, and no more.)
    pub(crate) fn built_a_room(&mut self, edit: &Edit) {
        let Edit::Boxes(boxes) = edit else { return };
        if !crate::bay::on() { return; }
        let side = SIDE as i32;
        for b in boxes.iter().filter(|b| b.kind == 0 && b.x0 < b.x1 && b.y0 < b.y1 && b.z0 < b.z1) {
            for x in b.x0.div_euclid(side)..=(b.x1 - 1).div_euclid(side) {
                for z in b.z0.div_euclid(side)..=(b.z1 - 1).div_euclid(side) { self.rooms_built.insert([x, z]); }
            }
        }
    }

    pub(super) fn fittings_pending(&self) -> bool {
        !self.rooms_built.is_empty() || self.fittings_changed().is_some()
    }

    /// The registry's revision, where the walls or the registry have changed since the last recount. None while nothing
    /// hangs anywhere.
    fn fittings_changed(&self) -> Option<u64> {
        registry::revision().filter(|&rev| self.ground.edit_gen != 0 && self.fitting_check != (self.ground.edit_gen, rev))
    }

    /// Recount after the edits have landed. This includes streamed blasts,
    /// which never call was_cut, and edits inserted in the middle of replay.
    pub(super) fn check_fittings(&mut self) {
        // A house's fittings are registered with its cells, and nothing here may have asked for those yet. The page draws
        // the awning all the same, over the open door of the bay it has just built.
        // (A few places a step: a saved world can be told of a thousand at once, and each makes its houses.)
        for _ in 0..PLACES_A_STEP {
            let Some([x, z]) = self.rooms_built.pop_first() else { break };
            let [x, z] = [x, z].map(|v| v * SIDE as i32);
            crate::bay::ensure_house_fittings_in(x, z, x + (SIDE as i32 - 1), z + (SIDE as i32 - 1));
        }
        let Some(rev) = self.fittings_changed() else { return };
        let (since, old) = self.fitting_check;
        self.fitting_check = (self.ground.edit_gen, rev);
        // A square of the city that comes in is logged as one wide change: it brings walls and takes none away.
        let all = rev != old || since < self.ground.dropped_mutation_gen;
        let candidates = registry::standing(None, |f| {
            let (lo, hi) = f.anchor_bounds();
            (all || self.ground.changed_since(since, lo, hi)) && f.anchor_edited(&self.ground)
        });
        // Decide the whole batch before removing any proxies.
        let falling: Vec<_> = candidates.into_iter().filter(|f| f.unsupported(&mut self.ground)).collect();
        for f in falling {
            if f.made_way(&mut self.ground) {
                self.take_down(&f);
            } else {
                self.drop_fitting(&f, f.body_cells(), knock::CUT);
            }
        }
    }

    /// Off the wall with no body: `FELLED` then names none (0), and the page stops drawing it.
    fn take_down(&mut self, f: &PlacedFitting) {
        if !registry::mark_fallen(f.id) { return; }
        let proxy = self.proxy_runs(f, &f.body_cells());
        self.change(proxy);
        self.record_felled(0, f, knock::CUT);
    }

    fn record_felled(&mut self, id: u32, f: &PlacedFitting, how: u32) {
        let at = f.at();
        let [x, z] = f.wall().toward();
        self.record(FELLED, &[id, f.id, at[0] as u32, at[1] as u32, at[2] as u32, x.to_bits(), z.to_bits(), FITTING | how]);
    }

    /// Air for what the solver still has of its shape.
    fn proxy_runs(&mut self, f: &PlacedFitting, cells: &[[i32; 3]]) -> Vec<Run> {
        let mut erase: Vec<Run> = Vec::new();
        if f.proxy == Proxy::None { return erase; }
        for &[x, y, z] in cells {
            let k = self.ground.kind_unpredicted_no_alloc(x, y, z);
            if k == 0 || !f.kinds.contains(&k) { continue; }
            match erase.last_mut() {
                Some(r) if r.x1 == x && r.y == y && r.z == z => r.x1 += 1,
                _ => erase.push(Run { x0: x, x1: x + 1, y, z, kind: 0 }),
            }
        }
        erase
    }

    /// Test the actual occupied columns, so a car can drive under a sign
    /// or beside a projecting blade without striking its bounding sphere.
    pub(super) fn knock_fittings(&mut self, car: usize, h: f32, lo: [i32; 2], hi: [i32; 2]) {
        let bounds = self.list[car].aabb();
        let near = registry::standing(Some([lo[0], hi[0]]), |f| {
            let [x, y, z] = f.at();
            let reach = f.reach();
            let top = self.origin.corner([x, y, z])[1];
            let deck = if f.sort == Sort::FireEscape { 10.0 } else { 0.0 };
            let bottom = top - (f32::from(f.size[1]) / 4.0).ceil() - deck;
            x + reach >= lo[0] && x - reach < hi[0] && z + reach >= lo[1] && z - reach < hi[1]
                && top >= bounds.min[1] && bottom <= bounds.max[1]
        });
        for f in near {
            let cells = f.body_cells();
            let hit = cells.iter().filter_map(|&at| {
                let foot = add(self.origin.corner(at), [0.5, 0.0, 0.5]);
                self.knock_column(car, foot, 1.0, 0.5, h)
            }).max_by(|a, b| a.closing.total_cmp(&b.closing));
            if let Some(k) = hit {
                self.strike_fitting(k, f.weight(), f.body_kind(), |s| s.drop_fitting(&f, cells, knock::BY_CAR));
            }
        }
    }

    fn drop_fitting(&mut self, f: &PlacedFitting, cells: Vec<[i32; 3]>, how: u32) -> Option<u32> {
        if cells.is_empty() { return None; }
        let (mut lo, mut hi) = ([i32::MAX; 3], [i32::MIN; 3]);
        for &[x, y, z] in &cells {
            lo = [lo[0].min(x), lo[1].min(y), lo[2].min(z)];
            hi = [hi[0].max(x + 1), hi[1].max(y + 1), hi[2].max(z + 1)];
        }
        let erase = self.proxy_runs(f, &cells);
        if !registry::mark_fallen(f.id) { return None; }
        self.change(erase);
        let size = [0, 1, 2].map(|i| (hi[i] - lo[i]) as usize);
        let mut grid = vec![0; size.iter().product()];
        let kind = f.body_kind();
        for [x, y, z] in cells {
            grid[(x - lo[0]) as usize + size[0] * ((z - lo[2]) as usize + size[2] * (y - lo[1]) as usize)] = kind;
        }
        self.aim(lo);
        let id = self.next;
        self.next += 1;
        let mut body = Body::new(id, grid, size, lo).seat(self.origin);
        let at = f.at();
        body.weigh_felled(at, f.weight(), Some(f.sort));
        body.limit_points(64);
        body.persist_sleep = true;
        self.born(&body);
        self.record_felled(id, f, how);
        self.list.push(body);
        self.broadphase_stale = true;
        Some(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fittings::{FLAG_FALLEN, FittingWire, FITTING_STRIDE};
    use crate::kinds::{STEEL, kind};
    use living::tests::{car, records, the};

    const X: i32 = 552_010;
    const Y: i32 = 700;
    const Z: i32 = 665_010;
    const WALL: Kind = kind(BRICK, 1);
    const METAL: Kind = kind(STEEL, 2);

    fn fitting(sort: Sort, proxy: Proxy, y: i32) -> PlacedFitting {
        PlacedFitting {
            id: registry::fitting_id(42, y as u32), sort, proxy, form: 0,
            pos32: [X, y, Z].map(|v| v * POS_SCALE), yaw16: 0, mirrored: false,
            size: [40, 40, 16], kinds: [METAL, 0, METAL], text: None,
            anchor: [-5, -10, 5, 0], mass: 80, lit: true, fallen: false, seed: 42,
        }
    }

    fn install(b: &mut Bodies, f: &PlacedFitting) {
        let y = f.at()[1];
        b.change_boxes(vec![BoxRun { x0: X - 5, x1: X + 5, y0: y - 10, y1: y, z0: Z - 1, z1: Z, kind: WALL }]);
        b.change(f.proxy_cells().iter().map(|&[x, y, z]| Run { x0: x, x1: x + 1, y, z, kind: METAL }).collect());
        registry::register(f.clone());
    }

    fn cut(b: &mut Bodies, y: i32, cells: std::ops::Range<i32>) {
        b.change(cells.map(|i| {
            let x = X - 5 + i % 10;
            Run { x0: x, x1: x + 1, y: y - 10 + i / 10, z: Z - 1, kind: 0 }
        }).collect());
    }

    fn fallen() -> Vec<u32> {
        let n = registry::tell(X - 10, Z - 10, 20);
        // SAFETY: tell just packed n records and no subsequent query has run.
        let words = unsafe { std::slice::from_raw_parts(registry::told(), n * FITTING_STRIDE) };
        words.as_chunks::<FITTING_STRIDE>().0.iter().filter_map(|w| {
            let wire = FittingWire::from_words(w);
            let flags = (wire.meta >> 24) as u8;
            if flags & FLAG_FALLEN == 0 { return None; }
            assert_eq!(flags & registry::FLAG_LIT, 0);
            Some(wire.id as u32)
        }).collect()
    }

    #[test]
    fn half_holds_one_less_drops_and_clears_the_soffit_in_the_same_step() {
        registry::clear();
        let mut b = Bodies::new();
        let f = fitting(Sort::Awning, Proxy::Enclosed, Y);
        install(&mut b, &f);
        cut(&mut b, Y, 0..50);
        b.advance(STEP);
        assert!(fallen().is_empty());
        assert!(b.list.is_empty());
        for x in X - 4..X + 4 {
            for z in Z..Z + 3 { assert_eq!(b.ground.kind(x, Y - 9, z), METAL); }
        }
        b.out.clear();
        cut(&mut b, Y, 50..51);
        assert!(b.busy() > 0);
        b.advance(STEP);
        assert_eq!(fallen(), vec![f.id]);
        assert_eq!(records(&b.out, FELLED).len(), 1);
        assert_eq!(records(&b.out, EDIT).len(), 2);
        for x in X - 4..X + 4 {
            for z in Z..Z + 3 { assert_eq!(b.ground.kind(x, Y - 9, z), 0); }
        }
        assert_eq!(b.ground.kind(X + 4, Y - 1, Z - 1), WALL);
        assert_eq!(b.list.len(), 1);
        assert!(b.list[0].vel[1] < 0.0);
        assert!((1.0 / b.list[0].inv_mass - 12.0).abs() < 0.01);
        b.list[0].vel[1] = -100.0;
        b.advance(STEP);
        assert!(b.list[0].vel[1] > -99.0);
        registry::register(f);
        b.advance(STEP);
        assert_eq!(records(&b.out, FELLED).len(), 1);
        assert_eq!(fallen().len(), 1);
    }

    #[test]
    fn a_room_built_into_the_front_takes_its_awning_down_without_a_fall() {
        // A garage's bay, as the page lays it: air behind the front, over so much of the wall the awning hangs on.
        let bay = |b: &mut Bodies, wide: i32| {
            let air = BoxRun { x0: X - 5, x1: X - 5 + wide, y0: Y - 30, y1: Y, z0: Z - 40, z1: Z, kind: 0 };
            b.ground.push(Edit::Boxes(vec![air]), false, None);
        };
        let hung = |b: &mut Bodies| {
            registry::clear();
            let f = fitting(Sort::Awning, Proxy::Enclosed, Y);
            install(b, &f);
            b.advance(STEP);
            b.out.clear();
            f
        };
        let mut b = Bodies::new();
        let f = hung(&mut b);
        bay(&mut b, 6);
        b.advance(STEP);
        assert_eq!(fallen(), vec![f.id]);
        assert!(b.list.is_empty() && records(&b.out, BORN).is_empty(), "nothing lands on the pavement");
        let told = records(&b.out, FELLED);
        assert_eq!(told.iter().map(|r| (r[0], r[1], r[7])).collect::<Vec<_>>(), [(0, f.id, FITTING | knock::CUT)], "the page hides it");
        for [x, y, z] in f.proxy_cells() { assert_eq!(b.ground.kind(x, y, z), 0); }
        // A shop's room is no damage: its sign and awning stay over its new front, however its cells were written down,
        // and a shot that takes what else held one brings it down as ever.
        let rows = |x1: i32| (0..10).flat_map(move |i| (0..10).map(move |j| Run { x0: X - 5, x1, y: Y - 10 + i, z: Z - 1 - j, kind: 0 })).collect();
        for shop in [Edit::Runs(rows(X + 1)), Edit::Boxes(vec![BoxRun { x0: X - 5, x1: X + 1, y0: Y - 10, y1: Y, z0: Z - 10, z1: Z, kind: 0 }])] {
            let mut b = Bodies::new();
            let f = hung(&mut b);
            b.ground.push_walk_in(shop, None);
            cut(&mut b, Y, 6..7);
            b.advance(STEP);
            assert_eq!((fallen(), b.list.len()), (vec![f.id], 1));
        }
        // Where the room leaves it enough wall it stays, and a shot that takes the rest brings it down as ever.
        let mut b = Bodies::new();
        let f = hung(&mut b);
        bay(&mut b, 4);
        b.advance(STEP);
        assert!(fallen().is_empty() && b.list.is_empty());
        cut(&mut b, Y, 0..100);
        b.advance(STEP);
        assert_eq!((fallen(), b.list.len()), (vec![f.id], 1));
    }

    #[test]
    fn a_shop_keeps_its_awning_when_the_city_round_it_comes_in() {
        registry::clear();
        let mut b = Bodies::new();
        // Its wall is not in the ground's cells yet, as on a square that is still coming in.
        let f = fitting(Sort::Awning, Proxy::Enclosed, Y);
        registry::register(f.clone());
        b.change(vec![Run { x0: X + 900, x1: X + 901, y: Y, z: Z, kind: WALL }]);
        b.advance(STEP);
        b.ground.record_mutation(true, ([X - 4000, 0, Z - 4000], [X + 4000, 4096, Z + 4000]));
        b.out.clear();
        b.advance(STEP);
        assert!(fallen().is_empty() && b.list.is_empty());
        assert!(records(&b.out, FELLED).is_empty() && records(&b.out, EDIT).is_empty());
        // The wall arrives, and then somebody takes it down.
        install(&mut b, &f);
        b.advance(STEP);
        assert!(fallen().is_empty());
        cut(&mut b, Y, 0..51);
        b.advance(STEP);
        assert_eq!(fallen(), vec![f.id]);
    }

    #[test]
    fn fire_escape_storeys_have_independent_support_and_solver_cells() {
        registry::clear();
        let mut b = Bodies::new();
        let mut lower = fitting(Sort::FireEscape, Proxy::SolverOnly, Y);
        let mut upper = fitting(Sort::FireEscape, Proxy::SolverOnly, Y + 32);
        lower.size = [120, 128, 44];
        upper.size = lower.size;
        install(&mut b, &lower);
        install(&mut b, &upper);
        cut(&mut b, Y, 0..51);
        cut(&mut b, Y + 32, 0..50);
        b.advance(STEP);
        assert_eq!(fallen(), vec![lower.id]);
        assert_eq!(b.list.len(), 1);
        for [x, y, z] in lower.proxy_cells() { assert_eq!(b.ground.kind(x, y, z), 0); }
        for [x, y, z] in upper.proxy_cells() { assert_eq!(b.ground.kind(x, y, z), METAL); }
    }

    #[test]
    fn replay_and_late_registration_agree_on_the_same_fallen_set() {
        let replay = |reverse: bool| {
            registry::clear();
            let mut b = Bodies::new();
            let mut records_to_add = [Y, Y + 30, Y + 60].map(|y| fitting(Sort::Blade, Proxy::None, y));
            let mut edits = [(Y, 0..26), (Y + 30, 0..50), (Y, 26..51), (Y + 60, 0..75)];
            for f in &records_to_add { install(&mut b, f); }
            if reverse {
                registry::clear();
                edits.reverse();
                records_to_add.reverse();
            }
            for (y, cells) in edits { cut(&mut b, y, cells); }
            if reverse {
                b.ground.prune_mutations_before(b.ground.edit_gen);
                for f in records_to_add { registry::register(f); }
            }
            b.advance(STEP);
            let ids = fallen();
            assert_eq!(ids.len(), 2);
            assert_eq!(records(&b.out, FELLED).iter().map(|r| r[1]).collect::<Vec<_>>(), ids);
            ids
        };
        assert_eq!(replay(false), replay(true));
    }

    #[test]
    fn a_vehicle_pays_to_knock_a_sign_off_an_intact_wall() {
        registry::clear();
        let mut b = Bodies::new();
        let f = fitting(Sort::Fascia, Proxy::Enclosed, Y);
        install(&mut b, &f);
        let id = car(&mut b, [X - 48, Y - 10, Z]);
        assert!(b.set_mass_spec(id, ballast::MassSpec { mass: Some(1400.0), ..Default::default() }));
        b.list[0].vel[0] = 7.0;
        b.knock_down(STEP);
        assert!(fallen().is_empty());
        b.list[0].vel[0] = 150.0;
        b.knock_down(STEP);
        let hit = records(&b.out, FELLED);
        assert_eq!(hit.len(), 1);
        assert_eq!((hit[0][1], hit[0][7]), (f.id, FITTING | knock::BY_CAR));
        assert_eq!(fallen(), vec![f.id]);
        let sign = the(&b, hit[0][0]);
        assert!((1.0 / sign.inv_mass - f32::from(f.mass)).abs() < 0.01);
        assert!(sign.vel[0] > 0.0 && the(&b, id).vel[0] < 150.0);
        assert!(!f.unsupported(&mut b.ground));
        for [x, y, z] in f.proxy_cells() { assert_eq!(b.ground.kind(x, y, z), 0); }
    }

    #[test]
    fn replay_only_core_reports_anchor_loss_without_consuming_the_fall() {
        registry::clear();
        let mut f = fitting(Sort::Bracket, Proxy::None, Y);
        f.mass = 2;
        crate::INSTANCE.with_borrow_mut(|i| {
            let mut b = Box::new(Bodies::new());
            install(&mut b, &f);
            cut(&mut b, Y, 0..51);
            i.bodies = Some(b);
        });
        assert_eq!(fallen(), vec![f.id]);
        let mut b = crate::INSTANCE.with_borrow_mut(|i| i.bodies.take().unwrap());
        assert!(b.list.is_empty());
        b.advance(STEP);
        assert_eq!(records(&b.out, FELLED).len(), 1);
        assert!((1.0 / b.list[0].inv_mass - 2.0).abs() < 0.001);
    }

    #[test]
    fn phone_keeps_ten_lying_fittings_even_after_eleven_detach() {
        registry::clear();
        let mut b = Bodies::new();
        b.tier = Tier::Phone;
        for n in 0..11 {
            let y = Y + 20 * n;
            let f = fitting(Sort::Railing, Proxy::SolverOnly, y);
            install(&mut b, &f);
            cut(&mut b, y, 0..51);
        }
        b.tend_the_fallen();
        assert_eq!(fallen().len(), 11);
        assert_eq!(records(&b.out, FELLED).len(), 11);
        assert_eq!(records(&b.out, GONE).len(), 1);
        assert_eq!(b.list.len(), 10);
    }

    #[test]
    fn confirmed_blast_but_not_predicted_opening_drops_a_rotated_sign() {
        registry::clear();
        let mut b = Bodies::new();
        let mut f = fitting(Sort::Blade, Proxy::None, Y);
        f.yaw16 = 16384;
        f.mirrored = true;
        f.anchor = [0, -10, 10, 0];
        b.change_boxes(vec![BoxRun { x0: X - 1, x1: X, y0: Y - 10, y1: Y, z0: Z, z1: Z + 10, kind: WALL }]);
        registry::register(f.clone());
        let centre = [X - 1, Y - 5, Z + 5];
        assert!(b.predict_blast(1, centre, 8));
        b.advance(STEP);
        assert!(fallen().is_empty());
        b.ack_predicted_blasts(1);
        b.blast(centre, 8, None, false);
        let wall: Vec<_> = (0..100).map(|i| b.ground.kind(X - 1, Y - 10 + i / 10, Z + i % 10)).collect();
        assert!(wall.iter().filter(|&&k| k == WALL).count() < 50);
        assert!(f.unsupported(&mut b.ground));
        assert!(b.fittings_pending());
        b.advance(STEP);
        assert_eq!(fallen(), vec![f.id]);
    }

    #[test]
    fn loose_bricks_cannot_hold_a_sign_in_the_cut() {
        // The first pile now clears flying bricks. Put rubble into the
        // anchor explicitly so this check does not depend on where it spills.
        registry::clear();
        let mut b = Bodies::new();
        let f = fitting(Sort::Blade, Proxy::None, Y);
        install(&mut b, &f);
        assert!(!f.unsupported(&mut b.ground));
        b.change((0..51).map(|i| {
            let x = X - 5 + i % 10;
            Run { x0: x, x1: x + 1, y: Y - 10 + i / 10, z: Z - 1, kind: WALL | crate::kinds::RUBBLE }
        }).collect());
        assert!(rubble(b.ground.kind(X - 5, Y - 5, Z - 1)));
        assert_eq!(f.anchor_cells(&mut b.ground), [49, 51, 0]);
        b.advance(STEP);
        assert_eq!(fallen(), vec![f.id]);
    }
}
