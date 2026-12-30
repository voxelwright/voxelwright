// The picture a post opens with, which is also what a link to it shows (shareMeta in generator/pages.ts).
// The build reads the picture from disk, the drafts editor over the network: no node: imports here.

/** { width, height, type } of a PNG or JPEG, or null for anything else. */
export function pictureSize(bytes: NonSharedBuffer | Uint8Array<ArrayBufferLike>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length > 24 && view.getUint32(0) === 0x89504e47) return { width: view.getUint32(16), height: view.getUint32(20), type: "image/png" };
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return null;
  // JPEG: walk the segments to the frame header (SOF0–SOF15, but not DHT, JPG or DAC, which share its range).
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; ) {
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: view.getUint16(at + 7), height: view.getUint16(at + 5), type: "image/jpeg" };
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}

const OPENING = /^\s*!\[((?:\\.|[^\]\\])*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)[ \t]*(?:\r?\n[ \t]*\r?\n|\s*$)/;

/** The picture from the post's own folder that is alone as the first thing in it, as { name, alt }, or null. */
export function openingPicture(body: string) {
  const [, alt, src] = OPENING.exec(body) ?? [];
  if (!src || /^[a-z][a-z0-9+.-]*:|^\/|\.\./i.test(src)) return null;
  return { name: decodeURIComponent(src.replace(/^\.\//, "")), alt: alt.replace(/\\(.)/g, "$1") };
}

/**
 * The post's hero: its opening picture, when it suits a link: PNG or JPEG (not every app shows WebP or
 * SVG there), wider than tall and at least 600 pixels wide. Null without one.
 * @param {{ name: string, alt: string } | null} opening
 * @param {Uint8Array | null} bytes  the picture's file; null when it is missing (the build reports that itself)
 */
export function heroPicture(opening: { name: string; alt: string } | null, bytes: Uint8Array | null) {
  const size = opening && bytes && pictureSize(bytes);
  if (!size || size.width < 600 || size.width <= size.height) return null;
  return { ...size, ...opening };
}
