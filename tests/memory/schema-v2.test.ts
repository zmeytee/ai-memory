import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MemoryStore } from "../../shared/memory_lib.ts";
import { fixture, makeProposal, readMeta, topicPath, writeJson } from "./helpers.ts";
import type { UpsertItem } from "../../shared/types.ts";

function proposal(project: string, content?: string | null, overrides: Partial<UpsertItem> = {}) {
  return makeProposal(project, {
    operation: "upsert",
    id: "memory-schema",
    type: "decision",
    title: "Memory schema decision",
    summary: "Memory schema decision",
    content: content || "Use structured memory with ComponentContext.launch and BAND-3571.",
    tags: ["memory"],
    sources: [{ type: "file", value: "docs/memory.md" }],
    verified: "2026-01-15T12:00:00Z",
    ...overrides,
  });
}

test("backfill preserves source and import time", (t) => {
  const f = fixture(t);
  const store = new MemoryStore(f.dataRoot);
  store.apply(proposal(f.project, null, { import_source_hash: "source-fixture-hash" }));
  const file = topicPath(f.dataRoot, "memory-schema");
  const before = readMeta(file);
  const result = store.migrateSchemaV2();
  assert.equal(typeof result, "object");
  const after = readMeta(file);
  assert.equal(after.updated, before.verified);
  assert.equal(after.imported_at, before.imported_at);
  assert.equal(after.source_modified, before.verified);
  assert.equal(after.schema_version, 2);
  assert.equal(after.canonical_question, before.title);
  assert.equal(after.confidence, "imported");
});

test("anchors, aliases and review reasons are structured", (t) => {
  const f = fixture(t);
  const store = new MemoryStore(f.dataRoot);
  store.apply(proposal(f.project,
    "BAND-3571 fixed ComponentContext.launch in core/ui/decompose/ComponentLaunch.kt:42 and shared/run.ts. Use auto-memory. Closed and merged; oversized history.",
  ));
  store.migrateSchemaV2();
  const meta = readMeta(topicPath(f.dataRoot, "memory-schema"));
  assert.ok(meta.anchors?.tasks?.includes("BAND-3571"));
  assert.ok(meta.anchors?.files?.includes("core/ui/decompose/ComponentLaunch.kt"));
  assert.ok(meta.anchors?.files?.includes("shared/run.ts"));
  assert.ok(meta.anchors?.symbols?.includes("ComponentContext.launch"));
  assert.ok(meta.aliases?.includes("auto-memory"));
  assert.ok(meta.review_reasons?.includes("closed_status"));
  assert.equal(meta.review_required, true);
});

test("default task anchors are tracker-independent", (t) => {
  const f = fixture(t);
  const store = new MemoryStore(f.dataRoot);
  store.apply(proposal(f.project, "ACME-123 and PROJECT-42 retain their decisions."));
  const meta = readMeta(topicPath(f.dataRoot, "memory-schema"));
  assert.ok(meta.anchors?.tasks?.includes("ACME-123"));
  assert.ok(meta.anchors?.tasks?.includes("PROJECT-42"));
});

test("task anchor pattern is configurable", (t) => {
  const f = fixture(t);
  const customRoot = path.join(f.root, "custom-data");
  writeJson(path.join(customRoot, "config.json"), { task_pattern: "\\bREQ-[A-Z]+-\\d+\\b" });
  const store = new MemoryStore(customRoot);
  store.apply(proposal(f.project, "REQ-UI-42 replaces BAND-999."));
  const projects = fs.readdirSync(path.join(customRoot, "memory", "projects"));
  const project = projects.find((name) => name.startsWith("project-"));
  assert.ok(project);
  const file = path.join(customRoot, "memory", "projects", project, "topics", "memory-schema.md");
  const tasks = readMeta(file).anchors?.tasks;
  assert.ok(tasks);
  assert.ok(tasks.includes("REQ-UI-42"));
  assert.ok(!tasks.includes("BAND-999"));
});

test("oversize is review, not automatic archive", (t) => {
  const f = fixture(t);
  const store = new MemoryStore(f.dataRoot);
  store.apply(proposal(f.project, "x".repeat(7000)));
  store.migrateSchemaV2();
  const meta = readMeta(topicPath(f.dataRoot, "memory-schema"));
  assert.equal(meta.status, "active");
  assert.ok(meta.review_reasons?.includes("oversize"));
});

test("schema v2 fields survive update", (t) => {
  const f = fixture(t);
  const store = new MemoryStore(f.dataRoot);
  store.apply(proposal(f.project, null, {
    canonical_question: "Which memory schema is canonical?",
    kind: "invariant",
    confidence: "verified",
    aliases: ["auto-memory", "автопамять"],
    anchors: { symbols: ["MemoryStore"], tasks: [], files: [], urls: [] },
    source_modified: "2026-01-15T12:00:00Z",
  }));
  store.migrateSchemaV2();
  const file = topicPath(f.dataRoot, "memory-schema");
  const before = readMeta(file);
  store.apply(proposal(f.project, "New verified content", { expected_revision: 1 }));
  const after = readMeta(file);
  assert.equal(after.canonical_question, before.canonical_question);
  assert.equal(after.kind, before.kind);
  assert.equal(after.confidence, before.confidence);
  assert.deepEqual(after.aliases, before.aliases);
  assert.deepEqual(after.anchors, before.anchors);
  assert.equal(after.source_modified, before.source_modified);
  assert.equal(after.revision, 2);
});

test("schema migration is idempotent and preserves body and revision", (t) => {
  const f = fixture(t);
  const store = new MemoryStore(f.dataRoot);
  store.apply(proposal(f.project));
  const file = topicPath(f.dataRoot, "memory-schema");
  const before = fs.readFileSync(file, "utf8");
  const beforeRevision = readMeta(file).revision;
  store.migrateSchemaV2();
  const second = store.migrateSchemaV2();
  assert.equal(second.changed, 0);
  assert.ok(second.unchanged >= 1);
  assert.equal(fs.readFileSync(file, "utf8").split("---\n")[2], before.split("---\n")[2]);
  assert.equal(readMeta(file).revision, beforeRevision);
});
