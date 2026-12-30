// @ts-nocheck
// Finish & Fittings: the kit's bench on the blog's own page. A build is tried on here, and Apply
// keeps it for every page (static/rack.ts and the script at the top of each page's body).
import { benchShortcut, mountBench } from "./vendor/village/kit/src/hardware.js";

const bench = mountBench(document.body);
addEventListener("keydown", (event) => {
  if (!document.querySelector("dialog[open]")) benchShortcut(event, bench);
});
