//! Keep the same footprint, seed, colour and lidar across periods. Check the
//! emitted planes and the actual cells, independent of the family selector.
use super::*;

fn row(year: i32, land: i32) -> [i32; 12] {
    [0, 42, 0, 200, -1, 140, 0, 0, year, land, 120, 1]
}

fn block(home: bool, detail: u8) -> Vec<u8> {
    let mut bytes = pack();
    for g in bytes[64..64 + 65 * 65 * 2].chunks_exact_mut(2) {
        g.copy_from_slice(&140i16.to_le_bytes());
    }
    let at = bytes.len() - (4 * 4 + 4 * 12 + 24);
    let style = 32u32 | 40 << 8 | u32::from(home) << 16;
    bytes[at + 16..at + 20].copy_from_slice(&style.to_le_bytes());
    let flags = 3u32 | 128 | 260 << 8 | u32::from(detail) << 24;
    bytes[at + 32..at + 36].copy_from_slice(&flags.to_le_bytes());
    bytes
}

fn install(raw: Vec<u8>, cooked: bool) -> Vec<street_faces::StreetFace> {
    clear();
    style(true);
    ROOM.with_borrow_mut(|r| *r = raw);
    if cooked {
        assert!(cook(true) > 0);
        ROOM.with_borrow_mut(|r| *r = COOKED.with_borrow(Clone::clone));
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
    unknown[11] = 0;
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
