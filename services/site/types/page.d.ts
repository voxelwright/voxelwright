// What the site's page scripts use that TypeScript's browser types do not have yet, and the site's own page events.
interface Document {
  /** True while the browser prepares the page ahead of a visit. Only some browsers have it. */
  readonly prerendering?: boolean;
}

interface Navigator {
  /** The visitor's connection. Only some browsers have it. */
  readonly connection?: { readonly saveData?: boolean };
}

interface DocumentEventMap {
  /** The visitor or the system changed between day and night (static/site.ts `setNight`). */
  "vx-night": CustomEvent<{ night: boolean }>;
}
