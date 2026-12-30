# `vk-shader-isa` — Native Vulkan Shader ISA & Register Inspector

Compiles a SPIR-V binary into a real `VkComputePipeline` or `VkGraphicsPipeline` with
`VK_PIPELINE_CREATE_CAPTURE_STATISTICS_BIT_KHR` and queries
`VK_KHR_pipeline_executable_properties` directly on the GPU driver (NVIDIA RTX 4090 or Intel Mesa ANV)
with zero browser launch.

## Build

Auto-built on demand into `~/.cache/vw-perf/vk-shader-isa/` by [`build.mjs`](./build.mjs):

```bash
node engine/perf/vk-shader-isa/build.mjs
```

Uses system `<vulkan/vulkan.h>` when present, falling back to [`vk_minimal.h`](./vk_minimal.h)
when only `libvulkan.so` is installed. Compiled binaries are cached outside the git worktree.

## Usage (via `engine/perf/shader-isa.mjs`)

```bash
node engine/perf/shader-isa.mjs --pass marchVis --json
node engine/perf/shader-isa.mjs --pass marchShade --pipeline night --json
node engine/perf/shader-isa.mjs --pass taa
node engine/perf/shader-isa.mjs --pass all --json
node engine/perf/shader-isa.mjs --vxshader engine/shader/examples/wet-surface.vxshader --json
node engine/perf/shader-isa.mjs --diff before.wgsl after.wgsl --json
```

## Interpreting Numbers

- **`naga` vs Chrome's Tint:** This tool compiles WGSL to SPIR-V through `naga` (default bounds
  checking), whereas Chrome WebGPU compiles WGSL through Dawn/Tint (with WebGPU robustness bounds).
  Treat absolute register/instruction counts as fast **A/B deltas** and regression indicators rather
  than exact browser ISA parity.
- **`instructionCountSource`:** Intel Mesa ANV reports exact `"Instructions"` (`"driver"`).
  NVIDIA reports `"Binary Size"` in bytes without an instruction count; because Ampere/Ada SASS
  instructions are fixed 128-bit (16-byte) words, `instructionCount` is derived as `binarySize / 16`
  and tagged `"binarySize/16"` (printed as `~N (est)`).
- **`localMemoryBytes` vs `spillCount`:** On NVIDIA, `localMemoryBytes` is per-thread local memory
  (low 32 bits of `"Local Memory Size"`), which includes both register spills and dynamically indexed
  private arrays. On Intel Mesa, `spillCount` is the count of spill operations (`"Spills"`), while
  `localMemoryBytes` comes from `"Scratch Memory Size"`.
- **`estimatedOccupancyPct`:** A **register-only upper bound** for NVIDIA Ampere/Ada (SM 8.6/8.9:
  16,384 32-bit regs / 12 warps per sub-partition, 256-reg warp granularity). It ignores shared
  memory capacity, workgroup-size/barrier limits, and local-memory spill overhead.
