# Recorded sound packs

Voxelwright uses these recordings for footsteps, impacts, vehicle foley, weather and other effects. The catalog
indexes all 1,991 WAVs from the six downloaded archives. Place music and car radio use the existing tracks.

| Pack | WAVs | Source |
| --- | ---: | --- |
| [Sonniss #GameAudioGDC Bundle 2026](https://gdc.sonniss.com/) | 347 across 121 libraries | [Sonniss GDC license](https://sonniss.com/gdc-bundle-license/) covers use in a finished game and restricts redistribution of the effects as audio files, including edits. |
| [Nox Sound Essentials Series](https://nox-sound-design.itch.io/essentials-series-sfx-nox-sound) | 1,644 | CC0 |

## Catalog and build

Unzip the five Sonniss archives into `~/.village/engine/sound/packs/sonniss` and the Nox archive into
`~/.village/engine/sound/packs/nox`. Set `VW_SOUND_PACKS` to use another root. The raw WAVs stay there.

- [catalog.md](catalog.md) lists libraries, counts and minutes. [catalog.json](catalog.json) indexes every WAV with
  its path, length, rate, channels, UCS category and available embedded description.
- [map.mjs](map.mjs) maps game cues to their source takes and edit recipes. The builder trims starts and tails,
  matches levels, and crossfades the ends of beds. The manifest records which takes were used.
- The bundled bank in `engine/page/sound/ai/` contains Nox recordings and the existing generated assets.
  Sonniss and mixed-source cues go in the ignored `engine/.recorded-sound/` overlay. The dev server and
  `sf/build.mjs --fast` pick the overlay up automatically. Standard release builds read the bundled bank.

Run from the repository root:

```bash
node engine/sound/packs/inventory.mjs                   # rebuild the metadata index
node engine/sound/packs/build.mjs --scan 'Metal Bangs'  # find candidate hits in long takes
node engine/sound/packs/build.mjs --bundled             # rebuild Nox clips, including Nox alternatives for mixed cues
node engine/sound/packs/build.mjs                       # build the full mix from both packs
node engine/sound/packs/build.mjs hit_brick bed:rain     # rebuild selected recipes
node engine/sound/packs/verify.mjs                      # decode and check the finished mix
```

## Choosing recordings in the studio

Run `npm run audio` and open [the Audio Workbench](http://127.0.0.1:5750/). The startup banner counts the effects and beds in the active game manifest and shows how many come from packs. Effects and Beds group these sounds by use and show the source the game plays. The Packs tab suggests alternatives from both packs using the cue’s action, material, category and authored source takes. Choose a cue to inspect its current sources or try a cut from either pack. Edits are saved in the local overlay’s assignments.json file and take precedence over built recipes on the next game load. Restore a cue to remove its assignment. The standard release bank stays separate. A hosted workbench needs the extracted WAVs under `VW_SOUND_PACKS` and a writable `.recorded-sound` beside its custom audio output directory.

## What the game uses

Eleven footstep surfaces, surface-specific landings, jumps, hard-fall voices, swimming and splashes, thunder,
pass-by traffic, doors, object handling, fireworks, distant bells, nearby residents, interface cues, and
hazard foley. City, night, crickets, park, crowd, traffic, falling-water and indoor beds respond to where
the player is. Nox covers steps, weather, vehicles and other effects in the bundled bank. The overlay adds
urban beds and more vehicle, impact, interface and world effects.

With both packs installed, recordings supply all 152 effects and 24 looping beds. The tennis racket, rim, court
and net each have a distinct contact. The scooter bell uses a small metal bell tap, the tire loop uses a gravel
skid, and the vehicle hums use filtered motor and electronic recordings. Player instruments, custom patches
and speech keep their live sound paths.

## Other recordings with a place in the game

| Opportunity | Candidates from the catalog | Trigger |
| --- | --- | --- |
| Weather against a parked or stopped car | Sonniss `RAINInt_Heavy Rain on Window`, Nox `Vehicle_Car_Wiper_Interior_Loop` | Rain on occupied cabins, wipers when the control exists |
| More interior vehicle feedback | Nox `Vehicle_Car_Seat_Belt`, `Vehicle_Car_Hand_Brake`, `Vehicle_Car_Electric_Window_Opening` and truck equivalents | Buckle, parking brake or window state changes |
| Loading equipment into a vehicle | Nox `Vehicle_Car_Trunk_Open` and `Vehicle_Car_Trunk_Close_Impact` | Opening or closing cargo storage |
| Water at a distance | Nox Iceland and São Miguel stream, waterfall and ocean loops | Blend by the actual water feature and its size |
| More movement detail in crowds or stealth | Nox walk and run takes, character breathing and clothing movements | Nearby visible people and sprint recovery |

The processed cuts have automated audio checks. Those checks cover sound presence, timing and signal levels.
A human listening pass in the realm is still pending.
