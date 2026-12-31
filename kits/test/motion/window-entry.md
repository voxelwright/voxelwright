# Climbing through a window (#2968)

Run `node --test kits/test/motion/window-entry.test.ts` from the repo root with a matching `engine/page/core.wasm`. The motion course builds upper floors, walls and panes with ordinary world edits. The first test removes glass from the same wall in stages, leaving one corner cell in the way before clearing it.

Run `node --test games/voxels-world/test/house-rooms.mjs` for two strikes on separate copies of the generated café. Both start facing +Z from the third-storey sill at (147, 181, 199).

- Breaking only the lower pane leaves the middle rail across the opening. The result stays `low`.
- One radius-three blast at (147, 188, 201) clears both panes and the middle rail across the walker’s width. The wooden bottom rail remains at y = 181. At frames 1 and 90 of a 60 Hz simulation, the probe finds an `open` crossing at y = 182 and a landing at (147, 175, 204). Moving sideways to x = 149 still puts one shoulder into the stone divider and returns `narrow`.

## Asking about a climb

Import `windowEntry` from `../../characters/window-entry.ts`. Pass the local core, the climbing pose's `feet` in world cells and the unit wall normal pointing inward (`into` in traversal). The caller owns the climb and decides when to ask. The query reads `world_stops` for collision and `world_kind` for material. It does no editing or movement.

- `glass` means a full layer of glass spans the required passage. `partial` means glass remains but no layer covers it completely. Both return a real glass cell in `hit`. Both still obstruct the walker. Query again after the world changes, including after any break or collapse.
- `open` means the static passage and landing are clear. As in the two glass cases, `sill` is the near top edge, `depth` is its thickness and `landing` is the centre of the foot placement on the inside floor. The feet cross at `crossingY ?? sill[1]`. Only a raised crossing supplies `crossingY`, and the hands stay on the original sill. A traversal clip still needs its own swept collision and contact checks.
- `unreachable` means no suitable sill was found. `narrow` means a jamb overlaps the walker, `low` means a solid row spans the passage and `blocked` covers obstructions outside or between clear lanes, including a surviving post.
- `unsupported` means some floor is missing within the allowed drop. `blocked-landing` means the landing is uneven or obstructed. Discard a previous result on any refusal.

## Bounds

This first query handles straight approaches along ±X and ±Z. It keeps the climber's lateral position, including fractional cell overlap. It looks for a continuous raised sill between feet and hands, within one cell beyond the usual hanging distance. The sill can be up to nine cells deep. A solid strip one cell high can sit on the innermost row of a sill at least two cells deep. It must span the full width of the walker with solid support underneath. The inside floor must be below the sill and within thirteen cells of the crossing height, so lifting one cell reduces the allowed drop below the sill to twelve. Level thresholds, broken sills and angled walls need separate treatment.

The walker has a 4 × 14 × 3 cell collision box. Following the controller's side clearance, the probe reserves a 4 × 4 footprint, checks the outside lift and all 14 rows over the sill, then checks the descent to 18 cells of standing room. The whole footprint needs level support. An open result says nothing about nearby moving bodies, structural stability, camera clearance or how to animate the crossing. These tests check static geometry and do not drive a live climb.
