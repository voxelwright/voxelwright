# People from pictures

Turns a handful of generated or photographed pictures of a person and their clothes into a body the game wears: `player-one.chr` is the first one (#2498). Everything is a program run on the workstation. No step is sculpted by hand, and nothing about one person is in the code: it is all in that person's folder (`player-one/`).

```
pictures ─ views.py ─ scan.py ─┬─ head:    wrap.py ─ head.py ─┐
 (green backdrop)  (dense mesh) ├─ hair:    align.py ─ hair.py ─┼─ assemble.py ─ character-dress.mjs ─ player-one.chr
                               └─ clothes: garment.py ────────┘   (slots)        (levels, clips, WebP)
```

## Make him again

```
node engine/factory/people/make.mjs engine/factory/people/player-one/person.json ~/.village/engine/player-2498/build --only none
```

`--only head,hair,jacket` builds those parts again first. `--ship` writes the pack into `engine/sf/characters/` with its manifest line. A head takes about 90 seconds, a garment 80, hair 50, putting them together 20.

## The slots

A person is a list of parts (`wears` in `person.json`), and each part fills one slot:

| slot | holds | player-one's |
|---|---|---|
| `head` | face, ears, neck, eyes, lashes | `head`, `eyes`, `lashes` |
| `body` | bare skin outside the head | `hands` |
| `hair` | shell of clumps and loose locks | `hair` |
| `under` | what is worn under a top | `tee` |
| `top` | jacket, shirt | `jacket` |
| `bottom` | trousers, skirt | `trousers` |
| `shoes` | one shoe, mirrored for the other foot | `shoe` |

The slots go all the way into the pack: `CharacterAsset.slots` (`engine/page/character-format.ts`) says, for each part, which run of triangles is its own in the full mesh and in every lighter level, and which material draws it. A part has its own maps, so changing one never repaints another. Only skin is shared: head, eyes, lashes and hands lie on one sheet.

`assemble.py` settles what lies over what. It pushes a layer under the one above wherever two scans ran through each other (`tucked`), and drops the triangles nobody can see (`unseen`), and lets what is underneath move with what is on top. So any jacket goes over the same tee.

### Another colourway

A part that is `like` another in `person.json` says only what differs. The scan decides which panel a point belongs to, by the colour in `scan`; the dye is `colour`:

```json
"jacket-night": { "like": "jacket", "palette": {
  "teal": { "colour": [34, 36, 44] }, "pink": { "colour": [120, 26, 38] },
  "yellow": { "colour": [214, 206, 188] }, "navy": { "colour": [22, 22, 26] } } }
```

```
node engine/factory/people/make.mjs …/person.json WORK --only jacket-night,trousers-sand,shoe-night \
  --wear top=jacket-night,bottom=trousers-sand,shoes=shoe-night --name player-one-night
```

### Another jacket

1. Three pictures of the garment alone (front, their left side, back) on plain green, held out the way a person would wear it with the arms a little away. Put two heights that are the same two places in each picture into a view file (`player-one/jacket.json` is one).
2. `python views.py` turns that file and its pictures into `views-puffer` beside the scans, then `scan.py` turns `views-puffer` into `puffer.npz` in the local 3D model's environment (`engine/heavy.mjs ml`, about 5 minutes and 14 GB of the card).
3. An entry in `parts`: `kind` (`top`, `bottom` or `shoe`), `slot`, `metres` (what one mark is), `top` (where the first mark sits), `triangles`, `size` of its maps, and the palette.
4. `make.mjs --only puffer --wear top=puffer`.

No bare arms yet: the shared body has them, but `hands` is all of it that is baked, so a short sleeve needs a `body` part for the forearm first.

The words a garment understands are in `garment.py` and `fit.py`: `sleeves: false` for something worn under sleeves, `within` to cut it at the shoulder, `ribs` and `zip` for the detail no scan holds. `seam` is how far, in metres, the edges between two dyes may stray from the straight line through a centimetre of them before the build stops: a jacket's were 0.61 mm off when they looked torn and 0.31 when they looked sewn, so .00045.

### Another person

A bald head and the same head with hair, three pictures each. `wrap.py` lays the shared head topology on the scan, so everyone has the same triangles, UVs, weights and landmarks, and a map made for one fits another. `align.py` finds where the scan with hair stands on it. In `person.json`, `head` holds what makes them who they are and what no picture is trusted with: `tone` of skin, `lip`, `eye` (iris size and colour), `brow` (how many hairs, how long, how full), and the hair's `colour`. Hair is told from skin by being darker: for grey, blond or white hair set `light` in the `hair` entry to how bright it may be, 0 to 1 (0.12 if it is not there). The clothes above fit without being made again, since the body under them is shared.

## What each step settles

- **Views and scan.** Generated pictures never agree on scale; two marks a picture put them on one. The scan is dense (10 to 20 million triangles), an open sheet, and wound at random.
- **Which side is out** is settled by an even skin built round the sheet at a set distance (`mesh.skin`), and a lining is told from the outside by how much of what it faces is the body (`mesh.turned_to`).
- **Colour.** The pictures' light is taken out: what is broad is a studio lamp and goes, what is fine is the thing's own and stays. Skin takes its tone from the person's file, cloth from its palette. Brows are drawn hair by hair between their landmarks, since pictures smear them.
- **What it is made of** goes to every vertex as one of `SURFACES`, and one table (`engine/page/character-materials.ts`) says how each answers light. A new fabric is a new row there and a name at the end of `SURFACES`.
- **Joints.** The rig's 34 joints with the rest pose of `style-c.chr`, so every clip fits, and 28 more for the fingers that follow them.

## What it needs

- **Kept off the repo:** pictures, scans and the shared body, in `~/.village/engine/player-2498/` (`refs/scan`, `scan`, `out`). The base body is MakeHuman's CC0 mesh and skins.
- **Python** (`VW_PEOPLE_PY`, by default that folder's `.venv`): `numpy scipy opencv-python-headless scikit-image trimesh embreex xatlas fast-simplification networkx`, and `mediapipe` for `wrap.py`.
- **Memory:** about 5 GB for a head. `make.mjs` runs each step through `engine/heavy.mjs`.

## Checks

`node kits/test/character-dress.mjs` holds the pack to the rig, its slots, its surfaces and its size. `node engine/test/character-look.mjs` draws him in the city and reads the picture: his face, hair and jacket at noon, and whether his face can still be read at night under a lamp. `node engine/test/visual-v1-core.mjs` holds that the street's contact shadows leave a body with its own light alone, all but its shoes.
