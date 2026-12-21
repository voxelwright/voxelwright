---
title: "I cut 11.5 million triangles from a car. Can you tell?"
date: 2026-12-20
summary: "I asked three AI agents to make a 12-million-triangle car cheap enough to drive. They kept all 16,223 stitches. See if you can spot what went."
tags: [voxelwright, ai, blender]
draft: true
---

I promised I’d keep the rear window defroster button.

So here’s the close-up I got of the controls after three AI agents took 93.5% of the triangles out of my car.

Go ahead. Click **Controls**.

![The optimized Valor Duelist in the studio.](views/near-front.webp)

<script type="module">import "./compare.js"</script>

The gear lever is in the way.

Try **Dashboard**. Go full screen if you can. Bottom row, immediately to the left of A/C. Three little wavy arrows inside a rectangle. Drag the yellow line across them. The original is on the left, the car I want to drive is on the right.

Still there.

And now **I can push it.**

Well, almost. Astra gave that particular button just under a millimeter of travel. I still have to tell the game what to do when somebody pushes it.

## How much of this car can I keep?

Last time I asked GPT-6.3 Astra to build the Valor Duelist in Blender at five different effort settings. I’d spent weeks trying to teach AI agents how to model cars for Voxels.World. Then I took away all my guides and got five cars I’d have been thrilled to get out of my Car Factory.

I’d still take the wheels from xhigh. But the whole car on persistent, the way the outside, the wheels and especially that interior came together… If I saw it in a game I wouldn’t blink an eye.

So how do I get it into mine?

The car had 12.3 million triangles. The wheels and brakes alone came to 4,266,488. **That’s over a million triangles per wheel on average.** My guess for a whole car I could walk up to, get into and drive was somewhere between 400,000 and 700,000.

I wanted to see what Astra would give up first.

Same experiment. Three fresh copies of the project, no skills, no AGENTS.md, effort set to persistent. One agent got the body, one got the wheels and brakes, one got the cabin. This time all three could get going at once. They had a finished car to fit their parts to.

They also had something I’m very glad I kept.

## The instructions for making a tire

When Astra made the original wheels, it wrote a Python program to do it in Blender. Somewhere in there is the decision about how many points you need to go around a circle before it looks round. And another one about how to space the blocks of rubber around a tire.

Imagine trying to pick the edges you can safely delete out of four million triangles. Now imagine being able to go back and make the same wheel again with fewer points around the rim.

The wheel agent could do that. It could even decide which cuts in the rubber needed to be there when you looked at the tire from the side.

Switch to **Wheel**. See the little cuts in the rubber where the tread comes around the shoulder? Those blocks still stick out. Some of the finer cuts are drawn on.

Now look through the spokes, just to the left of the red caliper. See those curved slots in the brake disc? Change **Gameplay** to **Inspection** and back again.

In Inspection the slots go 1.55 millimeters into the metal. In Gameplay you’re looking at a picture of a slot.

I love that somebody went to the trouble of modeling the pins that hold the brake pads in place. I’m also quite happy to drive around with a picture of a slot.

All four wheels and brakes now come to **189,454 triangles**.

## Surely the stitching goes

The cabin started at just over five million triangles. The agent got it down to 263,346.

Go back to **Gameplay**, then **Controls**. Since the gear lever insists on being in the picture, have a look at the yellow thread running around it.

The agent changed the shape of the thread itself. Fewer points around each piece, same path along the leather. It kept all 16,223 individual stitches in the cabin. And the 148 little cross-laces on the inside of the steering wheel.

Meanwhile, the holes in the speaker grilles accounted for 76,568 triangles. Astra projected the pattern onto seven surfaces. I’d have a hard time telling you where all seven are from the driver’s seat.

Then it gave me 61 buttons I can press, plus eight sliders and lock pins. I’d asked for a cheaper interior and somehow ended up with more work to do on the game.

## The little yellow saw blade

In an early pass the top of the front wheel opening looked like it had teeth.

Two pieces that met along a curve had lost different points along that curve. Each piece on its own was a perfectly reasonable approximation of the original. Put them together and you could see teeth.

The body agent kept the original edge at the top of the wheel opening. Where two panels shared an edge, it kept any point that either side needed. Have another look at **Wheel**, up around one o’clock where the black liner meets the yellow paint.

Then try **Reflections**. Yes, that’s deliberate. Follow one of the stripes up the windshield and over the roof. A tiny change in the angle of a glossy panel can put a bend in a reflection that you’d never catch looking at the outline of the car.

## I went over budget

| Version | Triangles | File size |
| --- | ---: | ---: |
| Original | 12,324,636 | 260.5 MiB |
| Inspection | 2,020,641 | 56.0 MiB |
| Gameplay | 802,548 | 23.4 MiB |
| Traffic | 182,782 | 4.5 MiB |

Each row counts a complete car with all four wheels, even when two wheels share a mesh on disk.

I could get under 700,000 pretty easily. Pick **Traffic** and **Distance**. Now try **Front** without changing anything else. Look at the grille and the wheels. How close would you let that car get before you swapped it out?

I’m keeping the extra 102,548 triangles for the first driving test. That budget was a guess. All 22 comparisons here are Blender renders of the exported cars with matching cameras and lighting. I still need to measure what it costs Voxelwright, the engine behind Voxels.World, to draw a street full of them.

First I’ve got to get into the car.

The doors look fine shut. Open one all the way and that looks fine too. I checked the swing in Blender. With the body hinges, the inside trim on both doors intersects the cabin even when they’re shut. At 20 degrees it’s still catching. At 25 it clears.

So that’s where I am with my AI car. I know exactly how far the rear window defroster button goes in.

I’m still figuring out how to open the door.
