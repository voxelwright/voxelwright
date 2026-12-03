# Developer experience sources: what was opened

Read 2026-12-01 for #363. **Opened** means the text was fetched and each quote matched against it (by a Gemini 4
Neon research delegate, then spot-checked by an independent fact check before merge). **Snippet** means only a
search summary. Quote only what is Opened.

| Source | Used for | Verdict |
|---|---|---|
| Noda, Storey, Forsgren, Greiler, *DevEx: What Actually Drives Productivity*, ACM Queue 21(2), 2023, [author PDF](https://michaelagreiler.com/pages/publications/media/DevEx-WhatDrivesProductivity.pdf) (queue.acm.org returned 403) | Feedback loops, cognitive load, flow state; "time it takes to validate a local change"; perceptions vs workflows; "A common misconception is that DevEx is primarily affected by tools" | Opened |
| Forsgren, Storey, Maddila, Zimmermann, Houck, Butler, *The SPACE of Developer Productivity*, ACM Queue 19(1) / CACM 64(6), 2021, [PDF mirror](https://people.uncw.edu/vetterr/classes/csc550-spring2023/The%20SPACE%20of%20Developer%20Productivity.pdf) | Not one metric; at least three dimensions; at least one perceptual; metrics in tension | Opened |
| Evan Czaplicki, [*Compiler Errors for Humans*](https://elm-lang.org/news/compiler-errors-for-humans), 2015-06-30 | Code as written; "Every message has a useful hint"; layout; no rude gatekeeper; no performance cost | Opened |
| Evan Czaplicki, [*Compilers as Assistants*](https://elm-lang.org/news/compilers-as-assistants), 2015-11-19 | "assistants, not adversaries"; type diffs hide the irrelevant; no cascading errors | Opened |
| John Micco, [*Flaky Tests at Google and How We Mitigate Them*](https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html), 2016-05-27 | Definition; 1.5% of runs; almost 16% of tests; 84% of pass-to-fail; ignoring alarms; 3-in-a-row and 45 minutes; quarantine masks races | Opened |
| Jeff Listfield, [*Where do our flaky tests come from?*](https://testing.googleblog.com/2017/04/where-do-our-flaky-tests-come-from.html), 2017-04-17 | 63,000 of 4.2 million; small 0.5%, medium 1.6%, large 14%; r² 0.82 and 0.76; size over tool; continuous | Opened |
| John Ousterhout, *A Philosophy of Software Design*, 2nd ed. [author extract](https://web.stanford.edu/~ouster/cgi-bin/aposd2ndEdExtract.pdf); CS 190 notes on [modular design](https://web.stanford.edu/~ouster/cgi-bin/cs190-spring16/lecture.php?topic=modularDesign), [exceptions](https://web.stanford.edu/~ouster/cgi-bin/cs190-spring16/lecture.php?topic=exceptions), [comments](https://web.stanford.edu/~ouster/cgi-bin/cs190-spring16/lecture.php?topic=comments) | Change amplification, cognitive load, unknown unknowns; deep general-purpose APIs; push complexity down; simple APIs over simple implementation; define errors out of existence | Opened (the 20-page extract and the notes; the rest of the book was not opened) |
| Rust project, [*Errors and lints*](https://rustc-dev-guide.rust-lang.org/diagnostics.html), rustc-dev-guide | Main message stands alone; smallest span; fixes in `help`; no duplicate errors; "illegal" is illegal | Opened |
| Yang et al., [*SWE-agent*](https://arxiv.org/abs/2405.15793), NeurIPS 2024 | "Environment feedback should be informative but concise"; the empty-output message (full row in `agentic-development`'s sources) | Opened |
| Winters, Manshreck, Wright (eds.), *Software Engineering at Google*, 2020: [ch. 10](https://abseil.io/resources/swe-book/html/ch10.html), [ch. 11](https://abseil.io/resources/swe-book/html/ch11.html), [ch. 14](https://abseil.io/resources/swe-book/html/ch14.html) | Docs as code and owners; 90% of wiki stale; freshness dates; trust in tests; 1% and 0.15% flakiness; slow suites run less; "Engineers don't wait for slow tests"; "Assertion failed" | Opened |

## Our own evidence

| Source | Used for |
|---|---|
| `scripts/check.mjs`, `scripts/checks.mjs`, `package.json`, `engine/package.json`, `engine/test/all.mjs`, `engine/test/changed.mjs`, `engine/test/kit.mjs`, `engine/README.md`, `.github/workflows/check.yml` at `f6c6b401` | The two runners, CI coverage, `--changed`, the GPU lease, skip reasons |
| `scripts/docs.mjs`, `scripts/doc-coverage.mjs`, `scripts/skills.mjs`, `guide/documentation.md`, timed on knz-omarchy 2026-12-01 | The docs gate and its cost |
| `engine/world.mjs` (`obey`, `wrong`), `engine/serve.mjs` (`RULES`), `engine/make/rules.mjs` (`guideFor`), `engine/rules/box.mjs`, `engine/plugins.mjs`, `engine/plugins/gone/` | The rules and plugin APIs and their errors |
| `lead-orchestration` and #304's handoff comment | 15.6 of 40.8 lane-hours; rerun once; known GPU flakes |
