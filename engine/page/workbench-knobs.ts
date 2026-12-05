// The workbench's shader knobs live in studio/workbench-knobs.ts, which the Studio module server can serve
// (it serves only page/studio/ and kit/src/; #722). This path keeps the engine's own imports as they were.
export * from './studio/workbench-knobs.ts'
