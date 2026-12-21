# Check the assembled car

The lead supplies the contract as `checks.contract` in a private inspection
plan. Run `node engine/factory/sculpt/inspect.mjs checks.json` on the saved
car, then repeat on its exported GLB with the corresponding object names.
Use Blender world metres, +X forward, +Y left and +Z up.

```json
{
  "source": "assembled.blend",
  "checks": {
    "contract": {
      "body": ["Shell", "Pillar.*"], "glass": "Glass.*",
      "cabin_trim": "Trim.*", "steering": "Steering", "pedals": ["Brake", "Throttle"],
      "seats_m": [[0.2, 0.36, 1.1], [0.2, -0.36, 1.1]],
      "targets_m": [[0.85, 0.66, 1.18]],
      "doors": [
        {"parts": ["Door.L", "Trim.Door.L"], "hinge": "Hinge.L",
         "axis": [0,0,1], "degrees": [0,-65], "samples": 27, "clearance_m": 0.002},
        {"parts": ["Door.R", "Trim.Door.R"], "hinge": "Hinge.R",
         "axis": [0,0,1], "degrees": [0,65], "samples": 27, "clearance_m": 0.002}
      ],
      "wheels": {
        "FL": {"parts": "Wheel.FL.*", "hub": "Hub.FL", "arch": "Arch.FL",
               "axis": [0,0,1], "degrees": [-30,30], "samples": 13, "clearance_m": 0.005},
        "FR": {"parts": "Wheel.FR.*", "hub": "Hub.FR", "arch": "Arch.FR",
               "axis": [0,0,1], "degrees": [-30,30], "samples": 13, "clearance_m": 0.005},
        "RL": {"parts": "Wheel.RL.*", "hub": "Hub.RL", "arch": "Arch.RL",
               "axis": [0,1,0], "degrees": [0,360], "samples": 25, "clearance_m": 0.005},
        "RR": {"parts": "Wheel.RR.*", "hub": "Hub.RR", "arch": "Arch.RR",
               "axis": [0,1,0], "degrees": [0,360], "samples": 25, "clearance_m": 0.005}
      }
    }
  }
}
```

Selectors are exact names or shell patterns, individually or in a list.
Every pattern must match at least one renderable evaluated mesh with faces.
Only hinges and hubs can select empties. Each requires one unique object
whose evaluated world origin is the pivot. Review `matches` in the report.
A missing pattern blocks the dependent checks. A malformed plan stops the run.

* Every renderable evaluated mesh needs a render UV map. Each triangle must
  cover at least 0.001 texel² on a 4096-square map. Each assigned Principled
  material needs zero unlinked Sheen Weight, including nested groups, and
  transmissive glazing (`Transmission Weight > 0.05`) must keep `Metallic <= 0.05`
  so glass stays dielectric without milky glare. These
  checks include collection instances. Realize parts before selecting them
  for motion and shell checks.
* Seat points must be in cabin air. The body, glass and door meshes form
  the shell. From each seat the check casts 4,096 distributed rays, 26
  axis and diagonal probes and a ray through each optional `targets_m`
  point. A seat fails if over half its untargeted rays hit within 10 cm or
  over half hit back faces. Inspect `rays.seats` for counts and check that
  the cabin-facing surfaces point into the cabin. The seat check can flag
  a single outward-facing skin even when the shell is sealed.
  Inspect `rays.first` for escaping directions. Aim at vulnerable
  pillar ends and window corners. A small gap between probes can escape detection.
* List every moving door part together. Each door sweeps against the body
  and every other closed door. Each wheel sweeps against its arch. Include
  zero in every angle range. Choose the world axis and sample count for
  steering or roll. Contract motion checks run `fit` in `near_m = clearance_m`
  range-query mode: `measurements` contains exact rows only for pairs within
  the clearance (contacts and gap violations), `summary` reports every sampled
  pose (`checked`, `near`, and `min_distance_m` or `beyond_m`), and `stats`
  reports `grid_builds`, `rows_checked`, `aabb_survivors`, `candidate_pairs`,
  and `fallback_queries`. Read [fit](fit.md) for measurement rows, limitations
  between samples and separate suspension translation checks.

Run `blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_contract.py`.
