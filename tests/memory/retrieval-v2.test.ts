import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { MemoryStore } from "../../shared/memory_lib.ts";
import { fixture, filesUnder, topicPath } from "./helpers.ts";
import type { UpsertItem } from "../../shared/types.ts";

function setup(t: TestContext) {
  const f = fixture(t);
  return { ...f, store: new MemoryStore(f.dataRoot) };
}

function item(id: string, title: string, content: string, overrides: Partial<UpsertItem> = {}): UpsertItem {
  return {
    operation: "upsert", id, type: "decision", title, summary: title, content,
    sources: [{ type: "file", value: "docs/memory.md" }], ...overrides,
  };
}

function apply(f: ReturnType<typeof setup>, items: UpsertItem | UpsertItem[]) {
  return f.store.apply({ scope: "project", project_root: f.project, reason: "retrieval test", items: Array.isArray(items) ? items : [items] });
}

test("Russian alias finds dispatcher", (t) => {
  const f = setup(t);
  apply(f, item("reference-component-launch-io-dispatcher", "ComponentContext.launch = IO!", "ComponentContext.launch = IO!"));
  assert.deepEqual(f.store.search("какой диспетчер у ComponentContext.launch", { cwd: f.project, scope: "project" }).map((row) => row.id), ["reference-component-launch-io-dispatcher"]);
});

test("Russian auto-memory alias works", (t) => {
  const f = setup(t);
  apply(f, item("auto-memory", "Auto memory architecture", "Use bounded structured memory"));
  assert.deepEqual(f.store.search("автопамять", { cwd: f.project, scope: "project" }).map((row) => row.id), ["auto-memory"]);
});

test("partial phrase still recalls known lexical topic", (t) => {
  const f = setup(t);
  apply(f, item("alpha", "Alpha", "Alpha beta gamma"));
  assert.deepEqual(f.store.search("alpha missing", { cwd: f.project, scope: "project" }).map((row) => row.id), ["alpha"]);
});

test("exact topic id is found even when title and body use other words", (t) => {
  const f = setup(t);
  apply(f, item("reference-push-door", "Remote gate", "Approved gateway only"));
  assert.deepEqual(f.store.search("reference-push-door", { cwd: f.project, scope: "project" }).map((row) => row.id), ["reference-push-door"]);
});

test("verified outranks newer review candidate", (t) => {
  const f = setup(t);
  apply(f, [
    item("verified", "Verified decision", "shared memory evidence", { confidence: "verified", source_modified: "2026-01-01T00:00:00Z" }),
    item("review", "Review decision", "shared memory evidence", { confidence: "imported", source_modified: "2026-11-01T00:00:00Z", review_required: true, review_reasons: ["stale_marker"] }),
  ]);
  assert.equal(f.store.search("shared memory evidence", { cwd: f.project, scope: "project" })[0].id, "verified");
});

test("MEMORY uses source time and avoids duplicate summary", (t) => {
  const f = setup(t);
  apply(f, [
    item("older", "Older title", "Older title", { source_modified: "2026-01-01T00:00:00Z" }),
    item("newer", "Newer title", "Newer title", { source_modified: "2026-11-01T00:00:00Z" }),
  ]);
  const file = topicPath(f.dataRoot, "older");
  const lines = fs.readFileSync(path.join(path.dirname(file), "..", "MEMORY.md"), "utf8").split("\n");
  const older = lines.find((line) => line.includes("Older title"));
  const newer = lines.find((line) => line.includes("Newer title"));
  assert.ok(older && newer);
  assert.ok(lines.indexOf(newer) < lines.indexOf(older));
  assert.equal(older.split("Older title").length - 1, 1);
  assert.ok(!older.includes("—"));
});

test("context query returns relevant topic", (t) => {
  const f = setup(t);
  apply(f, item("auto-checkpoint-integration", "Auto checkpoint integration", "bounded structured memory"));
  const text = f.store.context(f.project, { query: "auto checkpoint" });
  assert.ok(text.includes("auto-checkpoint-integration"));
});

test("usage and doctor are updated", (t) => {
  const f = setup(t);
  apply(f, item("usage", "Usage decision", "AI-harness usage"));
  f.store.search("AI-harness", { cwd: f.project, scope: "project" });
  const report = f.store.doctor(f.project);
  assert.equal(report.schema_version, 2);
  const projectIndex = Object.entries(report.indexes).find(([key]) => key !== "global");
  assert.ok(projectIndex);
  const [, index] = projectIndex;
  assert.ok(index.last_full_rebuild_at);
  assert.ok(index.usage_count >= 1);
});

test("history compaction keeps recent and compresses old snapshots", (t) => {
  const f = setup(t);
  apply(f, item("history", "History", "Revision zero"));
  for (let revision = 1; revision <= 22; revision += 1) {
    apply(f, item("history", "History", `Revision ${revision}`, { expected_revision: revision }));
  }
  const result = f.store.compactHistory(f.project, 20);
  assert.equal(result.compressed, 2);
  const file = topicPath(f.dataRoot, "history");
  const scope = path.join(path.dirname(file), "..");
  const snapshots = fs.readdirSync(path.join(scope, "history", "snapshots")).filter((name) => /^history-r\d+\.md$/.test(name));
  assert.equal(snapshots.length, 20);
  const archives = filesUnder(path.join(scope, "history", "archive")).filter((name) => name.endsWith(".md.gz"));
  assert.equal(archives.length, 2);
  assert.ok(gunzipSync(fs.readFileSync(archives[0])).toString("utf8").includes("Revision"));
});
