/**
 * Boot each bundled stdio server — the manifest entry `dist/bundle/index.js`, built by
 * scripts/bundle-server.mjs — the way a client does, and check what can break in a bundle that compiled:
 *
 *   1. the bundle exists once the server is built, and is not older than the tsc output it bundles
 *   2. initialize answers with serverInfo.version, inside the client's connect timeout
 *   3. tools/list names the same tools as the committed contract (contracts/<key>.json)
 *   4. the module-relative files a server reads still resolve from dist/bundle/ (observe-mcp's catalog)
 *   5. clean shutdown
 *
 * codebase-index-mcp has its own harness for its bundle (codebase-index-mcp/scripts/test/test-bundle-boot.mjs).
 *
 * The servers run on placeholder config in a minimal environment — PATH and the OS basics only — so no
 * real connection string, token or password reaches them, and none connects anywhere: start-up only
 * parses config. A server without its bundle is skipped with a message (test:scripts runs before
 * build:servers in verify:all; contracts:check boots the manifest entry and fails on a missing bundle).
 * A bundle older than its tsc output fails: that is a tsc-only build the registration would still run.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SERVERS } from "./lib/manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Claude Code's default MCP connect timeout: past it the session sees the server as failed. */
const CONNECT_TIMEOUT_MS = 30_000;
const OS_ENV = ["PATH", "Path", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP", "USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA"];

/** Files a server reads relative to its own module, as the bundle must still find them: key -> [specifier]. */
const MODULE_RELATIVE_READS = {
  "observe-mcp": ["../../docs/service-catalog.json"] // observe-mcp/src/tools/discovery.ts CATALOG_URL
};

const BUNDLED = SERVERS.filter((s) => s.key !== "codebase-index" && s.entry === "dist/bundle/index.js");

/** Same shapes as scripts/contract-snapshot.mjs placeholderFor: they must parse, and point at nothing real. */
function placeholderFor(name) {
  if (/^SQLSERVER_/.test(name) && /CONNECTION/.test(name)) {
    return "data source=localhost;initial catalog=bundleboot;User Id=bundleboot;Password=bundleboot";
  }
  if (/CONNECTION|_DSN$/.test(name)) return "postgres://bundleboot:bundleboot@localhost:5432/bundleboot";
  if (/_(URL|BASE_URL)$/.test(name)) return "https://bundle-boot.invalid";
  if (/ROOTS$/.test(name)) return ROOT;
  if (/(_PATH|_DB_PATH)$/.test(name)) return path.join(ROOT, "bundle-boot.db");
  if (/(ENABLED|DRY_RUN)/.test(name)) return "false";
  if (/(_MS|_SIZE|_LIMIT|_PAGELEN|_TIMEOUT)$/.test(name)) return "1000";
  return `bundle-boot-${name.toLowerCase()}`;
}

/** OS basics only, plus a placeholder for each required var and the first member of each group. */
function bootEnv(server) {
  const env = {};
  for (const key of OS_ENV) if (process.env[key] !== undefined) env[key] = process.env[key];
  const groups = new Set();
  for (const spec of server.env ?? []) {
    if (spec.name.includes("*")) continue;
    const first = typeof spec.group === "string" && !groups.has(spec.group);
    if (first) groups.add(spec.group);
    if (spec.required === true || first) env[spec.name] = placeholderFor(spec.name);
  }
  return env;
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

for (const server of BUNDLED) {
  const dir = path.join(ROOT, server.dir);
  const bundle = path.join(dir, ...server.entry.split("/"));
  const tscEntry = path.join(dir, "dist", "index.js");

  test(`${server.key}: the bundle boots, answers initialize and lists its contract's tools`, { timeout: 120_000 }, async (t) => {
    if (!fs.existsSync(bundle)) {
      // test:scripts runs before build:servers in verify:all, so a missing bundle is not this test's
      // failure; contracts:check, which boots the manifest entry, fails on it.
      t.skip(`${server.dir}: ${server.entry} is not built — npm run build in ${server.dir} (contracts:check requires it)`);
      return;
    }
    assert.ok(
      fs.statSync(bundle).mtimeMs >= fs.statSync(tscEntry).mtimeMs,
      `${server.dir}: ${server.entry} is older than dist/index.js — a tsc-only build; run npm run build in ${server.dir}`
    );

    const transport = new StdioClientTransport({ command: process.execPath, args: [bundle], cwd: dir, env: bootEnv(server), stderr: "pipe" });
    let stderr = "";
    transport.stderr?.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    const client = new Client({ name: "bundle-boot-test", version: "0.1.0" });
    try {
      const started = Date.now();
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, `${server.key}: initialize`).catch((e) => {
        throw new Error(`${e.message}\n--- server stderr (tail) ---\n${stderr}`);
      });
      t.diagnostic(`initialize answered in ${Date.now() - started} ms`);
      assert.ok(client.getServerVersion()?.version, `${server.key}: initialize returned no serverInfo.version`);

      const { tools } = await withTimeout(client.listTools(), CONNECT_TIMEOUT_MS, `${server.key}: tools/list`);
      const contract = JSON.parse(fs.readFileSync(path.join(ROOT, "contracts", `${server.key}.json`), "utf8"));
      assert.deepEqual(
        tools.map((tool) => tool.name).sort(),
        contract.tools.map((tool) => tool.name).sort(),
        `${server.key}: the bundle's tools differ from contracts/${server.key}.json`
      );
    } finally {
      await client.close().catch(() => {});
    }
  });
}

test("module-relative reads resolve from dist/bundle/ as they did from dist/<folder>/", () => {
  for (const [key, specifiers] of Object.entries(MODULE_RELATIVE_READS)) {
    const server = BUNDLED.find((s) => s.key === key);
    assert.ok(server, `${key} is not bundled — drop it from MODULE_RELATIVE_READS`);
    const bundleUrl = pathToFileURL(path.join(ROOT, server.dir, ...server.entry.split("/")));
    for (const specifier of specifiers) {
      const target = fileURLToPath(new URL(specifier, bundleUrl));
      assert.ok(fs.existsSync(target), `${key}: ${specifier} from ${server.entry} resolves to ${target}, which does not exist`);
    }
  }
});

test("every stdio server but board-mcp is registered by its bundle", () => {
  assert.deepEqual(BUNDLED.map((s) => s.key).sort(), ["bitbucket-mcp", "observe-mcp", "postgres-mcp", "sqlserver-mcp"]);
});
