# Sources

Every source below was opened on 2026-12-01 by the lane lead or its research delegate (#358). Marked **(lead)**:
also re-opened by the lead, who checked the quoted numbers against the text. Books that could not be opened are
listed with what was opened instead; nothing else is taken from them.

## Steering and avoidance

- Craig W. Reynolds, "Steering Behaviors For Autonomous Characters", GDC 1999.
  https://www.red3d.com/cwr/steer/gdc99/ — three layers, the simple vehicle, seek, arrival, wander, the
  chatterbot caveat.
- Jur van den Berg, Ming Lin, Dinesh Manocha, "Reciprocal Velocity Obstacles for Real-Time Multi-Agent
  Navigation", ICRA 2008.
  https://web.archive.org/web/2020/http://gamma.cs.unc.edu/RVO/icra2008.pdf — oscillation and the averaged
  velocity.
- Jur van den Berg, Stephen J. Guy, Ming Lin, Dinesh Manocha, "Reciprocal n-Body Collision Avoidance", ISRR 2009,
  Springer STAR 70, 2011. https://gamma.cs.unc.edu/ORCA/publications/ORCA.pdf — half-planes, the 2D and 3D
  linear programs, static obstacles, 5 000 agents in 8 and 15.6 ms.
- RVO2 Library 2.0 documentation. https://gamma.cs.unc.edu/RVO2/documentation/2.0/using.html and
  https://gamma.cs.unc.edu/RVO2/documentation/2.0/class_r_v_o_1_1_r_v_o_simulator.html — example parameters, no
  route planning.
- Ben Sunshine-Hill, "RVO and ORCA: How They Really Work", Game AI Pro 3 ch. 19, 2017.
  http://www.gameaipro.com/GameAIPro3/GameAIPro3_Chapter19_RVO_and_ORCA_How_They_Really_Work.pdf — solver
  failure, deadlocks, walls behind goals, violated reciprocity.
- Mat Buckland, *Programming Game AI by Example*, 2005: book not opened; table of contents only,
  https://web.archive.org/web/2023/http://www.ai-junkie.com/books/toc_pgaibe.html — steering combination methods
  as listed.

## Navigation and crowds

- Mikko Mononen et al., recastnavigation.
  https://raw.githubusercontent.com/recastnavigation/recastnavigation/main/Recast/Include/Recast.h,
  .../DetourCrowd/Include/DetourCrowd.h, .../DetourCrowd/Include/DetourPathCorridor.h, .../Docs/_3_FAQ.md —
  pipeline, `rcConfig`, `DT_CROWDAGENT_MAX_NEIGHBOURS = 6`, `DT_CROWDAGENT_MAX_CORNERS = 4`, tiled meshes.
- Mikko Mononen, "Recast settings uncovered", 2009.
  https://digestingduck.blogspot.com/2009/08/recast-settings-uncovered.html — cs r/2 to r/3, ch cs/2,
  `maxEdgeLen`, simplification error.
- Mikko Mononen, "Simple stupid funnel algorithm", 2010.
  https://digestingduck.blogspot.com/2010/03/simple-stupid-funnel-algorithm.html
- Adi Botea, Martin Müller, Jonathan Schaeffer, "Near Optimal Hierarchical Path-Finding", Journal of Game
  Development 1(1), 2004. https://web.archive.org/web/2020/http://www.cs.ualberta.ca/~mmueller/ps/hpastar.pdf —
  clusters, entrances, 10 times faster, within 1 %, under 10 ms.
- Elijah Emerson, "Crowd Pathfinding and Steering Using Flow Field Tiles", Game AI Pro ch. 23, 2013.
  http://www.gameaipro.com/GameAIPro/GameAIPro_Chapter23_Crowd_Pathfinding_and_Steering_Using_Flow_Field_Tiles.pdf
- Graham Pentheny, "Advanced Techniques for Robust, Efficient Crowds", Game AI Pro 2 ch. 17, 2015.
  http://www.gameaipro.com/GameAIPro2/GameAIPro2_Chapter17_Advanced_Techniques_for_Robust_Efficient_Crowds.pdf

## Traffic

- Martin Treiber, Ansgar Hennecke, Dirk Helbing, "Congested traffic states in empirical observations and
  microscopic simulations", Phys. Rev. E 62, 1805 (2000). https://arxiv.org/pdf/cond-mat/0002177.pdf — IDM
  equations, Table I.
- Martin Treiber, "Intelligent-Driver Model" information page. https://traffic-simulation.de/info/info_IDM.html
  **(lead)** — parameter table and remarks, "below 0.5 seconds", the stopped-vehicle update.
- Arne Kesting, Martin Treiber, Dirk Helbing, "General Lane-Changing Model MOBIL for Car-Following Models",
  TRR 1999, 2007. https://mtreiber.de/publications/MOBIL_TRB.pdf and
  https://traffic-simulation.de/info/info_MOBIL.html — safety and incentive criteria, Table 1, lane-change rates.

## Decisions and perception

- Jeff Orkin, "Three States and a Plan: The A.I. of F.E.A.R.", GDC 2006.
  https://www.gamedevs.org/uploads/three-states-plan-ai-of-fear.pdf
- Michael Dawe et al., "Behavior Selection Algorithms: An Overview", Game AI Pro ch. 4, 2013.
  http://www.gameaipro.com/GameAIPro/GameAIPro_Chapter04_Behavior_Selection_Algorithms.pdf
- Alex J. Champandard, Philip Dunstan, "The Behavior Tree Starter Kit", Game AI Pro ch. 6, 2013.
  http://www.gameaipro.com/GameAIPro/GameAIPro_Chapter06_The_Behavior_Tree_Starter_Kit.pdf
- Anthony Francis, "Overcoming Pitfalls in Behavior Tree Design", Game AI Pro 3 ch. 9, 2017.
  http://www.gameaipro.com/GameAIPro3/GameAIPro3_Chapter09_Overcoming_Pitfalls_in_Behavior_Tree_Design.pdf
- David "Rez" Graham, "An Introduction to Utility Theory", Game AI Pro ch. 9, 2013.
  http://www.gameaipro.com/GameAIPro/GameAIPro_Chapter09_An_Introduction_to_Utility_Theory.pdf
- Kevin Dill, "Dual-Utility Reasoning", Game AI Pro 2 ch. 3, 2015.
  http://www.gameaipro.com/GameAIPro2/GameAIPro2_Chapter03_Dual-Utility_Reasoning.pdf
- Mike Lewis, "Choosing Effective Utility-Based Considerations", Game AI Pro 3 ch. 13, 2017 (in place of Dave
  Mark's GDC talks, which sit behind the GDC Vault player).
  http://www.gameaipro.com/GameAIPro3/GameAIPro3_Chapter13_Choosing_Effective_Utility-Based_Considerations.pdf
- Kenneth D. Forbus, Will Wright, "Some Notes on Programming Objects in The Sims", 2001.
  https://www.qrg.northwestern.edu/papers/Files/Programming_Objects_in_The_Sims.pdf
- Epic Games, Unreal Engine documentation: StateTree overview, Mass Entity, Mass Gameplay, Smart Objects, AI
  Perception. https://dev.epicgames.com/documentation/en-us/unreal-engine/overview-of-state-tree-in-unreal-engine,
  .../overview-of-mass-entity-in-unreal-engine, .../overview-of-mass-gameplay-in-unreal-engine,
  .../smart-objects-in-unreal-engine---overview, .../ai-perception-in-unreal-engine
- Martin Walsh, "Modeling Perception and Awareness in Tom Clancy's Splinter Cell Blacklist", Game AI Pro 2
  ch. 28, 2015.
  http://www.gameaipro.com/GameAIPro2/GameAIPro2_Chapter28_Modeling_Perception_and_Awareness_in_Tom_Clancy's_Splinter_Cell_Blacklist.pdf
- Rich Welsh, "Crytek's Target Tracks Perception System", Game AI Pro ch. 31, 2013.
  http://www.gameaipro.com/GameAIPro/GameAIPro_Chapter31_Crytek's_Target_Tracks_Perception_System.pdf
- Ian Millington, *AI for Games*, 3rd ed., 2019: book not opened; contents page only,
  https://www.routledge.com/AI-for-Games-Third-Edition/Millington/p/book/9781138483972

## Scale and authority

- Ben Sunshine-Hill, "Phenomenal AI Level-of-Detail Control with the LOD Trader", Game AI Pro ch. 14, 2013.
  http://www.gameaipro.com/GameAIPro/GameAIPro_Chapter14_Phenomenal_AI_Level-of-Detail_Control_with_the_LOD_Trader.pdf
- Robert Zubek, "1000 NPCs at 60 FPS", Game AI Pro 3 ch. 34, 2017.
  http://www.gameaipro.com/GameAIPro3/GameAIPro3_Chapter34_1000_NPCs_at_60_FPS.pdf
- François Cournoyer, "Massive Crowd on Assassin's Creed Unity: AI Recycling", GDC 2015, session overview.
  https://www.gdcvault.com/play/1022141/Massive-Crowd-on-Assassin-s
- Glenn Fiedler, "Deterministic Lockstep", "State Synchronization", "Floating Point Determinism".
  https://gafferongames.com/post/deterministic_lockstep/, https://gafferongames.com/post/state_synchronization/,
  https://gafferongames.com/post/floating_point_determinism/
- Paul Bettner, Mark Terrano, "1500 Archers on a 28.8: Network Programming in Age of Empires and Beyond", 2001.
  https://www.gamedeveloper.com/programming/1500-archers-on-a-28-8-network-programming-in-age-of-empires-and-beyond

## Language-model characters

- Joon Sung Park et al., "Generative Agents: Interactive Simulacra of Human Behavior", UIST 2023.
  https://arxiv.org/pdf/2304.03442 **(lead)** — 0.995, 150, "thousands of dollars", faults.
- Altera.AL, "Project Sid: Many-Agent Simulations Toward AI Civilization", 2024.
  https://arxiv.org/pdf/2411.00114.pdf
- Guanzhi Wang et al., "Voyager: An Open-Ended Embodied Agent with Large Language Models", 2023.
  https://arxiv.org/pdf/2305.16291.pdf
- Dilan Mian et al., "LLM-based NPCs in Video Games: A Systematic Mapping Study", 2026.
  https://arxiv.org/pdf/2611.05427 **(lead)** — adoption shares, 32 of 42, seven, 2.6 to 15 s.
- Martin Braas Andreasen, Lukas Esterle, "Fixed-Persona SLMs with Modular Memory: Scalable NPC Dialogue on
  Consumer Hardware", 2025. https://arxiv.org/pdf/2511.10277 **(lead)** — RTX 2070 Super, TTFT, 5.49 s, 34.58 s.
- Our own measurements of the model binary: `.agents/skills/claude-code-headless/reference.md` (first word 0.6 to
  0.7 s when started ahead).
