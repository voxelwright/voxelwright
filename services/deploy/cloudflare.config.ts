// Default mode builds zahynailo.dev (personal page + blog): static files, with zahynailo-worker.mjs answering the
// blog's pages, its posts' files and the owner's editor. site/site.config.mjs negotiateMarkdown: true adds every page route, for
// `Accept: text/markdown`.
// World mode builds voxels.world with world-worker.mjs for /releases/*, /bay/*, /weather, and /api/*.
// World-dev mode builds dev.voxels.world (voxelwright-dev) with the same Worker entrypoint, its own feedback D1 and, by default, no prod D1/R2.
// Studio and studio-dev serve the hub, podium, finishes and audio under /studio on the world hosts.
// Redirects mode serves the legacy game, studio and audio domains without assets.
// Docs: https://developers.cloudflare.com/cf/projects/cloudflare-config/index.md
import { bindings, defineConfig, triggers } from "cf/config";
import { AUDIO_WORKER_ROUTES, LEGACY_WORLD_HOSTS, STUDIO_PREFIX } from "./public-routes.mjs";
import site from "../site/site.config.mjs";
import { PAGE_ROUTE_PATTERNS } from "../site/lib/paths.mjs";
import { feedbackDbFor } from "./feedback-db.mjs";
import { BLOG_DB, BLOG_MEDIA } from "./blog-db.mjs";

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
        runWorkerFirst: ["/releases/*", "/bay/*", "!/releases/*.br", "!/bay/*.br", "/weather", "/api/feedback", "/api/feedback/*", "/api/admin/*"],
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
  // Named so the owner's pages can never be a file's. The rest of the blog needs no rule: the build holds no post and no
  // page of it, so those addresses are misses, which run the Worker. A rule over /blog/ would take the site's own files
  // too, and one that leaves out their folders would keep a gone file's 404 from the Worker (#2432).
  const editor = ["/blog/drafts", "/blog/drafts/*", "/blog/edit", "/blog/edit/*", "/blog/api/*"];
  const runWorkerFirst = [...editor, ...(negotiate ? PAGE_ROUTE_PATTERNS : [])];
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
        // A miss runs the Worker: the blog's pages and its posts' files, from the store (zahynailo-worker.mjs), or a 404
        // no browser keeps (not-found.mjs, #2432).
        notFoundHandling: "none",
        // The front page and the site's own files stay free static assets.
        runWorkerFirst,
      },
      entrypoint: "./zahynailo-entry.mjs",
      // The post store (blog-store.mjs). publish.sh stops before a deploy while its database has no id (blog-db.mjs).
      env: { ASSETS: bindings.assets(), BLOG_DB: bindings.d1(BLOG_DB.id ? BLOG_DB : { name: BLOG_DB.name }), BLOG_MEDIA: bindings.r2(BLOG_MEDIA) },
      // Copies of published posts that GitHub missed (blog-backup.mjs).
      triggers: [triggers.scheduled({ schedule: "17 * * * *" })],
    },
  };
});
