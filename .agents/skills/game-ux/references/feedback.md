# Feedback, waiting, errors, the first minutes, and making by talking

Depth for rules 7–9 and 15–21, 25 of [SKILL.md](../SKILL.md). Sources in [sources.md](../sources.md).

## The three time limits

NN/g (Nielsen, *Response Times: The 3 Important Limits*):

- **0.1 s**: "the limit for having the user feel that the system is reacting instantaneously". A press must
  show its press state in this time even if the world's answer comes later. The kit's keys start their travel
  on pointer down (SPEC §6 gives about 170 ms for a plain key's whole travel), and a key in the world (E, a
  slot) should light the same way while the world catches up.
- **1 s**: "the limit for the user's flow of thought to stay uninterrupted". Past it, say what is happening.
- **10 s**: "the limit for keeping the user's attention". Past it, people "want to perform other tasks while
  waiting": let them play while a Make runs, and tell them when it lands.

NN/g, *Progress Indicators*: a looped indicator for "between 2-10 seconds"; under 1 s a loop "is distracting";
percent-done "for actions that take 10 seconds or more". Apple HIG Loading: show something at once, since an
empty wait reads as a fault, and "let people do other things … while they wait".

**In Voxelwright.** The loader has seven weighted stages and a `role="progressbar"` with a percentage and current task. Elapsed time shows responsiveness even with reduced motion. A Make
shows stage cues ("Drawing … from five sides · N s") and a bring-your-own-AI Make counts letters as they
arrive. Good shapes. The gap is a helper Make that can sit on one cue with only a 15 s `/hello` watchdog
(`ask.ts` `QUIET`) and no Stop.

## Errors and recovery

- NN/g heuristic 9: errors in "plain language (no error codes), precisely indicate the problem, and
  constructively suggest a solution". WCAG 3.3.1: the error "is described to the user in text".
- Apple HIG Feedback: match the delivery to the significance: passive for status, an interruption for "possible
  data loss".
- XAG 115: offer to "review, confirm, and undo permanent or destructive actions", and "don't require button
  holds for confirmation of destructive actions".
- AGENTS.md: "A failed or interrupted action must not silently become successful or be replayed without
  reconciliation."

`failCard` (`main.ts`) is the good pattern: a title in the game's name, one plain sentence of cause, one main
key that fixes it ("Reload", "Copy link"), and a hint by device ("Open this link in Safari or Chrome" by touch).
Copy it for new failure surfaces.

**Chains to watch.**
- *Notice that times out.* `Not made: <why>` stays 7 s. A player looking elsewhere misses it and waits for a
  thing that will never come. Leave the failed cue at its place until dismissed, or keep a short history.
- *Silent recovery that hides a loss.* Worker restarts replay edits (`moverLost`); if a replay is refused, the
  player must see which edit did not survive, not a world that quietly differs.
- *Server gone.* `lobbies.ts` names the cause ("host stopped the server", "joined … again from another tab")
  and offers the player's own world. Keep that: a cause and a next place to stand.
- *Toast clocks.* The kit stops a toast's clock on hover and while the tab is hidden (SPEC §10); page-made
  notices should too.

## User control and freedom

NN/g heuristic 3: "a clearly marked 'emergency exit' to leave the unwanted action"; *User Control and Freedom*:
let people "exit a flow or undo their last action", because "the ability to easily get out of trouble encourages
exploration". For a game made by talking this is the core loop: if taking back a Make is hard, people stop
trying wild things.

## The first minutes

- Hodent (GDC 2016 notes): working memory "is very limited" and "easily disturbed"; "multitasking is a myth";
  "avoid punishing states during onboarding". Hodent (cognitive psychology article): unattended elements may not
  be perceived at all (inattentional blindness), and memory decays along the forgetting curve: teach where the
  eye already is, and remind.
- Apple Onboarding: people retain more "when they can actually perform the task"; prefer "context-specific tips"
  to one flow; make a separate tutorial optional.
- XAG 109: "Static screens that display game controls … should not be considered a tutorial."
- GAG: "practising the interaction in the context of gameplay is less demanding on short term memory".
- Norman, *The Design of Everyday Things* *(recall)*: signifiers, mappings and feedback make a control's use
  discoverable; direction only, no constants.

**Voxelwright's path today:** loader → first view (still camera, only the gear and lockers) → `EXPLORE` board →
3D map picker on North Beach → an optical dive (skippable after 420 ms, a fade under reduced motion) → play,
with cues that retire after use (`play-hud.ts`: chute after 3 uses, fly until flown or 12 s on foot, walk
twice). The retirement counts live in memory, so every reload teaches again. `explore.ts` is not loaded at
runtime (`entry.ts` imports only its types) and repeats several of `entry.ts`'s pieces: a fix in one does not
reach the other.

## Making by talking, as the player meets it

Amershi et al., *Guidelines for Human-AI Interaction* (CHI 2019), the ones that bind here:

| Guideline | What it asks of a Make |
|---|---|
| G1 "Make clear what the system can do" | The placeholder and first cue show the kind of thing a Make can be |
| G2 "Make clear how well the system can do" | "a little rough" is honest; say it before, not only after |
| G8 "Support efficient dismissal" | Stop on every route, not only bring-your-own-AI |
| G9 "Support efficient correction" | Undo as a control and a key, not only the typed word `undo` |
| G10 "Scope services when in doubt" | Ask when a wish is ambiguous instead of guessing big |
| G11 "Make clear why the system did what it did" | `Not made: <why>` in words the player can act on |
| G16 "Convey the consequences of user actions" | Say before a Make replaces or clears something |

PAIR (Google): "Because AI systems are probabilistic, your system will probably give an incorrect or unexpected
output at some point"; "provide paths forward when AI systems fail"; "let users test drive the system with
easily reversible actions".

The held-placement choice in `making.ts` ("Your … is ready, and something is in the way there" → clear the
space / put it where I am looking / let it go) is the model: the player decides, with plain options, and nothing
is destroyed without being asked.
