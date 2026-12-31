// The author going off track for a while (<ramble>): an aside between two labels, for the reader who is curious.
// Shared by the page build and the drafts editor, which also runs in the Worker: no node: or npm imports.
// Its look is in static/ramble.css.

export const RAMBLE_START = "Pasha’s ramble starts";
export const RAMBLE_END = "Ramble ends";

/**
 * The author's aside, open, and folding to its first label without script.
 * @param {string} body HTML
 * @param {{ attributes?: string, bodyAttributes?: string }} [options] more attributes, already escaped
 */
export function rambleHtml(body: string, { attributes = "", bodyAttributes = "" }: { attributes?: string; bodyAttributes?: string } = {}) {
  return (
    `<aside class="ramble" aria-label="Pasha’s ramble"${attributes && ` ${attributes}`}><details open><summary class="ramble-start">${RAMBLE_START}</summary>\n` +
    `<div class="ramble-body"${bodyAttributes && ` ${bodyAttributes}`}>${body}</div>\n<p class="ramble-end">${RAMBLE_END}</p></details></aside>`
  );
}
