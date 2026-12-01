# Vehicle dynamics sources: what was opened, and what wasn't

Read 2026-11-30 for #304. **Opened** means the page's text was read. **Snippet** means only a search summary was
seen. **Recall** means textbook knowledge not re-read for this version. Quote only what is Opened; use no number
from a Snippet or Recall line as a constant.

## Tyres and roads

| Source | Used for | Verdict |
|---|---|---|
| Michelin, *The Tyre: Grip* (2001), [PDF](https://docenti.ing.unipi.it/~a005973/Michelin_Tire_Grip.pdf) | Dry μ 1 to 1.3 (p.30); μ vs water depth and speed (p.60); slick aquaplaning `V = √(P/K)`, K 500 (p.61); peak slip 5 to 15 % (p.39); lateral peak 4 to 7° (p.50); friction circle and asymmetry, ABS keeps about 50 % lateral (pp.55 to 56); τ falls with load (pp.50, 73); weight transfer formulas (pp.72 to 73); hysteresis and Tg (pp.14 to 19) | Opened |
| Jacobson, *Vehicle Dynamics Compendium*, Chalmers (2019), [PDF](https://research.chalmers.se/publication/513850/file/513850_Fulltext.pdf) | Typical μ 1.0 / 0.6 / 0.3 / 0.1 (p.55); friction ellipse eq. 2.43 (pp.95 to 96); relaxation 25 to 50 % of circumference (p.82); drag eq. 3.3, cd 0.31, area 2 m², rolling resistance 0.01 (pp.55, 131) | Opened |
| Wallman & Åström, VTI meddelande 911A (2001), [PDF](https://vti.diva-portal.org/smash/get/diva2:673366/FULLTEXT01.pdf) | Measured μ by surface at 17 % slip (p.37); peak at 7 to 20 % slip (p.13); ice and temperature (pp.38 to 39, text and figure disagree) | Opened |
| Wong, *Theory of Ground Vehicles* (1993) table, via [hpwizard](https://hpwizard.com/tire-friction-coefficient.html) | Peak and sliding μ for asphalt, gravel, earth, snow, ice | Opened (secondary page citing Wong) |
| Bosch *Automotive Handbook* 4th ed. (1996) table, via the same hpwizard page | μ by water depth at 50 / 90 / 130 km/h; worn tyre | Opened (secondary page citing Bosch) |
| Horne & Dreher, NASA TN D-2056 (1963), [PDF](https://ntrs.nasa.gov/api/citations/19640000612/downloads/19640000612.pdf) | Hydroplaning `Vp = 9·√p` knots (p.5) | Opened |
| [Wikipedia: Tire load sensitivity](https://en.wikipedia.org/wiki/Tire_load_sensitivity), citing Milliken & Milliken (1995) fig. 2.9 | Race-tyre Fy/Fz vs load | Opened (Wikipedia citing Milliken) |
| [Wikipedia: Relaxation length](https://en.wikipedia.org/wiki/Relaxation_length), citing Pacejka (2006) p.22 | Relaxation length ≈ wheel radius | Opened (Wikipedia citing Pacejka) |
| [EU Reg. 1222/2009 Annex V](https://www.legislation.gov.uk/eur/2009/1222/annex/V) | Wet-grip test temperatures and correction to 20 °C | Opened |
| [Continental press release, ADAC 2024 test](https://www.continental.com/en/press/press-releases/20240220-testsieg-adac/) | Best dry stop 35 m from 100 km/h | Opened |
| [tyrereviews: 2024 ADAC summer tyre test](https://www.tyrereviews.com/Tyre-Tests/2024-ADAC-Summer-Tyre-Test.htm) | Range 35.4 to 40.9 m | Snippet (403) |
| TRB / HRB Special Report 95 | "Peak 50 to 100 % above sliding" | Snippet; contradicts Wong; not used |
| Grass friction | — | Not found |
| Pacejka, *Tire and Vehicle Dynamics*; Milliken, *Race Car Vehicle Dynamics*; Gillespie, *Fundamentals of Vehicle Dynamics* | Magic Formula, brush model, spring rates, damping ratios, anti-roll, differentials | Recall |

## Engines and games

| Source | Used for | Verdict |
|---|---|---|
| [PhysX 5.4.1 vehicle guide](https://nvidia-omniverse.github.io/PhysX/physx/5.4.1/docs/Vehicles.html) | Sticky tyre, low-speed instability, 60 Hz defaults, suspension period / step > 5 | Opened |
| [PxVehicleParams.h](https://raw.githubusercontent.com/NVIDIA-Omniverse/PhysX/main/physx/include/vehicle/PxVehicleParams.h) | Slip denominators 0.1 / 4.0 / 1.0, sticky 0.2 m/s for 1.0 s | Opened |
| [VhTireFunctions.cpp](https://raw.githubusercontent.com/NVIDIA-Omniverse/PhysX/main/physx/source/physxvehicle/src/tire/VhTireFunctions.cpp) | Slip formulas | Opened |
| [Jolt WheeledVehicleController.h](https://raw.githubusercontent.com/jrouwe/JoltPhysics/master/Jolt/Physics/Vehicle/WheeledVehicleController.h) and [.cpp](https://raw.githubusercontent.com/jrouwe/JoltPhysics/master/Jolt/Physics/Vehicle/WheeledVehicleController.cpp) | Friction curves, wheel inertia, per-axis caps | Opened |
| [Jolt VehicleConstraint.h](https://raw.githubusercontent.com/jrouwe/JoltPhysics/master/Jolt/Physics/Vehicle/VehicleConstraint.h) | "Combined friction" means tyre × ground | Opened |
| [Bullet btRaycastVehicle.cpp](https://raw.githubusercontent.com/bulletphysics/bullet3/master/src/BulletDynamics/Vehicle/btRaycastVehicle.cpp) | Side constraint, half-weighted friction circle | Opened |
| [Edy's VPP: Tires](https://vehiclephysics.com/blocks/tires/), [VehicleBase reference](https://vehiclephysics.com/advanced/vehiclebase-reference/), [Misc topics](https://vehiclephysics.com/advanced/misc-topics-explained/) | Slip velocity, curve defaults, substeps, driving aids | Opened |
| [BeamNG.tech tight coupling](https://documentation.beamng.com/beamng_tech/tools/cosimulationeditor/tight_coupling/), [BeamNG physics](https://beamng.com/game/about/physics), [JBeam intro](https://documentation.beamng.com/modding/vehicle/intro_jbeam/) | 2000 Hz, node-beam, beamDeform | Opened |
| Marco Monster, *Car Physics for Games* (2003), [mirror](https://www.asawicki.info/Mirror/Car%20Physics%20for%20Games/Car%20Physics%20for%20Games.html) | Slip definitions, kinematic low-speed turning, peaks near 3° and 6 % | Opened |
| Brian Beckman, *The Physics of Racing*, [part 1](https://cygnus-supra.duckdns.org/Supra/Library/PhysicsOfRacing/physics_of_racing_01.html) and [part 7](https://cygnus-supra.duckdns.org/Supra/Library/PhysicsOfRacing/physics_of_racing_07.html) (mirror) | Weight transfer, circle of traction | Opened |
| [iRacing, "The Road To New Damage"](https://iracing.com/?p=242051) | 360 Hz | Opened |
| [Live for Speed 20th anniversary](https://www.lfs.net/20th-anniversary) | 100 Hz, 1000 Hz in testing | Opened |
| [Forza Motorsport accessibility support](https://support.forza.net/hc/en-us/articles/20964254277267-Forza-Motorsport-Accessibility-Support), [FM7 assists](https://support.forza.net/hc/en-us/articles/360005363194-FM7-Difficulty-Assists-and-Drivatars) | Steering assists, stability control brakes wheels | Opened |
| Assetto Corsa 333 Hz / ACC 400 Hz | — | Snippet |
| Unreal Chaos Vehicles `FArcadeControlConfig` | Arcade controls exist | Snippet |
| Rocket League, GDC 2018 "It IS Rocket Science" | 120 Hz, tuned forces | Not verified (talk page is a blurb; transcript blocked) |
