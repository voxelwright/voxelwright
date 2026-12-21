# Private reference workbook

Run from the repository root with Node 25 or newer. This tool reads the [shot list](../reference-views.md) locally. It makes no requests. Use a new private directory outside git and one editor at a time.

```sh
refs=engine/factory/sculpt/refs.mjs
pack="$HOME/.village/studies/marconi_3"
node "$refs" init "$pack" four-door
```

Choose `two-seat`, `2+2` or `four-door`. The workbook copies the matching rows from the starting table into the private book. Omitting the layout retains the original 60-row example for compatibility.

## Fill in book.json

Use the checklist's **Before generating** review. Set the in-game identity, short artist requirements and dimensions, for example `[{"name":"length","mm":4600,"basis":"published","source":"<where the maker publishes it>"}]`. Give only the maker's published figures: overall length, width and height, kerb weight, and the wheelbase, track and tire size where published. Handoff refuses any other basis and any figure without a source, so nothing measured from the old in-game car and no design target reaches an artist. The source stays private. Leave out what isn't published and let the references govern it. An empty list is valid. Put angles, unknowns and the side-specific trim list in requirements. Record which source governs each feature.

For Sheet and every additional source (Mark and Grain in the original example), enter pack-relative filenames and lowercase SHA-256 digests from `sha256sum`. Record the original URL or grant in origin, creator, licence, evidence, date and obligations (explicitly “none” if applicable). Set each permitted use to true only after review. Set decision to cleared only when all four are confirmed. Keep rejected candidates under separate IDs with decision rejected and a reason. An unknown decision blocks planning. The tool checks records, file hashes and dimensions from image headers. People verify rights, privacy and the decoded image.

Tailor each `brief` and `review` to the actual car. In a layout book, `inputs` names sources or earlier rows in attachment order. Keep dependent rows after their inputs. To add an obscured component, append an entry to `views` using a unique shot ID. For example, a front brake hidden by the rim could use this entry.

```json
{
  "W06": {
    "inputs": ["W02"],
    "brief": "Isolate the front brake with wheel removed. Show rotor, caliper and pads on grey.",
    "ratio": "1:1",
    "review": "Unobstructed caliper and rotor edge, correct finish",
    "takes": []
  }
}
```

Add an optional `model` on one row to switch that study to an authorized provider such as `Codex Image Gen`. Confirm provider-specific clearance for every attachment first. The workbook records the setting and makes no provider calls. Use the planned ratio and size as requests and record the actual returned dimensions.

For each optional addition, check that all its inputs exist. For example, start O05 from Sheet, E01 and E02. Add E05/E07 before O05 and update its inputs only if the roof joins remain unclear. For a photo match add a cleared source and set `"photo":"Face"` on the relevant first design row only. The planner supplies the prefix and attachment order. For a missing part set `absent` to the reason. Dependent views stay blocked. Keep distinct variants in separate packs.

## Plan and review

```sh
node "$refs" plan "$pack"
```

Read private plan.json. Ready means the required inputs are available. Finish the W01, E01, E02 and I01 review before ordering other ready rows. Each ready row gives the exact prompt, ordered files and hashes, model, size, ratio, check and request key. Keep the key from the time the take was ordered. Blocked rows lack accepted inputs. Stale rows fail the command but leave the updated plan for repair. Recheck affected studies with the current inputs. Never relabel an old draw with a new key.

Save every take under a unique filename. After full-size review, record one draw per invocation using its saved key, approved or rejected, the reviewed file's digest, actual pixel size and reason. For example, with KEY and SHA set privately:

```sh
node "$refs" record "$pack" W01 "$KEY" approved wheel.png "$SHA" 1024x1024 'Five pairs, round tire, plain cap and matching roots'
node "$refs" plan "$pack"
```

The latest approval remains selected across rejected retries. To withdraw it change its decision to withdrawn in the workbook to block reuse, including older takes. Replan after every edit. A changed request or file blocks reuse until reviewed again. For example, replacing I04 invalidates I17. Use the new key for a replacement and regenerate the handoff. After a review-only change, reassess the existing take and withdraw it if it fails. Record no-returns and interrupted attempts separately in the private request log. Use the checklist's retry accounting when comparing prompts.

## Settle sheet-vs-dimensions conflicts

A contradiction between the sheet and `dimensions.md` that reaches the sculpt is built into the exterior, then again into the cabin and every level of detail. The dimensions are published figures, so a disagreement over size means the sheet has drifted: correct or regenerate it, and record what you did. Before handoff, compare the sheet and approved views with the dimensions in these places.

| Topic | Compare |
| --- | --- |
| `width` | Body width, including flares |
| `arch-gap` | Static gap between tire and arch |
| `rim-tire` | Visible rim flange diameter over tire diameter |
| `wheelbase`, `track` | Hub spacing from the side, front and rear |
| `trim`, `exhaust`, `badge` | One locked trim, exhaust shape, and badge placement and order |
| `other` | Any other contradiction, such as length, height or spoke count |

Record each disagreement in `conflicts` in book.json. A new workbook starts with an empty list. An older one needs the list added.

```json
"conflicts": [
  {
    "topic": "wheelbase",
    "sheet": "Hubs 2.95 m apart at the sheet's scale",
    "dimensions": "2850 mm",
    "authority": "dimensions",
    "decision": "Sheet regenerated with hubs 2.85 m apart",
    "notes": "The first sheet stretched the cabin"
  }
]
```

`sheet` and `dimensions` hold the two readings. To resolve an entry, set `authority` to the source that governs (`dimensions`, `sheet`, `view` for an approved study, or `owner`), and write the `decision` and `notes`. When `dimensions` governs, fix the sheet. Never tell the artist to ignore part of a picture. When anything else governs, the figure was wrong or unpublished: remove or correct it in book.json and `dimensions.md`.

Handoff fails without writing anything while the list is missing, a topic is unknown or any entry lacks one of these fields. brief.json carries each `topic`, `authority` and `decision` to the artist, so keep private names and links out of `decision`. The readings and notes stay private. The gate only reads what was recorded. An empty list says you compared every row above and found no conflict.

## Give the artist a selection

```sh
node "$refs" handoff "$pack" "$pack/artist-01" W01 E01
```

Choose approved IDs and a fresh destination. Handoff first checks requirements, dimensions and [recorded conflicts](#settle-sheet-vs-dimensions-conflicts). The export contains brief.json and the named images. It only checks the IDs requested. Separately include cleared master art and [verified placement guides](../reference-views.md#exact-identity) in the artist folder. Check every required feature has a usable source before sharing. The brief includes inherited obligations. Check all artist-facing text and image metadata before approval since files are copied byte for byte. Keep the workbook, plan, source files and retries private. Rebuild the selection after any changes.

Run `node engine/factory/sculpt/test_refs.mjs` for the synthetic offline exercise.
