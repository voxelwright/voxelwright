// Canonical voxels.world and dev.voxels.world share this handler. Legacy domains use legacy-worker.ts.
// workerd treats named entrypoint exports as handlers. Expose only the shared fetch handler.
export { default } from './worker.ts'
