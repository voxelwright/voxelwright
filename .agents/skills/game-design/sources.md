# Game design sources: what was opened, and what wasn't

Read 2026-12-01 for #361 (part of #304), from the lane's source dossier. Each quote used here was matched again by script against the
opened text, and each number was checked by hand against it. **Opened** means the text was read (PDFs extracted to text, web pages,
source code and official bundles fetched raw, and each quote matched against them). **Snippet** means only a search
summary or catalogue entry was seen. **Recall** means knowledge not re-read for this version. **Not found** means
looked for and not reached. Quote only what is Opened; use no number from a Snippet line. Where an Opened source is a
secondary report of a talk, the row says so, and so does the text that cites it.

Facts about Voxelwright come from the code at main f6c6b401, named by file and symbol in the text, and from
`game-mechanics/references/facts.md`. One measurement comes from another skill: `cell-engine` (`POST /world/drive`
to the stream 30 ms on loopback; a `tailscale ping` to the owner's phone by relay 127 to 429 ms).

## Frameworks and process

| Source | Used for | Verdict |
|---|---|---|
| Jesse Schell, [*The Art of Game Design: Deck of Lenses*](https://deck.artofgamedesign.com/) (official web app, `js/app.95e37080.js`) | Lens of Emergence (#30) questions; Elegance (#49); Griefing (#99) | Opened |
| Hunicke, LeBlanc, Zubek, [*MDA*](https://users.cs.northwestern.edu/~hunicke/pubs/MDA.pdf) (2004) | Designer and player directions; eight aesthetics; Monopoly's feedback and its fixes | Opened |
| Eric Zimmerman, [*Play as Research*](https://ericzimmerman.com/assets/pdfs/Iterative_Design.pdf) (2003) | "ask what the player is actually doing from moment to moment" | Opened |
| Frank Lantz and Eric Zimmerman, [*Rules, Play and Culture*](https://ericzimmerman.com/assets/pdfs/RulesPlayCulture.pdf) (1999) | Go against Chess: local rules multiplied | Opened |
| Tracy Fullerton, [*Game Design Workshop* excerpt](https://www.gamedeveloper.com/design/book-excerpt-game-design-workshop) (Game Developer, 2024) | Player experience goals; the playcentric loop | Opened |
| Daniel Cook, [*The Chemistry of Game Design*](https://www.gamedeveloper.com/design/the-chemistry-of-game-design) (2007) | Skill atoms; mastery once; prediction horizon; burnout | Opened |
| Daniel Cook, [*Loops and Arcs*](https://lostgarden.com/2012/04/30/loops-and-arcs/) (2012) | Loops against arcs; content treadmill; "What repeats and what does not?" | Opened |
| Daniel Cook, [*Value Chains*](https://lostgarden.com/2021/12/12/value-chains/) (2021) | Cozy Grove's sticks; chains ending in a motivation anchor | Opened |
| Sid Meier, reported by Leigh Alexander, [*GDC 2012: interesting decisions*](https://www.gamedeveloper.com/design/gdc-2012-sid-meier-on-how-to-see-games-as-sets-of-interesting-decisions) (secondary report) | What is not an interesting decision; acknowledge every choice; a third cut | Opened |
| Gabler, Gray, Kucic, Shodhan, [*How to Prototype a Game in Under 7 Days*](https://www.gamedeveloper.com/game-platforms/how-to-prototype-a-game-in-under-7-days) (2005) | Build the toy first; juice defined; creation drives replay | Opened |
| Jaime Griesemer, interview by Ludwig Kietzmann, [*Half-Minute Halo*](https://www.engadget.com/2011-07-14-half-minute-halo-an-interview-with-jaime-griesemer.html) (Engadget, 2011) | 3 s / 30 s / 3 min loops; what "30 seconds of fun" meant | Opened |

## Feel and juice

| Source | Used for | Verdict |
|---|---|---|
| Steve Swink, [*Game Feel: The Secret Ingredient*](https://www.gamedeveloper.com/design/game-feel-the-secret-ingredient) (2007) | Six components; constraints define sensation; the garden and the spatial unit | Opened |
| Steve Swink, *Game Feel* (book, 2009) | Its perception thresholds were seen only in summaries; none used | Snippet |
| Mick West, [*Measuring Responsiveness in Video Games*](https://www.gamedeveloper.com/design/measuring-responsiveness-in-video-games) (2008) | 3/60 to 4/60 s at 60 fps; 6/60 and 8/60 s at 30 fps; 200 ms too long; consistent lag | Opened |
| Maddy Thorson, [*Celeste & Forgiveness*](https://www.maddymakesgames.com/articles/celeste_and_forgiveness/index.html) | Windows in the player's favour; wall jump 2 px (a quarter tile), super wall jump 5 px | Opened |
| Noel Berry and Maddy Thorson, [Celeste `Player.cs`](https://raw.githubusercontent.com/NoelFB/Celeste/master/Source/Player/Player.cs) | `JumpGraceTime` 0.1, `VarJumpTime` 0.2, `CeilingVarJumpGrace` 0.05, `WallSpeedRetentionTime` 0.06, corner corrections 4 | Opened |
| Martin Jonasson and Petri Purho, [*Juicy Breakout*](https://github.com/grapefrukt/juicy-breakout) (`Settings.as`, `Shaker.as`, `Freezer.as`) | Ordered switchable layers; tween 0.7 s; trail 30; shake power 0.5; freeze 0 to 320 ms, fades 0 to 160 ms; spring shake drag 0.1, elasticity 0.1 | Opened |
| Jan Willem Nijman, *The Art of Screenshake*, [notes by Mary Rose Cook](http://notebook.maryrosecook.com/Theartofscreenshake,JanWillemNijman.html) (2013; notes of a talk) | The main button as significant as possible; a reason not to press it | Opened (notes only) |
| Jan Willem Nijman, *The Art of Screenshake* (video) | Not transcribed | Snippet |

## Systemic design and emergence

| Source | Used for | Verdict |
|---|---|---|
| Fujibayashi, Dohta, Takizawa, reported by David Craddock, [*How Breath of the Wild Challenged Conventions*](https://www.shacknews.com/article/99265/how-breath-of-the-wild-challenged-conventions-in-zelda-games) (Shacknews, GDC 2017; secondary report) | Multiplicative play; chemistry engine's elements, materials and three rules; 2D prototype in 3D; walls as paths; "liar physics"; art that suggests physics | Opened |
| Harvey Smith, [*The Future of Game Design: Moving Beyond Deus Ex*](https://www.witchboy.net/articles/the-future-of-game-design-moving-beyond-deus-ex-and-other-dated-paradigms/) (2001) | Sub-systems against special cases; stimulus properties; unified perception; MJ12 and mine climbing; forced alarm; Trespasser and Thief's light gem; "Of course paper should burn" | Opened |
| Harvey Smith, [*Systemic Level Design*](https://www.witchboy.net/wp-content/uploads/2009/08/systemic_level_design_harvey_smith_.ppt) (slides and notes) | Definitions; by type, not instance; three door classes; perpetual learning curve; "The system does not care" | Opened |
| Harvey Smith, *Practical Techniques for Implementing Emergent Gameplay* | 404 at the guessed address | Not found |
| Warren Spector, [*Postmortem: Ion Storm's Deus Ex*](https://www.gamedeveloper.com/design/postmortem-ion-storm-s-i-deus-ex-i-) (2000) | Show the goal; problems not puzzles; no forced failure; players do, NPCs watch; connected maps | Opened |
| Tynan Sylvester, [*The Edge of Story*](https://tynansylvester.com/2012/04/the-edge-of-story/) (2012) and [*The Three Levels of Designer*](https://tynansylvester.com/2015/03/the-three-levels-of-designer/) (2015) | Story authored into the possibility space; "balancing out the fun" | Opened |
| Henri Brouard, [*RimWorld, Dwarf Fortress, and procedurally generated story telling*](https://www.gamedeveloper.com/design/rimworld-dwarf-fortress-and-procedurally-generated-story-telling) (2019; an analysis, not Sylvester's own) | Three pillars of story generators; storytellers; apophenia and ellipses | Opened |
| Tynan Sylvester, *Designing Games* (book, 2013) | Not online | Snippet |

## Pacing and economies

| Source | Used for | Verdict |
|---|---|---|
| Michael Booth, [*The AI Systems of Left 4 Dead*](https://steamcdn-a.akamaihd.net/apps/valve/2009/ai_systems_of_l4d_mike_booth.pdf) (AIIDE 2009) | Structured unpredictability (mobs of 20 to 30 every 90 to 180 s, 75 % behind; boss deck); Build Up, Sustain Peak 3 to 5 s, Peak Fade, Relax 30 to 45 s; pacing, not difficulty | Opened |
| Ernest Adams and Joris Dormans, [*Machinations*](https://www.gamedeveloper.com/design/the-designer-s-notebook-machinations-a-new-way-to-design-game-mechanics) (2012, chapter excerpt) | Pools, sources, drains, converters, traders, gates; Monopoly and cistern loops | Opened |
| Joris Dormans, [*Engineering Emergence*](https://pure.uva.nl/ws/files/1167835/102091_09.pdf), ch. 4 (2012) | Positive and negative feedback; dynamic engine; randomness in one loop | Opened |
| Raph Koster, [*The Laws of Online World Design*](https://www.raphkoster.com/games/laws-of-online-world-design/the-laws-of-online-world-design/) (updated 2023) | Never trust the client; J. C. Lawrence's "do it everywhere"; Lambert's laws; Monty Haul; ownership; 250; exponential admin; violence; automation; ladders | Opened |
| Raph Koster, [*Did players destroy the UO ecology?*](https://www.raphkoster.com/games/snippets/did-players-destroy-the-uo-ecology/) (updated 2024) | Closed pool and hoarded shirts; why faucets and drains | Opened |
| Raph Koster, *A Theory of Fun* (book) | Not online | Snippet |
| Adams and Dormans, *Game Mechanics: Advanced Game Design* (book) | Not online; the excerpt above used instead | Snippet |
| Joris Dormans, *Simulating Mechanics to Study Emergence in Games* (AIIDE 2011) | Blocked by an anti-bot check; the thesis chapter above includes it | Not found |

## Social play, creation and agents

| Source | Used for | Verdict |
|---|---|---|
| Richard Bartle, [*Hearts, Clubs, Diamonds, Spades*](http://mud.co.uk/richard/hcds.htm) (1996) | Four player types; population ecology | Opened |
| Bronwen Grimes, [*Building the Content that Drives the CS:GO Economy*](http://media.steampowered.com/apps/valve/2014/gdc_2014_grimes_csgo_econ_content.pdf) (GDC 2014) | Value provided by other players | Opened |
| Media Molecule, Dreams docs: [*Remix Creations & Use Genealogy*](https://docs.indreams.me/en-US/create/resources/videos/tools-and-tips/remix-creations-and-use-genealogy), [*Logic & Processing*](https://docs.indreams.me/en-US/create/resources/edit-mode-guide/assembly/gadgets/logic-and-processing) | Remix and genealogy; gadgets and microchips | Opened |
| Jen Simpkins, interview by Chris Kerr, [*Ad infinitum: community curation in Dreams*](https://www.gamedeveloper.com/marketing/ad-infinitum-handling-community-curation-on-a-cosmic-scale-in-dreams) (2021) | Five curation pillars; sorting by New; pumpkin and room | Opened |
| Richard Franke and Catherine Woolley, [*Postmortem: Ancient Dangers*](https://www.gamedeveloper.com/design/postmortem-media-molecule-dreams-ancient-dangers-a-bats-tale) (2022) | Playable first, then the kit; kits need hazards and contraptions | Opened |
| Siobhan Reddy, excerpt by Chris Remo, [*Behind the Scenes of LittleBigPlanet*](https://www.gamedeveloper.com/production/in-depth-behind-the-scenes-of-media-molecule-s-i-littlebigplanet-i-) (2009) | Process only: no design document first; the company meant to stay at 20 people and grew to 31 | Opened |
| Spawn, [`llms.txt`](https://www.spawn.co/llms.txt) (2026) | Premise; world as a git repo; pushes in seconds; schema errors; starters; shared random and time; agent accounts and caps; "what happens to the other players when one of them wins" | Opened |
| Joon Sung Park et al., [*Generative Agents*](https://arxiv.org/pdf/2304.03442) (UIST 2023) | Memory stream (0.995 per hour), reflection at 150, planning; party; believability ablation; embellishment | Opened |
| Roblox creator safety and moderation posts (DevForum) | Returned a script-only shell | Not found |

## Read and not used here

Opened in the dossier but left to `game-mechanics` or out of this skill's scope: Zimmerman's *Four Concepts* and
*Primer for Playtesting*; Holly Green's BotW lessons (triangles); Worch and Smith on environmental storytelling;
Sirlin's *Balancing Multiplayer Games*; Riot's balance framework; Griesemer's *Design in Detail* columns; Valve on
playtesting and Half-Life 2's process; GMTK's *Platformer Toolkit*; Interaction Design Foundation on *Rules of Play*.
