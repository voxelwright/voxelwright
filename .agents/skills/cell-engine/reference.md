# Cell engine

The engine guide describes the current [cell representation](../../../guide/cells.md) and [core](../../../guide/engine-core.md). Use the actual core and page together to investigate a disagreement.

Run commands from `engine`.

| Question | Executable evidence |
| --- | --- |
| Do the page and Wasm read the same field offsets? | `node test/ffi-abi.mjs` |
| Do the two existing sculpting and deformation implementations agree? | `node test/wasm-parity.mjs` |
| What does sector generation cost on this machine? | `node test/core-time.mjs` |
| Which checks exercise the changed implementation? | `npm run check -- --changed --list` |

An early renderer took 80 ms from a view 120 m up. Skipping empty space using column roofs reduced that measurement to 7 ms. Before optimizing per-cell arithmetic, measure how many empty cells the ray visits. The original experiments record the cameras, hardware, draw costs and failed approaches. [November engine notebook](https://github.com/voxelwright/voxelwright/blob/04a9952e/.agents/skills/cell-engine/SKILL.md)
