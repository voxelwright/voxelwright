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
node engine/perf/shader-isa.mjs --pass taa
node engine/perf/shader-isa.mjs --vxshader engine/shader/examples/wet-surface.vxshader --json
node engine/perf/shader-isa.mjs --diff before.wgsl after.wgsl --json
```
