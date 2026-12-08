#!/usr/bin/env node
/**
 * Bundle a stdio server's built entry, `dist/index.js`, into one file, `dist/bundle/index.js`.
 *
 * Why: start-up was spent opening files, not running code. On this workspace's Windows hosts an
 * on-access scanner costs 1–7 ms per file open, every time, and an unbundled server loads 180–670
 * modules plus a package.json lookup for most of them: `initialize` answered after 7.5–45 s, past the
 * client's 30 s connect timeout. The same servers bundled answer in 0.5–1.7 s under the same load
 * (MCP-ISSUE-139). codebase-index-mcp does the same with its own scripts/bundle.mjs (MCP-ISSUE-124),
 * which also bundles its worker scripts; this one is for servers with one entry and no workers.
 *
 * The bundle stays inside the server's own `dist/`, so anything it still resolves at run time — an
 * external, an optional `require` the bundler left alone, a file read relative to `import.meta.url`
 * (observe-mcp's `../../docs/service-catalog.json`) — resolves from the same package as before:
 * `dist/bundle/` is as deep as `dist/tools/`.
 *
 * The unbundled `dist/` stays: tests and smoke scripts import it by path. The manifest's `entry` names
 * the bundle, so that is what the installer registers and what `contracts:check` boots.
 *
 * esbuild comes from the server's own node_modules (it arrives there with tsx, a devDependency of every
 * server).
 *
 * Usage, from a server directory after `tsc` (its `npm run build` runs both):
 *   node ../scripts/bundle-server.mjs [--quiet]
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Optional native or platform-only packages that must stay a run-time `require`, if present. */
export const EXTERNAL = ["pg-native"];

// Bundled CommonJS calls `require` for Node built-ins; an ESM file has none, so give it one.
const BANNER = 'import { createRequire as __bundleCreateRequire } from "node:module";\nconst require = __bundleCreateRequire(import.meta.url);';

/** Paths for the server in `serverDir`: the tsc entry and the bundle that replaces it. */
export function bundlePaths(serverDir) {
  const dist = path.join(serverDir, "dist");
  return { entry: path.join(dist, "index.js"), bundleDir: path.join(dist, "bundle"), outfile: path.join(dist, "bundle", "index.js") };
}

async function loadEsbuild(serverDir) {
  let resolved;
  try {
    resolved = createRequire(path.join(serverDir, "package.json")).resolve("esbuild");
  } catch {
    throw new Error(`bundle-server: esbuild is not installed for ${path.basename(serverDir)} — run npm install in that server`);
  }
  return import(pathToFileURL(resolved).href);
}

/** Bundle `serverDir`'s dist/index.js into dist/bundle/index.js. Returns { outfile, bytes, modules }. */
export async function bundleServer(serverDir, { quiet = false } = {}) {
  const { entry, bundleDir, outfile } = bundlePaths(serverDir);
  if (!fs.existsSync(entry)) throw new Error(`bundle-server: ${path.relative(serverDir, entry)} is missing — run tsc first (npm run build)`);
  const { build } = await loadEsbuild(serverDir);
  fs.rmSync(bundleDir, { recursive: true, force: true });
  const result = await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: EXTERNAL,
    banner: { js: BANNER },
    logLevel: "warning",
    metafile: true
  });
  const [meta] = Object.values(result.metafile.outputs);
  const summary = { outfile, bytes: meta.bytes, modules: Object.keys(meta.inputs).length };
  if (!quiet) {
    process.stdout.write(`bundle: ${path.basename(serverDir)}/dist/bundle/index.js ${(summary.bytes / 1024).toFixed(0)} KiB, ${summary.modules} modules\n`);
  }
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bundleServer(process.cwd(), { quiet: process.argv.includes("--quiet") }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
