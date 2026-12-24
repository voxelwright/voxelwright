// The numbers and names shared by ReSTIR's own denoiser and by the GI and reflection denoisers that can take its place
// (#2646, slice R3a). No imports, so the march can read them without loading ReSTIR.

/** The lamps' history blend, as the share of the new frame taken each 60 Hz frame. */
export const DENOISE_ALPHA_60HZ = 0.24

/** The specular takes this many times the diffuse's share: headlights and wet streaks move, and smear sooner. */
export const LAMP_SPEC_ALPHA_GAIN = 1.25

/** Whether the page's address asks for the fold (`?restir_fold=1`). Off by default. */
export const restirFoldAsked = (search: string): boolean => new URLSearchParams(search).get('restir_fold') === '1'

/** The `engine.off` name (`march.ablate`) that turns ReSTIR's own denoiser off, which is the fold on, for a paired A/B. */
export const RESTIR_OWN_DENOISE = 'restirOwnDenoise'
