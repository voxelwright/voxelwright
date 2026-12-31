# Climbing through a window (#2968)

Run `node --test kits/test/motion/window-entry.test.ts` from the repo root with a matching `engine/page/core.wasm`. The motion course builds upper floors, walls and panes with ordinary world edits. The first test removes glass from the same wall in stages, leaving one corner cell in the way before clearing it.

Run `node --test games/voxels-world/test/house-rooms.mjs` for the generated café. Facing +Z from the third-storey sill at (147, 181, 199), the probe returns `low` even after a core strike clears the lower pane. The wooden bottom rail blocks the first row at z = 201. The two panes offer only eight and seven rows between rails. The floor at (147, 175, 204) has room to stand, but the walker cannot reach it through this sash. At x = 149 the stone divider makes the approach `narrow`.

## Asking about a climb

Import `windowEntry` from `../../characters/window-entry.ts`. Pass the local core, the climbing pose's `feet` in world cells and the unit wall normal pointing inward (`into` in traversal). The caller owns the climb and decides when to ask. The query reads `world_stops` for collision and `world_kind` for material. It does no editing or movement.

- `glass` means a full layer of glass spans the required passage. `partial` means glass remains but no layer covers it completely. Both return a real glass cell in `hit`. Both still obstruct the walker. Query again after the world changes, including after any break or collapse.
- `open` means the static passage and landing are clear. As in the two glass cases, `sill` is the near top edge, `depth` is its thickness and `landing` is the centre of the foot placement on the inside floor. These positions describe the geometry. A traversal clip still needs its own swept collision and contact checks.
- `unreachable` means no suitable sill was found. `narrow` means a jamb overlaps the walker, `low` means a solid row spans the passage and `blocked` covers obstructions outside or between clear lanes, including a surviving post.
- `unsupported` means some floor is missing within the allowed drop. `blocked-landing` means the landing is uneven or obstructed. Discard a previous result on any refusal.

## Bounds

This first query handles straight approaches along ±X and ±Z. It keeps the climber's lateral position, including fractional cell overlap. It looks for a continuous raised sill between feet and hands, within one cell beyond the usual hanging distance. The sill can be up to nine cells deep. The inside floor must be one to thirteen cells lower, using the vault reach as the drop limit. Level thresholds, broken sills and angled walls need separate treatment.

The walker has a 4 × 14 × 3 cell collision box. Following the controller's side clearance, the probe reserves a 4 × 4 footprint, checks the outside lift and all 14 rows over the sill, then checks the descent to 18 cells of standing room. The whole footprint needs level support. An open result says nothing about nearby moving bodies, structural stability, camera clearance or how to animate the crossing. The test does not drive a live climb or trigger a blast.
