import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MemoryStore } from "../../shared/memory_lib.ts";
import { fixture, topicPath } from "./helpers.ts";
import type { UpsertItem } from "../../shared/types.ts";

function setup(t: TestContext) {
  const f = fixture(t);
  const store = new MemoryStore(f.dataRoot) as MemoryStore & { _loadActive?: () => never; _snapshotScope?: () => never };
  store._loadActive = () => { throw new Error("full active scan"); };
  store._snapshotScope = () => { throw new Error("full scope snapshot"); };
  return { ...f, store };
}

function item(id: string, title: string, revision?: number) {
  const result: UpsertItem = {
    operation: "upsert", id, type: "decision", title, summary: title, content: title,
    sources: [{ type: "file", value: "docs/memory.md" }],
  };
  if (revision !== undefined) result.expected_revision = revision;
  return result;
}

function apply(f: ReturnType<typeof setup>, items: UpsertItem[]) {
  return f.store.apply({ scope: "project", project_root: f.project, reason: "targeted test", items });
}

test("new topic does not load or snapshot full scope", (t) => {
  const f = setup(t);
  assert.deepEqual(apply(f, [item("targeted", "Targeted decision")]).written, ["targeted"]);
});

test("duplicate title is found through SQLite index", (t) => {
  const f = setup(t);
  apply(f, [item("existing", "Existing title")]);
  assert.throws(() => apply(f, [item("other-id", "Existing title")]), /same title/);
});

test("rollback restores only affected files", (t) => {
  const f = setup(t);
  apply(f, [item("first", "First title"), item("second", "Second title")]);
  const first = topicPath(f.dataRoot, "first");
  const second = topicPath(f.dataRoot, "second");
  const firstBefore = fs.readFileSync(first);
  const secondBefore = fs.readFileSync(second);
  assert.throws(() => apply(f, [
    item("first", "First title", 1),
    (() => { const value = item("duplicate", "Second title"); value.content = "Duplicate title"; return value; })(),
  ]), /same title/);
  assert.deepEqual(fs.readFileSync(first), firstBefore);
  assert.deepEqual(fs.readFileSync(second), secondBefore);
  const events = path.join(path.dirname(first), "..", "history", "events.jsonl");
  assert.equal(fs.readFileSync(events, "utf8").trim().split("\n").length, 2);
});
