import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@soirepo/contracts": path.resolve(__dirname, "packages/contracts/src/index.ts"),
      "@soirepo/rights": path.resolve(__dirname, "packages/rights/src/index.ts"),
      "@soirepo/source": path.resolve(__dirname, "packages/source/src/index.ts"),
      "@soirepo/scanners": path.resolve(__dirname, "packages/scanners/src/index.ts"),
      "@soirepo/policy": path.resolve(__dirname, "packages/policy/src/index.ts"),
      "@soirepo/review": path.resolve(__dirname, "packages/review/src/index.ts"),
      "@soirepo/reports": path.resolve(__dirname, "packages/reports/src/index.ts"),
      "@soirepo/intake": path.resolve(__dirname, "packages/intake/src/index.ts"),
      "@soirepo/notifications": path.resolve(__dirname, "packages/notifications/src/index.ts"),
      "@soirepo/registry": path.resolve(__dirname, "packages/registry/src/index.ts"),
      "@soirepo/execution": path.resolve(__dirname, "packages/execution/src/index.ts"),
      "@soirepo/profile-repository": path.resolve(__dirname, "packages/profiles/repository/src/index.ts"),
      "@soirepo/profile-mcp": path.resolve(__dirname, "packages/profiles/mcp/src/index.ts"),
      "@soirepo/watch": path.resolve(__dirname, "packages/watch/src/index.ts"),
      "@soirepo/action": path.resolve(__dirname, "packages/action/src/index.ts"),
      "@soirepo/sdk": path.resolve(__dirname, "packages/sdk/src/index.ts"),
      "@soirepo/tenants": path.resolve(__dirname, "packages/tenants/src/index.ts"),
      "@soirepo/mcp-server": path.resolve(__dirname, "apps/mcp/src/index.ts"),
      "@soirepo/video": path.resolve(__dirname, "packages/video/src/index.ts"),
      "@soirepo/storage": path.resolve(__dirname, "packages/storage/src/index.ts"),
      "@soirepo/daily": path.resolve(__dirname, "packages/daily/src/index.ts"),
      "@soirepo/renderer-lumreels": path.resolve(__dirname, "renderers/lumreels/src/index.ts"),
      "@soirepo/renderer-explainer": path.resolve(__dirname, "renderers/explainer-video/src/index.ts"),
      "@soirepo/media-worker": path.resolve(__dirname, "apps/media-worker/src/index.ts"),
      "@soirepo/worker": path.resolve(__dirname, "apps/worker/src/index.ts")
    }
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000
  }
});
