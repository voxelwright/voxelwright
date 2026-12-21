// The car before and after: the original on the left of the divider, a lighter version on the right.
import { comparison, viewer } from "/blog/viewer.js";

const fallback = document.querySelector('img[alt="The optimized Valor Duelist in the studio."]');
if (!fallback) throw new Error("comparison fallback image missing");
const block = fallback.closest("figure, p") || fallback;

const shots = {
  front: "Front", rear: "Rear", wheel: "Wheel", interior: "Dashboard", climate: "Controls",
  lamp: "Headlights", look_in: "Window", traffic: "Distance", side: "Profile", zebra: "Reflections",
};
const ORIGINAL = "12,324,636";
const tiers = {
  near: { name: "Gameplay", triangles: "802,548", shots: Object.keys(shots) },
  show: { name: "Inspection", triangles: "2,020,641", shots: Object.keys(shots).filter((shot) => shot !== "traffic" && shot !== "side") },
  traffic: { name: "Traffic", triangles: "182,782", shots: ["traffic", "front", "rear", "side"] },
};
const source = (key) => new URL(key + ".webp", fallback.src).href;

const host = comparison(block, "duelist", "duelist");
await viewer(host, {
  label: "Valor Duelist, before and after",
  state: { tier: "near", shot: "front" },
  banks: [
    { id: "tier", label: "Version", name: "Optimized version", items: () => Object.entries(tiers).map(([value, { name }]) => ({ value, label: name })) },
    {
      id: "shot", name: "Camera view",
      items: ({ tier }) => Object.entries(shots).map(([value, label]) => ({ value, label, off: !tiers[tier].shots.includes(value) && `${tiers[tier].name} has no picture from here` })),
    },
  ],
  look({ tier, shot }) {
    const { name, triangles } = tiers[tier];
    const side = (key, name, triangles) => ({ src: source(`${key}-${shot}`), alt: `${name} · ${shots[shot]}`, badge: name, name, notes: [`${triangles} triangles`] });
    return { left: side("original", "Original", ORIGINAL), right: side(tier, name, triangles) };
  },
  settle: (next) => (tiers[next.tier].shots.includes(next.shot) ? next : { ...next, shot: tiers[next.tier].shots[0] }),
  keepsZoom: ["tier"],
  slides: true,
  screen: true,
});
block.hidden = true;
