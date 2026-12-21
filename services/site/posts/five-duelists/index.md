---
title: "Can $60 in AI tokens build a car worthy of a AAA game?"
date: 2026-12-19
summary: "I spent weeks figuring out how to teach AI to model cars. Then I took away the how-to guides. Ten minutes later, I was staring at a better car."
tags: [voxelwright, ai, blender]
draft: true
---

I spent weeks researching how to get AI to build a good-looking car. I tried different ways of generating the body, built entire pipelines around them, threw them out and tried again. At one point I had a whole Car Factory with its own server, a job queue and a library of instructions for how to build a car.

![In-game cars from November 26 to December 18.](history.jpg)

Three weeks in game, different cars and cameras. Switch to **Workshop** for the body and panel tests.

Then I took away the guides. I still gave GPT-6.3 Astra a very specific list of what to build. As for how to pull it off in Blender, the brief pretty much boiled down to “Astra, make this good.”

**Ten minutes and thirteen seconds later, on low effort, it blew everything I’d built out of the water.**

And then I saw what it did on persistent.

Oh my god.

![Front three-quarter views from low through persistent, followed by the AI reference.](exterior.jpg)

Start at the top left. That’s the ten-minute car. Look at the wheels, the little red calipers behind the spokes, the way the light catches the flare over the rear tire. I’d have been thrilled to get that thing out of my factory.

Now look at persistent on the bottom left. The AI reference is right beside it. If I saw that in a game, I wouldn’t blink an eye. I can’t quite get over the fact that I get to put it in mine.

## How much help did I actually need to give it?

This is the Valor Duelist, built for Voxels.World, my game running on the Voxelwright engine.

The AI agents and I had a routine. Whenever I spotted a fault, we’d update the guides for the next agent. Those guides are called skills.

Earlier that evening I’d tried Astra on the Hoshi WRT with the skills. For the Valor, I asked the agents to leave them out.

Then I remembered the file every agent reads on startup. Hang on. Wasn’t there a whole section about building cars?

There was. Stop everything. Start again.

Each agent got a clean copy of the project. The brief included AI reference views generated from two real photos, badge artwork, dimensions, axle positions and a parts list. Those red six-piston front calipers? I specifically asked for them.

The agents had to model everything directly in Blender, without a 3D mesh generator.

I gave Astra the same Valor brief at five effort settings. Those pictures look like progress shots, but **every car started from scratch.**

## The part I thought would go wrong

One agent built a hollow body while another made the wheels, tires and brakes. Then a third agent had to fit a whole interior inside whatever the first two handed it. It couldn’t change their work.

On persistent, just 3.4 millimeters separate the rear window assembly from the nearest interior trim. A few weeks ago I was still trying to get the outside right.

![Rear views showing changes in the exhausts, spoiler and rear glass.](rear.jpg)

The original exterior renders washed out the yellow and hid meshes named “floor”, including mats and floor pans. The cabin views include them.

I’d take the rear end from persistent, though it’s a close call. Definitely the side mirrors, too.

Here’s the funny thing. I actually think xhigh got the body shape closer to the reference. Switch to the side view and look at the roofline and the windows. I’d keep xhigh’s windshield and headlights, too.

Persistent took nearly two hours longer and would’ve cost about $45 more in tokens. I’m not sure I got a better silhouette.

Then you get inside.

![Five dashboards beside the cabin reference.](cabin.jpg)

**Persistent. No contest.**

On low, the screen looks like something you could pick up and take home. By high, the dashboard curves around it. On persistent, follow the yellow stitching around that curve.

Those are individual stitches. Zoom right in on them in Blender.

![Rear defroster immediately left of A/C on the bottom row.](climate.jpg)

I need you to appreciate the rear window defroster button for a second.

Bottom row, immediately left of A/C. Three little wavy arrows inside a rectangle. The one on the right is for the heated seat. I love that you can tell the two apart.

The persistent cabin and final assembly took 83 minutes, more than twice as long as the whole xhigh build. I could happily spend another hour poking around in there.

Now switch the viewer to **Wheel**. Medium is good. High is great. And then, oh my god, xhigh. Look at the little badge in the center. Everything about that wheel is so polished. I just love it.

Persistent feels like a more refined version of the medium and high wheels. Still great. I’d put the xhigh wheels on my car.

And then you take a wheel off.

![Slotted front brake disc and red six-piston caliper.](04_front_brake.jpg)

Look at the little pins holding the pads in place. The disc turns with the wheel and the caliper stays put. The spokes hide most of this.

## What would I pay for the tokens?

Across 15 sessions, time counts the slower parallel job plus cabin assembly. Tokens cover all three agents per car.

| Effort | Elapsed | Total tokens | Generated | Est. API cost |
| --- | ---: | ---: | ---: | ---: |
| Low | 10m 13s | 1,350,573 | 20,062 | $1.80–$1.92 |
| Medium | 14m 18s | 2,726,370 | 31,992 | $3.13–$3.34 |
| High | 27m 32s | 9,704,107 | 74,610 | $8.76–$9.26 |
| Xhigh | 37m 31s | 17,177,623 | 101,310 | $13.67–$14.40 |
| Persistent | 2h 35m 57s | 78,373,607 | 369,851 | $57.96–$61.11 |

Yes, 78 million tokens. I had to look at that number twice.

Repeated context counts again. Persistent used 76,429,377 cached input tokens, 1,574,379 other input tokens and 369,851 output tokens including reasoning. [OpenAI’s standard Astra rates](https://developers.openai.com/api/docs/models/gpt-6.3-astra) on December 19, 2026 were $0.40, $8 and $40 per million respectively.

So why the range? The logs recorded zero separate cache writes. That gives me **$57.96**. If the API charged the 30-minute cache-write rate of $10 per million for every uncached input token instead, I’d get **$61.11**.

Both estimates assume identical cache hits and cover only the three modeling agents per completed build. They exclude reference generation, two aborted launches, coordination, follow-ups and GPU rendering.

## I still want the button

I tried each setting once. The references and agent count changed since the Hoshi run, so I can’t isolate the effect of removing the skills. I keep thinking about how long I spent explaining things Astra could already do.

And now I’ve got the funniest problem. The persistent car has 12.3 million triangles, 4.3 million in the wheels alone. How much can I take away before anyone notices?

A few weeks ago I was trying to get a car I’d be happy to put in my game.

Today I’m wondering how close you’d have to get to the dashboard to notice if I took the little arrows off the rear window defroster.

I’m keeping them.

<script type="module">import "./compare.js"</script>
