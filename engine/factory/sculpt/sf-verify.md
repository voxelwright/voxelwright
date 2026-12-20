# `sf-verify` — Repo SF Verification & Gate 1 CLI

`engine/factory/sculpt/sf-verify.mjs` loads bare exterior masters and finished sculpted vehicle packages directly into this repository's real San Francisco / Workbench WebGPU renderer (no private engine forks) and runs exact GLB-triangle driver-fit checks offline.

## Quick start

```sh
# Gate 1: check a bare exterior master GLB in real SF daylight before sculpting cabin/LODs
node engine/factory/sculpt/sf-verify.mjs --gate1 /private/exterior.glb --out /tmp/gate1 --paint mirror

# Offline driver-fit & rig spec check only (no GPU / Chrome)
node engine/factory/sculpt/sf-verify.mjs --check-driver /private/car_hi.glb --spec /private/rig.json

# Full verification: spec + triangle driver-fit + SF daylight (& optional night) captures
node engine/factory/sculpt/sf-verify.mjs --full /private/delivery/ --spec /private/rig.json --out /tmp/verify --night
```

All GPU capture runs automatically route through `node engine/heavy.mjs gpu` so they respect machine VRAM/GPU slots without private locks. Pass `--no-queue` when already running inside `heavy.mjs`.

## Modes

### Gate 1 (`--gate1 <exterior.glb> --out <dir>`)

Catches panel waviness, fender steps, floating trim, and specular breaks on a bare exterior master GLB **before** investing in cabin sculpting or 5-tier LODs.

- **Paint check coat (`--paint mirror|silver|authored`, default `mirror`):** stages a temporary copy of the GLB with exterior paint materials overridden to a crisp high-gloss mirror (`metallic: 0.98`, `roughness: 0.035`, `clearcoat: 1.0`, `clearcoatRoughness: 0.02`) or metallic silver clearcoat while keeping the binary geometry chunk byte-identical. `authored` leaves all materials untouched.
- **Fixed captures:**
  - `gate1-front34.png` — SF daylight street, front three-quarter
  - `gate1-side-flank.png` — SF daylight street, raking side flank reflecting street facades
  - `gate1-rear34.png` — SF daylight street, rear three-quarter
  - `gate1-rear-shoulder.png` — SF daylight street, elevated rear shoulder along the beltline
  - `gate1-swatch.png` — Neutral studio podium (`overcast`) matched three-quarter comparison
- **Report (`gate1-report.json`):** records input & staged SHA-256 hashes, patched paint material list, decoded geometry bounds/counts, per-frame luma & PNG SHA-256 stats, and browser/WebGPU error counts. Exits non-zero on any WebGPU, shader, console, page, HTTP, or blank/missing frame error.

### Full Verify (`--full <package-dir-or-glb> --spec <rig.json> --out <dir>`)

Accepts either a single hero `.glb` or a delivery directory containing `*_hi.glb` (or `L0.glb` / `car.glb`) plus optional `*_base.vlod` and `*_understructure.glb`.

1. **Rig spec validation:** checks explicit right-handed axes (`+X` forward, `+Y` up, `+Z` right), separate `driver.seatHip` and `driver.animOrigin` datums, steering leather centreline & pivot, exported accelerator/brake pedal pivots and travel limits, roof selector, door pivots, and 4-corner wheel pivots.
2. **Exact GLB-triangle driver-fit check:** reads exported GLB triangles directly in pure Node (full node transform hierarchy + BVH) and measures:
   - Hand-to-rim distance across rotated steering wheel angles (`[0, +0.55, -0.55]` rad).
   - Shoe-to-pedal clearance and triangle-triangle penetration across rotated accelerator (`0 / 0.5 / 1.0`) and brake (`0 / 1.0`) strokes — testing actual rotated exported pedal triangles rather than static planes.
   - Head-to-roof clearance and collision against exported roof/headliner triangles.
   - **Zero-match hard fail:** matching `0` triangles for steering rim, accelerator, brake, roof (or declared footrest) fails immediately with `ZERO_TRIANGLES_MATCHED` — never a silent pass.
3. **SF verification captures** (unless `--skip-gpu`, `--check-driver`, or `--dry-run` is passed):
   - Daylight (`hour: 13.5`): `tier-L0.png`, `detail-side.png`, `detail-rear.png`, `cabin-driving.png`, `driver-door-full.png` (front-left door articulated open), `detail-window.png`.
   - With `--night` (`hour: 22.5`, lamps lit): adds `night-front.png`, `night-rear.png`, `night-cabin.png`.
   - Writes `sf-verify-report.json` with SHA-256 hashes for all inputs and outputs, driver-fit metrics in millimetres, and any findings.

## Rig spec schema (`--spec <rig.json>`)

```json
{
  "id": "example_coupe",
  "axes": { "forward": "+X", "up": "+Y", "right": "+Z" },
  "driver": {
    "seatHip": [0.02, 0.48, -0.38],
    "animOrigin": [0.12, 0.28, -0.38],
    "eye": [-0.12, 1.12, -0.38],
    "headTop": [-0.12, 1.24, -0.38],
    "ankles": { "left": [0.50, 0.30, -0.52], "right": [0.59, 0.30, -0.22] },
    "shoePitch": [0.0, 0.0],
    "shoeSizeMeters": [0.275, 0.092, 0.098]
  },
  "steering": {
    "node": "Cabin.Steering",
    "rimMaterials": ["Interior.SteeringHide"],
    "pivot": [0.42, 0.80, -0.38],
    "axis": [-0.92, 0.39, 0.0],
    "radiusMeters": 0.17,
    "gripOffsetMeters": 0.0,
    "gripAngleRad": 0.25
  },
  "pedals": {
    "accelerator": {
      "node": "Cabin.Pedal.Accelerator",
      "materials": ["Interior.PedalPad"],
      "pivot": [0.815, 0.48, -0.22],
      "axis": [0, 0, 1],
      "maxTravelRad": 0.32
    },
    "brake": {
      "node": "Cabin.Pedal.Brake",
      "materials": ["Interior.PedalPad"],
      "pivot": [0.825, 0.48, -0.36],
      "axis": [0, 0, 1],
      "maxTravelRad": 0.24
    }
  },
  "roof": { "node": "Interior.Headliner", "materials": ["Interior.Headliner"] },
  "doors": {
    "fl": { "node": "Door_FL", "pivot": [0.85, 0.55, -0.96], "axis": [0, 1, 0], "openRadians": 1.1 },
    "fr": { "node": "Door_FR", "pivot": [0.85, 0.55, 0.96], "axis": [0, 1, 0], "openRadians": 1.1 }
  },
  "wheels": {
    "fl": { "node": "Wheel_FL", "pivot": [1.45, 0.35, -0.82], "radiusMeters": 0.35 },
    "fr": { "node": "Wheel_FR", "pivot": [1.45, 0.35, 0.82], "radiusMeters": 0.35 },
    "rl": { "node": "Wheel_RL", "pivot": [-1.40, 0.35, -0.82], "radiusMeters": 0.35 },
    "rr": { "node": "Wheel_RR", "pivot": [-1.40, 0.35, 0.82], "radiusMeters": 0.35 }
  }
}
```

## Options & exit codes

| Option | Description |
| --- | --- |
| `--paint <mirror\|silver\|authored>` | Exterior reflection coat (Gate 1 default: `mirror`; Full default: `authored`) |
| `--night` | Add SF night lamp & cabin shots to `--full` |
| `--skip-gpu` | Run spec + triangle driver-fit + VLOD checks in `--full` without launching Chrome |
| `--dry-run` | Validate inputs, compute SHA-256 provenance, and emit capture plan without GPU |
| `--no-queue` | Run directly without re-dispatching through `node engine/heavy.mjs gpu` |
| `--viewport <W,H>` | Capture viewport resolution (default `1280,720`) |

Exit codes: `0` pass, `1` verification/driver-fit/WebGPU finding, `2` usage or invalid input.

## Offline tests

```sh
node --test engine/factory/sculpt/test_sf_verify.mjs
```
