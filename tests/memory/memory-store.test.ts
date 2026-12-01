import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MemoryStore, withFileLock } from "../../shared/memory_lib.ts";
import { filesUnder, fixture, makeItem, makeProposal, readMeta, run, topicPath, writeJson } from "./helpers.ts";
import type { SearchScope } from "../../shared/types.ts";

const execFileAsync = promisify(execFile);

function setup(t: TestContext) {
  const f = fixture(t);
  return { ...f, store: new MemoryStore(f.dataRoot) };
}

test("MemoryStore exposes the complete API and SQLite coordination lock", (t) => {
  const { store, dataRoot } = setup(t);
  for (const name of ["init", "context", "apply", "search", "audit", "reindex", "ack", "doctor", "compactHistory", "migrateSchemaV2"] as const) {
    assert.equal(typeof store[name], "function", name);
  }
  assert.equal(typeof withFileLock, "function");
  assert.equal(withFileLock(dataRoot, "probe", () => "ok"), "ok");
});

test("init separates global and project memory", (t) => {
  const f = setup(t);
  assert.equal(typeof f.store.init(), "object");
  assert.ok(fs.existsSync(path.join(f.dataRoot, "memory", "global", "MEMORY.md")));
  assert.ok(fs.existsSync(path.join(f.dataRoot, "memory", "projects", "registry.json")));
  const context = f.store.context(f.project);
  assert.match(context, /GLOBAL MEMORY/);
  assert.match(context, /PROJECT MEMORY/);
  assert.equal(filesUnder(path.join(f.dataRoot, "memory", "projects")).filter((file) => file.endsWith("MEMORY.md")).length, 1);
});

test("checkpoint creates a structured searchable topic", (t) => {
  const f = setup(t);
  f.store.apply(makeProposal(f.project, makeItem()));
  const file = topicPath(f.dataRoot, "memory-design");
  const meta = readMeta(file);
  assert.equal(meta.revision, 1);
  assert.equal(meta.type, "decision");
  assert.equal(meta.status, "active");
  assert.ok(fs.readFileSync(path.join(path.dirname(file), "..", "MEMORY.md"), "utf8").includes("topics/memory-design.md"));
  const rows = f.store.search("durable", { cwd: f.project, scope: "project" });
  assert.equal(rows[0].id, "memory-design");
});

test("repeated checkpoint is idempotent", (t) => {
  const f = setup(t);
  f.store.apply(makeProposal(f.project, makeItem()));
  const second = f.store.apply(makeProposal(f.project, makeItem()));
  assert.ok(second.duplicates.includes("memory-design"));
  const file = topicPath(f.dataRoot, "memory-design");
  assert.equal(readMeta(file).revision, 1);
  const events = path.join(path.dirname(file), "..", "history", "events.jsonl");
  assert.equal(fs.readFileSync(events, "utf8").trim().split("\n").length, 1);
});

test("update requires current revision and preserves history", (t) => {
  const f = setup(t);
  f.store.apply(makeProposal(f.project, makeItem()));
  f.store.apply(makeProposal(f.project, makeItem("memory-design", "Kimi memory design", {
    content: "Second revision with verified new knowledge.", expected_revision: 1, change_reason: "verified follow-up",
  }), { reason: "update" }));
  const file = topicPath(f.dataRoot, "memory-design");
  assert.equal(readMeta(file).revision, 2);
  assert.ok(fs.existsSync(path.join(path.dirname(file), "..", "history", "snapshots", "memory-design-r1.md")));
  assert.throws(() => f.store.apply(makeProposal(f.project, makeItem("memory-design", "Kimi memory design", {
    content: "Stale overwrite", expected_revision: 1,
  }))), /revision/);
});

test("same title with different content does not overwrite", (t) => {
  const f = setup(t);
  const original = makeItem();
  f.store.apply(makeProposal(f.project, original));
  assert.throws(() => f.store.apply(makeProposal(f.project, makeItem("other-id", "Kimi memory design", { content: "Different knowledge" }))), /same title/);
  assert.ok(fs.readFileSync(topicPath(f.dataRoot, "memory-design"), "utf8").includes(original.content));
});

test("supersede archives old decision", (t) => {
  const f = setup(t);
  f.store.apply(makeProposal(f.project, makeItem("memory-design", "Kimi memory design", { content: "The earlier design is now obsolete." })));
  f.store.apply(makeProposal(f.project, makeItem("memory-design-v2", "Kimi memory design v2", {
    summary: "Revised decision", content: "The revised decision is authoritative.", supersedes: ["memory-design"],
  })));
  const archived = filesUnder(path.join(f.dataRoot, "memory", "projects")).filter((file) => file.includes(`${path.sep}archive${path.sep}`) && file.endsWith(`${path.sep}memory-design.md`));
  assert.equal(archived.length, 1);
  assert.equal(readMeta(archived[0]).status, "superseded");
  assert.deepEqual(f.store.search("revised decision", { cwd: f.project, scope: "project" }).map((row) => row.id), ["memory-design-v2"]);
  assert.deepEqual(f.store.search("earlier design", { cwd: f.project, scope: "project" }), []);
  assert.deepEqual(f.store.search("earlier design", { cwd: f.project, scope: "project", includeArchived: true }).map((row) => row.id), ["memory-design"]);
});

test("conflict remains visible without erasing history", (t) => {
  const f = setup(t);
  f.store.apply(makeProposal(f.project, makeItem()));
  f.store.apply(makeProposal(f.project, makeItem("alternative", "Alternative decision")));
  f.store.apply(makeProposal(f.project, {
    operation: "conflict", id: "memory-design", conflicts_with: ["alternative"], reason: "Sources disagree",
  }));
  assert.equal(readMeta(topicPath(f.dataRoot, "memory-design")).status, "needs_review");
  assert.match(JSON.stringify(f.store.audit(f.project, "project")), /conflict/);
});

test("MEMORY is bounded while CATALOG stays complete", (t) => {
  const f = setup(t);
  writeJson(path.join(f.dataRoot, "config.json"), { max_index_bytes: { project: 1400, global: 1000 } });
  const items = Array.from({ length: 10 }, (_, index) => makeItem(`topic-${String(index).padStart(2, "0")}`, `Topic ${String(index).padStart(2, "0")}`, {
    summary: `Summary ${String(index).padStart(2, "0")} ` + "x".repeat(180),
  }));
  f.store.apply(makeProposal(f.project, items));
  const scope = path.dirname(topicPath(f.dataRoot, "topic-00"));
  assert.ok(Buffer.byteLength(fs.readFileSync(path.join(scope, "..", "MEMORY.md"), "utf8")) <= 1400);
  const catalog = fs.readFileSync(path.join(scope, "..", "CATALOG.md"), "utf8");
  for (let index = 0; index < 10; index += 1) assert.ok(catalog.includes(`topic-${String(index).padStart(2, "0")}`));
});

test("search keeps global and project scopes", (t) => {
  const f = setup(t);
  f.store.apply(makeProposal(f.project, makeItem("global-preference", "Global preference", { summary: "shared-term global fact", type: "preference" }), { scope: "global" }));
  f.store.apply(makeProposal(f.project, makeItem("project-fact", "Project fact", { summary: "shared-term project fact" })));
  assert.deepEqual(f.store.search("shared-term", { cwd: f.project, scope: "project" }).map((row) => row.id), ["project-fact"]);
  assert.deepEqual(new Set(f.store.search("shared-term", { cwd: f.project, scope: "auto" }).map((row) => row.id)), new Set(["project-fact", "global-preference"]));
});

test("Git subdirectories share their own project memory and the global memory, not other projects", (t) => {
  if (run("git", ["--version"]).status !== 0) return t.skip("git unavailable");
  const f = setup(t);
  const other = path.join(f.root, "other-project");
  const nested = path.join(f.project, "src");
  const otherNested = path.join(other, "src");
  for (const cwd of [nested, otherNested]) {
    fs.mkdirSync(cwd, { recursive: true });
    const init = run("git", ["-C", path.dirname(cwd), "init", "-q"]);
    assert.equal(init.status, 0, init.stderr);
  }
  f.store.apply(makeProposal(nested, makeItem("repo-note", "Repository note", { summary: "scope canary project" })));
  f.store.apply(makeProposal(f.project, makeItem("global-note", "Shared note", { summary: "scope canary global", type: "preference" }), { scope: "global" }));
  const ids = (cwd: string, scope: SearchScope) => f.store.search("scope canary", { cwd, scope }).map((row) => row.id).sort();
  assert.deepEqual({
    projectFromRoot: ids(f.project, "project"),
    projectFromSubdir: ids(nested, "project"),
    otherProject: ids(otherNested, "project"),
    autoFromSubdir: ids(nested, "auto"),
    autoFromOtherSubdir: ids(otherNested, "auto"),
    globalFromSubdir: ids(nested, "global"),
  }, {
    projectFromRoot: ["repo-note"],
    projectFromSubdir: ["repo-note"],
    otherProject: [],
    autoFromSubdir: ["global-note", "repo-note"],
    autoFromOtherSubdir: ["global-note"],
    globalFromSubdir: ["global-note"],
  });
});

test("audit reports duplicates, oversize and broken links", (t) => {
  const f = setup(t);
  writeJson(path.join(f.dataRoot, "config.json"), { max_topic_chars: 40 });
  const body = "Same oversized body used by two different titles.";
  f.store.apply(makeProposal(f.project, [makeItem("first", "First", { content: body }), makeItem("second", "Second", { content: body })]));
  const memory = path.join(path.dirname(topicPath(f.dataRoot, "first")), "..", "MEMORY.md");
  fs.appendFileSync(memory, "\n[Missing](topics/missing.md)\n");
  const audit = JSON.stringify(f.store.audit(f.project, "project"));
  assert.match(audit, /duplicate_content/);
  assert.match(audit, /oversize/);
  assert.match(audit, /broken_link/);
});

test("secret-like content is rejected before creating memory", (t) => {
  const f = setup(t);
  assert.throws(() => f.store.apply(makeProposal(f.project, makeItem("memory-design", "Kimi memory design", {
    content: "Authorization: Bearer " + "a".repeat(48),
  }))), /secret/);
  assert.equal(fs.existsSync(path.join(f.dataRoot, "memory", "projects")), false);
});

test("concurrent Node processes leave valid history", async (t) => {
  const f = setup(t);
  const source = path.join(new URL(".", import.meta.url).pathname, "worker-apply.ts");
  await Promise.all([0, 1, 2, 3].map((index) => execFileAsync(process.execPath, [source, f.dataRoot, f.project, String(index)], {
    env: { ...process.env, AI_HARNESS_HOME: f.dataRoot }, timeout: 20000,
  })));
  const events = path.join(path.dirname(topicPath(f.dataRoot, "parallel-0")), "..", "history", "events.jsonl");
  const lines = fs.readFileSync(events, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  for (const line of lines) assert.equal(typeof JSON.parse(line), "object");
});

test("real and symlinked project paths share one memory", (t) => {
  const f = setup(t);
  const link = path.join(f.root, "project-link");
  fs.symlinkSync(f.project, link, "dir");
  f.store.context(f.project);
  f.store.context(link);
  const registry = JSON.parse(fs.readFileSync(path.join(f.dataRoot, "memory", "projects", "registry.json"), "utf8"));
  assert.equal(registry.projects.length, 1);
});

test("worktrees share one project memory", (t) => {
  const f = setup(t);
  const git = run("git", ["--version"]);
  if (git.status !== 0) return t.skip("git unavailable");
  const main = path.join(f.root, "main");
  const worktree = path.join(f.root, "worktree");
  fs.mkdirSync(main);
  run("git", ["init", main]);
  run("git", ["-C", main, "config", "user.email", "test@example.com"]);
  run("git", ["-C", main, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(main, "README.md"), "test\n");
  run("git", ["-C", main, "add", "README.md"]);
  run("git", ["-C", main, "commit", "-m", "init"]);
  const added = run("git", ["-C", main, "worktree", "add", "--detach", worktree]);
  assert.equal(added.status, 0, added.stderr);
  for (const root of [main, worktree]) {
    const nested = path.join(root, "src", "nested");
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(f.store.projectIdentity(nested).id, f.store.projectIdentity(main).id, nested);
    f.store.context(root);
    f.store.context(nested);
  }
  const registry = JSON.parse(fs.readFileSync(path.join(f.dataRoot, "memory", "projects", "registry.json"), "utf8"));
  assert.equal(registry.projects.length, 1);
});
