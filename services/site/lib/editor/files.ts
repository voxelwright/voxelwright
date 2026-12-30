// The files a post may have beside its Markdown, shared by the post store, the local editor and the CLI.
export const ASSET_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

/** The most one file may hold. */
export const FILE_MAX_BYTES = 50 * 1024 * 1024;

export const extensionOf = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "");

/** A path inside a post's folder, of a kind a post may have: "hero.jpg", "views/a b.webp". */
export const isPostFile = (name: unknown) =>
  typeof name === "string" && name.length <= 200 && /^[A-Za-z0-9_][\w .,()+@-]*(?:\/[A-Za-z0-9_][\w .,()+@-]*){0,4}$/.test(name) && Object.hasOwn(ASSET_TYPES, extensionOf(name));
