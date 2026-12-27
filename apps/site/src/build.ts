import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildStaticSite } from "./index.js";

const siteRoot = path.resolve(process.cwd(), "apps/site");
const registryDir = path.resolve(process.env.SOIREPO_REGISTRY_DIR ?? process.cwd());
const outDir = path.resolve(process.env.SOIREPO_SITE_OUT ?? path.join(siteRoot, "dist"));

const astroBin = path.join(siteRoot, "node_modules/.bin/astro");
const pagefindBin = path.join(siteRoot, "node_modules/.bin/pagefind");

// Clean previous build output so withdrawn/suppressed static artifacts never linger on disk
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 1. Build Tailwind CSS + Astro static HTML pages
execFileSync(astroBin, ["build"], {
  cwd: siteRoot,
  env: {
    ...process.env,
    SOIREPO_REGISTRY_DIR: registryDir,
    SOIREPO_SITE_OUT: outDir
  },
  stdio: "pipe"
});

// 2. Emit API v1 JSON, paginated shards, owner/repo aliases, history, and SVG badges
const apiResult = buildStaticSite({ registryDir, outDir, skipHtml: true });

// Ensure /410.html exists alongside /410/index.html for Cloudflare Pages / edge error routing
const page410Dir = path.join(outDir, "410/index.html");
if (fs.existsSync(page410Dir) && !fs.existsSync(path.join(outDir, "410.html"))) {
  fs.copyFileSync(page410Dir, path.join(outDir, "410.html"));
}

// 3. Build Pagefind full-text search index over generated HTML
execFileSync(pagefindBin, ["--site", outDir, "--quiet"], {
  cwd: siteRoot,
  stdio: "pipe"
});

// Count generated HTML pages
function countHtmlFiles(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countHtmlFiles(full);
    else if (entry.isFile() && entry.name.endsWith(".html")) count++;
  }
  return count;
}

const htmlPages = countHtmlFiles(outDir);
const pagefindReady = fs.existsSync(path.join(outDir, "pagefind/pagefind.js"));

process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      framework: "astro+tailwind+pagefind",
      outDir,
      pages_generated: htmlPages,
      api_files_generated: apiResult.api_files_generated,
      shards_generated: apiResult.shards_generated,
      pagefind_indexed: pagefindReady,
      suppression_version: apiResult.suppression_version
    },
    null,
    2
  ) + "\n"
);
