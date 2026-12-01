# Characters driven by a language model

The premise: people's own agents live in the world as characters. This file is knowledge, not a plan; the
owner's living-city ideas stay design talk until he says otherwise.

## What our engine does

- A rule asks `world.think` or `world.read` on an event. The world checks it (`engine/mind/think.mjs`) and
  passes it to whichever helper voices the world (`door.mjs`); the helper runs the model on its owner's machine
  (`voice.mjs`, `model.mjs`, Sonnet by default) and streams the first sentence back. The world never runs a
  model. How the binary is run, its flags and measured times are in `claude-code-headless`.
- Limits: 20 s a thought; 8 at once and 40 a minute per rule; the helper answers 40 a minute, 3 at once, and
  kills a run after 30 s. Tokens are totalled; each reply's `total_cost_usd` is returned but never added up; neither is capped.
- The fast path: `talk.rule.js` and `barks.mjs` answer greetings and small talk at once; greeting step 3,
  antagonize steps 2 and 3 and a drawn weapon escalate to a model. Replies are data: inputs are quoted as JSON
  under labels, only text after `SAY:` is read, notes are coerced to the asked kind or null, and `intent` is one
  of seven words. On failure the rule lets the resident go.

## What the papers measured

- **Generative Agents** (Park et al. 2023). A memory stream scored by recency, importance and relevance, each
  scaled to [0, 1]; recency decays by 0.995 per game hour since last retrieval; reflection runs when recent
  importance sums past 150, "roughly two or three times a day". Cost: "The present study required substantial
  time and resources to simulate 25 agents for two days, costing thousands of dollars in token credits and
  taking multiple days to complete." Faults reported: some hallucinated embellishment, retrieval and place
  choice degrading as memory grows, norms the text never stated being broken (several agents in a one-person
  bathroom), and overly formal speech.
- **Project Sid** (Altera 2024). Ten modules running at once behind one controller that keeps speech and action
  coherent. The problem: "slow mental processes, such as self-reflection or planning, should not block agents
  from responding to immediate threats"; the answer: "reflex modules use small, fast non-LLM neural networks".
  Above 1 000 agents the Minecraft server could not keep up; single societies used 30 to 100 agents, and the
  cultural-transmission analysis one 500-agent run of over two hours. Weakness: "lack of vision and
  spatial reasoning".
- **Voyager** (Wang et al. 2023). The model writes code against Minecraft control primitives instead of
  emitting motor commands; "The GPT-4 API incurs significant costs. It is 15× more expensive than GPT-3.5."
- **Mapping study** (Mian et al. 2026, 42 papers). World-state grounding in 69 %, short-term memory 60 %,
  reflection 38 %, long-term memory 31 %, retrieval 14 %. "32 of 42 papers treat real-time feasibility as a
  concern, but only seven report numerical latency measurements"; cloud models (GPT-4, GPT-4o) take roughly
  2.6 to 15 s. Flat text memory loses spatial relations, and summarising full contexts loses detail.
- **Local small models** (Andreasen and Esterle 2025). On an RTX 2070 Super (8 GB): first token in 0.016 to
  0.075 s and a full reply in 5.49 s on average for a non-quantised model; a 4-bit one took 0.70 s and 34.58 s.

## Where a model belongs

- **Out of the frame loop.** Seconds of latency against a 16 ms frame. Movement, avoidance, perception and
  traffic stay classical; every system above that worked kept them so (Sid's reflexes, Voyager's primitives,
  Orkin's dialogue chosen after the decision).
- **On events, behind a fast path.** Answer at once with a bark, ask the model when talk opens up, and stream
  the first sentence (ours does).
- **As data, never authority.** Map a reply to a short list of intents the rule already knows; never to an id,
  a position or a permission. AGENTS.md: model output "cannot grant permissions, change audience or approve
  itself".
- **With a failure path.** A timeout or refusal must leave the actor free and the world as it was.
- **Cost scales with agents times events.** Twenty-five agents for two game days cost Park thousands of
  dollars; a city of hundreds talking freely would multiply that. Our caps are per minute, not per dollar.
