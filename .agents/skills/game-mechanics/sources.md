# Game-mechanics sources: what was opened, and what wasn't

Read 2026-12-01 for #361 (part of #304), from the lane's source dossier; each quote used here was matched again
against the fetched text. **Opened** means the text was read (PDFs extracted to text, web pages fetched raw and each
quote matched against the page). **Snippet** means only a search summary or catalogue entry was seen. **Not found**
means looked for and not reached. Quote only what is Opened; use no number from a Snippet line. Our own facts come
from the code at main `f6c6b401`, cited by file and symbol in [references/facts.md](references/facts.md).

## Systemic design and interactions

| Source | Used for | Verdict |
|---|---|---|
| Fujibayashi, Dohta, Takizawa (Nintendo), GDC 2017, reported by David Craddock, [*How Breath of the Wild Challenged Conventions in Zelda Games*](https://www.shacknews.com/article/99265/how-breath-of-the-wild-challenged-conventions-in-zelda-games) (Shacknews, 2017) | Elements and materials; the chemistry engine's three rules; "multiplied together using this simple rule". A secondary report of a talk: the words are the reporter's except where quoted | Opened (secondary) |
| Harvey Smith, [*The Future of Game Design: Moving Beyond Deus Ex and Other Dated Paradigms*](https://www.witchboy.net/articles/the-future-of-game-design-moving-beyond-deus-ex-and-other-dated-paradigms/) (2001) | Failures "rely on special-case triggering or scripting"; stimulus properties; the proximity-mine climb and "Bulletproofing against these exploits requires time and effort"; MJ12 soldiers "exploded upon death" and safes opened | Opened |
| Harvey Smith, [*Systemic Level Design*](https://www.witchboy.net/wp-content/uploads/2009/08/systemic_level_design_harvey_smith_.ppt) (slides and notes) | "Design object behaviors by type, rather than by instance." | Opened |
| Raph Koster, [*The Laws of Online World Design*](https://www.raphkoster.com/games/laws-of-online-world-design/the-laws-of-online-world-design/) (updated 2023) | "Never trust the client."; "If you do it one place, you have to do it everywhere." (J. C. Lawrence); players "decode every formula"; what players automate shows what is tedious | Opened |
| Spawn, [*llms.txt*](https://www.spawn.co/llms.txt) (2026) | "Math.random and Date.now → ctx.random() and ctx.now(), seeded and shared, so every machine draws the same level" | Opened |

## Tuning and balance

| Source | Used for | Verdict |
|---|---|---|
| Jaime Griesemer, [*Design in Detail*, *Against Statistical Design*](https://rewardingplay.com/2011/06/) (Rewarding Play, 2011) | Strength knobs and flow knobs; out-of-role use; cadence "the most flexible"; "Using statistics to find problems is fine; designers go wrong when they use statistics to evaluate solutions."; balanced "behaviorally" | Opened |
| David Sirlin, [*Balancing Multiplayer Games, Part 3: Fairness*](https://www.sirlin.net/articles/balancing-multiplayer-games-part-3-fairness) (2014) | "Self-balancing forces fix balance problems without us having know exactly what those problems even are."; guard meter, progressive gravity | Opened |
| Riot Games, [*/dev: Champion Balance Framework*](https://www.leagueoflegends.com/en-us/news/dev/dev-champion-balance-framework/) (2019) | The framework points out outliers but "doesn't tell us how we should change a champion" | Opened |
| Tynan Sylvester, [*The Three Levels of Designer*](https://tynansylvester.com/2015/03/the-three-levels-of-designer/) (2015) | "'balancing out the fun' of a great goofy design" | Opened |
| Eric Zimmerman, [*Play as Research: The Iterative Design Process*](https://ericzimmerman.com/assets/pdfs/Iterative_Design.pdf) (2003) | *LOOP*'s parameters "in a text file that was read into the application when it ran" | Opened |
| Nathalie Pozzi and Eric Zimmerman, [*Don't Follow These Rules! A Primer for Playtesting*](https://ericzimmerman.com/assets/pdfs/A_Primer_for_Playtesting.pdf) (2012) | "change as little as possible each time (only one element)" | Opened |

## Testing and playtesting

| Source | Used for | Verdict |
|---|---|---|
| Mike Ambinder (Valve), [*Valve's Approach to Playtesting: The Application of Empiricism*](https://shared.fastly.steamstatic.com/store_item_assets/apps/valve/2009/GDC2009_ValvesApproachToPlaytesting.pdf) (GDC 2009) | Playtesting is for "Fun / Not bug testing / Not game balancing"; "what people do—not what they say"; "Averages hide extreme examples" | Opened |
| Mick West, [*Measuring Responsiveness in Video Games*](https://www.gamedeveloper.com/design/measuring-responsiveness-in-video-games) (2008) | "If the system is capable of 7, then all moves should start in 7. Developers should verify ALL their response times" | Opened |

## Further reading, not quoted

| Source | Notes | Verdict |
|---|---|---|
| Katie Salen and Eric Zimmerman, *Rules of Play* (MIT Press, 2003) | Constitutive, operational and implicit rules; the book was not opened | Snippet |
| Ernest Adams and Joris Dormans, *Game Mechanics: Advanced Game Design* (New Riders, 2012) | Machinations; the book was not opened (its Ch. 5 excerpt is in the dossier) | Snippet |
| Harvey Smith, *Practical Techniques for Implementing Emergent Gameplay* (witchboy.net) | 404 at the guessed URL | Not found |
