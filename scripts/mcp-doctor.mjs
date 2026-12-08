#!/usr/bin/env node

/**
 * Health report for every MCP server in the workspace.
 *
 * Per server, checks:
 *   [build]  dist/index.js exists
 *   [config] registered in a detected agent — at user scope, or at Claude Code's local scope / in a
 *            repo's .mcp.json (the scope found is named) — args path matches the built entry
 *   [scope]  a repo-bound server (manifest `repoBound`) registered at user scope: a WARN, since its
 *            tools then reach every project
 *   [env]    required / group env keys are PRESENT (keys only — never prints values)
 *   [skill]  operational skill installed — in ~/.claude/skills/<key>/ + .claude/skills/<key>/, or in
 *            a repo's .claude/skills/<key>/ (named) — and identical to what the template + manifest
 *            render today (a stale copy is a WARN). A project placement is reported, never "missing".
 *   [start]  server spawns and responds to `initialize`
 *   [http]   an http registration (R4, `install-mcp --transport http`): the URL is loopback, the
 *            port answers 401 without the token and `initialize` with it. Its env is read from the
 *            served process's env file (~/.claude/mcp/http/<key>.env.json), not from the entry.
 *
 * Then, once for the workspace: rendered server skills under ~/.claude/skills/ or .claude/skills/
 * whose key the manifest no longer declares (a renamed or removed server) — a WARN, never a FAIL.
 *
 * A server registered several times under environment-suffixed keys (`<key>-<suffix>`) is a
 * supported setup, not a misconfiguration. Every instance is named in the [config] line, and
 * [env] and [start] run once per instance, because each carries its own credentials.
 *
 * Usage: node scripts/mcp-doctor.mjs [--server <key>] [--skip-start] [--repo <path>]
 */

import fs from "node:fs";
import path from "node:path";
import { SERVERS, serverDirPath, serverEntryPath, deprecatedEnvInUse, evaluateEnv, evaluateEnvValues, missingToolsMessage } from "./lib/manifest.mjs";
import { staleTargets } from "./lib/generate.mjs";
import { toConfigPath } from "./lib/jsonc.mjs";
import { detectAgents, entrySuffixes, readServerEntries } from "./lib/agents.mjs";
import { verifyServer } from "./lib/verify.mjs";
import { skillPaths, skillStatus, findOrphanedSkills } from "./lib/skills.mjs";
import { candidateRepos, findPlacements, repoBoundValue } from "./lib/placement.mjs";
import { findMissingEnvPaths } from "./lib/envPaths.mjs";
import { parseArgs, resolveServers } from "./lib/cli.mjs";
import { findStaleRunningServers } from "./lib/runningServers.mjs";
import { C, log, section, banner, ok, warn, err, info } from "./lib/log.mjs";
import { currentDeploy, defaultEnvFile, deployCheck, httpEnvNames, readEnvFile, readRestartRecords, restartLogFile, restartsCheck, runningDeploy, taskName } from "./serve-http.mjs";
import { checkTaskWritable } from "./lib/taskAcl.mjs";

const ARGS = parseArgs(process.argv.slice(2), { skipStart: ["--skip-start"] }, { repo: ["--repo"] });
const selected = () => resolveServers(ARGS.servers, { allowAllDefault: true });

const MARK = { pass: `${C.green}PASS${C.reset}`, warn: `${C.yellow}WARN${C.reset}`, fail: `${C.red}FAIL${C.reset}` };

/**
 * Compiled modules in `dist/` with no corresponding source file (backlog B-12).
 *
 * `tsc` does not prune. Rename or move a source file and the old `.js` stays behind, loadable and
 * importable — during S-41 that produced a probe reporting "identical" while it was running the
 * *previous* build. Three documents warn about this in prose; nothing detected it.
 *
 * A warning rather than a failure, and a warning on the doctor rather than a clean build on every
 * `npm run build`: a stale module only matters when something still imports it by path, and paying
 * a full rebuild on every compile to prevent an occasional trap is the wrong trade.
 *
 * Returns `null` when there is no `dist/` at all (the `build` check above already reports that),
 * and paths relative to `dist/`. Only `.js` is considered — `.d.ts` and `.map` orphans are
 * harmless because nothing loads them at runtime.
 */
function findOrphanedDistModules(server) {
  const serverRoot = serverDirPath(server);
  const distRoot = path.join(serverRoot, "dist");
  const srcRoot = path.join(serverRoot, "src");
  if (!fs.existsSync(distRoot) || !fs.existsSync(srcRoot)) return null;

  const orphans = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        // dist/bundle/ is the esbuild bundle of the whole server (scripts/bundle-server.mjs), not a tsc
        // twin of a source file: it has no source of its own by design.
        if (dir === distRoot && item.name === "bundle") continue;
        walk(full);
        continue;
      }
      if (!item.name.endsWith(".js")) continue;
      const relative = path.relative(distRoot, full);
      const base = relative.slice(0, -".js".length);
      // A `.js` may come from a `.ts` or, for the odd hand-written helper, a `.js` of its own.
      const hasSource = [".ts", ".tsx", ".js"].some((ext) =>
        fs.existsSync(path.join(srcRoot, `${base}${ext}`))
      );
      if (!hasSource) orphans.push(relative.split(path.sep).join("/"));
    }
  };
  walk(distRoot);
  return orphans.sort();
}

const isHttp = (inst) => inst.entry?.type === "http";

/** An instance's env: the entry's own, or for an http registration the served process's env file. */
function envOf(server, inst) {
  if (!isHttp(inst)) return inst.entry.env || inst.entry.environment || {};
  try {
    return readEnvFile(defaultEnvFile(server)) ?? {};
  } catch {
    return {};
  }
}

/**
 * Probe a served http registration. Never prints the token: the verdict names status codes only.
 * 401 without the token proves something of ours is listening (the gate runs before routing);
 * `initialize` with it proves it is an MCP server answering this registration's token.
 */
async function probeHttp(entry, expectedName) {
  let url;
  try {
    url = new URL(entry.url);
  } catch {
    return ["fail", "url is not a URL"];
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return ["fail", `${url.hostname} is not loopback`];
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const body = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mcp-doctor", version: "0" } }
  });
  const post = (extra) => fetch(url, { method: "POST", headers: { ...headers, ...extra }, body, signal: AbortSignal.timeout(5_000) });
  try {
    const anonymous = await post({});
    await anonymous.body?.cancel();
    if (anonymous.status !== 401) return ["fail", `port ${url.port} answered ${anonymous.status} without a token (expected 401)`];
    const authed = await post(entry.headers ?? {});
    const text = await authed.text();
    if (authed.status !== 200 || !text.includes("serverInfo")) {
      return ["fail", `port ${url.port} answered ${authed.status} to initialize with the registered token`];
    }
    const sessionId = authed.headers.get("mcp-session-id");
    if (sessionId) {
      await fetch(url, { method: "DELETE", headers: { ...(entry.headers ?? {}), "mcp-session-id": sessionId }, signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
    }
    const named = text.includes(`"name":"${expectedName}"`);
    return [named ? "pass" : "warn", `port ${url.port}: 401 without the token, initialize answered${named ? "" : ` (server name is not ${expectedName})`}`];
  } catch (e) {
    return ["fail", `port ${url.port} not answering (${e.name === "TimeoutError" ? "timeout" : e.cause?.code ?? e.message})`];
  }
}

async function checkServer(server, agents) {
  const checks = [];
  const fix = [];

  // tools — a server registered before its contract was snapshotted advertises nothing. The
  // manifest no longer throws on import for that (so the snapshotter can run), which makes this
  // the doctor's job to report.
  if (server.tools.length === 0) {
    checks.push(["tools", "fail", missingToolsMessage(server.key)]);
    fix.push(`npm run contracts:update -- --server ${server.key} && npm run generate:all`);
  } else {
    checks.push(["tools", "pass", `${server.tools.length} tools in the generated list`]);
  }

  // build
  const entry = serverEntryPath(server);
  if (fs.existsSync(entry)) checks.push(["build", "pass", `${server.entry} present`]);
  else { checks.push(["build", "fail", "not built"]); fix.push(`cd ${server.dir} && npm run build`); }

  // stale dist (backlog B-12)
  const orphans = findOrphanedDistModules(server);
  if (orphans === null) {
    checks.push(["dist", "warn", "skipped (no dist/ to inspect)"]);
  } else if (orphans.length === 0) {
    checks.push(["dist", "pass", "every dist/*.js has a matching source file"]);
  } else {
    const shown = orphans.slice(0, 5).join(", ");
    const more = orphans.length > 5 ? ` (+${orphans.length - 5} more)` : "";
    checks.push(["dist", "warn", `stale build output: ${shown}${more}`]);
    fix.push(`cd ${server.dir} && rm -rf dist && npm run build`);
  }

  // A live server still running an older build than dist/.
  //
  // The `start` check below spawns a fresh process, so it can only ever confirm that the build on
  // disk works — never that the process the agent is talking to shares it. That blind spot hid a
  // total indexing failure on 2026-08-03; see scripts/lib/runningServers.mjs.
  const staleProcs = findStaleRunningServers(entry, path.join(serverDirPath(server), "dist"));
  if (staleProcs === null) {
    checks.push(["running", "pass", "no build to compare, or process list unavailable"]);
  } else if (staleProcs.length === 0) {
    checks.push(["running", "pass", "no live server is older than dist/"]);
  } else {
    // Expect this after any `npm run build` / `verify:all`, which rewrites every dist file whether
    // or not its content changed — mtime is all we have, since nothing records what the running
    // process loaded. Harmless when the rebuild was a no-op; a total failure when a module moved,
    // which is why it warns rather than staying silent. Never fatal: exit code is unaffected.
    const detail = staleProcs
      .map((p) => `pid ${p.pid} (+${Math.round(p.behindMs / 60_000)} min)`)
      .join(", ");
    checks.push([
      "running",
      "warn",
      `${staleProcs.length} live server(s) started before the current build: ${detail}. ` +
        "Harmless if nothing moved; stale modules if a file was renamed or relocated."
    ]);
    fix.push(`restart the ${server.key} MCP server (/mcp in Claude Code) if you have renamed or moved a module since it started`);
  }

  // config (across all detected agents)
  //
  // A server may be registered more than once: the same build against different backends, under
  // environment-suffixed keys. Each instance carries its own credentials, so env and start are
  // checked per instance below rather than once for the server.
  const entryNorm = toConfigPath(entry);
  let instances = [];
  let agentName = null;
  for (const agent of agents) {
    const found = readServerEntries(agent, server.key);
    if (found.length) { instances = found; agentName = agent.name; break; }
  }
  // Local scope (Claude Code projects[...]) and repo .mcp.json registrations. A server moved there
  // on purpose is installed, not missing — report the scope it was found at.
  const placements = findPlacements(server, { agents, repos: candidateRepos(server, agents, ARGS.repo ? [ARGS.repo] : []) });
  const scoped = placements.registrations.filter((r) => r.scope !== "user");
  const scopedLabel = scoped.map((r) => `${r.scope} scope (${toConfigPath(r.repo)})`).join(", ");
  if (instances.length === 0 && scoped.length > 0) {
    instances = scoped.map((r) => ({ name: `${server.key} [${r.scope}]`, entry: r.entry, suffixed: false, scoped: true }));
    agentName = "Claude Code";
  }
  if (server.repoBound && placements.registrations.some((r) => r.scope === "user")) {
    const repo = repoBoundValue(server, placements.registrations.map((r) => r.entry)) ?? "<repo>";
    checks.push(["scope", "warn", `repo-bound (${server.repoBound.envVar}) but registered at user scope — its tools reach every project`]);
    fix.push(`node scripts/install-mcp.mjs --server ${server.key} --scope local --skill project --repo "${repo}"`);
  }
  if (instances.length === 0) {
    checks.push(["config", "warn", "not registered in any detected agent or scope"]);
    fix.push(`node scripts/install-mcp.mjs --server ${server.key}`);
  } else {
    // Windows paths are case-insensitive and drive-letter casing is not stable,
    // so compare case-insensitively after normalizing slashes.
    const mismatched = instances.filter((i) => {
      if (isHttp(i)) return false; // a URL, not a path: checked under [http]
      const args = i.entry.args || i.entry.command; // opencode uses command[]
      const argsStr = Array.isArray(args) ? args.join(" ") : String(args);
      return !argsStr.replace(/\\/g, "/").toLowerCase().includes(entryNorm.toLowerCase());
    });
    // Instances are named, never just counted — see readServerEntries().
    const label = instances[0].scoped
      ? `registered in ${agentName} at ${scopedLabel}`
      : (instances.length === 1 && !instances[0].suffixed
        ? `registered in ${agentName}`
        : `registered in ${agentName} as ${instances.map((i) => i.name).join(", ")}`) + (scoped.length ? `; also at ${scopedLabel}` : "");
    if (mismatched.length === 0) {
      checks.push(["config", "pass", label]);
    } else {
      checks.push(["config", "warn",
        `${label} — args path differs from built entry for: ${mismatched.map((i) => i.name).join(", ")}`]);
      // mcp:update re-points a path that is this server's entry elsewhere, or the dist/index.js it was
      // registered by before its bundle, and keeps env; anything else needs the installer.
      const suffixes = entrySuffixes(server.dir, server.entry).map((s) => `/${s.toLowerCase()}`);
      const updatable = mismatched.every((i) => {
        const args = i.entry.args || i.entry.command;
        return (Array.isArray(args) ? args : [args]).some((a) => suffixes.some((s) => String(a).replace(/\\/g, "/").toLowerCase().endsWith(s)));
      });
      fix.push(updatable
        ? `npm run mcp:update -- --server ${server.key}   (re-points the path, keeps env)`
        : `re-run installer to fix args path for ${server.key}`);
    }
  }

  // env (keys only, from whichever config we found — never print values).
  // Uses the same predicate as the installer (manifest.evaluateEnv).
  if (instances.length === 0) {
    checks.push(["env", "warn", "skipped (no config)"]);
  } else {
    for (const inst of instances) {
      const envObj = envOf(server, inst);
      const presentKeys = Object.keys(envObj).filter((k) => envObj[k] !== "" && envObj[k] != null);
      const { missingRequired, unsatisfiedGroups } = evaluateEnv(server, presentKeys);
      const scope = instances.length === 1 ? "env" : `env ${inst.name}`;
      if (missingRequired.length || unsatisfiedGroups.length) {
        const parts = [];
        if (missingRequired.length) parts.push(`missing: ${missingRequired.join(", ")}`);
        if (unsatisfiedGroups.length) parts.push(`no value for group(s): ${unsatisfiedGroups.join(", ")}`);
        checks.push([scope, "warn", parts.join("; ")]);
      } else {
        checks.push([scope, "pass", "required env keys present"]);
      }

      // A former name still works — evaluateEnv counts it as present — so nothing else would say it
      // is on its way out. Names only; the values are never read here.
      const deprecated = deprecatedEnvInUse(server, presentKeys);
      if (deprecated.length > 0) {
        const deprecatedScope = instances.length === 1 ? "env names" : `env names ${inst.name}`;
        checks.push([deprecatedScope, "warn", `deprecated: ${deprecated.map((d) => `${d.legacy} → ${d.canonical}`).join(", ")}`]);
        fix.push(`rename the deprecated env keys in ${inst.name} (the old names still work for now)`);
      }

      // Presence was being treated as sufficient. It is not: a config whose keys are all correct and
      // whose VALUES are wrong passed every check here, which is how an install that narrowed
      // CODEBASE_INDEX_ALLOWED_ROOTS and switched the docs lane off was reported healthy.
      //
      // Findings name the variable and the expected shape, never the value — so this stays safe to run
      // over an entry holding tokens, and the "never prints secrets" guarantee in this file's header
      // still holds.
      const shape = evaluateEnvValues(server, envObj);
      const valueScope = instances.length === 1 ? "env values" : `env values ${inst.name}`;

      // The filesystem half, which the manifest deliberately does not do (it is imported by the
      // generators and has no fs access). In `lib/envPaths.mjs` so it is testable — a doctor check that
      // silently does nothing still prints PASS, which is the exact failure mode this work exists to fix.
      const pathProblems = findMissingEnvPaths(server, envObj);

      const allProblems = [...shape.map((f) => `${f.name}: ${f.problem}`), ...pathProblems];
      if (allProblems.length > 0) {
        checks.push([valueScope, "warn", allProblems.join("; ")]);
        fix.push(`review ${inst.name} env values (see .env.example)`);
      } else {
        checks.push([valueScope, "pass", "configured values have the expected shape"]);
      }
    }
  }

  // skill
  // Both copies, and their CONTENT: a copy rendered from an older template or manifest still exists
  // and still loads, so a presence check reported a skill describing renamed tools as healthy.
  {
    const paths = skillPaths(server.key);
    const projectSkills = placements.skills.filter((s) => s.scope === "project");
    let status;
    let projectStatus = [];
    try {
      status = { global: skillStatus(server, paths.global), project: skillStatus(server, paths.project) };
      projectStatus = projectSkills.map((s) => ({ file: s.file, status: skillStatus(server, s.file) }));
    } catch (e) {
      status = null;
      checks.push(["skill", "fail", `template does not render: ${e.message}`]);
    }
    if (status && projectSkills.length > 0) {
      // Placed in a repo on purpose: the user-tier copies are not expected, and their absence is
      // not "missing". Name every copy found and whether it is current.
      const userTier = [status.global !== "missing" && `~/.claude/skills (${status.global})`, status.project !== "missing" && `workspace .claude/skills (${status.project})`].filter(Boolean);
      const parts = projectStatus.map((p) => `project ${toConfigPath(p.file)} (${p.status})`).concat(userTier);
      const stale = projectStatus.some((p) => p.status === "stale") || status.global === "stale" || status.project === "stale";
      checks.push(["skill", stale ? "warn" : "pass", `installed at ${parts.join(", ")}`]);
      if (stale) fix.push(`npm run mcp:update -- --server ${server.key}   # re-renders the skill where it is`);
    } else if (status) {
      const where = (s) => [status.global === s && "~/.claude/skills", status.project === s && ".claude/skills"].filter(Boolean).join(" + ");
      if (status.global === "current" && status.project === "current") {
        checks.push(["skill", "pass", "installed and current (~/.claude/skills + .claude/skills)"]);
      } else {
        const parts = [];
        if (where("stale")) parts.push(`stale vs template: ${where("stale")}`);
        if (where("missing")) parts.push(`not installed: ${where("missing")}`);
        checks.push(["skill", "warn", parts.join("; ")]);
        fix.push(`npm run mcp:update -- --server ${server.key}   # re-renders the skill`);
      }
    }
  }

  // generated (S-35/S-36) — .env.example and the README's generated blocks are rendered from the
  // manifest, so a mismatch means someone edited the output instead of the source. A warning, not
  // a failure: stale documentation does not stop the server from working, and the doctor's job is
  // to report the state of the installation rather than to gate on it.
  const owned = staleTargets().filter((t) => t.file.startsWith(serverDirPath(server) + path.sep));
  if (owned.length === 0) {
    checks.push(["generated", "pass", ".env.example + README blocks match the manifest"]);
  } else {
    const names = owned.map((t) => path.basename(t.file)).join(", ");
    checks.push(["generated", "warn", `stale: ${names}`]);
    fix.push("npm run generate:all   # then commit the result");
  }

  // http (R4)
  for (const inst of instances.filter(isHttp)) {
    const [status, msg] = await probeHttp(inst.entry, server.dir);
    checks.push([instances.length === 1 ? "http" : `http ${inst.name}`, status, msg]);
    if (status !== "pass") fix.push(`node scripts/serve-http.mjs --server ${server.key}   # or: schtasks /Run /TN "mcp-local\\${server.key}-http"`);
  }

  // V-A: which deploy copy the served process runs (HEAD, dirty flag, copy integrity hash — recomputed, a
  // mismatch fails), and whether a newer one waits for --restart.
  if (instances.some(isHttp)) {
    const [status, msg] = deployCheck(currentDeploy(server), runningDeploy(server));
    checks.push(["deploy", status, msg]);
    if (status !== "pass") fix.push(`node scripts/serve-http.mjs --server ${server.key} --restart`);
    // MCP-ISSUE-115: the supervisor's respawns (time, pid, exit code/signal), last five.
    const [rStatus, rMsg] = restartsCheck(readRestartRecords(restartLogFile(server), { last: 50 }));
    checks.push(["restarts", rStatus, rMsg]);
    if (rStatus === "fail") fix.push(`node scripts/serve-http.mjs --server ${server.key} --restart   # after reading ${restartLogFile(server)} and the server log`);
  }

  // The logon task's ACL: one created elevated cannot be replaced or deleted from a normal prompt.
  if (httpEnvNames(server) !== null) {
    const task = checkTaskWritable(taskName(server));
    checks.push(["task", task.status, task.message]);
    if (task.fix) fix.push(task.fix);
  }

  // start
  if (ARGS.skipStart) {
    checks.push(["start", "warn", "skipped (--skip-start)"]);
  } else if (fs.existsSync(entry)) {
    // Once per instance: a server that needs credentials starts only with the ones its own
    // registration carries, so starting it once with the first instance's env would report a
    // second, differently-credentialed instance as healthy without ever launching it.
    const toStart = instances.length ? instances : [{ name: server.key, entry: {} }];
    for (const inst of toStart) {
      const envObj = envOf(server, inst);
      const res = await verifyServer(entry, envObj);
      const scope = toStart.length === 1 ? "start" : `start ${inst.name}`;
      checks.push([scope, res.ok ? "pass" : "fail", res.message]);
      if (!res.ok) fix.push(`check ${inst.name} env/config (see .env.example)`);
    }
  } else {
    checks.push(["start", "fail", "no entry to start"]);
  }

  return { checks, fix };
}

async function main() {
  banner("MCP Doctor");
  const agents = detectAgents();
  if (agents.length) agents.forEach((a) => info(`Agent: ${a.name}`));
  else warn("No code agents detected — config checks will report WARN");

  const servers = selected();
  const summary = [];

  for (const server of servers) {
    section(server.displayName + `  (${server.key})`);
    const { checks, fix } = await checkServer(server, agents);
    for (const [name, status, msg] of checks) {
      const line = `  ${MARK[status]}  ${name.padEnd(7)} ${msg}`;
      log(line);
    }
    const worst = checks.some((c) => c[1] === "fail") ? "fail"
      : checks.some((c) => c[1] === "warn") ? "warn" : "pass";
    summary.push([server.key, worst]);
    if (fix.length) {
      console.log();
      log("  Suggested fixes:", C.dim);
      [...new Set(fix)].forEach((f) => log(`    • ${f}`, C.dim));
    }
  }

  // Orphaned skills (P4d). Checked against EVERY manifest key, not the --server selection: a skill
  // is orphaned only when no server owns it, and narrowing the run must not make one look orphaned.
  const orphans = findOrphanedSkills(SERVERS.map((s) => s.key));
  section("Orphaned skills");
  if (orphans.length === 0) {
    log(`  ${MARK.pass}  no rendered server skill without a manifest key`);
  } else {
    for (const o of orphans) log(`  ${MARK.warn}  ${o.key.padEnd(20)} ${o.dir}`);
    console.log();
    log("  Suggested fixes (removes the skill and any leftover registration under that key):", C.dim);
    [...new Set(orphans.map((o) => o.key))].forEach((k) => log(`    • npm run mcp:uninstall -- --key ${k}`, C.dim));
  }

  section("Summary");
  for (const [key, status] of summary) log(`  ${MARK[status]}  ${key}`);
  const anyFail = summary.some((s) => s[1] === "fail");
  process.exit(anyFail ? 1 : 0);
}

main().catch((e) => { err("Doctor crashed"); console.error(e); process.exit(1); });
