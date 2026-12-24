# Credits

Voxelwright's own pictures, and most of its sounds, are made in code. Third-party material used in the project:

## San Francisco city data

The pinned 155-square city credits USGS 3DEP, USGS and USDA NAIP, DataSF, © OpenStreetMap contributors, Overture Maps Foundation, Mapterhorn, Mapillary and contributing photographers. The shipped city includes public street lamp positions and trolley wire paths from San Francisco Public Works. The layer records state no licence. The maintainer chose to include them on November 25, 2026 after no terms were found. Use `--no-public-works-fixtures` for an OSM-only lamp and wire bake. The source-image list in the realm’s full credits links the photographs used for street and facade surveys. The linked Mapillary mark comes from [Mapillary’s API demo](https://github.com/mapillary/api-demo/blob/main/logo_green.svg). See [Data licences](DATA-LICENSES.md) for each layer’s terms.

## Ina Coolbrith Park landing

Frank Schulenburg photographed *View of San Francisco from Ina Coolbrith Park-01445.jpg* on July 15, 2021. The realm's first view and the site's 3D landing reconstruct that view in voxels using the photograph for camera alignment, building outlines, colours and lighting. [Original photograph on Wikimedia Commons](https://commons.wikimedia.org/wiki/File:View_of_San_Francisco_from_Ina_Coolbrith_Park-01445.jpg)

`site/static/landing/ina.faces.gz` contains the unpainted model’s coloured geometry. `site/static/landing/ina.webp` is a WebP capture rendered from that model. Both adaptations carry [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).

## Weather: the National Weather Service (public domain)

- Source: the latest report that saw the sky at San Francisco International Airport (station KSFO), chosen from the last eight observations in the National Weather Service's API, https://api.weather.gov/stations/KSFO/observations?limit=8
- Licence: a work of the United States government, in the public domain; the API asks for no key and for a User-Agent that names the caller (https://www.weather.gov/documentation/services-web-api).
- Where: `deploy/worker.mjs` answers `/weather` with it on voxels.world, kept ten minutes at the edge; the SF realm's "SF now" sky reads it (`engine/page/modes.ts`, `games/voxels-world/places/sf/almanac.ts` `weatherOf`). The sky's title names the service.
- Changes: trimmed to the report's time, its weather codes, its cloud amounts, its ceiling and its visibility, and read as one of the realm's four weathers.

## Sun and moon: suncalc's formulas (BSD-2-Clause)

- Source: the low-precision formulas of Jean Meeus, *Astronomical Algorithms*, as suncalc by Vladimir Agafonkin has them, https://github.com/mourner/suncalc
- Licence: BSD 2-Clause, Copyright (c) 2014, Vladimir Agafonkin. The formulas are rewritten, not copied.
- Where: `kits/open-world/astronomy.ts` (where the sun and moon stand over San Francisco, and how much of the moon is lit), and the sun in the head of every blog page (`site/generator/pages.mjs` `SF_NIGHT`).

## Engine sounds: engine-sim by Ange Yaghi (MIT)

- Source: engine-sim, Ange Yaghi (AngeTheGreat), https://github.com/ange-yaghi/engine-sim at 85f7c3b, with his csv-io, simple-2d-constraint-solver and piranha.
- Licence: MIT, Copyright 2022 AngeTheGreat. Full text in `tools/engine-sim/LICENSE`.
- Where: `tools/engine-sim/` (the simulator, kept and changed by us), and the engine loops it renders for every combustion car (`engine/page/sound/ai/engines/`, played by `engine/page/sound/sim-engine.ts`).
- Changes: a headless Linux build and offline renderer, fixes, and engines of our own for the cars; listed in `tools/engine-sim/README.md`.

## Live engine sound: Firing Order by Meenic (MIT)

- Source: Firing Order, Meenic, https://github.com/Meenic/firing-order at 1db35e4.
- Licence: MIT, Copyright 2026 Meenic. Full text in `engine/core/engine-sound/LICENSE`.
- Where: `engine/core/engine-sound/` (its sound simulation, rewritten in Rust), built into `engine/page/engine-sound.wasm`.
- Changes: only the sound part; the crank follows the game's revs; fixed levels for each engine; engine bay noise at idle.

## California license plates

- Source: *2009 Californian license plate.jpg*, Wikimedia Commons, https://commons.wikimedia.org/wiki/File:2009_Californian_license_plate.jpg
- Licence: public domain.
- Where: the outline of the word "California" in `engine/factory/plates/california-script.json`, traced from the photograph and baked into `engine/page/plate-atlas-data.ts`. The small print and the stickers on the plates use Overpass (OFL-1.1, listed below); the serial's letters are our own drawing.

## AI billboards

The billboards in the game's San Francisco are real ones that two galleries list: [The Valley of AI](https://thevalleyofai.com/#gallery) and [101 Ads](https://101ads.org/). From them come which ads there are, what each says and roughly where it was seen. The playable site shows each ad's own artwork and logo, taken from the photographs the galleries show and straightened, cleaned and in places redrawn for the game. Those pictures are not in this repository or covered by its licence: a build without them sets the ads in type. The artwork, logos, names and slogans belong to their companies, which have no part in this project.

## Fonts, samples and other assets

| Path | Material | Source | Licence | Full text beside file |
| --- | --- | --- | --- | --- |
| `engine/kit/fonts/atkinson-hyperlegible-mono` | atkinson-hyperlegible-mono | [Copyright 2020-2024 The Atkinson Hyperlegible Mono Project Authors](https://github.com/googlefonts/atkinson-hyperlegible-next-mono) | OFL-1.1 | Yes |
| `engine/kit/fonts/atkinson-hyperlegible-next` | atkinson-hyperlegible-next | [Copyright 2020-2024 The Atkinson Hyperlegible Next Project Authors](https://github.com/googlefonts/atkinson-hyperlegible-next) | OFL-1.1 | Yes |
| `engine/kit/fonts/b612` | b612 | [Copyright 2012 The B612 Project Authors](https://github.com/polarsys/b612) | OFL-1.1 | Yes |
| `engine/kit/fonts/barlow` | barlow | [Copyright 2017 The Barlow Project Authors](https://github.com/jpt/barlow) | OFL-1.1 | Yes |
| `engine/kit/fonts/chakra-petch` | chakra-petch | [Copyright 2018 The Chakra Petch Project Authors](https://github.com/m4rc1e/Chakra-Petch.git) | OFL-1.1 | Yes |
| `engine/kit/fonts/departure-mono` | departure-mono | [Copyright 2022–2024 Helena Zhang](https://helenazhang.com) | OFL-1.1 | Yes |
| `site/static/fonts/fraunces`<br>`site/static/support/fonts` | fraunces | [Copyright 2020 The Fraunces Project Authors](https://github.com/undercasetype/Fraunces) | OFL-1.1 | Yes (family-specific notices in support/fonts) |
| `engine/kit/fonts/geist-pixel` | geist-pixel | [Copyright 2026 The Geist Project Authors](https://github.com/vercel/geist-font) | OFL-1.1 | Yes |
| `engine/kit/fonts/ibm-plex-mono` | ibm-plex-mono | [Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"](https://github.com/IBM/plex) | OFL-1.1 | Yes |
| `engine/kit/fonts/ibm-plex-sans` | ibm-plex-sans | [Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"](https://github.com/IBM/plex) | OFL-1.1 | Yes |
| `engine/kit/fonts/overpass`<br>`site/static/fonts/overpass` | overpass | [Copyright 2021 The Overpass Project Authors](https://github.com/RedHatOfficial/Overpass) | OFL-1.1 | Yes |
| `engine/kit/fonts/overpass-mono`<br>`site/static/fonts/overpass-mono`<br>`site/static/support/fonts` | overpass-mono | [Copyright 2021 The Overpass Project Authors](https://github.com/RedHatOfficial/Overpass) | OFL-1.1 | Yes (family-specific notices in support/fonts) |
| `site/static/fonts/source-serif-4` | source-serif-4 | [Copyright 2014 The Source Serif 4 Project Authors](https://github.com/adobe-fonts/source-serif) | OFL-1.1 | Yes |
| `engine/kit/fonts/vox-*`, `engine/kit/src/core/fonts`, packaged kit fonts and CSS | Vox typefaces and embedded Block and Sign | Pavlo Zahynailo | OFL-1.1 with reserved names | Yes, also distributed with embedded fonts |
| `engine/kit/src/core/audio` | Press and release excerpts | [Mechvibes, Hải Nguyễn](https://github.com/hainguyents13/mechvibes/tree/16afce45bd7cf12be399e2d1a8d20f221067f534/soundpacks/keyboard/cherrymx-brown-pbt) | MIT | Yes, adjacent LICENSE |
| `tools/engine-sim`, `engine/page/sound/ai/engines/*.mp3` | Engine simulator and the engine loops rendered with it | [engine-sim, Ange Yaghi](https://github.com/ange-yaghi/engine-sim) | MIT | Yes, `tools/engine-sim/LICENSE` |
| `engine/core/engine-sound`, `engine/page/engine-sound.wasm` | Live engine sound, rewritten in Rust | [Firing Order, Meenic](https://github.com/Meenic/firing-order) | MIT | Yes, `engine/core/engine-sound/LICENSE` |
| `site/static/landing/ina.webp`, `ina.faces.gz` | Landing render and geometry | Frank Schulenburg, Wikimedia Commons (above) | CC BY-SA 4.0 | Link in root credits |
| `kits/open-world/astronomy.ts`, `site/generator/pages.mjs` | Rewritten astronomical formulas | Vladimir Agafonkin, SunCalc (above) | BSD-2-Clause | Full text in root NOTICE |
| `services/site/lib/model-note.mjs` | The OpenAI, Claude and Google Gemini logos, on quotes from their models | Traced by [Simple Icons](https://github.com/simple-icons/simple-icons); each logo is its owner's trademark, used to name the model that is quoted | CC0-1.0 (the tracings) | No notice required |
| `deploy/worker.mjs` | Weather observations at runtime | US National Weather Service | US public domain | Source linked above |
| `engine/bay`, local bake outputs | Layer inventory including unresolved source terms | [Dataset and credit per layer](DATA-LICENSES.md) | Per source | Guide links, no bundled source licences |
| Engine and vendored showcase desk materials | Walnut grain and contour lines | [Original NumPy/Pillow drawing](engine/kit/tools/draw-desk-materials.py), recovered from the session for commit 0125290. It reproduces both files byte for byte. | Apache-2.0 | Root licence |
| `engine/test/drawn/*.png` | Racer and hydrant orthographic views | [Fixture drawing code](engine/test/drawn/make-sheets.py) | Apache-2.0 | Root licence |
| `engine/ears/ranges.json` and `damage.json` | Counts, range endpoints, medians, damage response and false-alarm statistics | Numeric measurements. The source recordings are credited below. Neither JSON file contains samples or excerpts. | Project measurements | Root licence |
| `engine/sf/landmark-baker/src/heroes.rs` | Salesforce Tower footprint dimensions and taper measured from a photograph | Overture, and Pi.1415926535, *San Francisco skyline from Potrero Hill, February 2020* (Wikimedia Commons) | Source map ODbL, source photo [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) | Credit in the Salesforce Tower comment above `SF_TOP` in `heroes.rs`, no full text |
| `engine/landing/ina/{outlines,pins,camera,light}.json`, `site/static/landing/place.json`, `engine/sf/pilot/releases/*/manifest.json` | Tracings, placement, lighting and baked-scene metadata | Frank Schulenburg and the geodata providers credited per manifest | Photograph CC BY-SA 4.0, other layers per DATA-LICENSES.md | Source notes and manifest credits |

Dependencies are fetched by their respective package managers. Their lockfiles identify versions and do not bundle the dependency licence texts. Notable npm terms include MPL-2.0 (lightningcss, node-datachannel and their platform packages), LGPL-3.0-or-later (@img/sharp-libvips-* and combined licences on @img/sharp-win32-* and @img/sharp-wasm32), and Anthropic’s vendor agreements (@anthropic-ai/claude-agent-sdk and its eight platform packages). node-forge offers BSD-3-Clause or GPL-2.0. The Rust crate r-efi offers MIT, Apache-2.0 or LGPL-2.1-or-later. The Python tool dependencies include certifi (MPL-2.0) and soxr (LGPL-2.1-or-later).

## The host archives

`node scripts/packages.mjs` builds archives of the master and of a dedicated server for a host to run (guide/hosting.md). They carry other people's work. Each archive lists it in its THIRD-PARTY.md file and ships the licence texts beside it: every crate's own files in the master's licenses folder, and in the server's `node/LICENSE`, each npm package's own file in its folder and the native libraries' texts in its licenses folder.

| Shipped | Where | Licence | Source |
| --- | --- | --- | --- |
| 81 Rust crates, Rust's standard library, and musl libc in the Linux build | `village-master` | MIT, Apache-2.0 or both. memchr is Unlicense OR MIT, matchit MIT AND BSD-3-Clause, unicode-ident adds Unicode-3.0, zerocopy is BSD-2-Clause OR Apache-2.0 OR MIT, and musl is MIT | `master/Cargo.lock` |
| Node.js 24.22.3, the nodejs.org build | `node/bin/node` | MIT, with the bundled parts' licences in its LICENSE file | [nodejs.org](https://nodejs.org/dist/v24.22.3/) |
| node-datachannel 0.33.6 and its prebuilt library for the platform | `engine/node_modules` | MPL-2.0 | [v0.33.6](https://github.com/murat-dogan/node-datachannel/tree/v0.33.6) |
| Inside that library: libdatachannel 0.24.6 and libjuice | the same | MPL-2.0 | [libdatachannel v0.24.6](https://github.com/paullouisageneau/libdatachannel/tree/v0.24.6), with its submodules pinned there |
| usrsctp and libsrtp 2.8.0 | the same | BSD-3-Clause | as above |
| plog | the same | MIT | as above |
| OpenSSL, linked in statically: 3.6.3 in the macOS build, 1.1.1w in the Linux build | the same | 3.6.3 Apache-2.0. 1.1.1w OpenSSL License and SSLeay License | [openssl/openssl](https://github.com/openssl/openssl) |
| detect-libc 2.1.2 | `engine/node_modules` | Apache-2.0 | npm |
| quickjs-emscripten-core, @jitl/quickjs-wasmfile-release-sync and @jitl/quickjs-ffi-types 0.32.0 | `engine/node_modules` | MIT | npm |

## Music: "Groove Music" by benpm

- Title: Groove Music
- Author: benpm (https://freesound.org/people/benpm/)
- Source: https://freesound.org/s/203099/
- Licence: Creative Commons Attribution 4.0 International (Attribution 4.0, CC BY 4.0), https://creativecommons.org/licenses/by/4.0/
- Where: formerly used in the retired Village home prototype (removed from the repository).
- Changes: re-encoded from the original WAV to Ogg Opus (112 kb/s), played at a lower level and ducked under villagers' voices. Not trimmed or crossfaded.

## Sound effects: fourteen Freesound recordings (CC0)

Licence for all fourteen: Creative Commons CC0 1.0 Universal (Public Domain Dedication), https://creativecommons.org/publicdomain/zero/1.0/ . Formerly shipped in the retired Village home prototype (removed from the repository). Changes, for all: takes cut out with short fades, mixed to mono, filtered (90 Hz high-pass, 11 kHz low-pass), loudness-matched and encoded to Ogg Opus at 56 kb/s as one sprite per sound; played shorter, quieter, filtered or retuned.

- "Wooden clicks.wav" by Anzbot (https://freesound.org/people/Anzbot/), https://freesound.org/s/565027/ : six clicks, `wood-clicks.ogg`.
- "G4 soft - kalimba" by hollandm (https://freesound.org/people/hollandm/), https://freesound.org/s/691805/ : one note (it measures G5), `kalimba-g5.ogg`.
- "Hand Crank Music Box [G5 Note]" by moodyfingers (https://freesound.org/people/moodyfingers/), https://freesound.org/s/732943/ : one note, lowered 28 cents, `music-box-g5.ogg`.
- "Tearing paper - 5" by Valerie-Vivegnis (https://freesound.org/people/Valerie-Vivegnis/), https://freesound.org/s/759322/ : four tears, `tears.ogg`.
- "Waving Paper in the Air.wav" by krnash (https://freesound.org/people/krnash/), https://freesound.org/s/389809/ : three swishes, `paper-swish.ogg`.
- "Paper sheets (sliding).wav" by Pipelenisf (https://freesound.org/people/Pipelenisf/), https://freesound.org/s/560352/ : three slides, `paper-slide.ogg`.
- "Cushion Impacts.wav" by mincedbeats (https://freesound.org/people/mincedbeats/), https://freesound.org/s/593948/ : five impacts, `cushion.ogg`.
- "Page Turn" by davidbain (https://freesound.org/people/davidbain/), https://freesound.org/s/136778/ : one page turn, `page-turn.ogg`.
- "18-sentandose silla de madera.wav" by Tomycatts (https://freesound.org/people/Tomycatts/), https://freesound.org/s/429327/ : two takes of sitting on a wooden chair, played reversed as getting up, `chair-lift.ogg`.
- "01-32 Footsteps, Wood, Socks, Slow Pace.wav" by SpliceSound (https://freesound.org/people/SpliceSound/), https://freesound.org/s/369837/ : six sock steps on wood, `sock-steps.ogg`.
- "Bubble_4" by BenParamoreAudio (https://freesound.org/people/BenParamoreAudio/), https://freesound.org/s/868712/ : one bubble pop, in `bubble-pops.ogg`.
- "Bubble_Pop" by arttim (https://freesound.org/people/arttim/), https://freesound.org/s/733264/ : one bubble pop, in `bubble-pops.ogg`.
- "BubblePopping" by Sess8it (https://freesound.org/people/Sess8it/), https://freesound.org/s/762781/ : one bubble pop, in `bubble-pops.ogg`.
- "pop out, bubble, soft bursting" by chaferwitt (https://freesound.org/people/chaferwitt/), https://freesound.org/s/776443/ : one bubble pop, in `bubble-pops.ogg`.

## Sound judge reference library

The private listener calibration used MusicEval by Liu et al. (ICASSP 2025). The dataset card specifies “License: cc-by-nc-4.0”. The public judge uses acoustic ranges and hard faults. Listener weights, correlation results and the fitted measure selection live in the optional private overlay. [MusicEval dataset card](https://huggingface.co/datasets/BAAI/MusicEval)

The reference library contains 126 recordings. The following CC BY and CC BY-SA works were measured for range and degradation tests. Recordings stay with the local library. Titles, creators and source pages come from its acquisition manifest.

- [Breaking Bottle](https://opengameart.org/content/breaking-bottle) by spookymodem, [CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/).
- [Applause](https://opengameart.org/content/applause) by leezh, [CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/).
- [Rain and Thunder Loop](https://opengameart.org/content/rain-and-thunder-loop) by dokashiteru, [CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/).
- [Ambient Mountain, River, Wind and Forest and Waterfall](https://opengameart.org/content/ambient-mountain-river-wind-and-forest-and-waterfall) by lamoot, [CC-BY 3.0](https://creativecommons.org/licenses/by/3.0/).
- [ocarina remembrance](https://opengameart.org/content/ocarina-remembrance) by mikeeusa, [CC-BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).
- [Frozen Star](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Colorless Aura](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Dreamy Flashback](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Mesmerize](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Lightless Dawn](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Ossuary 1 - A Beginning](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Funkorama](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Local Forecast - Elevator](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Reformat](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Tech Live](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Gymnopedie No 1](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Impromptu in Quarter Comma Meantone](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Ossuary 6 - Air](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Bossa Antigua](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Volatile Reaction](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Heroic Age](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Hitman](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Cephalopod](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Aggressor](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Newer Wave](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Digital Lemonade](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Mega Hyper Ultrastorm](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [8bit Dungeon Level](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- [Pixelland](https://incompetech.com/music/royalty-free/music.html) by Kevin MacLeod, [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/).

## Former drawn fixtures

The drawer used Google Nano Banana 2 via `fal-ai/nano-banana-2`. The model page states “Commercial use enabled through fal.ai”. Google says “Google won't claim ownership over that content.” fal expressly assigns the customer ownership of *input* in §6(b) and disclaims assurances of output rights in §4(c). No express grant covering unrestricted downstream redistribution of the sheets was found, so the public fixtures are project drawings. [Model](https://fal.ai/models/fal-ai/nano-banana-2) · [Google generated-content terms](https://ai.google.dev/gemini-api/terms#use-generated) · [fal terms](https://fal.ai/legal/terms-of-service)

## Personal post attachments

The owner reserves rights in his personal posts. Both examples entered this repository in the site import. The draft posts describe their origins. Publication of these attachments is the owner's decision.

| Post | Attachment | Origin evidenced in the post or file |
| --- | --- | --- |
| kitchen-sink | diagram.svg | Placeholder drawing of hills and sun for the image example |
| kitchen-sink | scene-poster.svg | Blue placeholder still for the engine embed |
| kitchen-sink | compare-poster.svg | Purple placeholder still for the comparison embed |
| kitchen-sink | scene.json | Placeholder flag and a note for a future scene |
| kitchen-sink | before.glb | Empty glTF container whose generator is “placeholder” |
| kitchen-sink | after.glb | Empty glTF container whose generator is “placeholder” |
| ai-sessions-as-blocks | founding.session.json | Four prompts from the site's founding Claude Code session, trimmed and redacted per the post |
| ai-sessions-as-blocks | decision-sample.session.json | Handwritten synthetic example of a structured decision per the post |

## Recorded motion: CMU Graphics Lab Motion Capture Database

The Point And Laugh emote of the donor character pack (`engine/sf/characters/style-c.chr`) is recorded motion from the [CMU Graphics Lab Motion Capture Database](http://mocap.cs.cmu.edu/): subject 79, trial 70, "laughing", seconds 1.12 to 3.65, in the BVH conversion of the database by B. Hahne (cgspeed.com). The database's terms: "This dataset of motions is free for all uses." and "You may include this data in commercially-sold products, but you may not resell this data directly, even in converted form."

The data used in this project was obtained from mocap.cs.cmu.edu. The database was created with funding from NSF EIA-0196217.

Changes: trimmed; resampled to 30 frames a second; turned to face forward; root lowered to the floor; eased from and to the take's own standing frame; the first 9 and last 20 frames played slower; the left upper arm turned 9 degrees outward while that hand rests on the hip; retargeted to the game's rig; moved 1.9 cm down so the soles meet the floor. The record is in `engine/sf/characters/clip-sources.json`.

## Recorded motion: Mixamo

The Get Up Supine clip of the donor character pack (`engine/sf/characters/style-c.chr`) is recorded motion from [Mixamo](https://www.mixamo.com/) (Adobe): "Get Up A", seconds 2.5 to 5.6. Changes: trimmed; played faster in three parts; resampled to 30 frames a second; retargeted to the game's rig. The record, with what was read of the terms, is in `engine/sf/characters/clip-sources.json`.

<!-- sketchfab-weapons:start -->
## The player's body: MakeHuman base mesh and skin (CC0)

The player character `engine/sf/characters/player-one.chr` starts from the [MakeHuman](http://www.makehumancommunity.org/) base mesh and its shape targets, through [MPFB 2.0.18](https://github.com/makehumancommunity/mpfb2), and the skin of its hands from the "young lightskinned male" texture of the MakeHuman system assets. Both are released under [CC0](https://creativecommons.org/publicdomain/zero/1.0/): no credit is asked, and it is given gladly. Changed: the body fitted to the game's rig, the head laid on a new face, the hands' skin toned to it. The face, its skin, hair, clothes and shoes and all their textures are our own, made from generated pictures of a person who does not exist (`engine/factory/people/`). The pictures became shapes with [Pixal3D](https://github.com/TencentARC/Pixal3D) (MIT) on our own card. The motion is the donor pack's, credited above.

## 3D weapon models (Sketchfab)

Third-party 3D weapon meshes imported via `engine/sf/sketchfab-fetch.mjs` into `engine/sf/weapons/`. Each mesh is normalized to canonical glTF 2.0 weapon space (meters, `+Y` up, `-Z` forward, grip origin), pruned of floating detached animation props when present, stripped of baked locomotion bob clips, and capped to 1024 px textures.

| Weapon | Asset | Author | Licence | File |
| --- | --- | --- | --- | --- |
| `sixSeven` | [Five_seven](https://sketchfab.com/3d-models/five-seven-76627cc312cd4add9b2d6da974f059e5) | [STALKER](https://sketchfab.com/STALKER72) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/sixSeven.glb` |
| `deagle` | [Desert Eagle](https://sketchfab.com/3d-models/desert-eagle-a066f14fec6a4aa5878f47e47fc55c77) | [archiezerk](https://sketchfab.com/archiezerk) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/deagle.glb` |
| `mac10` | [SMG10 (MAC10)](https://sketchfab.com/3d-models/smg10-mac10-b2f3091f493140ab9b26cc48ae0c4429) | [Shorty_Digitan](https://sketchfab.com/Shorty_Digitan) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/mac10.glb` |
| `ak47` | [Ak47](https://sketchfab.com/3d-models/ak47-831519a097d84e079fd8bc4b15e5b57d) | [wburton](https://sketchfab.com/wburton95) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/ak47.glb` |
| `awp` | [Low-Poly L118A1](https://sketchfab.com/3d-models/low-poly-l118a1-5e2f001d6e6245bcacf2b1e2de8892f4) | [TastyTony](https://sketchfab.com/TastyTony) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/awp.glb` |
| `rocket` | [RPG-7](https://sketchfab.com/3d-models/rpg-7-da0deb112e734dd5b00cbb69cfb5f271) | [Willy Decarpentrie](https://sketchfab.com/skudgee) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/rocket.glb` |
| `laser` | [Laser Gun](https://sketchfab.com/3d-models/laser-gun-40d21fa900cc42ee9393e4459e1d4e60) | [Delincoter](https://sketchfab.com/Delincoter) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/laser.glb` |
| `saber` | [Lightsaber (Retractable)](https://sketchfab.com/3d-models/lightsaber-retractable-900e70f33acf409799eb19d11f78d60c) | [Bim44](https://sketchfab.com/Bim44) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | `engine/sf/weapons/saber.glb` |
<!-- sketchfab-weapons:end -->
