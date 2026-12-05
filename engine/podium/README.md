# podium

The hosted Car Podium for [studio.voxelwright.world](https://studio.voxelwright.world/): the engine's page from this
checkout on the workbench stage, with the selected car bakes beside it and the visitor's controls (`page/podium-ui.ts`) in place
of the workshop's Studio.

```sh
cd engine
npm run core -- --release
node podium/build.mjs --car "$bakes/suv.json" --car "$bakes/patrol.json" --car "$bakes/steiner.json" --out dist-podium
```

Set `bakes` to the directory holding the workbench outputs, or pass their individual paths. The first car is the default. Each added car appears in the Model selector and loads on demand.

`dist-podium/` is a folder any host of plain files serves. `deploy/studio.mjs publish` builds and uploads one for the
current commit; [the Studio guide](../../guide/studio.md#the-hosted-car-podium-studio-voxelwright-world) says how the
pieces fit, and `node test/podium.mjs` checks the build.

On a WebGPU host, serve the built folder and run `node test/podium-visit.mjs <build-url>` from the engine directory. It holds the car mesh request during startup, checks the displayed vehicle and radio, then interrupts a car load to exercise recovery.
