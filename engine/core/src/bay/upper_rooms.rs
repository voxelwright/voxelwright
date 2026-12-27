//! Deterministic upper-story window metadata query for #1562 (#1443-compliant seeded lazy materialization).
//!
//! When a bullet, explosion, or player interaction breaches a sealed upper-story glass cell
//! (`GLASS` with colour index `242..=247`), the page calls `bay_upper_window_at(wx, wy, wz)` to
//! recover the exact `(buildingId, side, floor, bay, litStyle, frame)` matching `bay_window_layout`
//! and `wall_planes.rs` so the materialized breakable voxel room matches the GPU parallax ray-box
//! shader with zero swap mismatch.
use super::*;
use std::cell::RefCell;

/// Number of `f32` words written into `UPPER_WINDOW_OUT` on a hit.
pub const UPPER_WINDOW_WORDS: usize = 16;

/// Shared `#[repr(C)]` FFI layout for `bay_upper_window_ptr()`, locked in `abi_check.rs` & `ffi-abi.mjs`.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct UpperWindowInfo {
    pub building_id: f32,
    pub side: f32,
    pub floor: f32,
    pub bay: f32,
    pub lit_style: f32,
    pub storey: f32,
    pub module: f32,
    pub bay_width: f32,
    pub bay_height: f32,
    pub origin_x: f32,
    pub origin_y: f32,
    pub origin_z: f32,
    pub nx: f32,
    pub nz: f32,
    pub max_depth: f32,
    pub floor_y: f32,
}

const _: () = assert!(core::mem::size_of::<UpperWindowInfo>() == UPPER_WINDOW_WORDS * 4);

thread_local! {
    static UPPER_WINDOW_OUT: RefCell<[f32; UPPER_WINDOW_WORDS]> = const { RefCell::new([0.0; UPPER_WINDOW_WORDS]) };
}

fn edge_ring_start(p: &Pack, b: &Building, edge: usize) -> usize {
    let mut i = edge;
    while i > b.first {
        if p.verts[i - 1][2] & 4 != 0 {
            break;
        }
        i -= 1;
    }
    i
}

/// Whether the box the page would fill behind a window (`upper-window.ts::buildUpperRoomEdit`) has a cell in a building
/// whose own rooms stand there. Survey outlines overlap, and the depth above is measured in the window's building alone.
fn box_reaches_rooms(
    p: &Pack,
    has_rooms: &impl Fn(&Building) -> bool,
    [cx, cz]: [f32; 2],
    [nx, nz]: [f32; 2],
    width: f32,
    max_depth: f32,
) -> bool {
    let (half, depth) = (width * 0.5 + 0.5, max_depth.min(width * 2.0) + 0.5);
    let span = |mid: f32, along: f32, inward: f32| {
        let (near, far) = (mid.min(mid + inward * depth), mid.max(mid + inward * depth));
        ((near - along.abs() * half).floor() as i32, (far + along.abs() * half).ceil() as i32)
    };
    let ((x0, x1), (z0, z1)) = (span(cx, nz, -nx), span(cz, nx, -nz));
    p.buildings
        .iter()
        .filter(|b| b.low[0] <= x1 && b.high[0] >= x0 && b.low[1] <= z1 && b.high[1] >= z0 && b.stands() && has_rooms(b))
        .any(|b| {
            (z0..=z1).any(|z| {
                (x0..=x1).any(|x| {
                    let (dx, dz) = (x as f32 + 0.5 - cx, z as f32 + 0.5 - cz);
                    let inward = -(dx * nx + dz * nz);
                    (dx * nz - dz * nx).abs() <= half && (0.0..=depth).contains(&inward) && p.point_inside(b, x, z)
                })
            })
        })
}

/// Queries the active Bay packs for an eligible sealed upper-story window at local world cell `(wx, wy, wz)`.
/// Returns `Some([f32; 16])` ONLY when the cell passes the strict `#1443` `is_upper_parallax_eligible` gate.
/// A building whose rooms already stand in the world has no sealed windows, so it never answers, and neither does a
/// neighbor whose stamped room would reach into it.
pub fn upper_window_at(wx: i32, wy: i32, wz: i32) -> Option<[f32; UPPER_WINDOW_WORDS]> {
    sealed_window_at(wx, wy, wz, Building::has_rooms)
}

fn sealed_window_at(wx: i32, wy: i32, wz: i32, has_rooms: impl Fn(&Building) -> bool) -> Option<[f32; UPPER_WINDOW_WORDS]> {
    let origin = crate::world_source::origin();
    let [px, py, pz] = origin.local_to_pack(wx, wy, wz);
    STATE.with(|st| {
        state_with_ref(&st.packs, |packs| {
            let p = pick(packs, px, pz, 1)?;
            let (bi, mut probe) = p.building_idx(px, pz)?;
            let b = &p.buildings[bi];
            if b.special != 0 || has_rooms(b) {
                return None;
            }
            if landmark_at(p, px, py, pz) {
                return None;
            }
            let g = p.ground(px, pz);
            let roof = if let Some(tower) = b.tower() {
                tower.stack(px, pz, 1).0.max(g)
            } else if let Some(crown) = b.crown() {
                // A setback's own windows are not in the outline's wall.
                if crown.face(px, pz, 1, b.storey).is_some_and(|f| py > f.foot && f.far < probe.far) {
                    return None;
                }
                crown.elevation_at(px, pz, 1).max(g)
            } else if let Some(ev) = p.eval_fitted_roof(bi, px, pz, probe.far, 1) {
                ev.roof
            } else {
                let mut r = p.roof_raster(b, px, pz);
                if probe.looks & 128 != 0 && probe.far < 15.0 {
                    let eave = (probe.looks >> 8) as i16 as i32;
                    r = r.max(eave + 3);
                }
                r
            };
            let up = py - b.base;
            let top = roof - b.base;
            let raw_over_ground = py - g;
            probe.house = frontage::house(p, b, &probe);
            probe.shop = frontage::Shop::layout(p, b, &probe);
            if probe.shop.is_some_and(|shop| up <= shop.belt + 4) {
                return None;
            }
            let over_ground = probe.house.threshold.map_or(raw_over_ground, |grade| up - grade);
            let wb = bay_window_layout(b, &probe, up, top, over_ground)?;
            if !wb.has_opening {
                return None;
            }
            let storefront = wb.floor == 0
                && probe.looks & 2 != 0
                && over_ground < b.storey
                && (b.ground_floor == 1 || b.ground_floor == 4 || !b.home);
            if !is_upper_parallax_eligible(b, &probe, wb.floor, up, over_ground, wb.door, storefront) {
                return None;
            }
            let edge = probe.side as usize;
            if edge < b.first || edge >= b.first + b.count {
                return None;
            }
            let long = p.edge_len[edge];
            let module = b.module.max(1) as f32;
            if long < module {
                return None;
            }
            let a = p.verts[edge];
            let last = a[2] & 4 != 0 || edge + 1 == b.first + b.count;
            let c = p.verts[if last { edge_ring_start(p, b, edge) } else { edge + 1 }];
            let (dx, dz) = ((c[0] - a[0]) as f32 / long, (c[1] - a[1]) as f32 / long);
            let mid = [(a[0] + c[0]) as f32 * 0.5, (a[1] + c[1]) as f32 * 0.5];
            let inside = p.point_inside(b, (mid[0] + dz * 3.0).floor() as i32, (mid[1] - dx * 3.0).floor() as i32);
            let (nx, nz) = if inside { (-dz, dx) } else { (dz, -dx) };

            // Exact same bay center, module width, and vertical room frame as `wall-surface.ts::upperWindowPlane`:
            // `u` spans [0..1] across `module` centered at bay center; `v` spans [0..1] from `floor_y + 7` across `max(storey - 13, 10)`.
            let count = (long / module).floor().max(1.0);
            let along_center = ((long - count * module) * 0.5 + (wb.bay as f32 + 0.5) * module).clamp(1.0, (long - 1.0).max(1.0));
            let cx_pack = a[0] as f32 + dx * along_center;
            let cz_pack = a[1] as f32 + dz * along_center;
            let bay_width = b.module.clamp(12, 48) as f32;
            let bay_height = (b.storey - 13).max(10) as f32;
            let half_check = (bay_width * 0.45).max(4.0);

            // Measure safe inward depth staying strictly inside the building with >= 3 cells margin.
            let mut max_depth = 0i32;
            for d in 4..=56 {
                let test_d = d as f32 + 3.0;
                let tx = cx_pack - nx * test_d;
                let tz = cz_pack - nz * test_d;
                let lx = tx - dx * half_check;
                let lz = tz - dz * half_check;
                let rx = tx + dx * half_check;
                let rz = tz + dz * half_check;
                if p.point_inside(b, tx.floor() as i32, tz.floor() as i32)
                    && p.point_inside(b, lx.floor() as i32, lz.floor() as i32)
                    && p.point_inside(b, rx.floor() as i32, rz.floor() as i32)
                {
                    max_depth = d;
                } else {
                    break;
                }
            }
            if max_depth < 14 {
                return None;
            }
            if box_reaches_rooms(p, &has_rooms, [cx_pack, cz_pack], [nx, nz], bay_width, max_depth as f32) {
                return None;
            }

            let lit_style = window_glass_style(b.seed, wb.window_side, wb.floor, wb.bay, false).min(5);
            let floor_y_pack = b.base + wb.floor * b.storey;
            let sill_y_pack = floor_y_pack + 7;
            let ox = origin.origin_cells[0] as f32;
            let oy = origin.origin_cells[1] as f32;
            let oz = origin.origin_cells[2] as f32;

            Some([
                (b.seed & 0x007f_ffff) as f32,
                (wb.window_side & 0x7fff) as f32,
                wb.floor as f32,
                wb.bay as f32,
                lit_style as f32,
                b.storey as f32,
                b.module as f32,
                bay_width,
                bay_height,
                cx_pack - ox,
                sill_y_pack as f32 - oy,
                cz_pack - oz,
                nx,
                nz,
                max_depth as f32,
                floor_y_pack as f32 - oy,
            ])
        })
    })
}

/// Queries whether `(wx, wy, wz)` lies on an eligible sealed upper-story window pane.
/// Writes 16 floats into `bay_upper_window_ptr()` and returns `1` on hit, `0` otherwise.
#[unsafe(no_mangle)]
pub extern "C" fn bay_upper_window_at(wx: i32, wy: i32, wz: i32) -> i32 {
    if let Some(info) = upper_window_at(wx, wy, wz) {
        UPPER_WINDOW_OUT.with_borrow_mut(|out| *out = info);
        1
    } else {
        0
    }
}

/// Pointer to the 16-float `UpperWindowInfo` buffer populated by `bay_upper_window_at`.
#[unsafe(no_mangle)]
pub extern "C" fn bay_upper_window_ptr() -> *const f32 {
    UPPER_WINDOW_OUT.with_borrow(|out| out.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_tower() -> Building {
        Building {
            first: 0,
            count: 4,
            wall: kind(CONCRETE, grey(5)),
            trim: kind(PLASTER, WHITE),
            glass: None,
            storey: 35,
            module: 40,
            home: false,
            special: 0,
            ground_floor: 1,
            seed: 4242,
            base: 100,
            has_surveyed_bays: false,
            guessed_wall: false,
            eave_med: 450,
            low: [0, 0],
            high: [200, 200],
            form: None, traits: BuildingTraits::default(),
        }
    }

    #[test]
    fn eligibility_strictly_excludes_ground_floor_and_storefronts() {
        let b = test_tower();
        let long = 200.0;
        let top = 350;
        // Ground floor (floor 0) must NEVER emit sealed upper-story glass (242..=247).
        for bay in 0..4 {
            let along = (bay as f32 + 0.5) * 40.0 + 20.0;
            let p_street = Probe {
                shop: Some(frontage::Shop::test_shop(bay, 50.0, 25.0, 6, 38, 40)),
                escape_min: 0,
                house: Default::default(),
                inside: true,
                far: 1.5,
                side: 0,
                along,
                long,
                round: along,
                looks: 3,
                on: [0.0, 0.0],
            };
            for up in 0..=42 {
                let k = front(&b, &p_street, up, top, up, 1.5, 1, false);
                if material(k) == GLASS {
                    let ci = (k >> 8) as u8;
                    assert!(
                        ci >= WINDOW_UNLIT,
                        "#1443 violation: street-level shop/belt up={up} emitted upper parallax glass ci={ci}"
                    );
                }
            }
            // Floor 0 without shop struct (e.g. commercial ground floor) also NEVER emits 242..=247.
            let p_ground = Probe { shop: None, ..p_street };
            for up in 0..35 {
                let k = front(&b, &p_ground, up, top, up, 1.5, 1, false);
                if material(k) == GLASS {
                    let ci = (k >> 8) as u8;
                    assert!(
                        ci >= WINDOW_UNLIT,
                        "#1443 violation: floor 0 up={up} emitted upper parallax glass ci={ci}"
                    );
                }
            }
            // Hillside window where floor >= 1 but over_ground < 36 must ALSO be excluded.
            let k_hill = front(&b, &p_ground, 50, top, 25, 1.5, 1, false);
            if material(k_hill) == GLASS {
                let ci = (k_hill >> 8) as u8;
                assert!(
                    ci >= WINDOW_UNLIT,
                    "#1443 violation: low-over-ground window emitted upper parallax glass ci={ci}"
                );
            }
        }
    }

    #[test]
    fn upper_story_tower_windows_emit_sealed_parallax_palette_242_to_247() {
        let b = test_tower();
        let long = 200.0;
        let top = 350;
        let mut upper_glass = 0;
        let mut lit_upper = 0;
        let mut unlit_upper = 0;
        for floor in 1..7 {
            for bay in 0..4 {
                let along = (bay as f32 + 0.5) * 40.0 + 3.0;
                let p = Probe {
                    shop: None,
                    escape_min: 0,
                    house: Default::default(),
                    inside: true,
                    far: 1.5,
                    side: 0,
                    along,
                    long,
                    round: along,
                    looks: 3 | 128,
                    on: [0.0, 0.0],
                };
                let up = floor * 35 + 14;
                let k = front(&b, &p, up, top, up, 1.5, 1, false);
                if material(k) == GLASS {
                    let ci = (k >> 8) as u8;
                    assert!(
                        (WINDOW_UPPER_UNLIT..WINDOW_UNLIT).contains(&ci),
                        "eligible upper-story glass (floor={floor}, bay={bay}) must use 242..=247, got {ci}"
                    );
                    upper_glass += 1;
                    if ci == WINDOW_UPPER_UNLIT {
                        unlit_upper += 1;
                    } else {
                        lit_upper += 1;
                    }
                }
            }
        }
        assert!(upper_glass >= 16, "expected upper-story glass cells, got {upper_glass}");
        assert!(lit_upper > 0 && unlit_upper > 0, "expected mix of lit ({lit_upper}) and unlit ({unlit_upper}) upper windows");
    }

    /// Flat ground at 100 and flat roofs at 300 over square outlines, each a plain block of flats. The outlines are
    /// looked up in the order given, as a survey's overlapping ones are.
    fn block(lots: &[[i32; 4]]) -> Vec<u8> {
        let (gw, tw) = (65i32, 128i32);
        let mut b: Vec<u8> = Vec::new();
        let n = lots.len() as i32;
        for v in [0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, n, 4 * n, 0, 0] {
            b.extend(v.to_le_bytes());
        }
        b.extend(std::iter::repeat_n(100i16.to_le_bytes(), (gw * gw) as usize).flatten());
        for z in 0..tw {
            for x in 0..tw {
                let built = lots.iter().any(|l| (l[0]..l[2]).contains(&(x * 5)) && (l[1]..l[3]).contains(&(z * 5)));
                b.extend((if built { 300i16 } else { NONE }).to_le_bytes());
            }
        }
        b.extend(std::iter::repeat_n(YARD, (tw * tw) as usize));
        b.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
        for i in 0..n {
            for v in [4 * i, 4, kind(CONCRETE, grey(5)) as i32, kind(PLASTER, WHITE) as i32, 35 | 40 << 8 | (7 + i) << 24, 100] {
                b.extend(v.to_le_bytes());
            }
        }
        for &[x0, z0, x1, z1] in lots {
            for v in [[x0, z0, 3], [x1, z0, 1], [x1, z1, 1], [x0, z1, 1 | 4]] {
                for n in v {
                    b.extend(n.to_le_bytes());
                }
            }
        }
        b
    }

    fn with_block(lots: &[[i32; 4]], f: impl FnOnce()) {
        reset();
        STATE.with(|st| state_with_mut(&st.room, |b| *b = block(lots)));
        assert_eq!(load(), 1);
        f();
        reset();
    }

    /// Every sealed pane standing over a rectangle of the ground.
    fn sealed_panes([x0, z0, x1, z1]: [i32; 4]) -> Vec<[i32; 3]> {
        let mut out = Vec::new();
        for z in z0 - 2..z1 + 2 {
            for x in x0 - 2..x1 + 2 {
                out.extend((101..300).map(|y| [x, y, z]).filter(|&[x, y, z]| {
                    let k = kind_single(x, y, z);
                    material(k) == GLASS && (WINDOW_UPPER_UNLIT..WINDOW_UNLIT).contains(&((k >> 8) as u8))
                }));
            }
        }
        out
    }

    const HOME: [i32; 4] = [100, 200, 260, 400];

    #[test]
    fn a_sealed_window_without_rooms_answers_as_it_always_did() {
        with_block(&[HOME], || {
            let panes = sealed_panes(HOME);
            assert!(panes.len() > 1000, "{} sealed panes", panes.len());
            let answers: Vec<_> = panes.iter().filter_map(|&[x, y, z]| upper_window_at(x, y, z)).collect();
            assert_eq!(answers.len(), panes.len());
            // The street front's second floor, third window: everything a stamped room is made from.
            let third = answers.iter().find(|a| a[1] == 0.0 && a[2] == 2.0 && a[3] == 2.0).unwrap();
            assert_eq!(third[4..], [third[4], 35.0, 40.0, 40.0, 22.0, 200.0, 177.0, 200.0, 0.0, -1.0, 56.0, 170.0]);
            assert_eq!(unsafe { *bay_upper_window_ptr() }, 0.0);
            let [x, y, z] = panes[0];
            assert_eq!(bay_upper_window_at(x, y, z), 1);
            assert_eq!(UPPER_WINDOW_OUT.with_borrow(|o| *o), upper_window_at(x, y, z).unwrap());
        });
    }

    #[test]
    fn a_building_with_rooms_never_answers_and_its_neighbor_is_unchanged() {
        let next = [340, 200, 500, 400];
        with_block(&[HOME, next], || {
            let rooms = |b: &Building| b.low == [HOME[0], HOME[1]];
            let (own, other) = (sealed_panes(HOME), sealed_panes(next));
            assert!(own.len() > 1000 && other.len() > 1000);
            for [x, y, z] in own {
                assert!(sealed_window_at(x, y, z, |_| false).is_some());
                assert_eq!(sealed_window_at(x, y, z, rooms), None, "a stamp inside standing rooms from {x},{y},{z}");
            }
            for [x, y, z] in other {
                let before = sealed_window_at(x, y, z, |_| false);
                assert!(before.is_some());
                assert_eq!(sealed_window_at(x, y, z, rooms), before);
            }
        });
    }

    /// Survey outlines can lie over each other. The page fills the whole box it is told of, whoever owns the cells.
    #[test]
    fn a_stamp_that_would_reach_a_neighbors_rooms_is_refused() {
        let behind = [100, 230, 260, 420];
        with_block(&[HOME, behind], || {
            let rooms = |b: &Building| b.low == [behind[0], behind[1]];
            let front: Vec<_> = sealed_panes(HOME).into_iter().filter(|p| p[2] < 203).collect();
            assert!(front.len() > 300);
            for [x, y, z] in front {
                assert!(sealed_window_at(x, y, z, |_| false).is_some());
                assert_eq!(sealed_window_at(x, y, z, rooms), None, "a stamp through the wall behind {x},{y},{z}");
            }
        });
    }

    /// The exported query is what every page and worker asks: it must go by the building's own word, and tell nothing
    /// of a window it refuses.
    #[test]
    fn the_exported_query_goes_by_the_buildings_own_rooms() {
        with_block(&[HOME], || {
            let active = STATE.with(|st| state_with_ref(&st.packs, |packs| packs[0].buildings[0].has_rooms()));
            for [x, y, z] in sealed_panes(HOME) {
                UPPER_WINDOW_OUT.with_borrow_mut(|o| *o = [-7.0; UPPER_WINDOW_WORDS]);
                assert_eq!(bay_upper_window_at(x, y, z), i32::from(!active));
                assert_eq!(UPPER_WINDOW_OUT.with_borrow(|o| *o == [-7.0; UPPER_WINDOW_WORDS]), active);
            }
        });
    }
}
