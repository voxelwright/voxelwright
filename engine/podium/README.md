# podium

The hosted Car Podium for [voxels.world/studio](https://voxels.world/studio/): the engine's page from this
checkout on the workbench stage, with the selected car bakes beside it and the visitor's controls (`page/podium-ui.ts`) in place
of the workshop's Studio. The build loads the podium settings before the Voxels.World client, which supplies the same gameplay kits as the realm.

```sh
cd engine
npm run core -- --release
node podium/build.mjs --car "$bakes/suv.json" --car "$bakes/patrol.json" --car "$bakes/steiner.json" --out dist-podium
```

`npm run core` builds both `page/core.wasm` and the page's Brotli decoder `page/brotli.wasm` (#1113); the build fails without either.

Set `bakes` to the directory holding the workbench outputs, or pass their individual paths. The first car is the default. The opening screen prepares every model. The gear opens the v1 machined Vermilion configurator with the Model selector, shared curated Paint & Finish selector (family keys, 18 named shades a family, RESET to stock, and six finishes: Gloss, Metallic, Pearl, Satin, Matte, Brushed), metal toggle bats, and the seven Hardware Builds (`vw.hwBuild`); changing cars keeps the current scene, camera and radio.

The loading screen and configurator header show the selected car's metallic badge. The corner nameplate uses its flat icon. The build copies both sets of emblems beside its car files.

`dist-podium/` is a folder any host of plain files serves. `deploy/studio.mjs publish` builds and uploads one for the
current commit; [the Studio guide](../../guide/studio.md#the-hosted-car-podium) says how the
pieces fit, and `node test/podium.mjs` checks the build.

On a WebGPU host, serve the built folder and run `node test/podium-visit.mjs <build-url>` from the engine directory. It holds the car mesh request during startup, cycles through the prepared lineup with car downloads blocked, checks the radio, then interrupts a car load to exercise recovery.

Run `node test/podium-lamps.mjs '<build-url>?model=car%2F2%2Fpatrol.json'` with the Interceptor’s model URL to check the red and blue pulses on its paint and in the floor mirror on High.
