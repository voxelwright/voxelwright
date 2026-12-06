# Colab frame capture (experiment, #704): not working end to end

`node scripts/colab-capture.mjs bay-to-broadway --stations 1,25,41,60,80` plans the stations here, stages the SF
`--fast` build plus the release tiles near the course (about 260 MB compressed), rents a Colab T4, sets up Chrome,
runs `scripts/audit-course.mjs` there, copies the frames back and releases the runtime. It runs to the point below
and produces no frames yet.

Measured on a T4 (driver 580.82.07, Ubuntu 24.04), 2026-12-05:

| Step | Seconds |
| --- | --- |
| Stage the build and tiles locally | 33 to 64 |
| Rent a runtime | 7 to 8 |
| Upload (parts, 4 at a time) | 18 to 30 |
| Unpack, npm ci, Chromium, Vulkan setup | 58 to 105 |

What setup.sh adds that Colab lacks: a Vulkan ICD manifest (the runtime holds `libGLX_nvidia.so.0`, not
`nvidia_icd.json`); `/dev/dri` and `/dev/nvidia-modeset` nodes (`mknod`, the container is root with CAP_MKNOD); an
Xvfb display (without one the NVIDIA ICD answers VK_ERROR_INCOMPATIBLE_DRIVER at negotiation); Chrome
`--use-vulkan=native` (without it WebGPU is SwiftShader on the CPU).

Blocker, where it stops: Chrome gets the adapter (`nvidia`, `turing`) and a device, and the page boots. Then the
GPU process exits (code 139 headless, 512 headed) while the engine compiles its march pipelines, and the page logs
"The march pipeline could not be compiled: A valid external Instance reference no longer exists". The first frame is
never drawn. Headless was also flaky: `requestAdapter` returned null on some launches of the same arguments. Not
tried: a different driver (`libnvidia-gl` from apt does not match the runtime's kernel module), an A100, L4 or G4
runtime, `--disable-vulkan-surface`-style flags, or splitting the engine's largest compute shaders.

Side effects worth keeping: `VW_CHROME_ARGS` and `VW_CHROME_HEADED` in `engine/test/kit.mjs`; a session that cannot
start now reports what the page said (`game-hub.mjs`); `audit-course.mjs --stations 1,25,50`; the auditor waits for the
first view before `explore`.
