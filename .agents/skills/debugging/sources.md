# Debugging sources: what was opened, and what wasn't

Read 2026-12-01 for #360. **Opened** means the page or PDF text was fetched and the quotes used here were taken
from it. **Snippet** means only a summary or metadata was seen. **Not found** means looked for and not reached.
Quote only what is Opened. Repository facts come from the code and from the issues and PRs named in
`references/cases.md`, read the same day.

## Method

| Source | Used for | Verdict |
|---|---|---|
| David J. Agans, *Debugging: The 9 Indispensable Rules*, ch. 1 and 2 excerpts, [CH1](https://debuggingrules.com/Debugging_CH1.PDF), [CH2](https://debuggingrules.com/Debugging_CH2.PDF) | The nine rules verbatim; "When it took us a long time to find a bug ..." | Opened |
| [debuggingrules.com/debugging-insights](https://debuggingrules.com/debugging-insights/) | Readers' stories | Opened (not quoted) |
| Agans poster with sub-points, [download page](https://debuggingrules.com/download-the-poster/) | Sub-points of each rule | Not found (email-gated) |
| Andreas Zeller, *The Debugging Book*, [Introduction to Debugging](https://www.debuggingbook.org/html/Intro_Debugging.html) | Defect, fault, failure; the scientific-method loop; homework after the fix | Opened |
| Zeller, [Reducing Failure-Inducing Inputs](https://www.debuggingbook.org/html/DeltaDebugger.html) | ddmin halving, `O(log₂ n)` to `O(n²)`, 1-minimal | Opened |
| Zeller, [Isolating Failure-Inducing Changes](https://www.debuggingbook.org/html/ChangeDebugger.html) | Bisecting and delta debugging on changes; rebuild cost | Opened |
| Zeller, [Tracking Failure Origins](https://www.debuggingbook.org/html/Slicer.html), [Statistical Debugging](https://www.debuggingbook.org/html/StatisticalDebugger.html) | Data and control dependencies; Ochiai; any collected datum can be correlated | Opened |
| Zeller, *Why Programs Fail*, [table of contents](https://www.whyprogramsfail.com/toc.php) | "The programmer creates a defect ..."; "Once we have reproduced and simplified the problem ..." | Opened |
| Zeller's TRAFFIC steps | — | Not found (not in the public HTML) |
| John Regehr, [Reducers are Fuzzers](https://blog.regehr.org/archives/1284) (2015) | Hijacked reductions; `ulimit -t 1` | Opened |
| Regehr, [Generalizing and Criticizing Delta Debugging](https://blog.regehr.org/archives/527) (2011) | Local maxima; replacing rather than deleting; chaining reducers | Opened |
| Regehr, [C-Reduce and Frama-C](https://blog.regehr.org/archives/1069) (2013) | Ordering the interestingness test; pinning the failure signature | Opened |
| Regehr et al., *Test-Case Reduction for C Compiler Bugs*, PLDI 2012, [page](https://www.flux.utah.edu/paper/regehr-pldi12/); [C-Reduce README](https://github.com/csmith-project/creduce) | 25× smaller outputs; fresh temporary directory per test | Opened (cited only in method notes) |
| [git-bisect documentation](https://git-scm.com/docs/git-bisect) | `run` exit codes, 125, `exit(-1)` = 255, `--first-parent`, old/new terms, skip | Opened |
| Brendan Gregg, [The USE Method](https://www.brendangregg.com/usemethod.html) | Questions before metrics | Opened |
| Julia Evans, [The Pocket Guide to Debugging](https://wizardzines.com/zines/debugging-guide/) | "even failed experiments are progress" | Opened |
| Hunt and Thomas, [Pragmatic Programmer tips](https://pragprog.com/tips/) | Tip 33 "select" Isn't Broken | Opened |
| Bruce Dawson, [The Easy Ones – Three Bugs Hiding in the Open](https://randomascii.wordpress.com/2020/08/30/the-easy-ones-three-bugs-hiding-in-the-open/) (2020) | "most bugs are not that esoteric" | Opened |
| Dawson, [24-core CPU and I can't move my mouse](https://randomascii.wordpress.com/2017/07/09/24-core-cpu-and-i-cant-move-my-mouse/), [Everything Old is New Again](https://randomascii.wordpress.com/2016/09/16/everything-old-is-new-again-and-a-compiler-bug/) | Trace first; the faulting instruction is not the defect | Opened (not quoted) |

## Record, replay and determinism

| Source | Used for | Verdict |
|---|---|---|
| [rr-project.org](https://rr-project.org/), [rr wiki: Usage](https://github.com/rr-debugger/rr/wiki/Usage) | Exact replay; `watch -l` and `reverse-cont`; 1.2x to 1.4x; single core | Opened |
| Robert O'Callahan, [Introducing rr Chaos Mode](https://robert.ocallahan.org/2016/02/introducing-rr-chaos-mode.html) (2016) | Starving threads; at most 20% of run time; CPU starvation behind intermittent failures | Opened |
| O'Callahan et al., *Engineering Record And Replay For Deployability*, USENIX ATC 2017, [arXiv PDF](https://arxiv.org/pdf/1705.05937.pdf) | Overhead tables | Opened (not quoted) |
| Bruce Dawson, [Floating-Point Determinism](https://randomascii.wordpress.com/2013/07/16/floating-point-determinism/) (2013) | "look for bugs elsewhere ... instead of always blaming IEEE-754" | Opened |
| Glenn Fiedler, [State Synchronization](https://gafferongames.com/post/state_synchronization/) (2015) | "Because we send state ..."; divergence and pops | Opened |
| Fiedler, [Deterministic Lockstep](https://gafferongames.com/post/deterministic_lockstep/) (2014) | ODE's solver randomises constraint order with its own random generator | Opened |
| Fiedler, [Floating Point Determinism](https://gafferongames.com/post/floating_point_determinism/), [Fix Your Timestep!](https://gafferongames.com/post/fix_your_timestep/) | Background; `simulation-numerics` cites them | Opened (not quoted) |
| Rick Hoskinson, *Determinism in League of Legends*, parts [1](https://www.riotgames.com/en/news/determinism-league-legends-introduction), [2](https://www.riotgames.com/en/news/determinism-league-legends-implementation), [3](https://www.riotgames.com/en/news/determinism-league-legends-unified-clock), [4](https://www.riotgames.com/en/news/determinism-league-legends-fixing-divergences) (2017) | A year of effort; unified clock; state logs and the first divergence; 1-in-5,000 bug to 100% with `FLT_MAX` | Opened |
| Forrest Smith, [Synchronous RTS Engines and a Tale of Desyncs](https://www.forrestthewoods.com/blog/synchronous_rts_engines_and_a_tale_of_desyncs/) (2011) | Hash once a second; binary search by hash; uninitialised variables | Opened |
| Wube, [Friday Facts #302](https://www.factorio.com/blog/post/fff-302) (2019) | Breakpoints time out multiplayer | Opened |
| David Aldridge, *I Shot You First*, GDC 2011, [Vault](https://www.gdcvault.com/play/1014345/I-Shot-You-First-Networking) | — | Snippet (video only, no transcript) |
| Insomniac Core Dump notes, [gorlak.dev](https://gorlak.dev/conferences/2016/08/06/insomniac-core-dump) | — | Opened (too thin to use) |

## Browser, WebGPU and wasm

| Source | Used for | Verdict |
|---|---|---|
| Brandon Jones, [WebGPU error handling](https://toji.dev/webgpu-best-practices/error-handling.html), [device loss](https://toji.dev/webgpu-best-practices/device-loss) (2024) | No line number; async scope pitfall; labels and debug groups; don't parse messages; watchdog ~10 s; reasons; consumed adapters; `destroy()` vs real loss; `about:gpucrash` | Opened |
| MDN, [GPUDevice.lost](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/lost), [pushErrorScope](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/pushErrorScope), [popErrorScope](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/popErrorScope), [uncapturederror](https://developer.mozilla.org/en-US/docs/Web/API/GPUDevice/uncapturederror_event) | Filters; first error or null; uncaptured errors | Opened |
| François Beaufort, [WebGPU troubleshooting tips](https://developer.chrome.com/docs/web-platform/webgpu/troubleshooting-tips) | `chrome://gpu`; Linux flags | Opened |
| Chrome DevTools, [Debug C/C++ WebAssembly](https://developer.chrome.com/docs/devtools/wasm), [Debugging WebAssembly with modern tools](https://developer.chrome.com/blog/wasm-debugging-2020) | DWARF stepping; the extension | Opened (recipe not verified for our Rust build) |
| Rust std, [`std::panic::set_hook`](https://doc.rust-lang.org/std/panic/fn.set_hook.html) | Runs under abort and unwind; payload and location | Opened |
| [`console_error_panic_hook` README](https://github.com/rustwasm/console_error_panic_hook) | "RuntimeError: Unreachable executed" without a hook | Opened |
| MDN, [`WebAssembly.Memory.prototype.grow()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/WebAssembly/Memory/grow) | Detached on every grow, even `grow(0)` | Opened |
