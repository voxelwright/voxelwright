// Default mode builds zahynailo.dev as an assets-only Worker (personal page + blog; no Worker code runs),
// unless site/site.config.mjs sets negotiateMarkdown: true, in which case site/src/worker.mjs answers
// `Accept: text/markdown` on page routes.
// World mode builds voxels.world with world-worker.mjs for /releases/*, /bay/*, /weather, and /api/*.
// World-dev mode builds dev.voxels.world (voxelwright-dev) with the same Worker entrypoint, its own feedback D1 and, by default, no prod D1/R2.
// Studio and studio-dev serve the hub, podium, finishes and audio under /studio on the world hosts.
// Redirects mode serves the legacy game, studio and audio domains without assets.
// Docs: https://developers.cloudflare.com/cf/projects/cloudflare-config/index.md
import { bindings, defineConfig } from "cf/config";
import { AUDIO_WORKER_ROUTES, LEGACY_WORLD_HOSTS, STUDIO_PREFIX } from "./public-routes.mjs";
import site from "../site/site.config.mjs";
import { PAGE_ROUTE_PATTERNS } from "../site/lib/paths.mjs";
import { feedbackDbFor } from "./feedback-db.mjs";
import { BLOG_EDITOR_ROUTES } from "./zahynailo-worker.mjs";


function buildWorldWorker({ dev, feedbackR2 }) {
  // An unset repository variable reaches the deploy as an empty string.
  const devFeedbackR2Name = (process.env.DEV_FEEDBACK_R2_NAME || "").trim();
  // The same database migrate.mjs migrates before this Worker deploys (publish.sh).
  const feedbackDb = bindings.d1(feedbackDbFor(dev ? "dev" : "production"));
  const feedbackBucket = dev
    ? (feedbackR2 && devFeedbackR2Name ? bindings.r2({ name: devFeedbackR2Name }) : null)
    : (feedbackR2 ? bindings.r2({ name: "voxelwright-feedback" }) : null);

  return {
    worker: {
      name: dev ? "voxelwright-dev" : "voxelwright",
      compatibilityDate: "2026-11-13",
      // Every tile is a request here and Workers Logs bills by volume, so production logs one in twenty (#1090).
      observability: { enabled: true, ...(dev ? {} : { headSamplingRate: 0.05 }) },
      // Each Worker answers only at its own domains: no *.workers.dev copy without the zones' rules in front.
      workersDev: false,
      // Retain these origins for save transfer and rollback. Redirect Routes take precedence at cutover.
      domains: dev
        ? ["dev.voxels.world"]
        : ["voxels.world", "www.voxels.world", ...LEGACY_WORLD_HOSTS],
      assets: {
        htmlHandling: "auto-trailing-slash",
        // A miss runs the Worker, whose 404 no browser keeps (not-found.mjs, #2432).
        notFoundHandling: "none",
        // /releases/ is the city's pinned release; /bay/ the road's marks and landmarks; /weather San Francisco's weather now;
        // /api/feedback & /api/admin/* community pin-reporting and Access-gated hotspot triage.
        // Their stored `.br` copies are static assets (free, #1113): engine/page/stored.ts decodes them where the browser can.
        // A `!` rule wins over the others, and `*` matches across folders (workers-shared rules-engine.ts).
        runWorkerFirst: ["/releases/*", "/bay/*", "!/releases/*.br", "!/bay/*.br", "/weather", "/api/feedback", "/api/admin/*"],
      },
      entrypoint: "./world-worker.mjs",
      env: {
        ASSETS: bindings.assets(),
        FEEDBACK_DB: feedbackDb,
        AI: bindings.ai(),
        // Five feedback reports a minute from one address, counted per Cloudflare location (feedback-store.mjs also
        // bounds the whole day's). A namespace is any integer; dev has its own so testing there never limits players.
        FEEDBACK_LIMITER: bindings.rateLimit({ namespace: dev ? "1091" : "1090", simple: { limit: 5, period: 60 } }),
        // R2 requires one-time Dashboard activation on the Cloudflare account; enable FEEDBACK_R2=on once active.
        ...(feedbackBucket ? { FEEDBACK_R2: feedbackBucket } : {}),
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  if (mode === "studio" || mode === "studio-dev") {
    const dev = mode === "studio-dev";
    return {
      worker: {
        name: dev ? "voxelwright-studio-dev" : "voxelwright-studio-paths",
        compatibilityDate: "2026-11-13",
        observability: { enabled: true },
        workersDev: false,
        assets: {
          htmlHandling: "auto-trailing-slash",
          notFoundHandling: "404-page",
          runWorkerFirst: [STUDIO_PREFIX, ...AUDIO_WORKER_ROUTES],
        },
        entrypoint: "./studio-worker.mjs",
        env: { ASSETS: bindings.assets() },
      },
    };
  }
  if (mode === "audio") throw new Error("Audio Studio deploys with studio-edge.mjs studio")
  if (mode === "redirects") {
    return {
      worker: {
        name: "voxelwright-redirects",
        compatibilityDate: "2026-11-13",
        workersDev: false,
        entrypoint: "./legacy-worker.mjs",
      },
    };
  }
  const feedbackR2 = process.env.FEEDBACK_R2 === "on" || process.env.FEEDBACK_STORAGE === "on";
  if (mode === "world" || mode === "world-dev") {
    return buildWorldWorker({ dev: mode === "world-dev", feedbackR2 });
  }
  const negotiate = site.negotiateMarkdown;
  const runWorkerFirst = [...BLOG_EDITOR_ROUTES, ...(negotiate ? PAGE_ROUTE_PATTERNS : [])];
  return {
    worker: {
      name: "zahynailo",
      compatibilityDate: "2026-11-13",
      observability: { enabled: true },
      // Each Worker answers only at its own domains: no *.workers.dev copy without the zones' rules in front.
      workersDev: false,
      domains: ["zahynailo.dev", "www.zahynailo.dev"],
      assets: {
        htmlHandling: "auto-trailing-slash",
        // A miss runs the Worker, whose 404 no browser keeps (not-found.mjs, #2432).
        notFoundHandling: "none",
        // Public blog and front-page traffic stays 100% free static assets; only owner-only editor/draft routes
        // (and page routes if negotiateMarkdown is enabled) invoke zahynailo-worker.mjs.
        runWorkerFirst,
      },
      entrypoint: "./zahynailo-worker.mjs",
      env: { ASSETS: bindings.assets() },
    },
  };
});
