// The picture a post opens with, which is also what a link to it shows (shareMeta in generator/pages.mjs).
import fs from "node:fs";
import path from "node:path";

/** { width, height, type } of a PNG or JPEG, or null for anything else. */
export function pictureSize(bytes) {
  if (bytes.length > 24 && bytes.toString("latin1", 1, 4) === "PNG") return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), type: "image/png" };
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return null;
  // JPEG: walk the segments to the frame header (SOF0–SOF15, but not DHT, JPG or DAC, which share its range).
  for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; ) {
    const marker = bytes[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5), type: "image/jpeg" };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return null;
}

const OPENING = /^\s*!\[((?:\\.|[^\]\\])*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)[ \t]*(?:\r?\n[ \t]*\r?\n|\s*$)/;

/**
 * The post's hero: a picture from its own folder, alone as the first thing in it. It must suit a link: PNG or
 * JPEG (not every app shows WebP or SVG there), wider than tall and at least 600 pixels wide. Null without one.
 */
export function heroPicture({ body, dir }) {
  const [, alt, src] = OPENING.exec(body) ?? [];
  if (!src || /^[a-z][a-z0-9+.-]*:|^\/|\.\./i.test(src)) return null;
  const name = decodeURIComponent(src.replace(/^\.\//, "")), file = path.join(dir, name);
  if (!fs.existsSync(file)) return null; // the build reports a missing picture itself
  const size = pictureSize(fs.readFileSync(file));
  if (!size || size.width < 600 || size.width <= size.height) return null;
  return { ...size, name, alt: alt.replace(/\\(.)/g, "$1") };
}
