# Nano Banana 3 reference checklist

The reference team makes one private copy per car. This is a shot list for a Blender sculpt. The [Factory queue](README.md) still makes its own mesh input sheets and masks. A checklist row orders one full image, never a collage.

The prompts below are literal for the yellow Valor Duelist, a left-hand-drive 2+2. For another car, change the identity, body, trim, wheel, cabin and material descriptions once in its copy. Match the approved design and record which details vary by side. Retain the view IDs. Mark genuinely absent parts N/A with a reason. Add separate rows for distinct axles, rear doors, trim or other unique hardware as needed.

## Before generating

1. **Find the pictures first.** Search for front and rear three-quarter views of the same trim, a true profile, an axial wheel, both brakes with the wheel off, a cabin, rear seats, open doors, console and material close-ups. Check the original file page, uploader authority, licence and site terms. Get the owner's references too. Keep original photos, links and real vehicle names private.
2. **Clear each file before attaching it.** Record ID, original URL or owner grant, creator, licence and evidence, date, file hash, permitted uses, attribution obligations and decision. Confirm permission for copying, sending to the provider under its terms, transformation and intended commercial game use. Carry any obligations through the derived work. Exclude unclear rights, personal details, plates and third-party artwork that lacks clearance. A search result, an owner-supplied copy or a prompt to remove marks is insufficient. If unsure, use another source or design that part from the approved brief.
3. **Check the exact asset.** For example, [Fabric Leather 02](https://polyhaven.com/a/fabric_leather_02) has a downloadable CC0 diffuse map. [Poly Haven's terms](https://polyhaven.com/license) distinguish assets from example renders. [CC0](https://creativecommons.org/publicdomain/zero/1.0/) leaves trademark and privacy rights intact. Store the review privately, including rejected candidates.
4. **Choose one design.** Resolve conflicting details once, before ordering variants. Here the left rear quarter has the fuel cap, the grille has the crest, the tail reads VALOR, the dash reads DUELIST and the brakes have no lettering. Track dimensions, wheel offset, mounting points and other facts separately as measured, inferred or designed. Generated cuts and nominal camera angles are visual guides. Fit the actual cameras against landmarks and take final sections from the mesh.

## Read the tables

Use Nano Banana 3 through the existing [Antigravity image adapter](agy.mjs). Request 1K at the listed aspect ratio. Attach the listed images in order. Send only the **Prompt** cell as the visual brief. The adapter supplies the model instruction and settings. Check actual pixel dimensions and framing. Request a larger take only when a required detail is unresolved.

- **Mark** is the [approved crest](../sf/badges/valor.png). For a new make without a crest, first generate the [Factory badge](workflows/car.json) with its in-game name and approve the artwork. **Grain** is the cleared leather diffuse map. A dash means no attachment. Every other ID means the accepted output of that row. Never substitute an unreviewed draw.
- The tables give the exact design route when no matching photograph is cleared. For a photo match, prepend one cleared view of the subject to the relevant first design row only, and prefix its prompt with `Match image 1's shape. Replace all original marks. ` Record that complete prompt and changed input order as a separate take. For example, a photo-matched W01 takes the cleared wheel face first, then Mark. Use approved art for the final lettering and emblems.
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

Save the row ID, exact prompt, ordered input hashes, model, settings, returned size, draw count and reason for acceptance or rejection. Compare shorter wording on identical inputs. Count all attempts, including rejected takes. Prefer fewer input tokens per accepted image at equal first-pass success. When usage is unavailable, track words, attachments and draws separately. Include the adapter's fixed instructions in any actual token accounting.

The initial Valor trial tested seven of the 60 shots. The short W01 prompt preserved five spoke pairs and five lugs on two independent requests, but changed the spoke roots. Use one approved face for W02 and all installed views. The short B03 prompt spelled DUELIST correctly once. Adding “automatic, two pedals” to I01 resolved an extra pedal in the returned image. These are candidate prompts. Validate repeatability on further cars before claiming a minimum.

For each side view, divide the distance between hub centers by the bumper span in pixels. Compare with the measured wheelbase divided by length. Both trial profiles gave about 62% against 2,951 / 5,018 ≈ 58.8%, even with the ratio in the second prompt. Keep the shorter wording. Flag mismatches for styling use only and give the sculptor measured axle locations. Never fit the body to an inconsistent profile.
