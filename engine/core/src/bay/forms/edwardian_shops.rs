//! Edwardian flats over shops, 1900 to 1915, on the commercial streets: a continuous belt over the shop fronts, bays
//! above it, a heavier bracketed cornice and on some corners a round bay. The front is `edwardian_flats.rs`'s.

use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&super::edwardian_flats::Edwardian { shops: true });
