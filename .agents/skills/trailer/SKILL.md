---
name: trailer
description: "Direct, film, cut and mix a trailer or gameplay clip from the real game, with the film rig in this folder. Load before making a trailer, teaser or feature clip."
---

# Making a trailer

Version 1, 2026-12-21. The method and the rig behind the San Francisco trailer of that day, the first one the owner liked. Versions 1 and 2 of it had the same engine and the same music. They failed as films: a reel of features with headlines over it. What changed was the story.

Every frame is the game: its world, cars, people, physics, light and sounds. Nothing is generated and nothing is painted in, except the phone notification and the browser window at the end.

## Order of work

1. **Script.** Write it on one page and show it to the owner before filming. Give your opinion, including where you disagree with a note.
2. **Song map.** Find the downbeats, the drop, the quiet places and the climax, in seconds. The script's big moments go on them.
3. **Scout.** Shoot stills of every place and look at each at full size.
4. **Film.** One shot at a time: film, look, change one thing, film again. Keep the good one.
5. **Cut** to the frame, on the song. Watch both sides of every cut.
6. **Sound**, after the picture is final.
7. **Check** the finished file, then hand it over with what is staged and what is weak.

Filming takes most of the time. A take is 30 to 200 s of machine time, so a weak shot is cheap to stage again and expensive to keep.

## The script

- **One story with a person in it, who wants one simple thing.** Ours: a courier has one order to deliver.
- **Every action needs a reason on screen.** Nobody jumps out of a moving car because the animation is good. He jumps because there is a roadblock ahead, police behind and water to the side.
- **A feature appears only where the story needs it.** If it needs a caption to explain it, leave it out.
- **Almost no words.** No headlines, no "epic", no feature list. This is an early alpha and says so once, small, at the end.
- **Plant and pay off.** The order in the first ten seconds says where it goes. That is where everything ends, and the last joke is the customer asking about it.
- **Raise the light with the stakes:** afternoon, low sun, storm, night. Never back again.
- **Real places, recognisable.** Name one or two on real signs or in the notification, not with titles.
- **Leave out what is not good yet.** Ask what is broken now; look for bad roofs, hands near the lens, people in chairs, cars through walls.

Before filming, read the script as someone who has never heard of the game. If a shot can go without the story breaking, it goes.

## The rig

Everything runs through one command. A production is a folder outside git, `~/.village/trailers/<date>-<name>/`, so no song, take or film enters the repository.

```sh
T=.agents/skills/trailer/rig/film.mjs P=~/.village/trailers/2026-12-21-san-francisco
npm --prefix engine run core -- --release                  # a stale core refuses the city's landmarks
CITY="node engine/sf/build.mjs --fast --out $HOME/.cache/film-rig/dist"
node engine/heavy.mjs cpu --label "film city" -- $CITY
node $T new $P                                             # starts from the example: three shots that work
node $T start $P --dist ~/.cache/film-rig/dist             # about a minute; holds a GPU turn
node $T shoot $P hill.js                                   # shots/hill.js: a take and a contact sheet
node $T frames $P hill 1.2 1.6 2.0 2.4                     # full detail at those seconds
node $T keep $P hill                                       # the edit uses takes/keep only
node $T stop $P                                            # give the GPU turn back while you edit
node $T cut $P && node $T overlay $P
PYTHONPATH=.agents/skills/trailer/rig uv run --no-project --with numpy --with scipy python $P/sound.py
node $T finish $P ~/trailer.mp4 && node $T check $P ~/trailer.mp4
```

| File | What it is |
| --- | --- |
| `rig/director.js`, `rig/cast.js` | `d`, in the page: camera, places, cars, the player, officers, scanners, cafés, `d.scene`, `d.film`. Read their comments: they are the reference. |
| `rig/clock.mjs`, `rig/set.mjs` | The page's clock (every frame is 1/60 s and waits for the physics) and the film set that keeps the city loaded. `--code <checkout>` plays a branch's own page, core and clips over a city that is already built. |
| `rig/edit.mjs` | `film.json`: shots on film frames, overlays, wanted jumps. It refuses a plan that does not add up. |
| `rig/desk.py` | The sound desk: `hit`, `bed`, `engine`, `duck`, `hush`, `master`. |
| `rig/overlay.mjs`, `rig/lapse.py` | The phone notification and the browser pull-back; the long-exposure time-lapse. |
| `rig/example/` | A 9-second film that uses all of it. |

The camera is `engine.film.lens` (`games/voxels-world/places/sf/main/film.ts`): while it is set, the page draws from it, and driving, recoil and tumbling cannot move it. Shots go in `shots/*.js`, helpers of your own in `lib/*.js`. How to stage each kind of shot is in [staging](references/staging.md).

## Shots

- **Look at full size, every take.** Tile four to six frames and open the tile. A contact sheet hides hands, wheels in the road and people without feet.
- **Something moves in the first frame.** A shot with a still first second is a slow shot.
- **The subject fills the frame.** The bail-out took five cameras: from far it was a speck, from low on his own line it worked.
- **Put someone in front of the lens.** Over two officers' shoulders tells the whole roadblock in one shot.
- **Long lens for speed and pressure, short and low for falls.** No camera shake: it reads as a fault. Smooth the camera with `d.smooth`.
- **Keep the direction of travel** from shot to shot, or cut through one that is head-on.
- **Slow motion is `rate`, never stretched frames.** Use it for one moment in a shot, and come back to full speed before the cut.
- **Change the idea, not the numbers,** when the third take is still weak.

## Cut and sound

- Cut on movement and on the beat. Put the frame that matters on the beat, not the cut before it: the door shuts on the drop, the nose touches the water on the word.
- Give the quiet place in the song one small sound. Ours was an empty gun's click: `solo=True` and `hush` take everything else away for it.
- The game's own recordings only, never a synth. The song leads. Effects sit 3 to 5 dB under it, and real hits come through.
- Place a sound by its take: `s.at('quay', 1.5)` stays right when the edit moves. Find gunshots by their flashes in the picture.
- A notification is drawn for a phone screen: about a third of the picture's width.

## Before handing it over

- `film.mjs check` passes: no frozen or leaping frames, length, colour, loudness about −14 LUFS, peak under −1 dBTP. Declare a wanted leap, such as an explosion, in `"jumps"`.
- You have looked at both sides of every cut (`joins.jpg`, in the production's cut folder) and at the half-second sheet.
- `s.master(listen=…)` names every sound the story needs. An agent cannot hear, so say that and ask the owner to listen.
- Say what is staged, what is not on `main` yet, and which shots are the weakest. File the game bugs the filming found.
- Posting is the owner's act, and so is any real business name in the picture.
- After the owner's yes: `node scripts/devblog-media.mjs ingest <folder> --topic 00-highlights-and-trailers`, then delete the city build and rejected takes.

What went wrong in the first versions, and the fix for each, is in [lessons](references/lessons.md).
