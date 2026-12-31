//! One private stair, three bedrooms and one shared kitchen. The street bedroom and the
//! living room face the front. Two more bedrooms face the light courts, across the hall
//! from one another. The bathroom closes the hall against the blind rear party wall.

use super::*;

pub(super) fn taste(site: &Site, key: u32) -> u8 {
    (site.choice(500 + key) * 256.0) as u8
}

pub(in crate::houses) struct Floor<'a> {
    plan: &'a Plan,
    site: &'a Site,
    ground: &'a GroundPlan,
    rear: i16,
    court_edges: [i16; 2],
    compact: bool,
}

const FRONT_BED: i16 = 248;
const BATH_DEPTH: i16 = 112;
// 63 q of open sky between the two 8 q walls leaves the side sash and both
// ends of its 56 q cap clear of the returns.
const COURT_FRONT: i16 = 345;
const COMPACT_REAR: i16 = COURT_FRONT + WALL + 63 + WALL;

impl<'a> Floor<'a> {
    /// The caller must establish single dwelling and single wing ownership separately.
    /// A failed fit emits nothing. Use the same plan for the shell, courts and rooms.
    pub(in crate::houses) fn fit(plan: &'a Plan, site: &'a Site, ground: &'a GroundPlan) -> Option<Self> {
        if site.floors != 1 || plan.floors.len() != 2 || site.streets != 1 || plan.corner || plan.right_street || plan.back_street
            || plan.wing_seams != 0 || site.extras.bay_cols != 0 || site.extras.has(ORN_SECONDARY_WING) || site.is_legacy_edwardian()
            || !matches!(ground.trade, HouseTrade::Garages | HouseTrade::Stoop) || ground.shop_wall.is_some()
            || ground.zones.len() != 2 || ground.zones.iter().any(|z| !matches!(z.usage, ZoneUse::Trade(t) if t == ground.trade))
            || site.extras.ground_pattern_kind() == GroundPattern::ShopStair
            || matches!(site.extras.roof_kind(), RoofExtra::GablePeak | RoofExtra::Mansard)
        {
            return None;
        }
        let [s0, s1] = plan.stair;
        // Keep both the normal straight flight and the central roof equipment. On wider
        // fronts the skylight and vents move over a light court.
        let front = [[WALL, s0 - PARTITION], [s1 + PARTITION, plan.w - WALL]];
        if s1 - s0 != 80 || plan.door() != plan.w / 2 || (s0 - WALL).max(plan.w - WALL - s1) >= 140
            || !(MIN_GROUND_H..=184).contains(&(plan.first() - plan.lobby)) || plan.roof() - SLAB - plan.first() < 92
            || plan.front.bays.iter().any(|&m| !front.iter().any(|&[lo, hi]| m - plan.bay.w / 2 >= lo && m + plan.bay.w / 2 <= hi))
            || front.iter().any(|&[lo, hi]| hi - lo < 102 || !plan.front.windows.iter().chain(&plan.front.bays).any(|&m| m >= lo + 16 && m <= hi - 16))
        {
            return None;
        }
        // With no second kitchen to fit between court and bedroom we can use a shorter
        // court on intermediate depths. Keep the rear chimney clear and leave room for
        // a wardrobe, a double bed and a 1 m cross aisle in each rear bedroom.
        let left = Depths::of(&plan.mirrored());
        let right = Depths::of(plan);
        let court_edges = [plan.w - left.x, right.x];
        let (rear, compact) = match (left.court, right.court) {
            (Some(l), Some(r)) if l.o[1] == r.o[1] => (l.o[1] + WALL, false),
            (None, None) => (COMPACT_REAR, true),
            _ => return None,
        };
        let deep = plan.d - WALL - rear;
        (200..=400).contains(&deep).then_some(Self { plan, site, ground, rear, court_edges, compact })
    }

    /// Replaces only stairs_and_flats. The style has already placed its normal courts.
    pub(in crate::houses) fn build(&self, b: &mut Builder, p: &Paint) {
        let plan = self.plan;
        if self.compact {
            let court = |edge| Court {
                a: [edge + WALL, plan.w - WALL],
                o: [COURT_FRONT + WALL, self.rear - WALL],
            };
            build_court(b, p, plan, court(self.court_edges[1]));
            b.flip(f32::from(plan.w), |b| build_court(b, p, plan, court(plan.w - self.court_edges[0])));
        }
        let (left, right) = ground_lobby_doors(plan, self.ground);
        let garage = self.ground.zones.iter().any(|z| self.ground.garage_front(z.a).is_some());
        stairs_with_doors(b, p, plan, &left, &right, Access::Standard, garage, Some(self));
        self.furnish(b);
    }

    fn bath(&self) -> Room {
        let plan = self.plan;
        let back = plan.d - WALL;
        Room {
            a: [plan.stair[0] - PARTITION, plan.stair[1] + PARTITION],
            o: [back - BATH_DEPTH, back],
            y: plan.first(),
            high: plan.roof() - SLAB - plan.first(),
        }
    }

    pub(super) fn partitions(&self, b: &mut Builder, p: &Paint, top: i16) {
        let plan = self.plan;
        let [_, s1] = plan.stair;
        let bath = self.bath();
        let [left, right] = bath.a;
        let y = bath.y;
        let span = [y, y + bath.high];
        // Guard the entire well on the climbing side. The landing itself flows into
        // the hall and kitchen. Neither side has a flat entrance or a closing wall.
        partition(b, p, 0, Way::O, left, [WALL, top + 4], span, &[], None);
        partition(b, p, 0, Way::Back, s1, [WALL, 196], span, &[], None);
        partition(b, p, 1, Way::A, FRONT_BED, [WALL, left], span, &[(left - 24, y)], None);
        // Close just the strip beside each court. The rest of the wall, including
        // its sash, belongs to the court. Both leaves swing into the bedrooms.
        let door = [(self.rear + 36, y)];
        let sides = [self.rear, bath.o[1]];
        partition(b, p, 2, Way::O, left - PARTITION, sides, span, &door, None);
        partition(b, p, 3, Way::Back, right, sides, span, &door, None);
        let [inner_left, inner_right] = self.court_edges;
        partition(b, p, 2, Way::A, self.rear - PARTITION, [inner_left, left], span, &[], None);
        partition(b, p, 3, Way::A, self.rear - PARTITION, [right, inner_right], span, &[], None);
        partition(b, p, 1, Way::A, bath.o[0] - PARTITION, bath.a, span, &[(right - 26, y)], None);
    }

    fn furnish(&self, b: &mut Builder) {
        let bath = self.bath();
        let [left, right] = bath.a;
        let taste = |k| taste(self.site, k);
        let white = kind(PLASTER, WHITE);
        let units = bathroom(b, kind(PLASTER, colour(9, taste(36) % 3)));
        bath.set(b, Side::Left, bath.mid().1, 1, units);
        b.out = !at_home(&taste, 4, 35);
        bath.light(b, bath.mid(), white);
        let hall = Room { o: [self.rear - 60, bath.o[0] - PARTITION], ..bath };
        b.out = !at_home(&taste, 5, 60);
        hall.light(b, (hall.mid().0, self.rear - 36), white);
        hall.light(b, (hall.mid().0, bath.o[0] - 48), white);
        if bath.o[0] - self.rear >= 140 {
            let linen = wardrobe(b, 52, taste(12));
            hall.set(b, Side::Left, self.rear + 100, 1, linen);
        }

        let front = Room { a: [WALL, left], o: [WALL, FRONT_BED], ..bath };
        let of = cloths(taste(20));
        let (double, robe, writing, seat) = (bed(b, 52, of), wardrobe(b, 50, taste(21)), desk(b), chair(b, of[1]));
        front.set(b, Side::Back, WALL + 31, 1, double);
        front.set(b, Side::Left, 120, 1, robe);
        front.set(b, Side::Left, 54, 1, writing);
        front.set(b, Side::Right, 54, front.wide() - 42, seat);
        b.out = !at_home(&taste, 20, 30);
        front.light(b, front.mid(), of[1]);
        let books = bookcase(b, 44, 78, 3);
        let landing = Room { o: [FRONT_BED + PARTITION, COURT_FRONT], ..front };
        landing.set(b, Side::Left, landing.mid().1, 1, books);
        b.out = !at_home(&taste, 5, 60);
        landing.light(b, landing.mid(), white);

        for (i, (a, outer)) in [([WALL, left - PARTITION], Side::Left), ([right + PARTITION, self.plan.w - WALL], Side::Right)].into_iter().enumerate() {
            let room = Room { a, o: [self.rear, bath.o[1]], ..bath };
            let tone = taste(22 + i as u32);
            b.out = !at_home(&taste, 22 + i as u32, 30);
            let (bed, robe, lamp) = (bed(b, 56, cloths(tone)), wardrobe(b, 44, tone), nightstand(b));
            room.set(b, Side::Back, room.mid().0, 1, bed);
            room.set(b, Side::Back, a[0] + 10, 1, lamp);
            // Between the door casing and bed, away from the court sash.
            let inner = if i == 0 { Side::Right } else { Side::Left };
            room.set(b, inner, self.rear + 86, 1, robe);
            room.light(b, room.mid(), white);
            if room.deep() >= 260 {
                let (desk, seat) = (desk(b), chair(b, cloths(tone)[2]));
                room.set(b, outer, self.rear + 122, 1, desk);
                room.set(b, inner, self.rear + 122, room.wide() - 42, seat);
            }
        }

        // Keep the entire inner aisle free beside the four chairs and cooker.
        let day = Room { a: [right, self.plan.w - WALL], o: [WALL, COURT_FRONT], ..bath };
        let of = cloths(taste(0));
        let (couch, picture, table, chair) = (sofa(b, 76, of), picture(b, 44, 24, taste(1)), table(b, 52, 36, of), chair(b, of[2]));
        day.set(b, Side::Right, 66, 1, couch);
        day.set(b, Side::Right, 66, 0, picture);
        b.out = !at_home(&taste, 0, 100);
        day.light(b, (day.mid().0, 66), of[1]);
        let a = day.a[1] - 36;
        day.set(b, Side::Front, a, 160 - WALL, table);
        for x in [a - 12, a + 12] {
            day.set(b, Side::Front, x, 124 - WALL, chair);
            day.set(b, Side::Back, x, day.o[1] - 196, chair);
        }
        b.out = !at_home(&taste, 1, 55);
        day.light(b, (a, 160), white);
        let units = kitchen(b, 124, taste(37));
        // Mirror the run to keep the refrigerator at the dining end.
        b.stand(units, f32::from(day.a[1] - 1), f32::from(day.y), 274.0, 2, true);
        b.out = !at_home(&taste, 3, 70);
        day.light(b, (day.mid().0, 274), white);
        b.out = false;
    }
}
