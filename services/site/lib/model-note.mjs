// A model's words in a post (<model-note>): who made the model, its mark, and the quote's markup.
// Shared by the page build and the drafts editor, which also runs in the Worker: no node: or npm imports.
// The colours are in static/model-note.css, by data-maker.

const MAKERS = [
  ["openai", /\bopenai\b/i],
  ["google", /\bgoogle\b/i],
  ["anthropic", /\banthropic\b/i],
];

/** The id a maker's look goes by, or "other" for one with no look of its own. */
export function makerId(maker) {
  return MAKERS.find(([, name]) => name.test(String(maker ?? "")))?.[0] ?? "other";
}

// Drawn for this blog, after the monuments in the city: not the companies' logos.
const rays = Array.from({ length: 6 }, (_, i) => `<path d="M12 3v18" transform="rotate(${i * 30} 12 12)"/>`).join("");
const MARKS = {
  openai: `<circle cx="12" cy="12" r="4.5" fill="currentColor"/><ellipse cx="12" cy="12" rx="10" ry="4.6" transform="rotate(-32 12 12)" fill="none" stroke="currentColor" stroke-width="1.8"/>`,
  google: `<path d="M12 1.5C12.9 8.2 15.8 11.1 22.5 12 15.8 12.9 12.9 15.8 12 22.5 11.1 15.8 8.2 12.9 1.5 12 8.2 11.1 11.1 8.2 12 1.5Z" fill="currentColor"/>`,
  anthropic: `<g fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">${rays}</g>`,
  other: `<path d="M5 17V11.5C5 8.5 6.6 6.8 9.6 6.3V8.8C8.4 9.1 7.9 9.8 7.9 11H10V17ZM13.6 17V11.5C13.6 8.5 15.2 6.8 18.2 6.3V8.8C17 9.1 16.5 9.8 16.5 11H18.6V17Z" fill="currentColor"/>`,
};

const escape = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A model's words as a quote headed by its mark, its name and its maker.
 * @param {{ model: string, maker: string }} who
 * @param {string} body HTML
 * @param {{ attributes?: string }} [options] more attributes for the quote, already escaped
 */
export function modelNoteHtml({ model, maker }, body, { attributes = "" } = {}) {
  const id = makerId(maker);
  return (
    `<blockquote class="model-note" data-maker="${id}" aria-label="Note from ${escape(model)} (${escape(maker)})"${attributes && ` ${attributes}`}>` +
    `<div class="model-note-by"><svg class="model-note-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${MARKS[id]}</svg>` +
    `<span><strong>${escape(model)}</strong> <span class="model-note-maker">${escape(maker)} · Not the author’s words</span></span></div>\n` +
    `${body}</blockquote>`
  );
}
