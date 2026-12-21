---
title: "Why my $60 AI car ended up costing $243 (and the one-line shader bug behind it)"
date: 2026-12-20
summary: "Yesterday $60 in tokens built a car with stitched leather and a defroster icon. Then I built four more, ran an AI audit, had a second AI audit the first one, and found out every car was fighting a single line in my own engine."
tags: [voxelwright, ai, blender, rendering]
draft: true
---

Yesterday I thought I’d cracked it. Sixty dollars in GPT-6.3 Astra tokens had just modeled the Valor Duelist from scratch in Blender — individual yellow stitches on the dash, six-piston brake calipers behind the spokes, and three tiny wavy arrows on the rear window defroster.

So I did the obvious thing. I queued up four more cars for San Francisco.

Twenty-four hours later, I had a fleet: Marconi 3, Kensho Pious, Marconi Polygon, and Caliber Hawk. Then I opened the usage logs.

They hadn’t cost $60. They’d cost **$179 to $243 each**, and taken **four to five hours apiece**.

![Six AI-sculpted cars from Hoshi WRT through Caliber Hawk, with wall time, tokens, and all-in API cost.](fleet.jpg)

At that rate, filling a couple of city blocks would chew through an entire weekly quota. Something in the pipeline was quietly burning tokens.

So I asked **Gemini 4 Neon** to run a full post-mortem across 242 Codex and Claude session logs, 21 agent post-mortems, and every studio and in-game render. And because I didn’t want to trust one model’s victory lap, I then handed Neon’s retro and proposed fix to **Claude Fable 5.2** and told it to tear the whole thing apart.

What came back was funnier — and way more useful — than I expected.

## The $60 car was only the first act

The $60 number from Valor Duelist was just the three modeling agents. Turning a 12-million-triangle Blender master into five game-ready LODs, wiring up the rig, verifying driver fit, and getting it onto a San Francisco street was a whole second bill.

| Car | Time | Tokens | Sculpt | LOD + RT | Lead + rev | All-in |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Hoshi WRT | 2h 03m | 57M | $41 | — | — | $41 (sculpt) |
| Valor Duelist (pers) | 4h 30m | 272M | $60 | $109 | $19 | $187 |
| Marconi 3 | 4h 07m | 386M | $89 | $61 | $93 | $243 |
| Kensho Pious | 4h 48m | 291M | $80 | $61 | $37 | $179 |
| Marconi Polygon | 4h 53m | 311M | $130 | $16 | $54 | $200 |
| Caliber Hawk (live) | in repair | 210M+ | $43 | $77 | $14+ | $134.5+ |

*Note: Hoshi WRT was sculpt-only (no LODs or in-game runtime). Rates use OpenAI’s standard Astra pricing ($0.40/M cached input, $8/M fresh input, $40/M output) and standard Opus rates for visual reviews.*

![Stacked bar chart of where a $200 AI car spends its tokens across sculpt, LODs, private runtime forks, lead work, and reviews.](cost-breakdown.jpg)

Look at where the hours actually went. I assumed we were waiting on Blender GPU renders. Nope. Logged tool wall time was **2% to 6%** of active time. Over 90% of those five hours was the model thinking.

And **53% to 74% of the dollars** weren’t even new output — they were cached context replay at 115k to 156k tokens per API call. Cost wasn’t really “effort level.” Cost was **round trips times context size**.

Marconi Polygon’s cabin agent alone burned three hours, 734 API calls, 8 context compactions, and $69 chasing door-hinge trim across four repair loops. And on Caliber Hawk, resuming a full sculpt thread for a single repair pass cost **$8.80 on the exterior and $9.70 on the cabin** — literally as much as building each part from scratch the first time.

## We built them tools. Zero of nine ran a single command.

After Hoshi and Valor, we wrote a whole local inspection toolkit (`engine/factory/sculpt`) and a Blender troubleshooting guide so artists wouldn’t keep rediscovering the same export traps.

How many of the nine artists who were handed those tools actually ran them?

**Zero.**

Four opened the docs. None ran a command. Why? Because the briefs called them “optional” — and Polygon’s brief literally added “skip during routine sculpting.” So agents skipped them and kept walking into the same rakes, while the lead had to write ad-hoc verification scripts to catch 211 door intersections on Marconi 3, 32 wheel-clearance collisions on Pious, and 128 light leaks on Polygon.

## The smoking gun: four cars fighting one line of shader code

The funniest discovery didn’t show up until Fable audited the live Caliber Hawk run.

Every single car since Valor had the same weird disease. It looked great in Blender’s studio renders, and then the moment we dropped it onto a sunny San Francisco street, the materials went completely sideways:
- Marconi 3’s runtime agent fought the reflections until the final review called the paint too satin.
- Pious had clean panels, but harsh street reflections still exposed subtle waviness.
- Polygon’s brushed steel turned dark bronze.
- Caliber Hawk’s silver metallic paint turned into **mirror chrome** reflecting whole Victorian townhouses, and its charcoal cabin turned into **glossy black patent leather**.

![Caliber Hawk in Blender studio (silver), San Francisco in-game (mirror chrome), and after per-car paint retuning (flat primer grey).](chrome-vs-primer.jpg)

Because Hawk’s Opus review ran *after* all five LODs were already built, the repair pass started retuning Hawk’s authored paint roughness from `0.264` up to `0.40` to kill the chrome look — which turned the Blender master into flat primer grey.

Then Fable checked the engine shader.

In `engine/page/husk-view.ts` (and `engine/page/hero-mesh/shaders.ts`), our WebGPU renderer samples the city reflection cubemap with one innocent-looking line:

```wgsl
let baseMip = clamp(rough * maxMip, 0.0, maxMip);
```

Now look at how `engine/page/env-probe.ts` actually prefilters those mips on desktop (`256 px`, `maxMip = 6`):

- Mip 1 (`128 px`): `0.009 rad` (~0.5° blur — still a mirror)
- Mip 2 (`64 px`): `0.02 rad` (~1.1° blur — still a mirror)
- Mip 3 (`32 px`): `0.045 rad` (~2.6° blur)
- Mip 6 (`4 px`): `0.46 rad` (~26° blur)

The mips are blurred exponentially, not linearly. So Hawk’s metallic paint (`roughness 0.264`) sampled mip `1.58` — a **sub-one-degree blur**. Pure chrome. Meanwhile, cabin leather (`roughness 0.50`) sampled mip `3.0` (`2.6°` blur) from an **unsheltered exterior street probe** raytraced outside the car, turning soft matte charcoal into wet patent leather.

![Caliber Hawk cabin in Blender studio versus San Francisco in-game.](cabin-shader.jpg)

Even better? **Marconi 3’s runtime agent had already diagnosed this exact bug** in its post-mortem and fixed it in its own private fork of the shader. Because every car’s runtime agent was spinning up a private engine fork ($20 to $41 a pop), the fix stayed buried inside a study folder and never landed in `main`.

Three cars later, we were still ruining authored paint to work around a bug we’d already solved.

## Auditing the auditor saved me from a bad plan

Here’s the part I’m gladdest I did: having Fable audit Neon’s retro before changing anything.

Neon’s first pass got the totals right, but it fell for two tempting stories:
1. **“Lead bloat”:** Neon saw $60 on Marconi 3’s lead and $52 on Polygon’s lead versus $6.70 on Hawk and called it waste. Fable split the logs by turn and proved Hawk’s $6.70 was a stale mid-run snapshot (now $14.20 and climbing, with the whole car past $134.50). Worse, the other leads weren’t bloating — Polygon’s lead ran the entire LOD build and production deploy inside its thread, Pious’s lead landed the game PR, and their checks caught real geometry defects.
2. **“Replace LODs with a deterministic CLI and hit $38 a car”:** Sounds awesome on paper, except we’d already tried a regex + meshopt reducer on Polygon (`reduce.mjs`). It passed every automated check and failed visually (broken L2 spokes, bent panels, L4 holes). Clean exterior and interior LODs still need real topology work; only **wheels** are cleanly deterministic right now.

## How we actually get from $200 to $85 without lowering the bar

I don’t want a “cheap traffic tier” of ugly cars. Kensho Pious proved what this pipeline looks like when everything lands in San Francisco, and that’s the bar I want to keep.

![Kensho Pious parked on a sunny San Francisco street in Voxels.World.](pious-sf.jpg)

Fable and Neon agreed on four boring fixes to land in `main` before we sculpt car #7:

1. **Fix the reflection probe mapping and cabin shelter once in `main`**, backed by an automated Blender-studio versus SF-game swatch test. No more per-car paint hacks.
2. **One repo command: GLB in, San Francisco frames and driver-fit numbers out.** Retire the $20–$41 per-car private engine forks immediately.
3. **Move Gate 1 into the game, before cabin or LODs start.** Drop the exterior master onto a San Francisco street in mirror paint across four fixed cameras — SF facades catch panel waviness that Blender zebra stripes miss — and check part contracts before spending $70 on downstream stages.
4. **Run repairs in fresh sessions** from a fault list and the kept Blender scripts instead of replaying a 150k-token sculpt history.

Add a deterministic wheel LOD tool and a shared library for exterior/interior LOD scripts, and the realistic numbers drop from **$180–$240 and 4–5 hours** down to **$80–$95 and 2–2.5 hours** — and **$45–$65** whenever a new car reuses wheels or cabin modules.

That’s the difference between 12 cars a week and 25+ at the exact same quality bar.

Not bad for an afternoon spent watching two AIs argue over receipts.
