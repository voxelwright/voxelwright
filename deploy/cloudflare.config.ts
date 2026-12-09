// Default mode builds zahynailo.dev as an assets-only Worker (personal page + blog; no Worker code runs),
// unless site/site.config.mjs sets negotiateMarkdown: true, in which case site/src/worker.mjs answers
// `Accept: text/markdown` on page routes.
// World mode builds voxelwright.world with world-worker.mjs for /releases/*, /bay/* and /weather.
// Studio mode builds studio.voxelwright.world from dist-studio (static assets only).
// Audio mode builds audio.voxelwright.world with audio-worker.mjs for /auth/*, /api/*, /audio/*, /staging/* and /mcp.
// Docs: https://developers.cloudflare.com/cf/projects/cloudflare-config/index.md
import { bindings, defineConfig } from "cf/config";
import site from "../site/site.config.mjs";
import { PAGE_ROUTE_PATTERNS } from "../site/lib/paths.mjs";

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
  const world = mode === "world";
  const negotiate = !world && site.negotiateMarkdown;
  const feedbackR2 = process.env.FEEDBACK_R2 === "on" || process.env.FEEDBACK_STORAGE === "on";
  return {
    worker: {
      name: world ? "voxelwright" : "zahynailo",
      compatibilityDate: "2026-11-13",
      // Every tile is a world request and Workers Logs bills by volume, so it logs one request in twenty (#1090).
      observability: { enabled: true, ...(world ? { headSamplingRate: 0.05 } : {}) },
      // Each Worker answers only at its own domains: no *.workers.dev copy without the zones' rules in front.
      workersDev: false,
      // Each target binds apex and www. Both zones redirect www to the apex; zahynailo.dev also redirects old realm query links.
      // voxelwright.world 301-redirects to voxels.world, so keep all four bound so triggers stay intact.
      domains: world
        ? ["voxels.world", "www.voxels.world", "voxelwright.world", "www.voxelwright.world"]
        : ["zahynailo.dev", "www.zahynailo.dev"],
      assets: {
        htmlHandling: "auto-trailing-slash",
        notFoundHandling: "404-page",
        // Only the world target (or zahynailo.dev with negotiateMarkdown: true) runs Worker code (each call counts
        // against the Free plan's 100,000 requests a day).
        // /releases/ is the city's pinned release; /bay/ the road's marks and landmarks; /weather San Francisco's weather now;
        // /api/feedback & /api/admin/* community pin-reporting and Access-gated hotspot triage.
        ...(world ? { runWorkerFirst: ["/releases/*", "/bay/*", "/weather", "/api/feedback", "/api/admin/*"] } : negotiate ? { runWorkerFirst: PAGE_ROUTE_PATTERNS } : {}),
      },
      // With negotiateMarkdown off, zahynailo.dev is assets-only: no Worker code runs and static assets never count against Worker requests.
      ...(world
        ? {
            entrypoint: "./world-worker.mjs",
            env: {
              ASSETS: bindings.assets(),
              FEEDBACK_DB: bindings.d1({ id: "3b394a2f-5733-4822-bc01-3be5bfc7e57d", name: "voxelwright-feedback" }),
              AI: bindings.ai(),
              // Five feedback reports a minute from one address, counted per Cloudflare location (feedback-store.mjs
              // also bounds the whole day's). `namespace` is any integer not used by another limiter in the account.
              FEEDBACK_LIMITER: bindings.rateLimit({ namespace: "1090", simple: { limit: 5, period: 60 } }),
              // R2 requires one-time Dashboard activation on the Cloudflare account; enable FEEDBACK_R2=on once active.
              ...(feedbackR2 ? { FEEDBACK_R2: bindings.r2({ name: "voxelwright-feedback" }) } : {}),
            },
          }
        : negotiate
          ? { entrypoint: "../site/src/worker.mjs", env: { ASSETS: bindings.assets() } }
          : {}),
    },
  };
});
