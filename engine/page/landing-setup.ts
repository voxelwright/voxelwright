// What the landing sets before the engine's page runs (#708, landing.ts): that it is the landing. Imported by
// landing.ts ahead of main.ts, so it runs before any module of the page does.
//
// The landing reads the city's files as the realm does (#2288): its folder holds the release's and the bay's files
// with their stored Brotli copies (sf/landing.mjs), which page/stored.ts asks for and decodes on the page and in every
// worker alike. (It once kept `.gz` copies read through a `fetch` patched here, on the page's thread alone; the far
// tiles moved into a worker in #974 and asked for files the folder did not hold, and the skyline and its lockers never
// came.)
Object.assign(globalThis, { VW_LANDING: true })

export {}
