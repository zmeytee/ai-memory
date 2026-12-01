import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { environment, filesUnder, fixture, runCli, runHook } from "./helpers.ts";
import type { ObservationPayload } from "../../shared/types.ts";

function setup(t: TestContext) {
  const f = fixture(t);
  return { ...f, env: environment(f.dataRoot), sessionId: "session-test" };
}

function payload(f: ReturnType<typeof setup>, toolName = "Edit", filePath = path.join(f.project, "Feature.kt")): ObservationPayload {
  return { session_id: f.sessionId, cwd: f.project, tool_name: toolName, tool_input: { file_path: filePath } };
}

function hook(f: ReturnType<typeof setup>, name: string, value: unknown) {
  return runHook(name, value, { cwd: f.project, env: f.env });
}

function stateFiles(f: ReturnType<typeof setup>) {
  const directory = path.join(f.dataRoot, "state", "observations");
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith(".json")) : [];
}

test("Stop is silent without meaningful events", (t) => {
  const f = setup(t);
  const result = hook(f, "stop.ts", { session_id: f.sessionId, cwd: f.project });
  assert.equal(result.status, 0, result.stderr);
});

test("Edit requests checkpoint once and ack prevents loop", (t) => {
  const f = setup(t);
  assert.equal(hook(f, "observe.ts", payload(f)).status, 0);
  assert.equal(stateFiles(f).length, 1);
  const first = hook(f, "stop.ts", { session_id: f.sessionId, cwd: f.project });
  assert.equal(first.status, 2, first.stderr);
  assert.match(first.stderr, /memory-kimi:memory-checkpoint/);
  assert.match(first.stderr, /ack/);
  assert.equal(hook(f, "stop.ts", { session_id: f.sessionId, cwd: f.project }).status, 0);
  const ack = runCli(["ack", "--session-id", f.sessionId, "--cwd", f.project], { cwd: f.project, env: f.env });
  assert.equal(ack.status, 0, ack.stderr);
  assert.equal(hook(f, "stop.ts", { session_id: f.sessionId, cwd: f.project }).status, 0);
});

test("research requires several observations", (t) => {
  const f = setup(t);
  let result;
  for (let index = 0; index < 3; index += 1) {
    const value = payload(f, "FetchURL");
    value.tool_input = { url: `https://example.com/article-${index}` };
    assert.equal(hook(f, "observe.ts", value).status, 0);
    result = hook(f, "stop.ts", { session_id: f.sessionId, cwd: f.project });
    if (index < 2) assert.equal(result.status, 0, result.stderr);
  }
  assert.ok(result);
  assert.equal(result.status, 2, result.stderr);
});

test("PreCompact requests checkpoint without transcript access", (t) => {
  const f = setup(t);
  const compact = hook(f, "pre_compact.ts", { session_id: f.sessionId, cwd: f.project, hook_event_name: "PreCompact" });
  assert.equal(compact.status, 0, compact.stderr);
  assert.equal(hook(f, "stop.ts", { session_id: f.sessionId, cwd: f.project }).status, 2);
  assert.deepEqual(filesUnder(f.dataRoot).filter((file) => file.endsWith("wire.jsonl")), []);
});

test("memory writes and sensitive files are not observed", (t) => {
  const f = setup(t);
  const memoryFile = path.join(f.dataRoot, "memory", "global", "topics", "topic.md");
  assert.equal(hook(f, "observe.ts", payload(f, "Edit", memoryFile)).status, 0);
  assert.equal(hook(f, "observe.ts", payload(f, "Edit", path.join(f.project, ".env"))).status, 0);
  assert.deepEqual(stateFiles(f), []);
});

test("SubagentStop defers checkpoint to parent Stop", (t) => {
  const f = setup(t);
  const completed = hook(f, "subagent_stop.ts", { session_id: f.sessionId, cwd: f.project, hook_event_name: "SubagentStop", subagent_type: "coder" });
  assert.equal(completed.status, 0, completed.stderr);
  const stop = hook(f, "stop.ts", { session_id: f.sessionId, cwd: f.project });
  assert.equal(stop.status, 2, stop.stderr);
  assert.match(stop.stderr, /subagents=1/);
  assert.match(stop.stderr, /memory-kimi:memory-checkpoint/);
});

test("invalid payload fails open", (t) => {
  const f = setup(t);
  for (const name of ["observe.ts", "pre_compact.ts", "stop.ts", "subagent_stop.ts"]) {
    assert.equal(hook(f, name, "{").status, 0, name);
  }
});
