import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryStore } from "../../shared/memory_lib.ts";
import { filesUnder, fixture, topicPath, writeJson } from "./helpers.ts";
import type { MemoryScope, Proposal, UpsertItem } from "../../shared/types.ts";

function setup(t: TestContext) {
  const f = fixture(t);
  return { ...f, store: new MemoryStore(f.dataRoot) };
}

function proposal(project: string, id = "memory-one", title = "Memory one", options: { content?: string; scope?: MemoryScope } = {}) {
  const item: UpsertItem = {
    operation: "upsert", id, type: "decision", title, summary: title,
    content: options.content || "AI-harness uses ComponentContext and incremental memory.",
    tags: ["memory"], sources: [{ type: "file", value: "docs/memory.md" }],
  };
  const scope = options.scope || "project";
  const result: Proposal & { items: UpsertItem[] } = { scope, reason: "test", items: [item] };
  if (scope === "project") result.project_root = project;
  return result;
}

function indexPath(f: ReturnType<typeof setup>, scope: MemoryScope = "project") {
  if (scope === "global") return path.join(f.dataRoot, "state", "indexes", "global.sqlite");
  const matches = filesUnder(path.join(f.dataRoot, "state", "indexes")).filter((file) => file.startsWith(path.join(f.dataRoot, "state", "indexes", "project-")) && file.endsWith(".sqlite"));
  assert.equal(matches.length, 1);
  return matches[0];
}

function state(f: ReturnType<typeof setup>) {
  const db = new DatabaseSync(indexPath(f), { readOnly: true });
  try {
    return Object.fromEntries(db.prepare("SELECT key, value FROM index_state").all().map((row) => [row.key, row.value]));
  } finally {
    db.close();
  }
}

function contentHash(f: ReturnType<typeof setup>, id = "memory-two") {
  const db = new DatabaseSync(indexPath(f), { readOnly: true });
  try {
    const row = db.prepare("SELECT content_hash FROM topics WHERE topic_id = ? AND archived = 0").get(id);
    assert.ok(row);
    return row.content_hash;
  } finally {
    db.close();
  }
}

test("per-scope SQLite files are created", (t) => {
  const f = setup(t);
  f.store.apply(proposal(f.project));
  f.store.apply(proposal(f.project, "global-memory", "Global memory", { scope: "global" }));
  assert.ok(fs.existsSync(indexPath(f, "global")));
  assert.ok(fs.existsSync(indexPath(f)));
});

test("search does not rebuild a clean index", (t) => {
  const f = setup(t);
  f.store.apply(proposal(f.project));
  f.store.search("AI-harness", { cwd: f.project, scope: "project" });
  const before = state(f).last_full_rebuild_at;
  f.store.search("ComponentContext", { cwd: f.project, scope: "project" });
  assert.equal(state(f).last_full_rebuild_at, before);
});

test("update changes only the target index row", (t) => {
  const f = setup(t);
  f.store.apply(proposal(f.project));
  f.store.apply(proposal(f.project, "memory-two", "Memory two"));
  const before = contentHash(f, "memory-one");
  const beforeSecond = contentHash(f, "memory-two");
  const updated = proposal(f.project, "memory-one", "Memory one", { content: "Updated first topic with new evidence" });
  updated.items[0].expected_revision = 1;
  f.store.apply(updated);
  assert.notEqual(contentHash(f, "memory-one"), before);
  assert.equal(contentHash(f, "memory-two"), beforeSecond);
});

test("external update syncs without full rebuild", (t) => {
  const f = setup(t);
  f.store.apply(proposal(f.project));
  writeJson(path.join(f.dataRoot, "config.json"), { index_sync_seconds: 0 });
  const file = topicPath(f.dataRoot, "memory-one");
  const raw = fs.readFileSync(file, "utf8");
  const meta = raw.split("---\n")[1];
  fs.writeFileSync(file, `---\n${meta}---\n\nAn externally added unique-marker-xyz appears now.\n`);
  const before = state(f).last_full_rebuild_at;
  assert.deepEqual(f.store.search("unique-marker-xyz", { cwd: f.project, scope: "project" }).map((row) => row.id), ["memory-one"]);
  assert.equal(state(f).last_full_rebuild_at, before);
});

test("removed topic is deleted without full rebuild", (t) => {
  const f = setup(t);
  f.store.apply(proposal(f.project));
  writeJson(path.join(f.dataRoot, "config.json"), { index_sync_seconds: 0 });
  fs.unlinkSync(topicPath(f.dataRoot, "memory-one"));
  const before = state(f).last_full_rebuild_at;
  assert.deepEqual(f.store.search("incremental", { cwd: f.project, scope: "project" }), []);
  assert.equal(state(f).last_full_rebuild_at, before);
});

test("manual reindex is explicit", (t) => {
  const f = setup(t);
  f.store.apply(proposal(f.project));
  const result = f.store.reindex();
  assert.ok(result.indexed >= 1);
  assert.ok(state(f).last_full_rebuild_at);
});
