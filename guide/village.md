---
title: Village
description: The historical Village prototypes (a private family home, its villagers and the Elder, and a shared street), how they connected, and the ideas carried forward into Voxelwright.
---

Village was the project's first product: a private 3D home for a family, where each person talked to their own villager, and an agent called the Elder wrote changes to the home that a person kept or turned down. A shared street grew out of it. Those prototypes have since been removed from the repository in favor of [the engine](/engine); this page records their architecture and the ideas worth keeping.

## The parts

| Part | What it did |
| --- | --- |
| **The home** | A painterly kitchen and living room in three.js (WebGPU, WebGL2 fallback). Every scene piece was a Cordis plugin that unloaded cleanly. Objects were the menu, a held notepad took typed lines, build mode edited the floor plan, everything drawn was a Jolt physics body, and toys like a pinball table were data. |
| **The villagers** | One Claude Code agent per person on the operator's login, with notes, reminders, a checked persona, and visits to other people's villagers that saw only the persona. |
| **The Elder** | Turned a request into a candidate copy of the home with one new plugin file, gated it in a sandbox, and promoted it into the live home only after a person approved it on a separate page. |
| **The street** | One San Francisco block shared over WebTransport, running the home's physics world in a Node process, with making by typing, problems judged by the world, and agents as residents through an MCP door. |
| **The physics bench** | The comparison of Rapier, Jolt and a custom solver that chose Jolt for the home prototype before Voxelwright built its own Rust/Wasm cell solver. |

## How it connected

```mermaid
flowchart LR
  Phone["A paired device"] -->|"page and /villager/api/*<br/>one origin"| Live["Live home<br/>(Vite, :5183)"]
  Live -->|forwards API| Villagers["Villager host<br/>people, visits, reminders, plans"]
  Villagers --> Agent["Claude Code per person<br/>(Agent SDK)"]
  Villagers -->|operator's request| Elder["Elder<br/>candidate, sandbox, gates"]
  Elder -->|before and after| Approval["Approval page<br/>(its own origin, :5184)"]
  Approval -->|Keep| Promote["promote(): one plugin file<br/>into the live home"]
  Promote --> Live
  Street["Street server<br/>(WebTransport, :4433)"] -->|"imports World"| Engine["Home physics engine"]
  Live -->|imports| Engine
  Street -->|"No. 102's door"| Live
```

- A device joined by a one-time pairing link that became an HttpOnly cookie for one person on one host name.
- A notepad line went to a router that named its route (talk, furnish, build, theme, physics, elder and others). The page acted only on what the person's own words named.
- When the Elder's change was kept, the live home loaded the new plugin into the open page without a reload, and undo rolled it back by recorded hashes.
- The street imported the home's physics world directly. House No. 102's door led into the home, and the home showed a door back out.

<Warning>
Village's privacy boundaries were host code choosing what to read. Every villager ran as the same OS user on the operator's subscription, so they did not isolate family members.
</Warning>

## Ideas worth keeping

1. **Candidate, gates, separate approval, hashed promotion.** A model's change reaches a running world only after out-of-page gates pass and a person approves it on a page no model code shares.
2. **Devices paired to people.** One-time links, HttpOnly per-host cookies, hashes at rest, same-origin requests only.
3. **Reminders with one owner of state.** One transition function is the only way a reminder changes; time settles when someone reads, and a missed reminder arrives marked late.
4. **Personas as checked data, visits that see only the persona.** A villager's character is bounded fields, and who it talks to comes from profile config no model can write.
5. **Warm agents.** One long-lived process per person gets the first words out fast.
6. **Toys as data.** Parts, gadgets with knobs and wires make a pinball table without game code.
7. **One rule makes everything a body.** Material and motion live as data on the drawn object.
8. **The home is the menu.** Objects in the world are the interface, with full keyboard reach.
9. **Problems judged by the world, agents as residents.** A goal is a test on real bodies, never a model's verdict, and an agent sits down through an MCP door with intent-level verbs.
10. **A performance gate against the base.** Base and head are measured side by side with GPU time from timestamp queries.

The engine already took two of Village's ideas in its own form: model output treated as data and run in a QuickJS sandbox ([making](/making)), and a gap in what a model could do sent to a development session that opens a pull request (the workshop, `engine/workshop/`).
