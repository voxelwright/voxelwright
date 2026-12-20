# Private reference workbook

Run from the repository root with Node 25 or newer. This tool reads the [60-view checklist](../reference-views.md) locally. It makes no requests. Use a new private directory outside git and one editor at a time.

```sh
refs=engine/factory/sculpt/refs.mjs
pack="$HOME/.village/studies/valor_duelist"
node "$refs" init "$pack"
```

## Fill in book.json

Use the checklist's **Before generating** review. Set the in-game identity, short artist requirements and dimensions, for example `[{"name":"wheelbase","mm":2951,"basis":"measured"}]`. Use measured, inferred or designed. Put styling-only warnings in requirements.

For Mark and Grain, enter pack-relative filenames and lowercase SHA-256 digests from `sha256sum`. Record the original URL or grant in origin, creator, licence, evidence, date and obligations (explicitly “none” if applicable). Set each permitted use to true only after review. Set decision to cleared only when all four are confirmed. Keep rejected candidates under separate IDs with decision rejected and a reason. An unknown decision blocks planning. The tool checks records, file hashes and dimensions from image headers. People verify rights, privacy and the decoded image.

Keep canonical prompts by default. For a different design set each affected view's `brief` to its complete replacement prompt. For a photo match add a cleared source and set `"photo":"Face"` on the relevant first design row only. The planner supplies the prefix and attachment order. For a missing part set `absent` to the reason. Dependent views stay blocked. Keep distinct variants in separate packs.

## Plan and review

```sh
node "$refs" plan "$pack"
```

Read private plan.json. Each ready row gives the exact prompt, ordered files and hashes, model, size, ratio, check and request key. Keep the key from the time the take was ordered. Blocked rows lack accepted inputs. Stale rows fail the command but leave the updated plan for repair. Recheck affected studies with the current inputs. Never relabel an old draw with a new key.

Save every take under a unique filename. After full-size review, record one draw per invocation using its saved key, approved or rejected, the reviewed file's digest, actual pixel size and reason. For example, with KEY and SHA set privately:

```sh
node "$refs" record "$pack" W01 "$KEY" approved wheel.png "$SHA" 1024x1024 'Five pairs, round tire, upright crest and matching roots'
node "$refs" plan "$pack"
```

The latest approval remains selected across rejected retries. To withdraw it change its decision to withdrawn in the workbook to block reuse, including older takes. Replan after every edit. A changed request or file blocks reuse until reviewed again. Use the checklist's retry accounting when comparing prompts.

## Give the artist a selection

```sh
node "$refs" handoff "$pack" "$pack/artist-01" W01 E01
```

Choose approved IDs and a fresh destination. Share only a completed folder with brief.json and the named images. The brief includes inherited obligations. Check all artist-facing text and image metadata before approval since files are copied byte for byte. Keep the workbook, plan, source files and retries private. Rebuild the selection after any changes.

Run `node engine/factory/sculpt/test_refs.mjs` for the synthetic offline exercise.
