// Default mode builds zahynailo.dev as an assets-only Worker (personal page + blog; no Worker code runs),
// unless site/site.config.mjs sets negotiateMarkdown: true, in which case site/src/worker.mjs answers
// `Accept: text/markdown` on page routes.
// World mode builds voxels.world / voxelwright.world with world-worker.mjs for /releases/*, /bay/*, /weather, and /api/*.
// World-dev mode builds dev.voxels.world (voxelwright-dev) with the same Worker entrypoint, its own feedback D1 and, by default, no prod D1/R2.
// Studio mode builds studio.voxelwright.world from dist-studio (static assets only).
// Audio mode builds audio.voxelwright.world with audio-worker.mjs for /auth/*, /api/*, /audio/*, /staging/* and /mcp.
// Docs: https://developers.cloudflare.com/cf/projects/cloudflare-config/index.md
import { bindings, defineConfig } from "cf/config";
import site from "../site/site.config.mjs";
import { PAGE_ROUTE_PATTERNS } from "../site/lib/paths.mjs";

const PROD_FEEDBACK_DB_ID = "3b394a2f-5733-4822-bc01-3be5bfc7e57d";
const PROD_FEEDBACK_DB_NAME = "voxelwright-feedback";
// Dev's own database, so test reports never mix with players'. Kept here, not in a repository variable: while the id
// lived only there and nobody set it, every report filed on dev.voxels.world got 503 (#1187).
const DEV_FEEDBACK_DB_ID = "1bba7889-2686-4abb-9984-ef29579554da";
const DEV_FEEDBACK_DB_NAME = "voxelwright-feedback-dev";

function buildWorldWorker({ dev, feedbackR2 }) {
  // An unset repository variable reaches the deploy as an empty string.
  const devFeedbackDbId = (process.env.DEV_FEEDBACK_DB_ID || "").trim() || DEV_FEEDBACK_DB_ID;
  const devFeedbackDbName = (process.env.DEV_FEEDBACK_DB_NAME || "").trim() || DEV_FEEDBACK_DB_NAME;
  const devFeedbackR2Name = (process.env.DEV_FEEDBACK_R2_NAME || "").trim();
  const feedbackDb = dev
    ? bindings.d1({ id: devFeedbackDbId, name: devFeedbackDbName })
    : bindings.d1({ id: PROD_FEEDBACK_DB_ID, name: PROD_FEEDBACK_DB_NAME });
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
      // Production binds apex and www for both voxels.world and voxelwright.world (301-redirected); dev binds dev.voxels.world.
      domains: dev
        ? ["dev.voxels.world"]
        : ["voxels.world", "www.voxels.world", "voxelwright.world", "www.voxelwright.world"],
      assets: {
        htmlHandling: "auto-trailing-slash",
        notFoundHandling: "404-page",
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
  if (mode === "studio") {
    // studio.voxelwright.world (deploy/studio.mjs): static assets only, so no Worker code runs and nothing counts
    // against the Free plan's daily requests. _headers and _redirects come from the assembled folder.
    return {
      worker: {
        name: "voxelwright-studio",
        compatibilityDate: "2026-11-13",
        observability: { enabled: true },
        workersDev: false,
        domains: ["studio.voxelwright.world"],
        assets: { htmlHandling: "auto-trailing-slash", notFoundHandling: "404-page" },
      },
    };
  }
  if (mode === "audio") {
    return {
      worker: {
        name: "voxelwright-audio",
        compatibilityDate: "2026-11-13",
        observability: { enabled: true },
        workersDev: false,
        domains: ["audio.voxelwright.world"],
        assets: {
          htmlHandling: "auto-trailing-slash",
          notFoundHandling: "none",
          runWorkerFirst: ["/auth/*", "/api/*", "/audio/*", "/staging/*", "/mcp"],
        },
        entrypoint: "./audio-worker.mjs",
        env: { ASSETS: bindings.assets() },
      },
    };
  }
  const feedbackR2 = process.env.FEEDBACK_R2 === "on" || process.env.FEEDBACK_STORAGE === "on";
  if (mode === "world" || mode === "world-dev") {
    return buildWorldWorker({ dev: mode === "world-dev", feedbackR2 });
  }
  const negotiate = site.negotiateMarkdown;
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
        notFoundHandling: "404-page",
        // With negotiateMarkdown off, zahynailo.dev is assets-only: no Worker code runs and static assets never count against Worker requests.
        ...(negotiate ? { runWorkerFirst: PAGE_ROUTE_PATTERNS } : {}),
      },
      ...(negotiate ? { entrypoint: "../site/src/worker.mjs", env: { ASSETS: bindings.assets() } } : {}),
    },
  };
});
