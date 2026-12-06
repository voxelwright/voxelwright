#!/usr/bin/env bash
# Runs on the Colab runtime: the course auditor against the staged release, frames into /content/out. Args: audit-course.mjs's.
set -uo pipefail
export DISPLAY=:99 PYTHONUTF8=1 LC_ALL=C.UTF-8
export VW_CHROME_ARGS='--use-vulkan=native --enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan --ignore-gpu-blocklist'
export VW_CHROME_HEADED=1
export VW_SF_RELEASE="$(ls -d /content/stage/sf/releases/*/ | head -1)"
cd /content/vw
rm -rf /content/out && mkdir -p /content/out
start=$(date +%s)
node scripts/audit-course.mjs "$@" --dist /content/stage --release "$VW_SF_RELEASE" --out /content/out > /content/run.log 2>&1
rc=$?
echo "rc=$rc seconds=$(( $(date +%s) - start ))" > /content/audit.time
