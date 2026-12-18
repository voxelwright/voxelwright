# Errors and creator APIs

Depth for rules 6 and 8 of [SKILL.md](../SKILL.md). Sources in [sources.md](../sources.md).

## Anatomy of an error a reader can act on

From Elm (Czaplicki, 2015) and the Rust compiler's diagnostic guide:

| Part | Elm | Rust |
|---|---|---|
| What went wrong, standing alone | "General context is above the code. It is very short and hints at what is wrong" | The main message "should be general and able to stand on its own" |
| Where, as written | "The error shows the code exactly as you wrote it" | Reduce the span "to the smallest amount possible that still signifies the issue" |
| What to do | "Every message has a useful hint" | "Only the 'help' sub-diagnostic should" suggest a fix |
| One mistake, one error | "a single mistake can lead to 3 or 4 different error messages" was what 0.16 removed | "Try not to emit multiple error messages for the same error" |
| Tone | "nobody wants a confusing and rude gatekeeper" | "The word 'illegal' is illegal" |

Elm's note on cost: "generating such specific error messages required no significant changes to the type
inference algorithm and imposed no noticeable performance cost."

Applied here, an error from a check, a script, a hook or a world call says:

1. what was wrong, with the value it got (`aim: nobody called "<name>" has a body here`);
2. the form it expects (`where to go is to: [x, z] ... or null to stop`);
3. where to look or what to run next (`world.people says who has`; `node scripts/worktree-link.mjs`);
4. once, not once per downstream symptom.

For agents, a fifth part: say something on success. SWE-agent (Yang et al. 2024) prints "Your command ran successfully and did not
produce any output" when a command prints nothing, "to enhance clarity" (see `agentic-development`).

## Our rules API as an API

- **Who writes against it.** People in the Workshop, and their models, from the guide text the world serves
  (`RULES` in `engine/serve.mjs`, filtered by `guideFor` in `engine/make/rules.mjs`). A model learns only what the
  guide says and what errors tell it.
- **What holds it.** Each rule runs in QuickJS in a thread of its own (`engine/rules/box.mjs`); what comes out is
  data that `obey` in `engine/world.mjs` checks field by field. Errors go to the rule's `error`, the last 8 under
  `errors` in `GET /world/rules`.
- **Depth.** Ousterhout: "one of the best ways to produce a deep API is to make it general-purpose", and "Push
  complexity down into modules: Let a few module developers suffer, rather than thousands of users". The rules
  API is narrow at the boundary (one `on(event, ...)` form, one `world` object) and deep behind it (pathing, residents, the
  city). Keep it that way: a new capability is a `world.<name>` call with a checked shape, usually as a plugin.
- **Define errors out of existence.** Where a value can be clamped with no surprise, clamp it (`pace` is clamped to
  `0..PACE_MOST`); where a guess would surprise, refuse with a message that teaches the form.

## Plugins

- `engine/plugins.mjs` documents the contract at the top: `world.mjs` (one file, `export default (world) => ({does,
  dropped, state, close, recored})`), optional `page.ts`, `guide.txt`, `check.mjs`.
- A plugin that fails to load keeps the version that was there and says why under `GET /plugins`. That is the
  right failure: no half-loaded state, a reason where the author will look.
- `plugins.mjs` validates `guide.txt` for the guide reader's own rules (no blank line, no capitals heading, no line
  starting `POST` or `GET`) and says why: "a model writing rules would not be shown it". This is rule 5 (a gate
  reads what its consumer reads) applied well.
- Every `does` entry checks its fields "as if it came from a stranger". A plugin's `check.mjs` runs with `node
  test/all.mjs --only plugins` in `engine/`.

## The kit

The kit's API and parts are in `guide/kit.md`, its rule book in `engine/kit/SPEC.md`, its gates in
`engine/kit/HILL.md`. UI look and feel rules are `ui-craft` and `DESIGN.md`; this skill only asks that the kit's
public calls stay few and deep, and that its errors follow the anatomy above.
