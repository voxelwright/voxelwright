// The names and numbers of the rough reflections' shortcut through the GI clipmap (#2646, slice R5).
// No imports, so the page can read them without loading the march.

/** Whether the page's address asks for it (`?rough_refl_clipmap=1`). Off until the owner has seen the wet street. */
export const roughReflAsked = (search: string): boolean => new URLSearchParams(search).get('rough_refl_clipmap') === '1'

/** The `engine.off` name (`march.ablate`) that leaves it out, for a paired A/B on a page that asked for it. */
export const ROUGH_REFL_CLIPMAP = 'roughReflClipmap'

/** Effective roughness from which a ray may take its hit's light from the clipmap, and from which every ray does. */
export const ROUGH_REFL_FROM = 0.14
export const ROUGH_REFL_FULL = 0.18
/** A pixel with this much of a rain pool or more keeps the shaded hit at any roughness. Below it the share fades out. */
export const ROUGH_REFL_POOL = 0.05
