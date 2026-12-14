---
name: webkit-footprint
description: Verified facts and recipes for measuring what a page costs an iPhone's browser tab, as jetsam counts it (WebContent `phys_footprint`), on macOS's own WebKit (#255). No development host runs macOS now, so the recipes need a new host before they can run. Which WebKit hosts run WebGPU here and which do not, how WebGPU memory is charged, how to find and sample the WebContent and GPU processes, and the test/webkit.mjs host. Load before measuring or budgeting the SF realm's memory for phones, or before changing engine/test/webkit*.
---

# A page's footprint as jetsam counts it

Adopted November 30, 2026 (#255). Verified on an M1 Pro, macOS 27.2.1 (26B131), Safari 27.2, Xcode 27.2
(27B52), Simulator runtimes iOS 26.5 (23F77) and iOS 27.2 (24B8117), Node 25. Sources: the owner's
JetsamEvent, `<libproc.h>` (`proc_pid_rusage`, `RUSAGE_INFO_V4`), WebKit's `WKWebView` API and the probes
below. Refresh on a new macOS, Safari or Xcode major version, or when a probe here disagrees.

**No host for this now.** The owner's MacBook was retired as a development host on December 14, 2026: do not
dispatch these recipes to it. `knz-omarchy` and `steamdeck` run Linux, where the check below skips. The facts stay,
and iOS stays a player target. "This Mac" below means the retired machine they were measured on.

## What an iPhone kills a tab for

- The owner's iPhone (iPhone18,2, 12 GB, iOS 27.0, Chrome, which is WebKit) killed the tab with
  `com.apple.WebKit.WebContent`, reason `per-process-limit`, at exactly 2048 MB. `com.apple.WebKit.GPU`
  held 278 MB. The limit is per WebContent process, whatever the phone's RAM.
- WebGPU's buffers and textures are charged to WebContent's footprint, not to the GPU process (the GPU
  process creates them and hands their ownership to the web process).
- Jetsam reads `phys_footprint`. Chrome's counters in test/stress-memory.mjs (a GPU byte ledger, Wasm
  memories, JS heaps) are a part of it: WebKit's own memory, malloc slack, compositing and decoded images
  are in no counter.

## Hosts on this Mac (probed November 30, 2026)

| Host | WebGPU | Used |
| --- | --- | --- |
| `WKWebView` in a small app (test/webkit/host.swift) | adapter `apple`, `maxBufferSize` 2 GB, SF draws at 60 fps | yes |
| Safari 27.2 | has WebGPU (test/sf-phone.mjs `--safari`) | no: the tab's WebContent pid is not given, and it is the owner's browser |
| Simulator Safari, iOS 26.5 and iOS 27.2 | `navigator.gpu` present, `requestAdapter()` gives null, 3 of 3 | no |
| Playwright WebKit (webkit-2388) | no WebGPU | no |

The app is the system WebKit, the same framework Safari uses, and Chrome on iOS is itself a WKWebView
embedder. What differs from the phone is the platform: macOS malloc, the Mac's compositor, a 2x screen
(the page is told 3), no jetsam.

**Charging, verified:** a page in the host made 4 x 256 MB buffers and a 64 MB texture and wrote them.
WebContent went from 10 to 1613 MB (the rest was 1 GB of JS arrays used to fill them, not yet
collected); the GPU process stayed at 15 MB. Destroying the buffers took WebContent to 524 MB. So on the
Mac too, WebGPU memory is WebContent's.

## Recipes

- **Footprint of any same-user process:** `proc_pid_rusage(pid, RUSAGE_INFO_V4, …)` gives
  `ri_phys_footprint` and `ri_lifetime_max_phys_footprint` (the true peak between samples). No root.
  `footprint -p <pid>` and `vmmap --summary <pid>` also work on a WebContent process without root (probed),
  and say what the footprint is made of; they are slower, so the host samples by `proc_pid_rusage`.
- **The WebContent pid:** `WKWebView` key `_webProcessIdentifier` (private, read by KVC). Read it
  again each second; a change means the process ended (`webViewWebContentProcessDidTerminate` says so too).
- **The GPU pid:** the `com.apple.WebKit.GPU.xpc` process that was not running before the host made its
  first web view. Take the set before `NSApplication` and the web view exist, because the web view may start
  the GPU process when it is made.
- **A page that keeps drawing:** the window must be on screen (`orderFrontRegardless`, level `.floating`),
  and the app holds `ProcessInfo.beginActivity` with system and display sleep disabled. An early probe
  (an accessory app, `orderFront(nil)`, asking at 3 s) got a null adapter in 2 of 3 runs, for a reason not
  found. The host as it is got an adapter 12 of 12 times (5 cold launches, 7 boots of SF). The check also
  asserts that every minute drew frames and that the page was never hidden.
- **The phone shape:** a document-start user script makes `maxTouchPoints` 5, `hardwareConcurrency` 4,
  `screen` 440 x 956 and `devicePixelRatio` 3, and sets an iPhone user agent. page/bay.ts `tierOf` then
  says `phone`. The window is 440 x 755. CSS `pointer: coarse` stays the Mac's.
- **A picture:** `screencapture -x -o -l <windowNumber>`. A view snapshot leaves the WebGPU canvas blank.
- **Driving the page:** `callAsyncJavaScript` with a function's source. test/webkit.mjs gives
  `evaluate(fn, arg)` and `until(fn, ms)` in Playwright's shape, so a page-side function runs unchanged in
  both.

## The check

`node engine/test/webkit-footprint.mjs --dist <SF build> [--minutes 10] [--rockets] [--guard]` drives a
summoned car through seven districts along the street graph, at town speeds. It prints WebContent's
footprint each 15 s against time and kilometres, next to the GPU ledger and Wasm memories. `--guard`
(`sf-webkit` in `npm run sf`) fails over `BUDGET_MB`. It skips with a reason where there is no macOS or no
swiftc, and fails where the host runs but WebGPU does not come up. The host binary is built by `swiftc`
into `~/.cache/voxelwright/webkit-host-<hash>`.

## Limits and open questions

- Not verified: how close the Mac's WebContent footprint is to the iPhone's for the same play. Compare
  once with a phone-side reading (a JetsamEvent's `rpages` for the tab, or Safari Web Inspector's memory
  timeline on the phone) before trusting the margin.
- The Mac does not kill at 2048 MB. The check says when the footprint crosses 2048, not what the phone
  would do after.
- JS heap size is not readable in WebKit from the page. Take it from the Chrome run of stress-memory.mjs.
- The iOS 27.2 Simulator runtime is 8.3 GB (`xcodebuild -downloadPlatform iOS`). It gave no adapter, so
  this pack does not need it.
