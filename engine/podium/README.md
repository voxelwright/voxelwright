# podium

The hosted Car Podium for [voxels.world/studio](https://voxels.world/studio/): the engine's page from this
checkout on the workbench stage, with the selected car bakes beside it and the visitor's controls (`page/podium-ui.ts`) in place
of the workshop's Studio. The build loads the podium settings before the Voxels.World client, which supplies the same gameplay kits as the realm.

```sh
cd engine
npm run core -- --release
node podium/build.mjs --cars "$cars" --out dist-podium
```

`npm run core` builds `page/core.wasm`, the page's Brotli decoder `page/brotli.wasm` (#1113) and the live engine sound `page/engine-sound.wasm` (#2503); the build fails without any of them.

Set `cars` to the `cars/` folder of the pinned SF release (`engine/sf/pilot/current.json`). `--cars` includes every vehicle there with a sculpted package, so a new launch vehicle joins the Model list at the next publish. To build only some, pass `--car <record.json>` for each, with its sidecars beside it. The first car is the default. A legacy mesh car brings only its wheel (its HSK1 packs were retired in #2239); a 5-tier sculpted vehicle brings its content-addressed `VLOD1` base pack (`<sha256>.vlod`), `L0` hero GLB (`<sha256>.glb`), and optional under-structure GLB, each hash-verified and checked against the `25 MiB` static-asset cap (`sf/vlod-read.mjs`). The page downloads a car when it is picked, and the one on the stage stays until the next can be drawn (#1861). A bus or tram stands as the body a player drives. The gear opens the v1 machined Vermilion configurator with the Model selector, shared curated Paint & Finish selector (family keys, 18 named shades a family, RESET to stock, and six finishes: Gloss, Metallic, Pearl, Satin, Matte, Brushed), metal toggle bats, and the seven Hardware Builds (`vw.hwBuild`); changing cars keeps the current scene, camera and radio.

The loading screen and configurator header show the selected car's metallic badge. The corner nameplate uses its flat icon. The build copies both sets of emblems beside its car files.

`dist-podium/` is a folder any host of plain files serves. `deploy/studio.mjs publish` builds and uploads one for the
current commit; [the Studio guide](../../guide/studio.md#the-hosted-car-podium) says how the
pieces fit, and `node test/podium.mjs` checks the build.

On a WebGPU host, serve the built folder and run `node test/podium-visit.mjs <build-url>` from the engine directory. It holds the first car's mesh during startup, picks every model and checks that only that model is downloaded, makes several picks at once, fails one download, checks the radio, then interrupts the opening load to exercise recovery. Pass a folder after the URL to keep a picture of each car.

Run `node test/podium-lamps.mjs '<build-url>?model=car%2F2%2Fpatrol.json'` with the Interceptor’s model URL to check the red and blue pulses on its paint and in the floor mirror on High.
