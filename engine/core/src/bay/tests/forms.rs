use super::*;

/// The pack numbers the forms by their place in `engine/sf/architecture/forms.json`, and so does this enum.
#[test]
fn the_list_of_forms_is_the_packs() {
    let list = include_str!("../../../../sf/architecture/forms.json");
    let named = |key: &str| -> Vec<String> {
        let from = list.split_once(&format!("\"{key}\": [")).expect("a list").1;
        from.split_once(']').expect("its end").0.split(',').map(|n| n.trim().trim_matches('"').to_owned()).collect()
    };
    assert_eq!(named("forms"), FORMS.iter().map(|f| format!("{f:?}")).collect::<Vec<_>>());
    for (n, f) in FORMS.iter().enumerate() {
        assert_eq!((*f as usize, Form::of(n as u32)), (n, Some(*f)));
    }
    let programmes = named("programmes");
    for (n, name) in programmes.iter().enumerate() {
        assert_eq!(super::super::architecture::Programme::of(n as u32).map(|p| format!("{p:?}")).as_ref(), Some(name));
    }
    assert!(super::super::architecture::Programme::of(programmes.len() as u32).is_none());
}

/// Every parapet stays under the height its form promises: the fast solid check trusts it.
#[test]
fn no_parapet_passes_its_own_limit() {
    let mut b = Building { first: 0, count: 0, wall: 9, trim: 9, glass: None, storey: 32, module: 30, home: true, special: 0, ground_floor: 0, seed: 7, base: 0, has_surveyed_bays: false, guessed_wall: false, arch: Default::default(), eave_med: 100, low: [0, 0], high: [200, 200] };
    for form in FORMS {
        let Some(front) = front(form) else { continue };
        for variant in 0..16 {
            b.arch = super::super::architecture::Arch { form, variant, listed: true, ..Default::default() };
            for long in [20, 50, 76, 152, 400, 900] {
                for u in 0..long * 2 {
                    let rise = front.parapet(&b, u as f32 * 0.5, long as f32);
                    assert!((0..=front.tallest_parapet()).contains(&rise), "{form:?} rises {rise} at {u} of {long}");
                }
            }
        }
    }
}
