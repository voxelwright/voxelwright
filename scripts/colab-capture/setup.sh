#!/usr/bin/env bash
# Runs on the Colab runtime (Ubuntu, root, an NVIDIA GPU with a compute-only driver): makes headless Chrome draw WebGPU
# on the GPU through Vulkan. Called by scripts/colab-capture.mjs; see guide/racing.md "Frames from a Colab GPU".
#
# What Colab lacks and this adds (found by experiment on a T4, driver 580.82.07, 2026-12-05):
#   1. a Vulkan ICD manifest: the runtime holds libGLX_nvidia.so.0 (in /usr/lib64-nvidia) but no nvidia_icd.json;
#   2. an X display: without one the NVIDIA ICD answers VK_ERROR_INCOMPATIBLE_DRIVER at negotiation (Xvfb is enough);
#   3. Chrome's `--use-vulkan=native`: without it Chrome ignores the GPU and hands WebGPU to SwiftShader (CPU).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
mkdir -p /etc/vulkan/icd.d
cat > /etc/vulkan/icd.d/nvidia_icd.json <<'JSON'
{ "file_format_version": "1.0.1", "ICD": { "library_path": "libGLX_nvidia.so.0", "api_version": "1.4.312" } }
JSON
# DRM nodes the driver's modules provide but the container does not show; the ICD enumerates them.
mkdir -p /dev/dri
[ -e /dev/nvidia-modeset ] || mknod -m 666 /dev/nvidia-modeset c 195 254 || true
[ -e /dev/dri/card0 ] || mknod -m 666 /dev/dri/card0 c 226 0 || true
[ -e /dev/dri/renderD128 ] || mknod -m 666 /dev/dri/renderD128 c 226 128 || true
if ! pgrep -x Xvfb >/dev/null; then (nohup Xvfb :99 -screen 0 1280x720x24 >/content/xvfb.log 2>&1 &); sleep 2; fi
cd /content/vw/engine
npm ci --ignore-scripts --no-audit --no-fund >/content/npm.log 2>&1 || { tail -20 /content/npm.log; exit 1; }
npx playwright install --with-deps chromium >/content/pw-install.log 2>&1 || { tail -20 /content/pw-install.log; exit 1; }
echo setup-ok
