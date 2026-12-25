/**
 * The write half of `agents.mjs`: what the installer, `mcp:update` and `mcp:uninstall` do to an
 * agent config. Every test works on a file in a temp directory — none of them touches the real
 * `~/.claude.json` or VS Code settings.
 *
 *   P4a  the read-modify-write window: re-read immediately before writing, verify after
 *   P4b  backup rotation
 *   P4c  VS Code settings.json comments survive a write
 *   P4e  `refreshServerPath` re-points a moved checkout without touching env
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { mock } from "node:test";

import {
  BACKUP_KEEP,
  configureAgent,
  detectAgents,
  entryRoot,
  entrySuffixes,
  isLinkedWorktree,
  normPath,
  projectMcpJson,
  readServerEntry,
  refreshServerPath,
  renameEnvKeys,
  rotateBackups,
  unconfigureAgent,
} from "./agents.mjs";
import { editJsoncText, readJsonc } from "./jsonc.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agents-write-test-"));
let n = 0;

function fileWith(content, name = "cfg.json") {
  const dir = path.join(tmpRoot, String(n++));
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf8");
  return p;
}

const ENTRY = { command: "node", args: ["D:/new/postgres-mcp/dist/index.js"], env: { POSTGRES_CONNECTION: "x" } };

// ---- P4a ----

test("P4a: a write lost to a concurrent writer is re-merged, and both changes survive", () => {
  const configPath = fileWith({ projects: { a: 1 } });
  const agent = { name: "Claude Code", type: "claude-code", configPath };

  // Simulate Claude Code rewriting the file from its in-memory copy right after our first rename:
  // our entry disappears, and its own new state (`numStartups`) appears.
  const realRename = fs.renameSync;
  let clobbered = false;
  const spy = mock.method(fs, "renameSync", (from, to) => {
    realRename(from, to);
    if (!clobbered && to === configPath) {
      clobbered = true;
      fs.writeFileSync(configPath, JSON.stringify({ projects: { a: 1 }, numStartups: 7 }), "utf8");
    }
  });
  try {
    assert.equal(configureAgent(agent, "postgres-mcp", ENTRY), true);
  } finally {
    spy.mock.restore();
  }

  assert.ok(clobbered, "the simulated concurrent write must have happened");
  const cfg = readJsonc(configPath);
  assert.deepEqual(cfg.mcpServers["postgres-mcp"], ENTRY, "our entry is back after the re-merge");
  assert.equal(cfg.numStartups, 7, "the other writer's change is kept, not overwritten");
});

test("P4a: the merge is onto the file as it is at write time, not as first read", () => {
  const configPath = fileWith({ mcpServers: { other: { command: "x", args: [] } } });
  const agent = { name: "Claude Code", type: "claude-code", configPath };
  assert.equal(configureAgent(agent, "postgres-mcp", ENTRY), true);
  // A second server in a later call sees the first one's write and the unrelated entry.
  assert.equal(configureAgent(agent, "observe-mcp", { ...ENTRY, args: ["D:/new/observe-mcp/dist/index.js"] }), true);
  const cfg = readJsonc(configPath);
  assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ["observe-mcp", "other", "postgres-mcp"]);
});

// ---- P4b ----

test("P4b: rotateBackups keeps the newest BACKUP_KEEP and never touches other names", () => {
  assert.equal(BACKUP_KEEP, 5);
  const configPath = fileWith({});
  const dir = path.dirname(configPath);
  const stamps = [100, 900, 300, 700, 200, 800, 400, 600]; // deliberately unsorted
  for (const s of stamps) fs.writeFileSync(`${configPath}.backup.${String(s)}`, "{}");
  fs.writeFileSync(`${configPath}.backup.manual`, "{}");
  fs.writeFileSync(path.join(dir, "other.json.backup.1"), "{}");

  const removed = rotateBackups(configPath).map((p) => path.basename(p)).sort();
  assert.deepEqual(removed, ["cfg.json.backup.100", "cfg.json.backup.200", "cfg.json.backup.300"]);

  const left = fs.readdirSync(dir).filter((f) => f !== "cfg.json").sort();
  assert.deepEqual(left, [
    "cfg.json.backup.400", "cfg.json.backup.600", "cfg.json.backup.700", "cfg.json.backup.800",
    "cfg.json.backup.900", "cfg.json.backup.manual", "other.json.backup.1",
  ]);
});

test("P4b: a write rotates the backups beside the config it backed up", () => {
  const configPath = fileWith({});
  for (let i = 1; i <= 9; i++) fs.writeFileSync(`${configPath}.backup.${String(i)}`, "{}");
  configureAgent({ name: "Claude Code", type: "claude-code", configPath }, "postgres-mcp", ENTRY);
  const backups = fs.readdirSync(path.dirname(configPath)).filter((f) => f.includes(".backup."));
  assert.equal(backups.length, BACKUP_KEEP);
});

// ---- P4c ----

const COMMENTED = `{
    // Editor
    "editor.fontSize": 14, /* keep */
    "mcp": {
        "servers": {
            // hand-added, do not touch
            "mine": { "command": "x", "args": [] },
        }
    },
}
`;

test("P4c: registering a server in a commented settings.json keeps every comment", () => {
  const configPath = fileWith(COMMENTED, "settings.json");
  const agent = { name: "VS Code", type: "vscode", configPath };
  assert.equal(configureAgent(agent, "postgres-mcp", ENTRY), true);

  const text = fs.readFileSync(configPath, "utf8");
  for (const c of ["// Editor", "/* keep */", "// hand-added, do not touch"]) assert.ok(text.includes(c), `lost: ${c}`);
  const cfg = readJsonc(configPath);
  assert.deepEqual(cfg.mcp.servers["postgres-mcp"], ENTRY);
  assert.deepEqual(cfg.mcp.servers.mine, { command: "x", args: [] });
  assert.equal(cfg["editor.fontSize"], 14);

  // Re-registering replaces the value in place, still keeping the comments.
  const moved = { ...ENTRY, args: ["E:/elsewhere/postgres-mcp/dist/index.js"] };
  assert.equal(configureAgent(agent, "postgres-mcp", moved), true);
  const again = fs.readFileSync(configPath, "utf8");
  assert.ok(again.includes("// hand-added, do not touch"));
  assert.deepEqual(readJsonc(configPath).mcp.servers["postgres-mcp"], moved);

  // And removal cuts out only our member.
  assert.equal(unconfigureAgent(agent, "postgres-mcp"), true);
  const removed = fs.readFileSync(configPath, "utf8");
  assert.ok(removed.includes("// hand-added, do not touch") && removed.includes("// Editor"));
  assert.equal(readServerEntry(agent, "postgres-mcp"), null);
  assert.deepEqual(readJsonc(configPath).mcp.servers.mine, { command: "x", args: [] });
});

test("P4c: a commented file with no mcp block gets one inserted, comments intact", () => {
  const configPath = fileWith(`{\n  // only a comment\n  "a": 1\n}\n`, "settings.json");
  const agent = { name: "VS Code", type: "vscode", configPath };
  assert.equal(configureAgent(agent, "postgres-mcp", ENTRY), true);
  assert.ok(fs.readFileSync(configPath, "utf8").includes("// only a comment"));
  assert.deepEqual(readJsonc(configPath), { mcp: { servers: { "postgres-mcp": ENTRY } }, a: 1 });
});

test("P4c: when the edit cannot match the structural change, the file is refused, not rewritten", () => {
  // A legacy flat "mcp.servers" key: the structural path folds it into mcp.servers, which a
  // member-level text edit does not do — so the verification fails and nothing is written.
  const original = `{\n  // keep me\n  "mcp.servers": { "old": { "command": "x", "args": [] } }\n}\n`;
  const configPath = fileWith(original, "settings.json");
  const agent = { name: "VS Code", type: "vscode", configPath };
  const logged = mock.method(console, "log", () => {});
  try {
    assert.equal(configureAgent(agent, "postgres-mcp", { ...ENTRY, env: { POSTGRES_CONNECTION: "secret-value" } }), false);
    const printed = logged.mock.calls.map((c) => c.arguments.join(" ")).join("\n");
    assert.ok(printed.includes('"postgres-mcp"'), "the snippet to paste is printed");
    assert.ok(!printed.includes("secret-value"), "a secret-looking env value is masked in the snippet");
  } finally {
    logged.mock.restore();
  }
  assert.equal(fs.readFileSync(configPath, "utf8"), original);
});

test("P4c: a VS Code settings.json WITHOUT comments is still written as plain JSON", () => {
  const configPath = fileWith({ "editor.fontSize": 14 }, "settings.json");
  assert.equal(configureAgent({ name: "VS Code", type: "vscode", configPath }, "postgres-mcp", ENTRY), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")).mcp.servers["postgres-mcp"], ENTRY);
});

test("P4c: editJsoncText handles trailing commas, nesting and the last member", () => {
  const text = `{\n  "a": [1, 2,],\n  "b": { "c": "/* not a comment */", },\n  // tail\n  "d": true\n}`;
  const set = editJsoncText(text, [{ path: ["b", "e"], value: { f: 1 } }]);
  assert.deepEqual(readJsoncText(set).b, { e: { f: 1 }, c: "/* not a comment */" });
  const del = editJsoncText(text, [{ path: ["d"], remove: true }]);
  assert.ok(del.includes("// tail"));
  assert.deepEqual(Object.keys(readJsoncText(del)), ["a", "b"]);
  assert.equal(editJsoncText("{ not json", [{ path: ["a"], value: 1 }]), null);
});

function readJsoncText(text) {
  const p = fileWith(text, "x.jsonc");
  return readJsonc(p);
}

// ---- P4e ----

test("P4e: refreshServerPath re-points a moved checkout and leaves env byte-identical", () => {
  const env = { POSTGRES_CONNECTION: "keep", PGSSLMODE: "require" };
  const configPath = fileWith({
    mcpServers: {
      "postgres-mcp": { command: "node", args: ["--inspect", "C:\\old\\checkout\\postgres-mcp\\dist\\index.js"], env },
      "postgres-mcp-prod": { command: "node", args: ["C:/old/checkout/postgres-mcp/dist/index.js"], env: { A: "1" } },
      // Shares the prefix but launches something else: must not be touched.
      "postgres-mcp-wrapper": { command: "node", args: ["C:/tools/wrapper.js"], env: {} },
    },
  });
  const agent = { name: "Claude Code", type: "claude-code", configPath };
  const target = "D:/new/postgres-mcp/dist/index.js";

  const names = refreshServerPath(agent, "postgres-mcp", target, "postgres-mcp/dist/index.js");
  assert.deepEqual(names.sort(), ["postgres-mcp", "postgres-mcp-prod"]);

  const cfg = readJsonc(configPath).mcpServers;
  assert.deepEqual(cfg["postgres-mcp"], { command: "node", args: ["--inspect", target], env });
  assert.deepEqual(cfg["postgres-mcp-prod"].args, [target]);
  assert.deepEqual(cfg["postgres-mcp-prod"].env, { A: "1" });
  assert.deepEqual(cfg["postgres-mcp-wrapper"].args, ["C:/tools/wrapper.js"]);

  // Idempotent: a second run has nothing to do.
  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", target, "postgres-mcp/dist/index.js"), []);
});

test("P4e: refreshServerPath handles opencode's command array and does not register anything", () => {
  const configPath = fileWith({ mcp: { "postgres-mcp": { type: "local", command: ["node", "C:/old/postgres-mcp/dist/index.js"], environment: { X: "1" } } } });
  const agent = { name: "OpenCode", type: "opencode", configPath };
  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", "D:/n/postgres-mcp/dist/index.js", "postgres-mcp/dist/index.js"), ["postgres-mcp"]);
  const entry = readJsonc(configPath).mcp["postgres-mcp"];
  assert.deepEqual(entry.command, ["node", "D:/n/postgres-mcp/dist/index.js"]);
  assert.deepEqual(entry.environment, { X: "1" });

  const empty = fileWith({});
  assert.deepEqual(refreshServerPath({ ...agent, configPath: empty }, "postgres-mcp", "D:/n/x.js", "postgres-mcp/dist/index.js"), []);
  assert.deepEqual(readJsonc(empty), {}, "an unregistered server stays unregistered");
});

// ---- P4e for a bundled server (MCP-ISSUE-139): dist/index.js → dist/bundle/index.js ----

test("entrySuffixes: the current entry first, then the other of dist/index.js and dist/bundle/index.js", () => {
  assert.deepEqual(entrySuffixes("postgres-mcp", "dist/bundle/index.js"), ["postgres-mcp/dist/bundle/index.js", "postgres-mcp/dist/index.js"]);
  assert.deepEqual(entrySuffixes("sqlserver-mcp", "dist/index.js"), ["sqlserver-mcp/dist/index.js", "sqlserver-mcp/dist/bundle/index.js"]);
});

test("entryRoot / normPath: the root a path launches from, case- and slash-insensitive; null for another server", () => {
  const sfx = entrySuffixes("postgres-mcp", "dist/bundle/index.js");
  assert.equal(entryRoot("D:\\1.SourceCode\\MCP-Local\\postgres-mcp\\dist\\index.js", sfx), "d:/1.sourcecode/mcp-local");
  assert.equal(entryRoot("D:/x/postgres-mcp/dist/bundle/index.js", sfx), "d:/x");
  assert.equal(entryRoot("D:/x/postgres-mcp-fork/dist/index.js", sfx), null);
  assert.equal(entryRoot(42, sfx), null);
  assert.equal(normPath("C:\\A\\b.JS"), "c:/a/b.js");
});

/**
 * A config shaped like a real ~/.claude.json, with placeholder values: the bundled server at user scope
 * (plus an environment-suffixed instance), the same server at a project's local scope, unrelated keys
 * all around, and a same-prefix entry pointing at ANOTHER directory that must not move.
 */
function claudeJsonShape(oldRoot) {
  return {
    numStartups: 42,
    autoUpdates: false,
    mcpServers: {
      "postgres-mcp": { type: "stdio", command: "node", args: [`${oldRoot}/postgres-mcp/dist/index.js`], env: { POSTGRES_CONNECTION: "placeholder-a", PGSSLMODE: "require" } },
      "postgres-mcp-prod": { type: "stdio", command: "node", args: [`${oldRoot}/postgres-mcp/dist/index.js`], env: { POSTGRES_ENV_PROD: "placeholder-b" } },
      "postgres-mcp-fork": { type: "stdio", command: "node", args: [`${oldRoot}/postgres-mcp-fork/dist/index.js`], env: { X: "placeholder-c" } },
      "sqlserver-mcp": { type: "stdio", command: "node", args: [`${oldRoot}/sqlserver-mcp/dist/index.js`], env: { SQLSERVER_CONNECTION: "placeholder-d" } },
      "codebase-index": { type: "http", url: "http://127.0.0.1:7341/mcp", headers: { Authorization: "Bearer placeholder-e" } },
    },
    projects: {
      "D:/repo": {
        allowedTools: [],
        mcpServers: { "postgres-mcp": { type: "stdio", command: "node", args: [`${oldRoot}/postgres-mcp/dist/index.js`], env: { POSTGRES_CONNECTION: "placeholder-f" } } },
        hasTrustDialogAccepted: true,
      },
    },
  };
}

const NEW_ENTRY = "D:/1.SourceCode/mcp-local/postgres-mcp/dist/bundle/index.js";
const SUFFIXES = entrySuffixes("postgres-mcp", "dist/bundle/index.js");

/** The file text with exactly the listed `[jsonPath, index]` args elements set to NEW_ENTRY. */
function expectedText(before, edits) {
  const cfg = JSON.parse(before);
  for (const keys of edits) {
    let at = cfg;
    for (const k of keys) at = at[k];
    at[0] = NEW_ENTRY;
  }
  return JSON.stringify(cfg, null, 2);
}

test("P4e bundle: user scope — dist/index.js registrations move to the bundle; env and every other key stay byte-identical", () => {
  const configPath = fileWith(claudeJsonShape("D:/1.SourceCode/mcp-local"));
  const before = fs.readFileSync(configPath, "utf8");
  const agent = { name: "Claude Code", type: "claude-code", configPath, noBackup: true };

  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", NEW_ENTRY, SUFFIXES).sort(), ["postgres-mcp", "postgres-mcp-prod"]);
  const after = fs.readFileSync(configPath, "utf8");
  assert.equal(after, expectedText(before, [["mcpServers", "postgres-mcp", "args"], ["mcpServers", "postgres-mcp-prod", "args"]]));
  // Untouched: the local-scope copy (not asked for), the fork in another dir, other servers, http.
  assert.equal(JSON.parse(after).projects["D:/repo"].mcpServers["postgres-mcp"].args[0], "D:/1.SourceCode/mcp-local/postgres-mcp/dist/index.js");
  assert.equal(JSON.parse(after).mcpServers["postgres-mcp-fork"].args[0], "D:/1.SourceCode/mcp-local/postgres-mcp-fork/dist/index.js");

  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", NEW_ENTRY, SUFFIXES), [], "idempotent");
});

test("P4e bundle: local scope (projects[...]) moves only that scope's registration, byte-identical otherwise", () => {
  const configPath = fileWith(claudeJsonShape("D:/1.SourceCode/mcp-local"));
  const before = fs.readFileSync(configPath, "utf8");
  const agent = { name: "Claude Code", type: "claude-code", configPath, noBackup: true };

  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", NEW_ENTRY, SUFFIXES, { local: true }), ["postgres-mcp"]);
  assert.equal(fs.readFileSync(configPath, "utf8"), expectedText(before, [["projects", "D:/repo", "mcpServers", "postgres-mcp", "args"]]));
});

test("P4e bundle: a repo's .mcp.json moves, byte-identical otherwise", () => {
  const repo = path.join(tmpRoot, `repo-${n++}`);
  fs.mkdirSync(repo, { recursive: true });
  const shape = { mcpServers: { "postgres-mcp": { type: "stdio", command: "node", args: ["C:\\old\\mcp-local\\postgres-mcp\\dist\\index.js"], env: { POSTGRES_CONNECTION: "placeholder-g" } }, other: { command: "x", args: [] } } };
  fs.writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify(shape, null, 2), "utf8");
  const agent = { ...projectMcpJson(repo), noBackup: true };
  const before = fs.readFileSync(agent.configPath, "utf8");

  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", NEW_ENTRY, SUFFIXES), ["postgres-mcp"]);
  assert.equal(fs.readFileSync(agent.configPath, "utf8"), expectedText(before, [["mcpServers", "postgres-mcp", "args"]]));
});

test("P4e bundle: a path into another directory, or a tsc entry of a server that is not bundled, is left alone", () => {
  const configPath = fileWith(claudeJsonShape("D:/1.SourceCode/mcp-local"));
  const before = fs.readFileSync(configPath, "utf8");
  const agent = { name: "Claude Code", type: "claude-code", configPath, noBackup: true };
  // The fork shares the key prefix but launches another directory.
  assert.deepEqual(refreshServerPath(agent, "postgres-mcp-fork", NEW_ENTRY, SUFFIXES), []);
  // A tsc entry (dist/index.js, as after a rollback): only that suffix — the registration is already current.
  assert.deepEqual(refreshServerPath(agent, "sqlserver-mcp", "D:/1.SourceCode/mcp-local/sqlserver-mcp/dist/index.js", entrySuffixes("sqlserver-mcp", "dist/index.js")), []);
  assert.equal(fs.readFileSync(configPath, "utf8"), before, "nothing was rewritten");
});

/** Bytes and mtime of a file, to prove a call did not write it at all. */
function stamp(p) {
  return { text: fs.readFileSync(p, "utf8"), mtimeMs: fs.statSync(p).mtimeMs };
}

test("P4e bundle: rollback — with the entry back at dist/index.js, a bundle registration moves back, env kept", () => {
  const root = "D:/1.SourceCode/mcp-local";
  const configPath = fileWith({ mcpServers: { "postgres-mcp": { type: "stdio", command: "node", args: [`${root}/postgres-mcp/dist/bundle/index.js`], env: { POSTGRES_CONNECTION: "placeholder-r" } } } });
  const before = fs.readFileSync(configPath, "utf8");
  const agent = { name: "Claude Code", type: "claude-code", configPath, noBackup: true };
  const tscEntry = `${root}/postgres-mcp/dist/index.js`;

  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", tscEntry, entrySuffixes("postgres-mcp", "dist/index.js")), ["postgres-mcp"]);
  const cfg = JSON.parse(before);
  cfg.mcpServers["postgres-mcp"].args[0] = tscEntry;
  assert.equal(fs.readFileSync(configPath, "utf8"), JSON.stringify(cfg, null, 2));
});

test("P4e bundle: sameRootOnly (update from a linked worktree) moves this checkout's paths only, and reports old → new", () => {
  const configPath = fileWith({
    mcpServers: {
      "postgres-mcp": { command: "node", args: ["D:/main/postgres-mcp/dist/index.js"], env: { A: "placeholder" } },
      "postgres-mcp-wt": { command: "node", args: ["D:/wt/postgres-mcp/dist/index.js"], env: { B: "placeholder" } },
    },
  });
  const before = fs.readFileSync(configPath, "utf8");
  const agent = { name: "Claude Code", type: "claude-code", configPath, noBackup: true };
  const moves = [];
  const target = "D:/wt/postgres-mcp/dist/bundle/index.js";

  const names = refreshServerPath(agent, "postgres-mcp", target, SUFFIXES, { sameRootOnly: true, onMove: (m) => moves.push(m) });
  assert.deepEqual(names, ["postgres-mcp-wt"], "the main checkout's registration is not pointed at the worktree");
  assert.deepEqual(moves, [{ name: "postgres-mcp-wt", from: "D:/wt/postgres-mcp/dist/index.js", to: target }]);
  const cfg = JSON.parse(before);
  cfg.mcpServers["postgres-mcp-wt"].args[0] = target;
  assert.equal(fs.readFileSync(configPath, "utf8"), JSON.stringify(cfg, null, 2));
});

test("P4e bundle: already at the bundle, or the same path in other casing/slashes — no write at all (bytes and mtime)", async () => {
  const configPath = fileWith({
    mcpServers: {
      "postgres-mcp": { command: "node", args: [NEW_ENTRY], env: { A: "placeholder" } },
      "postgres-mcp-prod": { command: "node", args: [NEW_ENTRY.toUpperCase().split("/").join("\\")], env: { B: "placeholder" } },
    },
  });
  const agent = { name: "Claude Code", type: "claude-code", configPath, noBackup: true };
  const before = stamp(configPath);
  await new Promise((r) => setTimeout(r, 20)); // an mtime change would be visible
  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", NEW_ENTRY, SUFFIXES), []);
  assert.deepEqual(stamp(configPath), before);
});

test("P4e bundle: idempotent at local scope and in .mcp.json — the second run writes nothing", async () => {
  const configPath = fileWith(claudeJsonShape("D:/1.SourceCode/mcp-local"));
  const agent = { name: "Claude Code", type: "claude-code", configPath, noBackup: true };
  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", NEW_ENTRY, SUFFIXES, { local: true }), ["postgres-mcp"]);
  const local = stamp(configPath);

  const repo = path.join(tmpRoot, `repo-${n++}`);
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { "postgres-mcp": { command: "node", args: ["C:/old/postgres-mcp/dist/index.js"], env: { A: "placeholder" } } } }, null, 2));
  const mcpJson = { ...projectMcpJson(repo), noBackup: true };
  assert.deepEqual(refreshServerPath(mcpJson, "postgres-mcp", NEW_ENTRY, SUFFIXES), ["postgres-mcp"]);
  const project = stamp(mcpJson.configPath);

  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(refreshServerPath(agent, "postgres-mcp", NEW_ENTRY, SUFFIXES, { local: true }), []);
  assert.deepEqual(refreshServerPath(mcpJson, "postgres-mcp", NEW_ENTRY, SUFFIXES), []);
  assert.deepEqual(stamp(configPath), local);
  assert.deepEqual(stamp(mcpJson.configPath), project);
});

test("isLinkedWorktree: false in a main checkout and outside git, true in a linked worktree", () => {
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const main = path.join(tmpRoot, `git-main-${n++}`);
  fs.mkdirSync(main, { recursive: true });
  git(main, "init", "-q");
  git(main, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const linked = path.join(tmpRoot, `git-linked-${n++}`);
  git(main, "worktree", "add", "-q", linked);
  const outside = path.join(os.tmpdir(), `agents-not-git-${process.pid}`);
  fs.mkdirSync(outside, { recursive: true });
  try {
    assert.equal(isLinkedWorktree(main), false);
    assert.equal(isLinkedWorktree(linked), true);
    assert.equal(isLinkedWorktree(outside), false);
  } finally {
    git(main, "worktree", "remove", "--force", linked);
    fs.rmdirSync(outside);
  }
});

// ---- detection is redirectable, so nothing above needs the real home ----

test("detectAgents can be pointed at a temp home", () => {
  const home = path.join(tmpRoot, "home");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, ".claude.json"), "{}");
  const found = detectAgents({ home, appData: path.join(home, "AppData") });
  assert.deepEqual(found.map((a) => a.type), ["claude-code"]);
  assert.equal(found[0].configPath, path.join(home, ".claude.json"));
});

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---- env-var naming pass (2026-10-01) ----

test("renameEnvKeys moves a deprecated key's value to the canonical key, and nothing else changes", () => {
  const configPath = fileWith({
    numStartups: 3,
    mcpServers: {
      "postgres-mcp": { command: "node", args: ["D:/x/postgres-mcp/dist/index.js"], env: { POSTGRES_DOTNET_PROJECT: "proj", POSTGRES_CONNECTION: "keep", POSTGRES_WRITE_APPROVAL_SECRET: "old", POSTGRES_APPROVAL_SECRET: "new" } },
      "postgres-mcp-prod": { command: "node", args: ["D:/x/postgres-mcp/dist/index.js"], env: { POSTGRES_CONNECTION: "p" } }
    }
  });
  const agent = { name: "Claude Code", type: "claude-code", configPath };
  const renames = (keys) => [
    ["POSTGRES_DOTNET_PROJECT", "POSTGRES_MIGRATION_DOTNET_PROJECT"],
    ["POSTGRES_WRITE_APPROVAL_SECRET", "POSTGRES_APPROVAL_SECRET"]
  ].filter(([legacy]) => keys.includes(legacy)).map(([legacy, canonical]) => ({ legacy, canonical }));

  const result = renameEnvKeys(agent, "postgres-mcp", renames);
  assert.deepEqual(result.map((r) => r.name), ["postgres-mcp"]);

  const cfg = readJsonc(configPath);
  assert.equal(cfg.numStartups, 3);
  assert.deepEqual(cfg.mcpServers["postgres-mcp"].env, {
    POSTGRES_CONNECTION: "keep",
    // A canonical key that is already set wins, as at runtime; the legacy one is only removed.
    POSTGRES_APPROVAL_SECRET: "new",
    POSTGRES_MIGRATION_DOTNET_PROJECT: "proj"
  });
  assert.deepEqual(cfg.mcpServers["postgres-mcp-prod"].env, { POSTGRES_CONNECTION: "p" });

  // Idempotent.
  assert.deepEqual(renameEnvKeys(agent, "postgres-mcp", renames), []);
});
