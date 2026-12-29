//! The front of an ordinary survey building, with every form of bay, is the one the city has always had.
use super::*;

/// The street front is at z 200 with the street on its low side.
const LEFT: i32 = 540;
const FRONT: i32 = 200;
const EAVE: i32 = 260;

fn samples(x0: i32) -> impl Iterator<Item = [i32; 2]> {
    (0..128).flat_map(move |z| (0..128).map(move |x| [x0 + x * 5, z * 5]))
}

fn class([_, z]: [i32; 2]) -> u8 {
    if z < 190 { ROAD } else if z < FRONT { PAVEMENT } else { YARD }
}

fn tile(x0: i32) -> Vec<u8> {
    let (gw, tw) = (65, 128);
    let mut raw = Vec::new();
    for v in [0x3159_4142, x0, 0, 640, 10, gw, x0, 0, 5, tw, x0, 0, 1, 4, 0, 0] {
        raw.extend(i32::to_le_bytes(v));
    }
    for _ in 0..gw * gw {
        raw.extend(140i16.to_le_bytes());
    }
    let cells = || samples(x0);
    let inside = |[x, z]: [i32; 2]| (LEFT..LEFT + 200).contains(&x) && (FRONT..400).contains(&z);
    for at in cells() {
        raw.extend((if inside(at) { EAVE as i16 } else { NONE }).to_le_bytes());
    }
    raw.extend(cells().map(class));
    raw.extend(cells().map(|_| 3u8));
    for v in [0, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, 32 | 30 << 8 | 1 << 16 | 7 << 24, 140] {
        raw.extend(v.to_le_bytes());
    }
    // A corner lot: a turret goes round from the front to the flank.
    for v in [[LEFT, FRONT, 3], [LEFT + 200, FRONT, 1], [LEFT + 200, 400, 1], [LEFT, 400, 3 | 4]] {
        for n in v {
            raw.extend(i32::to_le_bytes(n));
        }
    }
    raw
}

#[test]
fn a_survey_building_keeps_its_old_front() {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for form in [BayForm::Inherit, BayForm::Canted, BayForm::Square, BayForm::Round, BayForm::Turret] {
        reset();
        assert_eq!(take_kerbs(&[(false, vec![[0, 194], [1200, 194]])]), 1);
        for x0 in [0, 640] {
            STATE.with(|st| *st.room.borrow_mut() = tile(x0));
            assert!(load() > 0);
        }
        STATE.with(|st| *st.room.borrow_mut() = PlaceRules::default().encode_wrl1());
        assert_eq!(load_rules(), 0);
        STATE.with(|st| for p in st.packs.borrow_mut().iter_mut() {
            // Without the paving that loading does close to a wall.
            p.class = samples(p.tx0).map(class).collect();
            p.restored_sidewalk.fill(0);
            p.buildings[0].traits.bay_form = form;
            p.buildings[0].traits.bay_count = u8::from(form != BayForm::Inherit);
        });
        bump_gen();
        let across = if form == BayForm::Turret { LEFT - 14..LEFT + 20 } else { LEFT + 8..LEFT + 100 };
        for x in across {
            for z in FRONT - 14..FRONT + 4 {
                for y in 142..EAVE + 6 {
                    hash = (hash ^ u64::from(kind_single(x, y, z))).wrapping_mul(0x100_0000_01b3);
                }
            }
        }
    }
    assert_eq!(hash, OLD_FRONT);
    reset();
}

/// The cells of all five, over the ground's own.
const OLD_FRONT: u64 = 17_810_490_823_743_490_788;
