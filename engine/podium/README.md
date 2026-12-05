# podium

The hosted Car Podium for [studio.voxelwright.world](https://studio.voxelwright.world/): the engine's page from this
checkout on the workbench stage, with one baked car beside it and the visitor's controls (`page/podium-ui.ts`) in place
of the workshop's Studio.

```sh
cd engine
npm run core -- --release
node podium/build.mjs --car <worktree>/.voxelwright/workbench/assets/suv.json --out dist-podium
```

`dist-podium/` is a folder any host of plain files serves. `deploy/studio.mjs publish` builds and uploads one for the
current commit; [the Studio guide](../../guide/studio.md#the-hosted-car-podium-studio-voxelwright-world) says how the
pieces fit, and `node test/podium.mjs` checks the build.
