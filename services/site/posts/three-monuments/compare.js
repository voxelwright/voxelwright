// The three builds in one frame, each in its slice. Day and Night are the same camera at two hours.
import { comparison, viewer } from "/blog/viewer.js";

const fallback = document.querySelector('img[src$="hero.jpg"]');
if (!fallback) throw new Error("hero image missing");
const block = fallback.closest("figure, p") || fallback;

const views = { monument: "Monument", day: "Day", night: "Night", inside: "Inside" };
// `at` by view: what of the picture stands in the middle of its slice, then of its band on a phone
const builds = {
  astra: {
    name: "Astra 6.3", maker: "OpenAI", took: ["28m", "25.5M tokens"],
    place: { monument: "The monument at OpenAI HQ", day: "OpenAI HQ", night: "OpenAI HQ", inside: "The lobby at OpenAI HQ" },
    at: {
      monument: [[0.554, 0.5, 1.02], [0.5, 0.53, 1.12]],
      day: [[0.52, 0.5, 1.02], [0.54, 0.5, 1.1]],
      night: [[0.52, 0.5, 1.02], [0.54, 0.5, 1.1]],
      inside: [[0.55, 0.5, 1.02], [0.505, 0.55, 1.02]],
    },
  },
  neon: {
    name: "Neon", maker: "Google", took: ["1h 46m", "58.8M tokens"],
    place: { monument: "Gemini Neon Monument", day: "Google Bayfront", night: "Google Bayfront", inside: "The atrium at Google Bayfront" },
    at: {
      monument: [[0.49, 0.48, 1.12], [0.49, 0.42, 1.15]],
      day: [[0.485, 0.48, 1.2], [0.5, 0.46, 1.3]],
      night: [[0.485, 0.48, 1.2], [0.5, 0.46, 1.3]],
      inside: [[0.55, 0.5, 1.02], [0.505, 0.5, 1.02]],
    },
  },
  opus: {
    name: "Opus 5.6", maker: "Anthropic", took: ["2h 34m", "88.3M tokens"],
    place: { monument: "The Spark", day: "Anthropic HQ", night: "Anthropic HQ", inside: "The reading room at Anthropic HQ" },
    at: {
      monument: [[0.5, 0.515, 1.4], [0.49, 0.53, 1.4]],
      day: [[0.5, 0.45, 1.15], [0.5, 0.42, 1.1]],
      night: [[0.5, 0.45, 1.15], [0.5, 0.42, 1.1]],
      inside: [[0.5, 0.5, 1.02], [0.5, 0.45, 1.02]],
    },
  },
};
const point = ([x, y, scale]) => ({ x, y, scale });

const host = comparison(block, "monuments", "monuments");
await viewer(host, {
  label: "Three builds, side by side",
  state: { build: "all", view: "monument" },
  banks: [
    { id: "build", label: "Build", name: "Built by", items: () => [{ value: "all", label: "All" }, ...Object.entries(builds).map(([value, { name }]) => ({ value, label: name }))] },
    { id: "view", label: "View", name: "View", items: () => Object.entries(views).map(([value, label]) => ({ value, label })) },
  ],
  look: ({ build, view }) => ({
    slices: Object.entries(builds).map(([value, { name, maker, place, took, at }]) => ({
      value, name, badge: name,
      src: new URL(`views/${value}-${view}.webp`, fallback.src).href,
      alt: `${place[view]}, by ${name}${view === "monument" || view === "night" ? ", at night" : ""}`,
      notes: build === value ? [place[view], ...took] : [maker],
      focus: point(at[view][0]), band: point(at[view][1]),
    })),
  }),
  slices: "build",
  screen: true,
});
block.hidden = true;
