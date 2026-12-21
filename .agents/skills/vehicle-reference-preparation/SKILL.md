---
name: vehicle-reference-preparation
description: "Prepare cleared vehicle reference packs and official published dimensions (refs.mjs). Skip for Blender sculpting and mesh packing."
---

# Prepare a vehicle reference pack

Start with the [shot list](../../../engine/factory/reference-views.md) and [offline workbook](../../../engine/factory/sculpt/refs.md). Keep one private directory per design outside git. A plan grants no permission to send files or spend money.

## Establish the design first

- Ask for owner references, find matching originals and check each file for rights and privacy. Keep rejected sources and reasons in the private log. Resolve one trim, its left/right differences and all conflicting details before ordering variants.
- Use one dimension sheet with axes and units. It holds only the maker's published figures, each looked up and recorded with its source in the private log (owner, December 20, 2026): overall length, width and height, kerb weight, and the wheelbase, tracks, tire and rim sizes, bolt circle and offset where published. Never fill a gap from the old in-game car, a design target or an estimate. A figure that isn't published stays out, and the references govern it. List what is missing and name the artist who will settle and record it. Collect real body and wheel sections where available. Never turn a generated cutaway into a measurement.
- Prepare [scene and cameras](../../../engine/factory/sculpt/README.md) as soon as the inputs exist. Convert mm to metres and check bounds and wheel centers. For each [perspective match](../../../engine/factory/sculpt/alignment.md), use at least six landmarks spread across the image and in depth. Reserve at least three separate profile points for validation. Set tolerances before fitting. Correct or replace a profile that disagrees with the published figures.
- Assign each visible feature a source. Use the published figures for overall size, the sheet and views for shape and everything else, exact emblem and make/model art for identity, and approved details for hidden features. A future sculpt or a library asset that has yet to be built cannot supply missing evidence.

Show the owner the master sheet with badge and lettering placements before making dependent views. Keep a clean copy for generation.

## Settle the sheet against the dimensions

A generated or drawn sheet can disagree with the dimension sheet. Caliber Hawk's dimensions came from the old in-game car. Its sheet showed a longer wheelbase and a different arch gap (86 mm against 55 mm), the brief said the numbers won, and the wrong body went from the exterior into the cabin and the levels of detail.

With published figures the numbers are right, so a disagreement means the sheet has drifted. Compare the sheet and the approved views with them for overall length, width and height, wheelbase and track, rim-to-tire diameter ratio, and the locked trim, exhaust and badges. Correct or regenerate the sheet until it agrees. Never hand over a pack whose pictures and numbers disagree, and never resolve one by telling the artist to ignore part of a picture. Record every disagreement and how it was settled in the workbook's [conflict list](../../../engine/factory/sculpt/refs.md#settle-sheet-vs-dimensions-conflicts) before handing off to a sculptor. Handoff refuses an unresolved entry. It cannot see a disagreement you did not record, so check every item above yourself.

## Order only useful studies

Every car meets the same quality bar, and players and NPCs can drive any of them. There is no lower tier for ordinary cars. Save cost with shared tools and by reusing cleared assets and parts, never by thinning a car's references or finish.

Use the layout option at initialization. Trial starting sets are **10 views for two seats, 11 for a 2+2 and 12 for four doors**, plus a sheet if needed. These are coverage targets. Count actual requests separately.

1. Approve the axial wheel W01, front and rear perspectives E01/E02 and cabin I01 before ordering the remaining views. Put the in-game brand, master badge, and model name directly in place of the original car's badges on every view where they appear (hood/nose, tailgate/deck, wheel center caps, steering wheel hub, and tailgate model/brand lettering), and keep exterior glass opaque. Use the planned attachment order and save each request key.
2. Check the overhead, oblique wheel, lamp details, entry and seat studies. Finalize the bench I04 before the rear opening I17. Compare hinge and latch edges with the closed opening. Check controls, pedal count, headrests, belts and buckles. Verify clearance and handedness before mirroring any symmetric detail.
3. Inspect outputs at full size beside their sources. Use the [extra-view criteria](../../../engine/factory/reference-views.md#when-to-add-a-view) for occlusion, resolution, lighting, asymmetry and missing components. Reuse matching cleared assets and crops first. Add only the unresolved view and its necessary inputs.
4. Default to Nano Banana 3. On capacity/503 or quota errors, switch directly to Codex Image Gen. After two rejections for the same reason, change the input or route. Replan with the correct model before ordering. Record failed and interrupted requests separately from visual rejects.

## Check the handoff

Replan after edits and recheck the conflict list when the sheet or a dimension changes. Replace or re-review every dependent study made from a superseded input. Verify the [exact identity placements](../../../engine/factory/reference-views.md#exact-identity) separately, including the model designation. Have a fresh reviewer check full-size views for omissions, contradictions and wrong-side features. Export approved studies, usable measurements, placement guides and cleared master artwork. Inspect file metadata and inherited obligations. Keep prompts, private originals and retries out of the artist folder. Leave construction choices to the artist.

Before treating the counts as proven, test a simple and a feature-rich car. Reserve extra views for independent comparison. Distinguish missing views from bad inputs, missing measurements and sculpting errors. Only recurring coverage gaps justify enlarging the starting set.
