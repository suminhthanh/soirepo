import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import tailwindcss from "@tailwindcss/vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = process.env.SOIREPO_SITE_OUT
  ? path.resolve(process.env.SOIREPO_SITE_OUT)
  : "./dist";

export default defineConfig({
  output: "static",
  outDir,
  vite: {
    plugins: [tailwindcss()],
    resolve: {
      alias: {
        "@soirepo/contracts": path.resolve(__dirname, "../../packages/contracts/src/index.ts"),
        "@soirepo/registry": path.resolve(__dirname, "../../packages/registry/src/index.ts")
      }
    }
  }
});
