// The five builds side by side at one camera, and the archive of what came before them.
// The archive has different cameras at each date, so its pictures are shown one at a time.
import { comparison, viewer, zoomPicture } from "/blog/viewer.js";

const archive = {
  "In game": [
    ["Nov 26", "Voxel body", { "Front": "nov26-front.webp", "Three-quarter": "nov26-angle.webp", "Side": "nov26-side.webp" }],
    ["Dec 01", "Street test", { "Day": "dec01-day.webp", "Night": "dec01-night.webp" }],
    ["Dec 03", "Lighting test", { "Wet road": "dec03-6.webp", "Headlights": "dec03-14.webp", "Taillights": "dec03-12.webp" }],
    ["Dec 18", "Toro Furia 60", { "Day front": "dec18-day-front.jpg", "Day rear": "dec18-day-rear.jpg", "Night front": "dec18-night-front.jpg", "Braking": "dec18-night-rear-brake.jpg" }],
  ],
  "Workshop": [
    ["Dec 05", "Body check", { "Five views": "body.webp", "Surface normals": "normals.webp" }],
    ["Dec 10", "Panel seams", { "Side": "seam.webp", "Door detail": "panel.webp" }],
    ["Dec 18", "Hoshi WRT", { "Three-quarter": "hoshi.jpg", "Rear": "hoshi-rear.jpg" }],
  ],
};
const angles = {
  "Front ¾": "front_left_34", "Rear ¾": "rear_left_34_high", "Right ¾": "front_right_34",
  "Front": "ortho_front", "Side": "ortho_left", "Rear": "ortho_rear", "Top": "ortho_top",
  "Cabin": "interior", "Wheel": "closeup_front_wheel",
};
// what each build took is in the post's own table: time, tokens, cost
const rows = document.querySelectorAll("article tbody tr, #story tbody tr");
const taken = (row) => (row ? [row.cells[1].textContent, `${row.cells[2].textContent} tokens`, `${row.cells[4].textContent} API`] : []);
const builds = [
  ...["Low", "Medium", "High", "Xhigh", "Persistent"].map((name, i) =>
    [name, taken(rows[i]), Object.fromEntries(Object.entries(angles).map(([angle, file]) => [angle, `${name.toLowerCase()}-${file}.webp`]))]),
  ["AI reference", ["Design target"], {
    "Front ¾": "06_studio_front_left_34.jpg", "Rear ¾": "07_studio_rear_left_34_high.jpg", "Right ¾": "08_studio_front_right_34_high.jpg",
    "Front": "01_ortho_front.webp", "Side": "03_ortho_left.webp", "Rear": "02_ortho_rear.webp", "Top": "05_ortho_top.jpg", "Cabin": "09_interior_cabin.jpg",
  }],
];
const start = { "history.jpg": null, "exterior.jpg": "Front ¾", "rear.jpg": "Rear ¾", "cabin.jpg": "Cabin" };
const named = (values) => values.map((value) => ({ value, label: value }));

function archiveViewer(url) {
  const shown = ({ from, stage }) => archive[from][stage];
  return {
    label: "Earlier cars",
    state: { from: "In game", stage: 0, view: "Front" },
    banks: [
      { id: "from", label: "From", name: "Collection", items: () => named(Object.keys(archive)) },
      { id: "stage", label: "Date", name: "Stage", items: ({ from }) => archive[from].map(([label], value) => ({ value, label })) },
      { id: "view", label: "View", name: "Camera view", items: (state) => named(Object.keys(shown(state)[2])) },
    ],
    look(state) {
      const [date, caption, views] = shown(state);
      return { right: { src: url(views[state.view]), alt: `${date} — ${state.view}`, name: date, notes: [caption, state.view] } };
    },
    settle(next, id) {
      const at = id === "from" ? { ...next, stage: 0, view: null } : next;
      const views = shown(at)[2];
      return views[at.view] ? at : { ...at, view: Object.keys(views)[0] };
    },
    steps: "stage",
  };
}

function buildViewer(url, angle, label) {
  const has = (i, angle) => Boolean(builds[i][2][angle]);
  const bank = (id, label, name) => ({
    id, label, name,
    items: ({ angle }) => builds.map(([label], value) => ({ value, label, off: !has(value, angle) && "No matching reference for this view" })),
  });
  return {
    label,
    state: { angle, left: 0, right: 4, compare: true },
    banks: [
      { id: "angle", name: "Camera view", items: () => named(Object.keys(angles)) },
      bank("left", "Left A", "Left build"),
      bank("right", "Right B", "Right build"),
    ],
    look({ angle, left, right, compare }) {
      const side = (letter, i) => {
        const [name, notes, views] = builds[i];
        return { src: url(views[angle]), alt: `${name} — ${angle}`, badge: compare ? `${letter} · ${name}` : name, name, notes };
      };
      return { left: compare && side("A", left), right: side("B", right) };
    },
    // the reference has no picture of the wheel: its side goes to the nearest build that has, and that the other side isn't showing
    settle(next) {
      const stand = (i, other) => (has(i, next.angle) ? i : builds.findLastIndex((_, k) => k !== other && has(k, next.angle)));
      const left = stand(next.left, next.right);
      return { ...next, left, right: stand(next.right, left) };
    },
    keepsZoom: ["left", "right"],
    steps: "right",
    canCompare: true,
  };
}

for (const grid of document.querySelectorAll("article img, #story img")) {
  if (grid.closest("[data-comparison]")) continue;
  const key = grid.dataset.grid || grid.getAttribute("src").split("/").pop();
  if (Object.hasOwn(start, key)) {
    const url = (file) => window.duelistFrames?.[file] || new URL("views/" + file, grid.src).href;
    const angle = start[key];
    viewer(comparison(grid.closest("figure, p"), key), angle ? buildViewer(url, angle, `Two builds compared, ${angle.toLowerCase()}`) : archiveViewer(url));
  }
  zoomPicture(grid);
}
