//! CI shifted-origin regression pass (#350): runs the crate's unit test suite with
//! `PROBE_SHIFT=37,-23` so `cargo test --locked` (`.github/workflows/check.yml`) checks both
//! unshifted and shifted origins on every PR and push to `main`.

use std::process::Command;

#[test]
fn core_unit_tests_pass_under_shifted_origin() {
    if std::env::var_os("PROBE_SHIFT").is_some() {
        return;
    }
    let cargo = env!("CARGO");
    let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
    let output = Command::new(cargo)
        .args(["test", "--manifest-path", manifest, "--locked", "--lib"])
        .env("PROBE_SHIFT", "37,-23")
        .output()
        .expect("failed to invoke cargo test --locked --lib with PROBE_SHIFT=37,-23");
    if !output.status.success() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        panic!(
            "shifted core unit tests failed under PROBE_SHIFT=37,-23 (exit {:?})\n--- stdout ---\n{stdout}\n--- stderr ---\n{stderr}",
            output.status.code()
        );
    }
}
