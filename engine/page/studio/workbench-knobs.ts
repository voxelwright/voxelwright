// Re-export the renderer's shared shader knobs from page/workbench-knobs.ts so default pages never
// fetch /page/studio/* while Studio extensions and release-page Studio bundles still resolve them (#1676).
export * from '../workbench-knobs.ts'
