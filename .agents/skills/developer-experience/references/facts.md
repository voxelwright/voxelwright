# Our loop today: facts, read from the code on 2026-12-01

Checked against `main` at `f6c6b401`. The code wins over this page; when they differ, fix the page.

## What creators and agents write against

- **Rules** (`engine/rules/`, `engine/world.mjs`): a rule is text, run in QuickJS in a thread of its own
  (`rules/box.mjs`: 32 MB memory, a call stopped after about 10 ms of interpreter steps). It answers events with
  `on(event, (world, e) => ...)`: 19 in the guide on this date (`start`, `said`, `spoke`, `tick`, `landed`, `crossed`,
  `broke`, `arrived`, `ride`, `struck`, `held`, `thrown`, `put`, `act`, `pick`, `near`, `thought`, `read`,
  `refused`). It asks for things with `world.<name>(...)`, most taking an object, some an id or kind first
  (`world.actor(id, {...})`). The world checks
  every field (`obey` in `world.mjs`); a rejected request sets the rule's `error` through `wrong(...)`, shown under
  `error` in `GET /world/rules` with the last 8 errors (`serve.mjs`'s guide text).
- The guide a model writes rules from is the `RULES` part of the world's guide in `engine/serve.mjs`, filtered by
  `guideFor` in `engine/make/rules.mjs`.
- **Plugins** (`engine/plugins.mjs`, `engine/plugins/<name>/`): `world.mjs` (one file, `export default (world) =>
  ({does, dropped, state, close, recored})`), optional `page.ts`, `guide.txt` (lines a model is shown) and
  `check.mjs`. A plugin that fails to load keeps the previous version and says why under `GET /plugins`.
  `plugins.mjs` rejects a `guide.txt` with a blank line, a capitals heading or a line starting `POST`/`GET`, with a
  message that says why it matters ("a model writing rules would not be shown it").
- **The kit** (`engine/kit`, Voxelmorphism): API and parts in `guide/kit.md`; the rule book `engine/kit/SPEC.md`;
  gates in `engine/kit/HILL.md`.

## Error messages already in the code worth copying

`world.mjs` rule errors name the wrong value, the right form and where to look:

- `aim: nobody called "<name>" has a body here (world.people says who has)`
- `where to go is to: [x, z] (or [x, y, z] for one that flies), or null to stop`
- `the world's rules hold <N> residents already: let one go first`

`scripts/check.mjs`: `names go after --only: npm run check -- --only kernel notebook`.
`scripts/doc-options.mjs`: `Install the docs parser with npm ci --prefix home`.
