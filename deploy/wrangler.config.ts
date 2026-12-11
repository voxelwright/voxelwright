// `cf` builds and deploys through Wrangler, which reads the assets folder here (assemble.mjs / studio.mjs writes it).
// Docs: https://developers.cloudflare.com/cf/projects/index.md#how-cf-runs-your-project
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig(({ mode }) => mode === "redirects" ? {} : ({
  assetsDirectory:
    mode === "world" ? "dist-world"
    : mode === "world-dev" ? "dist-world-dev"
    : mode === "studio" || mode === "studio-dev" ? "dist-studio"
    : "dist",
}));
