# Vehicle references for a Blender sculpt

Start with the [private workbook](sculpt/refs.md) and [sculpt tools](sculpt/README.md) using one consistent design. These studies guide an artist. Each request produces one full image.

## Before generating

1. **Find the pictures first.** Search for front and rear three-quarter views of the same trim, a true profile, an axial wheel, both brakes with the wheel off, a cabin, rear seats, open doors, console and material close-ups. Check the original file page, uploader authority, licence and site terms. Get the owner's references too. Keep original photos, links and real vehicle names private.
2. **Clear each file before attaching it.** Record ID, original URL or owner grant, creator, licence and evidence, date, file hash, permitted uses, attribution obligations and decision. Confirm permission for copying, sending to the provider under its terms, transformation and intended commercial game use. Carry any obligations through the derived work. Exclude unclear rights, personal details, plates and third-party artwork that lacks clearance. A search result, an owner-supplied copy or a prompt to remove marks is insufficient. If unsure, use another source or design that part from the approved brief.
3. **Check the exact asset.** For example, [Fabric Leather 02](https://polyhaven.com/a/fabric_leather_02) has a downloadable CC0 diffuse map. [Poly Haven's terms](https://polyhaven.com/license) distinguish assets from example renders. [CC0](https://creativecommons.org/publicdomain/zero/1.0/) leaves trademark and privacy rights intact. Store the review privately, including rejected candidates.
4. **Resolve one trim.** Record doors, seats, steering side, pedal count, wheel design, brake finish, ports, tow eye, wipers, exhausts, switches and badge positions. Resolve conflicts before ordering dependent studies. A mirrored jamb can guide a symmetric opening. Never mirror controls, lettering or side-specific hardware.

## Start with the views the artist needs

Reuse a cleared front, rear and two-profile sheet when legible. Otherwise request one sheet at 2K or better, with a common scale, neutral backdrop and straight wheels. Check actual pixels. Aim for at least 2048 px across the sheet and 500 px across each end view. If a crop hides a feature, request just that view. Check hub spacing against the published wheelbase as described below.

The workbook reads this table for new layouts. Use the exact input order. Review W01, E01, E02 and I01 first. Adapt the private prompts and checks to the chosen trim, including seat and pedal counts, side-specific design, spoke count and cabin materials. Put the in-game brand, master badge, and model name directly in place of the original car's badges across the reference views (hood/nose roundel, tailgate badge and model/brand lettering, wheel center caps, and steering wheel hub) so the sculptor sees exact branding right on the car — never include real-world brand logos or license plates. Use opaque glass in exterior views to avoid introducing a second cabin design.

| Layout | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| All | W01 | Sheet | 1:1 | Isolate one entire wheel exactly face-on, in-game master badge on center cap and plain tire, neutral grey studio. | Round tire, spoke roots, lug count, upright master badge and clear rim lip |
| All | E01 | Sheet, W01 | 16:9 | Whole car, front left three-quarter, nose left, these wheels, in-game badge on nose and wheel caps, dark opaque glass, grey studio. No plates or real-world marks. | Stance, front optics, in-game badge, door count and wheel match |
| All | E02 | Sheet, E01, W01 | 16:9 | Same whole car rear left three-quarter, nose left, same wheels, in-game badge and model/brand lettering in place of originals, dark opaque glass, grey studio. No plates or real-world marks. | Rear lamps, ports, rear valance, in-game badge/model/brand lettering and wheel match |
| All | I01 | E01 | 16:9 | From rear center looking forward, show dashboard, steering with in-game badge on center hub, pedals and both front door panels. No real-world marks. | Steering side, pedal count, upright hub badge, consistent trim and controls |
| All | W02 | W01 | 1:1 | Turn this wheel 45 degrees. Show tread, rim depth and full tire on grey. | Same spokes, cap, shoulder and lip |
| All | O05 | Sheet, E01, E02 | 16:9 | Direct overhead, nose left. Include both ends and mirrors, opaque dark glass, no markings, grey studio. | Roof seams, hood, cowl, mirrors and rear taper |
| All | D02 | E01 | 16:9 | Close oblique left headlight, unlit. Show optics and seams through clear lens. | Inner optics, housing and perimeter |
| All | D04 | E02 | 16:9 | Close oblique left taillight, unlit. Show lens layers and panel seam. | Housing, lens perimeter and panel split |
| All | I06 | E01, I01 | 16:9 | Driver door fully open, outside looking in. Show jamb, sill, inner door and seat. | Correct side, glass shape, hinges, latch and trim |
| All | I14 | I06, I01 | 1:1 | Isolate one whole driver seat from front three-quarter, headrest to rails, on grey. | Inboard buckle, outer controls, matching seams and runners |
| Rear seats | I04 | I01 | 16:9 | Look back between front seats. Show all rear seats, headrests, belts, buckles and side trim. | Count each separately. Check restraint paths and shelf |
| Rear doors | I17 | E02, I01, I04 | 16:9 | Left rear entry from outside. Open rear door only. Show inner panel, glass, jamb, bench and front seatback. | Match bench and door pull. Check glass against closed opening from hinge to latch |

### When to add a view

Use these trial thresholds to spot missing information at native size. Check whether the artist can actually see the feature. A larger crop cannot uncover an occluded part.

| Gap | Action |
|---|---|
| Hidden feature, smallest modeled detail under 3 px or complex assembly under 120 px | Find a clearer original or add one close-up. Check mirror glass and stalk (D08, about 80 px across), handles (D09, 40 px), grille, scoop and exhaust (D01, D06, D07). |
| Hidden cabin hardware | Check door trim I08, steering I09 (250 px across wheel), switches I11 (15 px each), center console viewed from above I12, pedals I13 and seatback I15. Draw digital graphics locally. Use I10 for unique physical gauges. |
| Ambiguous side, light or surface | Add E03/E04, I07 or right rear I18 for actual side differences, D10 for a port alone, D03/D05 for distinct lit zones or E05/E07 for unresolved roof joins. Count any extra inputs to O05. |
| Missing mechanical detail | Use W03 for unreadable tread, W04 for exposed barrel, W06 for wheel-off front brake, W07 for distinct rear brakes and W08 for concealed brake hardware. Use S01 for an unknown underside. |
| Shared components or materials | Reuse a cleared example only if it exists and fits the design. Check flat battery floor versus exhaust tunnel, caliper type, pedals and materials. Otherwise source or order the relevant detail, including M01–M06 for unresolved finishes. |

Label any generated section as illustrative. Use verified dimensions and real sections for axle, glasshouse, wheel and cabin fit. Sections of a new sculpt can check the result only after modeling. A prior sheet-derived shell gives an approximate outer envelope.

### Exact identity

Keep approved master art for the emblem, make and model (`engine/page/brands/`). Put the in-game badge, brand, and model name directly in place of the original car's badges on the reference views (hood/nose, tailgate/deck, wheel center caps, and steering wheel hub) so the sculptor builds directly from branded references, and also include the master badge asset in the pack's brand folder. Inspect every placed badge and lettering run at full size against the master artwork for orientation, proportions, finish, and seam clearance.

## Full catalogue for extra views and existing workbooks

The following 60 rows preserve the original yellow Valor Duelist example and its dependencies for existing books. Use them as a menu for targeted additions. Replace example trim, inputs and checks in the private book. Skip generated identity rows B01–B03 and remove their branding instructions from clean studies. Use a concept image only if developing a new identity.

Use Nano Banana 3 via the Antigravity CLI (`agy`) or the Antigravity `image-generator` subagent (per `AGENTS.md`; use Codex Image Gen only when authorized and cleared). Request 1K at the listed aspect ratio. Attach the listed images in order. Send the planned prompt as the visual brief. Check actual pixel dimensions and framing. Request a larger take only when a required detail is unresolved.

- **Mark** is the [approved crest](../sf/badges/valor.png). A separate concept study can supply a badge for a new make. **Grain** is the cleared leather diffuse map. A dash means no attachment. Every other ID means the accepted output of that row. Never substitute an unreviewed draw.
- In the original catalogue the prompts describe a specific design. For a photo match, prepend one cleared view of the subject to the relevant first design row only, and prefix its prompt with `Match image 1's shape. Replace all original marks. ` Record that complete prompt and changed input order as a separate take. For example, a photo-matched W01 takes the cleared wheel face first, then Mark. Use approved art for the final lettering and emblems.
- Review W01, E01, E02 and I01 before ordering their dependent shots. Reuse accepted results when the prompt, provider settings and ordered input hashes match. After a change, revisit only affected descendants. Compare each view against its inputs and cleared originals at full size. Reject crops, extra objects, mirrored asymmetry, invented text and changed designs. A tick means the image also passes its row check.
- The team keeps the rights log, prompts and retries. Give the artist the approved images, measurement notes and applicable output requirements. A short direct brief leaves construction choices to the artist.

## Identity

| Done | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| ☐ | B01 | Mark | 1:1 | This crest in brushed chrome, straight on, flat grey background. | Same outline and cutouts |
| ☐ | B02 | — | 16:9 | Chrome italic “VALOR” only, head-on, grey background. | Five letters, no crest |
| ☐ | B03 | — | 16:9 | Chrome italic “DUELIST” only, head-on, grey background. | Seven letters, same finish |

## Wheels and brakes

| Done | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| ☐ | W01 | Mark | 1:1 | Full wheel, head-on. Gunmetal split-five, five lugs, this badge, plain tire, grey studio. | Five pairs, five lugs, round tire, upright crest |
| ☐ | W02 | W01 | 1:1 | Same wheel, turn 45° to show tread and rim depth. Keep entire tire visible. | Same spoke roots, cap and lip |
| ☐ | W03 | W02 | 1:1 | Same wheel edge-on, tread facing camera, full tire on grey. | Both shoulders and full width |
| ☐ | W04 | W01 | 1:1 | Same wheel from behind, slightly angled. Show full barrel and mounting pad. | Inboard face, five holes |
| ☐ | W05 | W02 | 1:1 | Cut this wheel through its axle. Flat side section on white, no labels. | Beads, barrel, hub and offset visible |
| ☐ | W06 | — | 1:1 | Front brake alone, slotted vented disc, plain red six-piston caliper, slight angle, grey studio. No text. | Disc edge, bridge and pads, no branding |
| ☐ | W07 | W06 | 1:1 | Matching rear brake, smaller vented disc, compact red four-piston caliper. No text. | Smaller housing, no rim or lettering |
| ☐ | W08 | W06 | 1:1 | Same front brake from behind. Show rotor vanes, crossover pipe and pad pins. | Pipe clears disc, no lettering |

## Exterior perspectives

| Done | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| ☐ | E01 | W01, Mark | 16:9 | Full yellow widebody muscle coupe, nose left, front three-quarter, grey studio. Four round headlights, single hood scoop, these wheels, red calipers, this grille badge only. | Four lights, one scoop, W01 wheels, red brakes and crest |
| ☐ | E02 | E01, B02 | 16:9 | Same whole coupe, rear left three-quarter, grey studio. Left fuel cap, black spoiler, twin rectangular exhausts, this tail lettering. | Left cap, two outlets, exact VALOR |
| ☐ | E03 | E01 | 16:9 | Same whole car from front right, nose right, hub height, grey studio. No fuel cap here. | Right flank and grille, no cap |
| ☐ | E04 | E02 | 16:9 | Same whole car from rear right, nose right, hub height, grey studio. No fuel cap here. | Legible tail lettering, no cap |
| ☐ | E05 | E01 | 16:9 | Same whole car from 35° above front left, grey studio. | Hood relief and roof join |
| ☐ | E06 | E03 | 16:9 | Same whole car from 35° above front right, grey studio. | Right mirror and windshield base |
| ☐ | E07 | E02 | 16:9 | Same whole car from 35° above rear left, grey studio. | Left cap, rear glass and deck |
| ☐ | E08 | E04 | 16:9 | Same whole car from 35° above rear right, grey studio. | Right shoulder and spoiler mounts |

## Elevations and sections

| Done | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| ☐ | O01 | E01 | 16:9 | Same whole car, orthographic left profile, nose left, wheels straight, grey studio. | Left cap, straight wheels, red brakes, check wheelbase ratio |
| ☐ | O02 | E03 | 16:9 | Same whole car, orthographic right profile, nose right, wheels straight, grey studio. No fuel cap. | No cap, red brakes, check wheelbase ratio independently |
| ☐ | O03 | E01 | 16:9 | Same whole car, centered orthographic front, wheels straight, grey studio. | Both mirrors, no side visible |
| ☐ | O04 | E02 | 16:9 | Same whole car, centered orthographic rear, grey studio. | Both mirrors, matching outlets and script |
| ☐ | O05 | E05, E07 | 16:9 | Same whole car, orthographic overhead, nose left, grey studio. | Entire roof, mirrors and both ends |
| ☐ | S01 | O01, O04 | 16:9 | Same whole car directly underneath, nose left. Show floor, suspension and exhaust routing. | Floor and twin outlets line up |
| ☐ | S02 | O03, O01 | 16:9 | Front axle cross-section, looking rearward. Show tires, arches and hood contour on white. No labels. | Cut through both hubs |
| ☐ | S03 | O03, O05 | 16:9 | Cross-section at windshield base, looking rearward. Show pillars, cowl and sills on white. No labels. | Both pillar roots and sills |
| ☐ | S04 | O04, O01 | 16:9 | Rear axle cross-section, looking forward. Show tires, arches and shoulders on white. No labels. | Hubs and flare crowns |

## Exterior parts

| Done | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| ☐ | D01 | O03, Mark | 16:9 | This grille straight on, badge centered. Show mesh and both lamp recesses. | Correct crest, recess depth |
| ☐ | D02 | E01 | 16:9 | Left headlight pair, unlit, close oblique view through clear lenses. | Both projectors, bezels and seams |
| ☐ | D03 | D02 | 16:9 | Same framing, light both halo rings. Preserve lens detail. | Same optics, no clipped rings |
| ☐ | D04 | E02 | 16:9 | Left taillight close-up, unlit. Show lens layers and trunk seam. | Lens perimeter and housing |
| ☐ | D05 | D04 | 16:9 | Same framing with brake lights on. Keep individual segments visible. | Same housing and segment positions |
| ☐ | D06 | E05 | 16:9 | Close view into this hood scoop. Show rolled lip, mesh and duct. | Recess and hood transition |
| ☐ | D07 | E02 | 16:9 | Low rear close-up, both rectangular exhaust tips and diffuser. | Open tips, unobstructed outlets |
| ☐ | D08 | E01 | 1:1 | Driver mirror from behind. Show glass, painted cap and door mount. | Reflective face and stalk |
| ☐ | D09 | O01 | 1:1 | Driver door handle close-up from above. Show recess and keyhole. | Handle clearance and contour |
| ☐ | D10 | O01 | 1:1 | Left rear fuel cap close-up, surrounding flare visible. | Correct side and cap position |

## Bespoke cabin and entry

| Done | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| ☐ | I01 | E01, Mark | 16:9 | Same coupe from rear center, both doors visible. Left-hand drive, automatic, two pedals, twin dials, charcoal buckets, yellow stitching. Only this steering badge. | Left wheel, two pedals, both door panels. Verify 2+2 in I04 and I05 |
| ☐ | I02 | I01 | 16:9 | Same cabin from driver eye level, looking forward. Show instruments and hood. | Dials visible above wheel center |
| ☐ | I03 | I01, B03 | 16:9 | Passenger view across dash. Fit this wordmark above glovebox. | DUELIST clear, vent unobstructed |
| ☐ | I04 | I01 | 16:9 | Look backward between front seats. Show two rear seats, belts and parcel shelf. | Two places, buckles and side trim |
| ☐ | I05 | I01, O05 | 16:9 | Roof removed, straight overhead, nose left. Show all four seats and console. | Correct handedness, seat spacing |
| ☐ | I06 | E01, I01 | 16:9 | Driver door fully open, from outside left. Show jamb, sill, seat and inner door. | Left entry, hinge and latch sides |
| ☐ | I07 | E03, I01 | 16:9 | Passenger door fully open, from outside right. Show jamb, sill, seat and inner door. | Right entry, wheel on far side |
| ☐ | I08 | I06 | 16:9 | Driver door panel straight on. Show pull, switches, speaker and pocket. | Full panel and switch layout |
| ☐ | I09 | I01, Mark | 1:1 | Steering wheel face straight on. This crest, spoke switches and stitched rim. | Crest upright, switches legible |
| ☐ | I10 | I02 | 16:9 | Instrument cluster straight on, steering wheel hidden, ignition on, stationary. | Both dials visible, speed zero |
| ☐ | I11 | I01 | 16:9 | Center stack straight on. Show screen, vents, climate knobs and switch legends. | Readable controls, no extra badge |
| ☐ | I12 | I01 | 1:1 | Console straight overhead from shifter to armrest, both cupholders visible. | Shifter orientation and seams |
| ☐ | I13 | I06 | 1:1 | Driver footwell from below seat height. Show accelerator, brake and footrest. | No clutch, accelerator right |
| ☐ | I14 | I06 | 1:1 | Isolate driver seat on grey, front three-quarter, headrest to rails. | Bolsters, inserts, buckle and rails |
| ☐ | I15 | I14 | 1:1 | Same seat from behind. Show shell, headrest supports and rail mounts. | Matching shoulder outline and mounts |
| ☐ | I16 | I01, O01 | 16:9 | Longitudinal driver-side cutaway, nose left. Show wheel, pedals, seats and roofline. No labels. | Steering column, sight line and headroom |

## Materials

| Done | ID | Inputs | Ratio | Prompt | Check |
|---|---|---|---|---|---|
| ☐ | M01 | E01 | 1:1 | Yellow fender macro under white reflection strips. Show clearcoat over paint. | Yellow midtones and continuous highlights |
| ☐ | M02 | Grain | 1:1 | This grain on new charcoal leather. Seat seam macro, twin yellow stitch rows, soft side light. | Two rows, dark grain, no wear |
| ☐ | M03 | I14 | 1:1 | Charcoal suede seat insert macro, grazing light across brushed nap. | Matte pile distinct from leather |
| ☐ | M04 | I11 | 1:1 | Brushed metal knob macro, side light across fine machining lines. | Consistent grain and bevel |
| ☐ | M05 | W02 | 1:1 | Macro where satin gunmetal rim meets matte tire rubber, soft light. | Distinct finishes and bead edge |
| ☐ | M06 | E01 | 1:1 | Windshield edge close-up, slight tint, ceramic dots and rubber seal. Show dashboard through glass. | Separate glass, frit and seal |

## Keep a prompt only when it works

Save the row ID, exact prompt, ordered input hashes, model, settings, returned size, draw count and reason for acceptance or rejection. Compare shorter wording on identical inputs. Report submissions, returned approvals, visual rejects, no-returns and interrupted requests separately. Reconcile uncertain outcomes before retrying. Count source views as well as final selections. Checklist reductions alone cannot establish cost savings. Prefer fewer input tokens per accepted image at equal first-pass success. When usage is unavailable, track words, attachments and draws separately. Include the adapter's fixed instructions in any actual token accounting.

The initial Valor trial tested seven of the 60 shots. The short W01 prompt preserved five spoke pairs and five lugs on two independent requests, but changed the spoke roots. Use one approved face for W02 and all installed views. The short B03 prompt spelled DUELIST correctly once. Adding “automatic, two pedals” to I01 resolved an extra pedal in the returned image. These are candidate prompts. Validate repeatability on further cars before claiming a minimum.

For each side view, divide the distance between hub centers by the bumper span in pixels. Compare with the published wheelbase divided by length. Both trial profiles gave about 62% against 2,951 / 5,018 ≈ 58.8%, even with the ratio in the second prompt. Keep the shorter wording. Investigate drift over one percentage point and correct or regenerate the view where you can. Give the sculptor the published axle locations. Never fit the body to an inconsistent profile.
