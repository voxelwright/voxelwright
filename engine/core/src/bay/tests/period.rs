//! Keep the same footprint, seed, colour and lidar across periods. Check the
//! emitted planes and the actual cells, independent of the family selector.
use super::*;

fn row(year: i32, land: i32) -> [i32; 12] {
    [0, 42, 0, 200, -1, 140, 0, 0, year, land, 120, 1]
}

// The shared pack() fixture ends with a building, four vertices and a tree.
fn building_offset(bytes: &[u8]) -> usize {
    bytes.len() - (24 + 4 * 12 + 16)
}

fn style_bytes(raw: &mut [u8]) -> &mut [u8] {
    let start = building_offset(raw) + 16;
    &mut raw[start..start + 4]
}

fn vertex(raw: &mut [u8], corner: usize) -> &mut [u8] {
    let start = building_offset(raw) + 24 + corner * 12;
    &mut raw[start..start + 12]
}

fn set_corner(raw: &mut [u8], corner: usize, x: i32, z: i32) {
    let v = vertex(raw, corner);
    v[..4].copy_from_slice(&x.to_le_bytes());
    v[4..8].copy_from_slice(&z.to_le_bytes());
}

fn set_width(raw: &mut [u8], width: i32) {
    set_corner(raw, 1, 200 + width, 200);
    set_corner(raw, 2, 200 + width, 400);
}

fn set_eave(raw: &mut [u8], corner: usize, height: i32, detail: u8) {
    let flags = 3u32 | 128 | (height as u32) << 8 | u32::from(detail) << 24;
    vertex(raw, corner)[8..].copy_from_slice(&flags.to_le_bytes());
}

fn block(home: bool, detail: u8) -> Vec<u8> {
    let mut bytes = pack();
    for g in bytes[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0 {
        g.copy_from_slice(&140i16.to_le_bytes());
    }
    let style = 32u32 | 40 << 8 | u32::from(home) << 16;
    style_bytes(&mut bytes).copy_from_slice(&style.to_le_bytes());
    set_eave(&mut bytes, 0, 260, detail);
    bytes
}

fn install(raw: Vec<u8>, cooked: bool) -> Vec<street_faces::StreetFace> {
    clear();
    style(true);
    STATE.with(|s| state_with_mut(&s.room, |r| *r = raw));
    if cooked {
        assert!(cook(true) > 0);
        STATE.with(|s| state_with_mut(&s.room, |r| *r = STATE.with(|s| s.cooked.borrow().clone())));
    }
    assert_eq!(load(), 1);
    let ptr = street_faces::bay_street_faces_local(300, 160);
    // SAFETY: copy the returned batch before the next face query.
    unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec()
}

fn opening(lo: i32, hi: i32) -> Vec<Kind> {
    let mut cells = Vec::new();
    for x in lo..hi {
        for z in 190..207 {
            for y in 141..169 {
                cells.push(kind_single(x, y, z));
            }
        }
    }
    cells
}

const STOOP: [i32; 12] = [0, 42, 0, 35, 18, 140, 5, 0, 1930, 2, 120, 2];
const GARAGE: [i32; 12] = [0, 42, 110, 155, 132, 140, 2, 0, 1930, 2, 120, 2];
const CAFE: [i32; 12] = [0, 42, 40, 100, 70, 140, 1, 8, 1930, 2, 120, 1];

#[test]
fn tenant_keeps_the_stoop_garage_and_gap_in_both_readers() {
    for cooked in [false, true] {
        let raw = block(true, 14);
        install(sff1(raw.clone(), &[STOOP, GARAGE]), cooked);
        let before = [opening(205, 230), opening(312, 352), opening(360, 390)];
        assert_eq!(kind_single(218, 154, 201), 0);
        assert_eq!(material(kind_single(218, 154, 204)), WOOD);
        assert_eq!(material(kind_single(332, 154, 201)), WOOD);
        let faces = install(sff1(raw, &[STOOP, CAFE, GARAGE]), cooked);
        assert_eq!(
            before,
            [opening(205, 230), opening(312, 352), opening(360, 390)]
        );
        let positions = |form| {
            faces
                .iter()
                .filter(|f| f.form == form)
                .map(|f| (f.x + 300.0, f.ground, f.width))
                .collect::<Vec<_>>()
        };
        assert_eq!(positions(17.), vec![(218., 140., 10.)]);
        assert_eq!(positions(0.), vec![(270., 140., 60.)]);
        assert_eq!(positions(25.), vec![(332., 140., 38.)]);
        assert_eq!(material(kind_single(270, 144, 201)), WOOD);
        assert_eq!(material(kind_single(270, 154, 201)), GLASS);
        for f in faces
            .iter()
            .filter(|f| f.form == 24. || (f.form == 10. && f.ground < 177.))
        {
            assert!(
                f.x + f.width / 2. <= -60. || f.x - f.width / 2. >= 0.,
                "masonry crosses cafe"
            );
        }
    }
    clear();
}

#[test]
fn inferred_carriage_door_survives_even_without_reservation() {
    let raw = block(true, 10);
    let mut entry = STOOP;
    entry[4] = 20;
    install(sff1(raw.clone(), &[entry]), false);
    let before = opening(364, 396);
    let mut conflict = CAFE;
    conflict[2..5].copy_from_slice(&[150, 200, 181]);
    let faces = install(sff1(raw, &[entry, CAFE, conflict]), true);
    assert!(faces.iter().any(|f| f.form == 25. && f.x == 80.));
    assert_eq!(
        faces
            .iter()
            .filter(|f| f.form == 0.)
            .map(|f| f.x)
            .collect::<Vec<_>>(),
        [-30.]
    );
    assert!(before == opening(364, 396));
    clear();
}

fn reach(down: i32) -> i32 {
    (1..=14)
        .filter(|d| kind_single(250, 260 - down, 200 - d) != 0)
        .max()
        .unwrap_or(0)
}

fn glazed(y: i32) -> usize {
    (240..280)
        .filter(|&x| material(kind_single(x, y, 201)) == GLASS)
        .count()
}

#[test]
fn victorian_fits_three_cheeks_with_a_deep_return() {
    let faces = install(sff1(block(true, 3), &[row(1890, 1)]), false);
    assert!(faces.iter().any(|f| f.form == 26. && f.canopy == 0.));
    assert!(faces.iter().any(|f| f.form == 26. && f.canopy < 0.));
    assert!(faces.iter().any(|f| f.form == 26. && f.canopy > 0.));
    assert!(reach(0) >= 7);
    assert!((190..196).any(|z| material(kind_single(221, 185, z)) == GLASS));
    clear();
}

#[test]
fn edwardian_flats_have_pairs_and_a_shallower_crown() {
    let faces = install(sff1(block(true, 3), &[row(1912, 2)]), true);
    assert!(faces.iter().all(|f| f.form != 26.));
    assert!((4..=6).contains(&reach(0)));
    assert!((16..=22).contains(&glazed(185)));
    assert_ne!(material(kind_single(260, 185, 201)), GLASS);
    clear();
}

#[test]
fn interwar_stucco_has_a_broad_picture_window_and_garage() {
    let faces = install(sff1(block(true, 15), &[STOOP, GARAGE]), true);
    assert!(faces.iter().all(|f| f.form != 26. && f.form != 13.));
    assert!(glazed(185) >= 24);
    assert!(reach(0) <= 3);
    assert_eq!(material(kind_single(332, 154, 201)), WOOD);
    clear();
}

#[test]
fn masonry_has_recessed_industrial_lights_and_deep_piers() {
    let faces = install(sff1(block(false, 3), &[row(1937, 4)]), false);
    assert!(faces.iter().all(|f| f.form != 26. && f.form != 13.));
    assert!(glazed(186) >= 20);
    assert!(glazed(186) > glazed(185));
    assert!(kind_single(240, 185, 199) != 0);
    clear();
}

#[test]
fn modern_has_tall_glazing_and_no_classical_trim() {
    let faces = install(sff1(block(false, 3), &[row(2002, 3)]), true);
    assert!(faces.iter().all(|f| !matches!(f.form as i32, 13 | 26)));
    assert!(glazed(177) >= 28);
    assert!(glazed(189) >= 28);
    assert!(reach(0) <= 2);
    clear();
}

#[test]
fn missing_or_conflicting_evidence_stays_quiet() {
    let mut unknown = row(1890, 1);
    unknown[10] = 0;
    let mut tall = row(1890, 1);
    tall[10] = 430;
    for record in [unknown, tall, row(0, 1), row(1890, 5)] {
        let faces = install(sff1(block(true, 3), &[record]), false);
        assert!(faces.iter().all(|f| !matches!(f.form as i32, 13 | 26)));
        assert!(reach(0) <= 2);
    }
    assert!(install(block(true, 3), false).iter().any(|f| f.form == 26.));
    clear();
}

#[test]
fn tenant_confidence_never_dates_the_building() {
    let mut gap = row(1890, 2);
    gap[11] = 0; // unknown tenant, known construction year
    let raw = block(true, 3);
    let mut shop = CAFE;
    shop[8] = 1890;
    let crown = |f: &street_faces::StreetFace| f.form == 13. || f.form == 26.;
    let before = install(sff1(raw.clone(), &[gap]), false);
    let after = install(sff1(raw, &[shop]), true);
    assert_eq!(
        before.iter().filter(|f| crown(f)).count(),
        after.iter().filter(|f| crown(f)).count()
    );
    assert!(before.iter().any(crown));
}

#[test]
fn no_tenant_when_a_proposal_lacks_confidence() {
    let mut doubtful = CAFE;
    doubtful[11] = 0;
    let faces = install(sff1(block(true, 3), &[doubtful]), true);
    assert!(faces.iter().all(|f| f.form != 0.));
}

#[test]
fn fallback_on_existing_shop_preserves_continuous_canopies() {
    let mut raw = block(true, 16);
    style_bytes(&mut raw)[2] |= 1 << 4;
    let canopies = |bytes| {
        install(bytes, false)
            .into_iter()
            .filter(|f| f.form == 0.)
            .map(|f| (f.x, f.z, f.width, f.ground, f.canopy))
            .collect::<Vec<_>>()
    };
    let before = canopies(raw.clone());
    assert_eq!(before.len(), 4);
    let mut fallback = row(1911, 2);
    fallback[11] = 0;
    assert_eq!(canopies(sff1(raw, &[fallback])), before);
}

#[test]
fn an_existing_single_shop_keeps_its_canopy_to_the_end_of_shop_range() {
    let mut raw = block(false, 16);
    style_bytes(&mut raw)[2] |= 1 << 4;
    set_width(&mut raw, 62);
    let mut shop = CAFE;
    shop[2..5].copy_from_slice(&[0, 50, 12]);
    let mut gap = row(1930, 2);
    gap[2..4].copy_from_slice(&[50, 62]);
    gap[11] = 0;
    let at_wall = install(sff1(raw, &[shop, gap]), true);
    assert!(
        at_wall
            .iter()
            .any(|f| f.form == 0. && f.x == -69. && f.width == 62. && f.canopy == 1.)
    );
    let ptr = street_faces::bay_street_faces_local(231, -600);
    // SAFETY: access only until the next batch.
    let far = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
    assert!(far.iter().any(|f| f.form == 0. && f.x == 0. && f.z == 800.));
    clear();
}

#[test]
fn existing_commercial_sections_survive_beside_a_partial_tenant() {
    let mut raw = block(false, 16);
    style_bytes(&mut raw)[2] |= 1 << 4;
    let runs = |bytes| {
        install(bytes, true)
            .into_iter()
            .filter(|f| f.form == 0. && f.x >= 0.)
            .map(|f| (f.x, f.width, f.canopy, f.seed, f.glass))
            .collect::<Vec<_>>()
    };
    let before = runs(raw.clone());
    let cells = opening(307, 389);
    assert_eq!(before.len(), 2);
    assert_eq!(runs(sff1(raw, &[CAFE])), before);
    assert!(cells == opening(307, 389));
}

#[test]
fn a_reservation_never_restyles_a_special_building() {
    let mut lobby = row(2010, 3);
    lobby[6] = 4;
    let wall = || {
        (235..285)
            .flat_map(|x| (175..251).map(move |y| kind_single(x, y, 201)))
            .collect::<Vec<_>>()
    };
    for flag in [2, 8] {
        let mut raw = block(false, 3);
        style_bytes(&mut raw)[2] |= flag;
        install(raw.clone(), false);
        let before = wall();
        install(sff1(raw, &[lobby]), true);
        assert!(before == wall(), "style flags {flag}");
    }
}

#[test]
fn shop_boundary_cannot_step_the_window_head_or_change_upper_floors() {
    let upper = || {
        (280..320)
            .flat_map(|x| (204..255).map(move |y| kind_single(x, y, 201)))
            .collect::<Vec<_>>()
    };
    install(sff1(block(true, 2), &[row(1930, 2)]), false);
    let before = upper();
    install(sff1(block(true, 2), &[CAFE]), true);
    assert!(before == upper());
    for y in 193..201 {
        let glass = |x| material(kind_single(x, y, 201)) == GLASS;
        assert_eq!(glass(299), glass(300), "split head at {y}");
    }
}

#[test]
fn buried_uphill_end_rejects_a_display_even_when_the_door_is_level() {
    let mut raw = block(true, 2);
    for row in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<130>().0 {
        for x in 20..=26 {
            row[x * 2..x * 2 + 2].copy_from_slice(&160i16.to_le_bytes());
        }
    }
    let faces = install(sff1(raw, &[CAFE]), false);
    assert!(faces.iter().all(|f| f.form != 0.));
}

#[test]
fn a_reservation_without_a_location_never_moves_a_garage_threshold() {
    let mut reserve = GARAGE;
    reserve[4] = -1;
    reserve[5] = 154;
    let raw = block(true, 14);
    install(sff1(raw.clone(), &[STOOP]), false);
    let before = opening(312, 352);
    install(sff1(raw, &[STOOP, reserve]), true);
    assert!(before == opening(312, 352));
}

#[test]
fn narrow_shop_fits_beyond_a_raised_stoop_without_blocking_the_walk() {
    for cooked in [false, true] {
        let mut raw = block(true, 10);
        set_width(&mut raw, 66);
        let mut shop = CAFE;
        shop[2..5].copy_from_slice(&[35, 66, 50]);
        install(sff1(raw.clone(), &[STOOP]), cooked);
        let before = opening(200, 235);
        let faces = install(sff1(raw, &[STOOP, shop]), cooked);
        assert!(
            faces
                .iter()
                .any(|f| f.form == 0. && f.x == -49.5 && f.width == 31.)
        );
        assert!(
            faces
                .iter()
                .any(|f| f.form == 17. && (f.x + 81.52).abs() < 0.01)
        );
        assert!(before == opening(200, 235));
        assert_eq!(material(kind_single(250, 154, 201)), GLASS);
        for z in 175..200 {
            assert_eq!(kind_single(218, 151, z), 0, "blocked at {z}");
        }
        assert!(
            (190..199).any(|z| (150..160).any(|y| material(kind_single(226, y, z)) == STEEL)),
            "missing handrail"
        );
    }
}

#[test]
fn flat_caps_meet_at_the_corner_but_never_bridge_a_roof_step() {
    for (year, land) in [(1912, 1), (1935, 1), (1935, 4), (2000, 3), (0, 1)] {
        let mut raw = block(land == 1, 3);
        for height in [260, 230] {
            set_eave(&mut raw, 1, height, 0);
            // Supply actual lower roof returns as well as the eave flag.
            // The normal lidar repair lifts a stale flag on a level roof.
            if height != 260 {
                let top = 64 + 65 * 65 * 2;
                for z in 40..80 {
                    for x in 70..80 {
                        let pos = top + 2 * (128 * z + x);
                        raw[pos..pos + 2].copy_from_slice(&(height as i16).to_le_bytes());
                    }
                }
            }
            install(sff1(raw.clone(), &[row(year, land)]), true);
            let ptr = street_faces::bay_street_faces_local(450, 150);
            // SAFETY: no other query until the next installation.
            let faces =
                unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) };
            let caps = faces
                .iter()
                .filter(|f| f.form == 19. && f.ground == 259.)
                .collect::<Vec<_>>();
            if height == 260 {
                assert_eq!(caps.len(), 2, "missing cap for {year}");
                for f in caps {
                    assert_eq!(f.width, 200.);
                    assert_eq!(f.glass + f.canopy, 1.);
                }
            } else {
                assert!(!caps.is_empty());
                assert!(caps.iter().all(|f| f.glass + f.canopy == 0.));
            }
        }
    }
}

#[test]
fn an_unusable_buried_door_becomes_a_garden_window_above_the_uphill_grade() {
    let mut raw = block(true, 2);
    for g in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0 {
        g.copy_from_slice(&150i16.to_le_bytes());
    }
    install(sff1(raw, &[row(1911, 1)]), false);
    let lights = |y| {
        (210..230)
            .filter(|&x| material(kind_single(x, y, 201)) == GLASS)
            .count()
    };
    assert_eq!(lights(153), 0);
    assert!(lights(159) >= 8);
}

#[test]
fn no_unanchored_entry_when_reservation_grade_is_far_below_the_street() {
    let raw = block(true, 14);
    install(sff1(raw.clone(), &[STOOP]), false);
    let before = opening(205, 230);
    let mut bad = STOOP;
    bad[5] = -140;
    let faces = install(sff1(raw, &[bad]), true);
    assert!(faces.iter().any(|f| f.form == 17. && f.ground == 140.));
    assert!(before == opening(205, 230));
}

#[test]
fn a_surveyed_facet_keeps_its_actual_sash_and_never_acquires_a_second_bay() {
    let mut raw = block(true, 3);
    set_width(&mut raw, 18);
    let faces = install(
        sff1(raw, &[[0, 42, 0, 18, -1, 140, 0, 0, 1890, 1, 120, 0]]),
        true,
    );
    assert!(faces.iter().all(|f| f.form != 26.));
    assert!(
        faces
            .iter()
            .any(|f| f.form == 10. && f.x == -91. && f.ground > 172.)
    );
}

#[test]
fn an_already_commercial_gap_keeps_a_full_height_display_if_it_fits() {
    let mut raw = block(false, 16);
    style_bytes(&mut raw)[2] |= 1 << 4;
    let faces = install(sff1(raw, &[CAFE]), false);
    assert!(
        faces
            .iter()
            .any(|f| f.form == 0. && f.x == -80. && f.width == 40.)
    );
    assert_eq!(material(kind_single(221, 154, 201)), GLASS);
}

#[test]
fn copying_a_building_to_another_tile_does_not_relight_the_upper_floors() {
    let raw = block(true, 3);
    let mut record = row(1912, 2);
    let lights = |raw, record, cooked| {
        install(sff1(raw, &[record]), cooked)
            .into_iter()
            .filter(|f| f.form == 10. && f.ground > 172.)
            .map(|f| (f.x, f.ground, f.width, f.glass))
            .collect::<Vec<_>>()
    };
    let expected = lights(raw.clone(), record, false);
    assert!(!expected.is_empty());
    let mut moved = raw;
    let at = building_offset(&moved);
    moved[52..56].copy_from_slice(&5i32.to_le_bytes());
    moved[at..at + 4].copy_from_slice(&1i32.to_le_bytes());
    moved.splice(at + 24..at + 24, [0; 12]);
    record[0] = 1;
    assert_eq!(expected, lights(moved, record, true));
}

#[test]
fn a_cooked_trial_requires_valid_dimensions_before_fitting() {
    let mut p = read(&sff1(block(true, 10), &[CAFE])).unwrap();
    let mut bytes = Vec::new();
    p.buildings[0].module = 0;
    write_bayc(&p, &mut bytes);
    assert!(read(&bytes).is_none());
    p.buildings[0].module = 40;
    p.buildings[0].storey = 0;
    write_bayc(&p, &mut bytes);
    assert!(read(&bytes).is_none());
}

#[test]
fn a_mismatched_grade_cannot_remove_a_known_garage_face() {
    let mut bad = GARAGE;
    bad[5] += 7;
    for cooked in [false, true] {
        let faces = install(sff1(block(true, 14), &[STOOP, bad]), cooked);
        assert!(
            faces
                .iter()
                .any(|f| f.form == 25. && f.ground == 140. && f.x == 32.)
        );
        assert_eq!(material(kind_single(332, 154, 201)), WOOD);
    }
}

#[test]
fn coping_stops_at_unpaired_ends_even_when_the_roof_steps_behind_them() {
    let mut raw = block(true, 2);
    // A taller roof behind one end blocks some, but not all, radial
    // samples beyond the vertex. Those samples used to leave loose caps.
    let top = 64 + 65 * 65 * 2;
    for x in [43, 47] {
        let at = top + 2 * (128 * 41 + x);
        raw[at..at + 2].copy_from_slice(&280i16.to_le_bytes());
    }
    for cooked in [false, true] {
        install(sff1(raw.clone(), &[row(1912, 1)]), cooked);
        for x in [195, 196, 403, 404] {
            for y in 260..=261 {
                assert_eq!(kind_single(x, y, 199), 0, "loose return at {x},{y}");
            }
        }
        for x in [200, 201, 398, 399] {
            assert_ne!(kind_single(x, 260, 195), 0, "missing wall cap at {x}");
        }
    }
}

#[test]
fn an_oblique_cap_needs_the_full_cell_on_the_wall() {
    let mut raw = block(true, 2);
    // A short diagonal facet turns onto a side without a street rail.
    set_corner(&mut raw, 1, 214, 213);
    let mut facet = row(1912, 1);
    facet[3] = 19;
    for cooked in [false, true] {
        install(sff1(raw.clone(), &[facet]), cooked);
        // Both centres project onto the last 7 cm of the facet. A corner
        // of each cell projects beyond the end, unlike the cell before it.
        for (x, z) in [(216, 209), (214, 211)] {
            assert_eq!(kind_single(x, 260, z), 0, "overhang at {x}, {z}");
            assert_ne!(kind_single(x - 1, 260, z), 0, "lost cap at {x}, {z}");
        }
    }
}

#[test]
fn trial_checks_cached_lengths_against_the_outline_before_fitting() {
    for side in [0, 3] {
        let mut p = read(&sff1(block(false, 2), &[CAFE])).unwrap();
        p.edge_len[side] = 400.;
        let mut bytes = Vec::new();
        write_bayc(&p, &mut bytes);
        assert!(
            read(&bytes).is_none(),
            "accepted a false length on edge {side}"
        );
    }
}

#[test]
fn grades_belong_to_the_retained_openings() {
    let mut raw = block(true, 14);
    // The survey point is level at 110. The retained door centre is uphill at 132.
    for r in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<130>().0 {
        for x in (21..=23).chain(32..=40) {
            r[2 * x..2 * x + 2].copy_from_slice(&150i16.to_le_bytes());
        }
    }
    let mut shifted = GARAGE;
    shifted[4] = 110;
    let mut home = STOOP;
    home[4] = 2;
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[home, shifted]), cooked);
        assert!(faces.iter().any(|f| f.form == 17. && f.ground == 150.));
        assert!(faces.iter().any(|f| f.form == 25. && f.ground == 150.));
        assert_eq!(material(kind_single(332, 168, 201)), WOOD);
    }
}

#[test]
fn a_narrow_reservation_does_not_step_a_door_header() {
    for (mut entry, center, half) in [(GARAGE, 132, 18), (STOOP, 18, 7)] {
        entry[5] = 146;
        let raw = block(true, 14);
        install(sff1(raw.clone(), &[entry]), false);
        let before = opening(200 + center - half, 200 + center + half);
        entry[2] = center - 2;
        entry[3] = center + 3;
        for cooked in [false, true] {
            install(sff1(raw.clone(), &[entry]), cooked);
            assert!(
                before == opening(200 + center - half, 200 + center + half),
                "entry {center}"
            );
        }
    }
}

fn retail(detail: u8, len: i32) -> Vec<u8> {
    let mut raw = block(false, detail);
    style_bytes(&mut raw)[2] |= 1 << 4;
    set_width(&mut raw, len);
    raw
}

/// A shop front nothing supports comes off when the tile loads, raw or cooked, and the home behind it gets the door the
/// bake would have given it (#2319). A neighbour one cell wider keeps its shops.
#[test]
fn an_outline_without_a_shop_loses_its_front_and_gains_a_door() {
    use crate::place_rules::{NoShop, PlaceRules};
    let looks = || STATE.with(|s| state_with_ref(&s.packs, |p| {
        let b = &p[0].buildings[0];
        (b.ground_floor, p[0].verts[b.first..b.first + b.count].iter().map(|v| v[2] >> 24 & 31).collect::<Vec<_>>())
    }));
    let shops = |faces: &[street_faces::StreetFace]| faces.iter().filter(|f| f.form == 0.).count();
    let wooden = || opening(200, 400).into_iter().filter(|&k| material(k) == WOOD).count();
    for cooked in [false, true] {
        let mut seen = Vec::new();
        for (width, ground_floor, garage) in [(200, 0, false), (200, 0, true), (200, 3, false), (201, 0, false)] {
            reset();
            let rules = PlaceRules {
                no_shops: vec![NoShop { low: [200, 200], size: [width, 200], ground_floor, garage }],
                ..PlaceRules::default()
            };
            STATE.with(|s| *s.room.borrow_mut() = rules.encode_wrl1());
            assert!(load_rules() >= 0);
            let mut home = retail(16, 200);
            style_bytes(&mut home)[2] |= 1;
            let faces = install(home, cooked);
            seen.push((shops(&faces), looks(), wooden() > 0));
        }
        assert_eq!(seen[0], (0, (0, vec![8, 0, 0, 0]), true), "a door on the street, no canopy");
        assert_eq!(seen[1].1, (0, vec![12, 0, 0, 0]), "a garage beside the door");
        assert_eq!((seen[2].0, &seen[2].1), (0, &(3, vec![0, 0, 0, 0])), "a loading bay needs no front door");
        assert_eq!((seen[3].0, &seen[3].1), (4, &(1, vec![16, 0, 0, 0])), "another outline");
    }
    reset();
}

#[test]
fn a_failed_neighbour_keeps_a_short_commercial_display() {
    let mut shop = CAFE;
    shop[2..5].copy_from_slice(&[0, 37, 18]);
    let mut uphill = CAFE;
    uphill[2..6].copy_from_slice(&[37, 74, 54, 170]);
    for cooked in [false, true] {
        let faces = install(sff1(retail(16, 74), &[shop, uphill]), cooked);
        let shops: Vec<_> = faces.iter().filter(|f| f.form == 0.).collect();
        assert_eq!(shops.len(), 2);
        assert!(shops.iter().any(|f| f.width == 37. && f.x == -44.5));
        assert_eq!(material(kind_single(255, 154, 201)), GLASS);
    }
}

#[test]
fn a_single_expanded_shop_does_not_gain_a_duplicate_display() {
    let mut shop = CAFE;
    shop[2..5].copy_from_slice(&[0, 37, 18]);
    for cooked in [false, true] {
        let faces = install(sff1(retail(16, 74), &[shop]), cooked);
        let widths: Vec<_> = faces
            .iter()
            .filter(|f| f.form == 0.)
            .map(|f| f.width)
            .collect();
        assert_eq!(widths, [74.]);
    }
}

#[test]
fn clipped_display_and_belt_share_the_original_section_grade() {
    let mut raw = retail(16, 200);
    for r in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<130>().0 {
        for (x, g) in r.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            g.copy_from_slice(&(100 + 2 * x as i16).to_le_bytes());
        }
    }
    let mut shop = CAFE;
    shop[2..6].copy_from_slice(&[40, 70, 55, 151]);
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[shop]), cooked);
        let face = faces
            .iter()
            .find(|f| f.form == 0. && f.width == 30. && f.x == -15.)
            .unwrap();
        assert_eq!(face.ground, 155.);
        let p = read(&sff1(raw.clone(), &[shop])).unwrap();
        let (_, probe) = p.facade_idx(285, 199, 1).unwrap();
        assert_eq!(probe.shop.unwrap().belt + 140, face.ground as i32 + 36);
    }
}

#[test]
fn escape_stays_above_surviving_shops_beside_reservations() {
    style(true);
    let mut reserve = GARAGE;
    reserve[2..5].copy_from_slice(&[0, 40, -1]);
    let pack = read(&sff1(retail(32, 200), &[reserve])).unwrap();
    for x in [286, 300, 314] {
        let (i, p) = pack.facade_idx(x, 193, 1).unwrap();
        assert_eq!(p.escape_min, 37);
        assert!(frontage::fire_escape(&pack.buildings[i], &p, 40, 120, 1).is_none());
    }
}

#[test]
fn canopy_uses_the_repaired_sidewalk_in_both_readers() {
    let mut raw = block(false, 2);
    let class = 64 + 65 * 65 * 2 + 128 * 128 * 2;
    raw[class..class + 40 * 128].fill(ROAD);
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[CAFE]), cooked);
        assert!(
            faces.iter().any(|f| f.form == 0. && f.canopy == 1.),
            "cooked {cooked}"
        );
        assert_eq!(kind_single(270, 168, 193), kind(PLASTER, grey(10)));
    }
}

#[test]
fn masonry_keeps_piers_without_sills_on_a_blind_storey() {
    style(true);
    let pack = read(&sff1(block(false, 3), &[row(1937, 4)])).unwrap();
    let (i, p) = pack.facade_idx(220, 199, 1).unwrap();
    let b = &pack.buildings[i];
    assert!(!bay_window_layout(b, &p, 34, 46, 34).unwrap().has_opening);
    assert!(window_surround_at(b, &p, 34, 46, 34, 1).is_none());
    let (_, pier) = pack.facade_idx(240, 199, 1).unwrap();
    assert_eq!(window_surround_at(b, &pier, 34, 46, 34, 1), Some(b.wall));
}

#[test]
fn a_trial_limits_repeated_outline_scans_across_the_tile() {
    // One straight frontage with three finely subdivided returns. All
    // lengths and shop intervals are individually valid.
    let mut p = read(&retail(16, 400)).unwrap();
    p.verts.truncate(1);
    p.verts.extend((200..600).map(|z| [600, z, 1]));
    p.verts.extend((201..=600).rev().map(|x| [x, 600, 1]));
    p.verts.extend((201..=600).rev().map(|z| [200, z, 1]));
    p.verts.last_mut().unwrap()[2] |= 4;
    p.buildings[0].count = p.verts.len();
    p.buildings[0].high = [600, 600];
    p.edge_len = wall_lengths(&p.verts).collect();
    let mut cooked = Vec::new();
    write_bayc(&p, &mut cooked);
    let shops: Vec<_> = (0..16)
        .map(|i| {
            let mut s = CAFE;
            s[2..5].copy_from_slice(&[i * 25, i * 25 + 25, i * 25 + 12]);
            s
        })
        .collect();
    assert!(read(&sff1(cooked.clone(), &shops[..1])).is_some());
    assert!(read(&sff1(cooked, &shops)).is_none());
}

#[test]
fn a_grade_correction_cannot_remove_the_last_headroom_over_a_stoop() {
    let mut raw = block(true, 14);
    // The eave is 39 cells above base and 34 above the actual walk.
    for g in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0 {
        g.copy_from_slice(&145i16.to_le_bytes());
    }
    let top = 64 + 65 * 65 * 2;
    for t in raw[top..top + 128 * 128 * 2].as_chunks_mut::<2>().0 {
        if *t == 260i16.to_le_bytes() {
            t.copy_from_slice(&179i16.to_le_bytes());
        }
    }
    set_eave(&mut raw, 0, 179, 14);
    let mut entry = STOOP;
    entry[5] = 146;
    for cooked in [false, true] {
        let before = install(raw.clone(), cooked);
        assert!(before.iter().any(|f| f.form == 17. && f.ground == 145.));
        let faces = install(sff1(raw.clone(), &[entry]), cooked);
        assert!(faces.iter().any(|f| f.form == 17. && f.ground == 145.));
        assert_eq!(material(kind_single(218, 159, 204)), WOOD);
    }
}

#[test]
fn a_stair_and_its_recess_share_one_header() {
    let mut entry = STOOP;
    entry[4] = 20;
    entry[5] = 146;
    for cooked in [false, true] {
        let raw = block(true, 10);
        let header = || {
            (167..=176)
                .map(|y| kind_single(220, y, 200))
                .collect::<Vec<_>>()
        };
        install(sff1(raw.clone(), &[STOOP]), cooked);
        let before = header();
        let faces = install(sff1(raw, &[entry]), cooked);
        assert!(faces.iter().any(|f| f.form == 17. && f.ground == 140.));
        assert_eq!(header(), before);
    }
}

#[test]
fn a_clipped_run_only_visits_the_reservations_in_each_section() {
    let rows: Vec<_> = (0..400)
        .map(|i| {
            let mut row = GARAGE;
            row[2..5].copy_from_slice(&[i, i + 1, -1]);
            row
        })
        .collect();
    let pack = read(&sff1(retail(16, 400), &rows)).unwrap();
    segments::CLIP_VISITS.set(0);
    for i in 0..8 {
        let left = (i * 50) as f32;
        assert!(segments::remaining(&pack.segments, left, left + 50.).is_none());
    }
    assert_eq!(segments::CLIP_VISITS.get(), rows.len());
}

#[test]
fn the_highest_surviving_shop_clears_the_whole_upper_window() {
    let mut raw = retail(16, 200);
    style_bytes(&mut raw)[0] = 40;
    for r in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<130>().0 {
        for x in 27..=28 {
            r[2 * x..2 * x + 2].copy_from_slice(&155i16.to_le_bytes());
        }
    }
    let mut shop = CAFE;
    shop[2..5].copy_from_slice(&[35, 61, 48]);
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[shop]), cooked);
        assert!(faces.iter().any(|f| f.form == 0. && f.width == 26.));
        STATE.with(|s| state_with_ref(&s.packs, |packs| {
            let pack = &packs[0];
            for x in [256, 260, 264] {
                let (i, p) = pack.facade_idx(x, 199, 1).unwrap();
                let w = bay_window_layout(&pack.buildings[i], &p, 64, 120, 64).unwrap();
                assert_eq!(w.eff_foot, 15, "sill at x={x}");
            }
        }));
        assert!(
            faces
                .iter()
                .any(|f| f.form == 10. && f.x == -40. && f.ground == 195.)
        );
    }
}

#[test]
fn the_adjacent_garage_cannot_move_a_short_stoops_jamb() {
    let mut raw = block(true, 14);
    set_width(&mut raw, 25);
    let mut home = STOOP;
    home[2..5].copy_from_slice(&[0, 10, 7]);
    let mut garage = GARAGE;
    garage[2..6].copy_from_slice(&[10, 23, 16, 146]);
    for cooked in [false, true] {
        let jamb = || {
            (165..177)
                .map(|y| kind_single(211, y, 200))
                .collect::<Vec<_>>()
        };
        install(sff1(raw.clone(), &[home]), cooked);
        let before = jamb();
        let faces = install(sff1(raw.clone(), &[home, garage]), cooked);
        assert!(faces.iter().any(|f| f.form == 17. && f.ground == 140.));
        assert!(faces.iter().any(|f| f.form == 25. && f.ground == 146.));
        assert_eq!(jamb(), before);
        assert_eq!(kind_single(216, 169, 201), kind(PLASTER, grey(3)));
    }
}

#[test]
fn a_grid_peak_between_level_samples_blocks_the_display() {
    let mut raw = block(false, 2);
    let i = 64 + 2 * (20 * 65 + 22);
    raw[i..i + 2].copy_from_slice(&152i16.to_le_bytes());
    let mut shop = CAFE;
    shop[2..5].copy_from_slice(&[5, 35, 15]);
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[shop]), cooked);
        assert!(faces.iter().all(|f| f.form != 0.));
    }
}

#[test]
fn a_located_door_owns_the_glazing_on_its_near_face() {
    for cooked in [false, true] {
        for (door, flag) in [(70, 4.), (47, 4.), (93, 4.), (40, 0.), (99, 0.), (-1, 0.)] {
            let mut shop = CAFE;
            shop[4] = door;
            let faces = install(sff1(block(false, 2), &[shop]), cooked);
            let face = faces.iter().find(|f| f.form == 0.).unwrap();
            assert_eq!(face.edited, flag, "door at {door}");
            if flag == 4. {
                for x in door - 4..door + 4 {
                    assert_eq!(
                        material(kind_single(200 + x, 144, 201)),
                        WOOD,
                        "door at {x}"
                    );
                }
                let light = if door > 70 { door - 10 } else { door + 10 };
                assert_eq!(material(kind_single(200 + light, 144, 201)), CONCRETE);
            }
        }
    }
}

#[test]
fn a_diagonal_display_checks_the_interior_of_a_ground_patch() {
    let mut raw = block(false, 2);
    set_corner(&mut raw, 1, 400, 400);
    set_corner(&mut raw, 2, 300, 500);
    for (x, z) in [(20, 21), (21, 20)] {
        let i = 64 + 2 * (z * 65 + x);
        raw[i..i + 2].copy_from_slice(&154i16.to_le_bytes());
    }
    let mut shop = CAFE;
    shop[2..5].copy_from_slice(&[0, 30, 15]);
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[shop]), cooked);
        assert!(faces.iter().all(|f| f.form != 0.));
    }
}

#[test]
fn a_flagged_flat_door_has_priority_when_the_stoop_cannot_fit() {
    for cooked in [false, true] {
        let mut raw = block(true, 8);
        set_width(&mut raw, 24);
        let mut shop = CAFE;
        shop[2..5].copy_from_slice(&[0, 24, 16]);
        install(raw.clone(), cooked);
        let door = opening(204, 211);
        assert_eq!(material(kind_single(207, 154, 201)), WOOD);
        let faces = install(sff1(raw, &[shop]), cooked);
        assert!(faces.iter().all(|f| f.form != 0.));
        assert!(door == opening(204, 211));
        let mut longer = block(true, 8);
        style_bytes(&mut longer)[0] = 24; // still a flat entry
        assert!(
            install(sff1(longer, &[CAFE]), cooked)
                .iter()
                .any(|f| f.form == 0.)
        );
    }
}

#[test]
fn exterior_jamb_uses_the_same_clearance_as_the_stoop() {
    let mut raw = block(true, 14);
    set_eave(&mut raw, 0, 179, 14);
    for t in raw[64 + 65 * 65 * 2..][..128 * 128 * 2].as_chunks_mut::<2>().0 {
        if *t == 260i16.to_le_bytes() {
            t.copy_from_slice(&179i16.to_le_bytes());
        }
    }
    let mut home = STOOP;
    home[5] = 144;
    for g in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0 {
        g.copy_from_slice(&146i16.to_le_bytes());
    }
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[home]), cooked);
        assert!(faces.iter().any(|f| f.form == 17. && f.ground == 144.));
        assert_eq!(kind_single(223, 160, 199), kind(PLASTER, grey(3)));
    }
}

#[test]
fn a_reservation_keeps_one_window_sill_across_the_retained_display() {
    let mut raw = retail(16, 120);
    style_bytes(&mut raw)[1] = 30;
    for g in raw[64..64 + 65 * 65 * 2].as_chunks_mut::<2>().0 {
        g.copy_from_slice(&148i16.to_le_bytes());
    }
    let mut loading = row(1930, 2);
    loading[3] = 14;
    loading[6] = 3;
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[loading]), cooked);
        STATE.with(|s| state_with_ref(&s.packs, |packs| {
            let pack = &packs[0];
            for x in [212, 216] {
                let (i, p) = pack.facade_idx(x, 199, 1).unwrap();
                let w = bay_window_layout(&pack.buildings[i], &p, 55, 120, 47).unwrap();
                assert_eq!(w.eff_foot, 16, "at {x}");
            }
        }));
        assert!(
            faces
                .iter()
                .any(|f| f.form == 10. && f.x == -85. && f.ground == 188.)
        );
    }
}

#[test]
fn a_falling_diagonal_checks_the_floor_owned_corner() {
    let mut raw = block(false, 2);
    set_corner(&mut raw, 0, 200, 220);
    set_corner(&mut raw, 1, 220, 200);
    let i = 64 + 2 * (21 * 65 + 21);
    raw[i..i + 2].copy_from_slice(&147i16.to_le_bytes());
    let mut shop = CAFE;
    shop[2..5].copy_from_slice(&[0, 28, 9]);
    for cooked in [false, true] {
        let faces = install(sff1(raw.clone(), &[shop]), cooked);
        assert!(faces.iter().all(|f| f.form != 0.));
    }
}

#[test]
fn even_a_gap_cannot_enable_unbounded_outline_scans_on_refresh() {
    let mut p = read(&block(false, 2)).unwrap();
    p.verts.truncate(1);
    p.verts.extend((200..400).map(|z| [400, z, 3]));
    p.verts.extend((201..=400).rev().map(|x| [x, 400, 3]));
    p.verts.extend((201..=400).rev().map(|z| [200, z, 3]));
    p.verts.last_mut().unwrap()[2] |= 4;
    p.buildings[0].count = p.verts.len();
    p.edge_len = wall_lengths(&p.verts).collect();
    let mut cooked = Vec::new();
    write_bayc(&p, &mut cooked);
    assert!(read(&cooked).is_some());
    assert!(read(&sff1(cooked, &[row(1912, 3)])).is_none());
}

/// The smooth walls (#1440) are shaded under their trim, so a front has that shade exactly where the trim is.
#[test]
fn a_wall_is_shaded_only_by_the_trim_its_period_has() {
    let (mut belted, mut bare, mut bracketed, mut plain) = (0, 0, 0, 0);
    for home in [true, false] {
        for (year, land) in [(1890, 1), (1912, 2), (1937, 4), (2002, 3), (2002, 1), (0, 0)] {
            let mut raw = block(home, 3);
            if !home {
                let style = 32u32 | 40 << 8 | 1 << 20;
                style_bytes(&mut raw).copy_from_slice(&style.to_le_bytes());
            }
            let faces = install(sff1(raw, &[row(year, land)]), false);
            let front = |f: &&street_faces::StreetFace| f.nz < -0.99 && f.width >= 150.0;
            let belt = faces.iter().filter(front).filter(|f| f.form == 19.0 && f.ground < 254.0)
                .map(|f| f.ground as i32).min();
            let cornice = faces.iter().filter(front).any(|f| f.form == 13.0);
            let ptr = wall_planes::bay_wall_field(300, 160);
            // SAFETY: copied before the next query.
            let field = unsafe { std::slice::from_raw_parts(ptr, wall_planes::bay_wall_field_words()) }.to_vec();
            let wall = field[field[3] as usize..].as_chunks::<{ wall_planes::PLANE }>().0.iter()
                .find(|p| p[4] < -0.99 && p[2] >= 75.0).expect("the front is a wall");
            let (base, eave, trim) = (wall[5] as i32, wall[6] as i32, wall[7] as i32);
            let lowest = base + (trim >> 8 & 255) * (trim & 255);
            assert_eq!((lowest < eave - 6).then_some(lowest), belt, "{year} land {land} home {home}: belts");
            assert_eq!(trim >> 16 & 1 == 1, cornice, "{year} land {land} home {home}: cornice");
            if belt.is_some() { belted += 1 } else { bare += 1 }
            if cornice { bracketed += 1 } else { plain += 1 }
        }
    }
    assert!(belted > 0 && bare > 0 && bracketed > 0 && plain > 0, "{belted} {bare} {bracketed} {plain}");
    clear();
}

/// City Hall wore a parade of shops and curtained sashes over its own stone
/// (#2318). The layers built from a building's record have to ask what stands
/// there now, wall by wall, so a neighbour the landmark only touches keeps its own.
#[test]
fn a_landmark_takes_the_trim_off_the_walls_it_stands_on() {
    use crate::landmarks::{self as l, Grid2D, LandmarkPack, OWNS_ALL, OwnsCell};
    // Owns 10 m of the 20 m street wall, from its west end.
    let owns = OwnsCell { mode: OWNS_ALL, a_dm: 0, b_dm: 0 }.pack();
    let landmark = LandmarkPack {
        id: 9005, flags: 0, reach: [-5., -5., -5., 10., 40., 25.], night: [0.; 12],
        volumes: vec![],
        owns_grid: Some(Grid2D { u0_dm: -50, w0_dm: -50, step_dm: 10, nu: 15, nw: 30, data: vec![owns; 450] }),
        surface_grid: None, tread_grid: None, mask_grid: None, decks: vec![], shapes: None, house: None,
    };
    let street = |f: &&street_faces::StreetFace| f.nz < -0.99;
    // Rows are relative to the query at x = 300, where the landmark ends.
    let covered = |f: &street_faces::StreetFace| f.x - f.width * 0.5 < -1.;
    let field = || {
        wall_planes::bay_wall_field(300, 160);
        wall_planes::bay_wall_field_words()
    };
    for cooked in [false, true] {
        let before = install(retail(16, 200), cooked);
        let planes = field();
        let shops = |faces: &[street_faces::StreetFace]| faces.iter().filter(street).filter(|f| f.form == 0.).count();
        assert_eq!(shops(&before), 4);
        assert!(before.iter().filter(street).any(|f| f.form == 10. && covered(f)), "no sash to cover");

        landmarks(true);
        assert_eq!(l::load(&landmark.encode_lnd1()), 1);
        assert_eq!(hero(9005, 200, 200, 140, 0), 1);
        let ptr = street_faces::bay_street_faces_local(300, 160);
        // SAFETY: copy the returned batch before the next face query.
        let after = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec();
        assert!(!after.iter().filter(street).any(covered), "trim left on the landmark");
        assert_eq!(shops(&after), 2, "the wall beside the landmark lost its shops");
        assert_eq!(
            after.iter().filter(street).filter(|f| f.form == 10.).count(),
            before.iter().filter(street).filter(|f| f.form == 10. && !covered(f)).count(),
            "the wall beside the landmark lost its windows",
        );
        assert!(field() < planes, "a wall plane still flattens the landmark's cells");
        l::drop_pack(9005);
        reset();
    }
}

/// A landmark a few decimetres smaller than the surveyed outline replaces the whole building: no skin of its wall is
/// left in front (#2318). One that covers half of it, or only passes over the roof, leaves it standing.
#[test]
fn a_landmark_replaces_the_building_it_covers_and_no_other() {
    use crate::landmarks::{self as l, Grid2D, LandmarkPack, OWNS_ABOVE, OWNS_ALL, OwnsCell};
    let landmark = |mode, a_dm, wide: u32| LandmarkPack {
        id: 9006, flags: 0, reach: [0., -20., 0., 20., 60., 20.], night: [0.; 12], volumes: vec![],
        owns_grid: Some(Grid2D {
            u0_dm: 3, w0_dm: 3, step_dm: 1, nu: wide, nw: 194,
            data: vec![OwnsCell { mode, a_dm, b_dm: 0 }.pack(); wide as usize * 194],
        }),
        surface_grid: None, tread_grid: None, mask_grid: None, decks: vec![], shapes: None, house: None,
    };
    for cooked in [false, true] {
        for (pack, stands) in [
            (landmark(OWNS_ALL, 0, 194), false),
            (landmark(OWNS_ALL, 0, 100), true),
            (landmark(OWNS_ABOVE, 80, 194), true),
        ] {
            landmarks(true);
            assert_eq!(l::load(&pack.encode_lnd1()), 1);
            assert_eq!(hero(9006, 200, 200, 140, 0), 1);
            let faces = install(retail(16, 200), cooked);
            // The front wall, in the three cells the landmark does not reach.
            let skin = (210..390).any(|x| (200..203).any(|z| (150..240).any(|y| kind_single(x, y, z) != 0)));
            assert_eq!(skin, stands);
            assert_eq!(!faces.is_empty(), stands);
            l::drop_pack(9006);
            reset();
        }
    }
}
