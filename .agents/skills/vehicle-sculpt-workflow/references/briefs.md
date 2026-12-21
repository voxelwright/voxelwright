# Static sculptor prompt templates

Artist prompts are static text files rendered deterministically by
[render-prompts.mjs](../../../../engine/factory/sculpt/render-prompts.mjs) (#2234).
Do not rewrite, expand, or editorialize them. Do not add modeling instructions,
traps, inspection commands, JSON contracts, or lists of where to look or not look.

## Templates

| Template | Effort | Inputs filled mechanically | Outputs |
| --- | --- | --- | --- |
| [exterior.txt](../../../../engine/factory/sculpt/templates/exterior.txt) | `persistent` | `refs/` paths, official dimensions (or none), optional `shared/` helpers, output paths | `exterior.blend`, `exterior.glb` |
| [wheels.txt](../../../../engine/factory/sculpt/templates/wheels.txt) | `high` | `refs/` paths, official dimensions (or none), optional `shared/` helpers, output paths | `wheel_unit.blend`, `wheel_unit.glb` (1 origin-centered unit; front/rear only if staggered) |
| [interior.txt](../../../../engine/factory/sculpt/templates/interior.txt) | `xhigh` | read-only `exterior.blend` + `wheel_unit.blend`, `refs/` paths, official dimensions (or none), optional `shared/` helpers, output paths | `interior.blend`, `car.blend`, `car.glb` |
| [variant.txt](../../../../engine/factory/sculpt/templates/variant.txt) | `high` / `xhigh` | read-only base `car.blend`, variant `refs/` paths, `Mod_<name>` collection, optional `shared/` helpers, output paths | `car-<name>.blend`, `car-<name>.glb` |

## Rendering prompts

```sh
# Standard 3-artist car build (writes <run>/prompts/{exterior,wheels,interior}.prompt.txt + dispatch.json)
node engine/factory/sculpt/render-prompts.mjs <run>

# Car with no official published dimensions
node engine/factory/sculpt/render-prompts.mjs <run> --no-dimensions

# Additive variant (Police, autonomous sensor pod, aero kit) over a read-only civilian car.blend
node engine/factory/sculpt/render-prompts.mjs <run> \
  --variant <name> --base <run>/car.blend --refs <variant-refs-dir> --effort xhigh
```

If `<run>/book.json` exists, `render-prompts.mjs` refuses any dimension without
`provenance: "published"` and a non-empty `source`, matching
[refs.mjs](../../../../engine/factory/sculpt/refs.mjs). Send each rendered
`.prompt.txt` verbatim.
