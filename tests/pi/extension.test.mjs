import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MemoryStore } from "../../shared/memory_lib.mjs";
import {
  dataRoot,
  recordObservation,
  stateFor,
} from "../../shared/observations.mjs";
import { fixture, filesUnder, makeItem, makeProposal } from "../memory/helpers.mjs";

const extensionPath = new URL("../../adapters/pi/extension.mjs", import.meta.url);

async function setup(t) {
  const f = fixture(t);
  const previousRoot = process.env.AI_HARNESS_HOME;
  process.env.AI_HARNESS_HOME = f.dataRoot;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.AI_HARNESS_HOME;
    else process.env.AI_HARNESS_HOME = previousRoot;
  });
  const { default: register } = await import(extensionPath);
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const notifications = [];
  const pi = {
    on(name, handler) {
      handlers.set(name, handler);
    },
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
  };
  register(pi);
  const ctx = {
    cwd: f.project,
    sessionManager: { getSessionId: () => "pi-test" },
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  };
  const execute = (name, params) => tools.get(name).execute("call-test", params, undefined, undefined, ctx);
  return { ...f, handlers, tools, commands, notifications, ctx, execute };
}

function seed(f, id = "shared-topic") {
  const store = new MemoryStore(f.dataRoot);
  store.apply(makeProposal(f.project, makeItem(id, "Shared memory topic")));
  return store;
}

function promptEvent(prompt = "shared memory") {
  return {
    messageType: "user",
    prompt,
    systemPrompt: "original system prompt",
    systemPromptOptions: { sections: { existing: "keep me" } },
  };
}

test("Pi registers memory tools, lifecycle events and setup commands", async (t) => {
  const { handlers, tools, commands } = await setup(t);
  assert.deepEqual(new Set(tools.keys()), new Set(["memory_search", "memory_read", "memory_checkpoint"]));
  for (const tool of tools.values()) assert.equal(tool.parameters.type, "object");
  assert.deepEqual(
    new Set(handlers.keys()),
    new Set(["session_start", "before_agent_start", "tool_execution_start", "tool_execution_end", "session_before_compact", "agent_before_settle", "session_shutdown"]),
  );
  assert.deepEqual(new Set(commands.keys()), new Set(["memory:setup", "memory:doctor"]));
});

test("Pi adds bounded memory context once without replacing the system prompt", async (t) => {
  const f = await setup(t);
  seed(f);
  const current = promptEvent();
  const result = await f.handlers.get("before_agent_start")(current, f.ctx);
  assert.equal(result, undefined);
  assert.equal(current.systemPrompt, "original system prompt");
  assert.equal(current.systemPromptOptions.sections.existing, "keep me");
  const section = current.systemPromptOptions.sections["memory-pi"];
  assert.match(section, /Shared memory topic/);
  assert.match(section, /memory_search/);
  assert.match(section, /memory_checkpoint/);
  assert.match(section, /не после каждого сообщения/);
  assert.ok(section.length <= 24000);
  await f.handlers.get("before_agent_start")(current, f.ctx);
  assert.equal(current.systemPromptOptions.sections["memory-pi"], section);
});

test("Pi child sessions retain direct memory access", async (t) => {
  process.env.PI_SUBAGENT_CHILD = "1";
  t.after(() => delete process.env.PI_SUBAGENT_CHILD);
  const f = await setup(t);
  seed(f);
  const current = promptEvent();
  await f.handlers.get("before_agent_start")(current, f.ctx);
  assert.match(current.systemPromptOptions.sections["memory-pi"], /Shared memory topic/);
  assert.ok(f.tools.has("memory_search"));
});

test("memory_search and memory_read use the shared Markdown store", async (t) => {
  const f = await setup(t);
  seed(f);
  const found = await f.execute("memory_search", { query: "Shared memory", scope: "auto", limit: 5 });
  assert.equal(found.details.status, "ok");
  assert.equal(found.details.results[0].id, "shared-topic");
  assert.match(found.content[0].text, /shared-topic/);
  const read = await f.execute("memory_read", { id: "shared-topic", scope: "auto" });
  assert.equal(read.details.status, "ok");
  assert.equal(read.details.topic.meta.id, "shared-topic");
  assert.match(read.details.topic.content, /Store concise decisions/);
});

test("memory_read rejects an unknown or path-like id without reading a file", async (t) => {
  const f = await setup(t);
  seed(f);
  for (const id of ["missing-topic", "../../outside"]) {
    const result = await f.execute("memory_read", { id, scope: "auto" });
    assert.equal(result.isError, true);
    assert.equal(result.details.status, "error");
  }
});

test("memory_checkpoint applies a proposal and acknowledges observations", async (t) => {
  const f = await setup(t);
  recordObservation({ session_id: "pi-test", cwd: f.project, tool_name: "Edit", tool_input: { file_path: path.join(f.project, "Feature.kt") } });
  const proposal = makeProposal(f.project, makeItem("pi-checkpoint", "Pi checkpoint"));
  delete proposal.project_root;
  const result = await f.execute("memory_checkpoint", { proposal });
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(result.details.written, ["pi-checkpoint"]);
  const state = stateFor(f.dataRoot, "pi-test");
  assert.equal(state.pending, false);
  assert.deepEqual(state.events, []);
  assert.equal(state.last_ack_reason, "checkpointed");
  assert.equal(new MemoryStore(f.dataRoot).search("Pi checkpoint", { cwd: f.project })[0].id, "pi-checkpoint");
});

test("memory_checkpoint reports validation errors without breaking Pi", async (t) => {
  const f = await setup(t);
  const item = makeItem("unsafe-checkpoint", "Unsafe checkpoint", { content: "token = abcdefghijklmnopqrstuvwxyz1234" });
  const result = await f.execute("memory_checkpoint", { proposal: makeProposal(f.project, item) });
  assert.equal(result.isError, true);
  assert.equal(result.details.status, "error");
  assert.match(result.content[0].text, /secret-like content/);
  assert.deepEqual(filesUnder(f.dataRoot).filter((file) => file.endsWith("unsafe-checkpoint.md")), []);
});

test("Pi observes only successful edit metadata and clears pending calls", async (t) => {
  const f = await setup(t);
  const start = f.handlers.get("tool_execution_start");
  const end = f.handlers.get("tool_execution_end");
  const target = path.join(f.project, "Feature.kt");
  await start({ toolCallId: "edit-1", toolName: "write", args: { path: target, content: "DO NOT STORE THIS CONTENT" } }, f.ctx);
  await end({ toolCallId: "edit-1", toolName: "write", result: {}, isError: false }, f.ctx);
  const state = stateFor(f.dataRoot, "pi-test");
  assert.deepEqual(state.events.map((event) => event.file), ["Feature.kt"]);
  assert.ok(!JSON.stringify(state).includes("DO NOT STORE THIS CONTENT"));
  await start({ toolCallId: "edit-2", toolName: "edit", args: { path: target } }, f.ctx);
  await end({ toolCallId: "edit-2", toolName: "edit", result: {}, isError: true }, f.ctx);
  assert.equal(stateFor(f.dataRoot, "pi-test").events.length, 1);
  await f.handlers.get("session_shutdown")({}, f.ctx);
  await end({ toolCallId: "edit-1", toolName: "write", result: {}, isError: false }, f.ctx);
  assert.equal(stateFor(f.dataRoot, "pi-test").events.length, 1);
});

test("Pi compaction requests checkpoint using metadata only", async (t) => {
  const f = await setup(t);
  const result = await f.handlers.get("session_before_compact")({ reason: "manual", branchEntries: [{ content: "not copied" }] }, f.ctx);
  assert.equal(result, undefined);
  const state = stateFor(f.dataRoot, "pi-test");
  assert.equal(state.force, true);
  assert.equal(state.pending, true);
  assert.ok(!JSON.stringify(state).includes("not copied"));
  assert.deepEqual(filesUnder(f.dataRoot).filter((file) => file.endsWith("wire.jsonl")), []);
});

test("Pi auto-checkpoint continues once and respects the cooldown", async (t) => {
  const f = await setup(t);
  recordObservation({ session_id: "pi-test", cwd: f.project, tool_name: "Edit", tool_input: { file_path: path.join(f.project, "Feature.kt") } });
  const settle = f.handlers.get("agent_before_settle");
  const existing = { type: "custom", customType: "existing" };
  const first = await settle({ entries: [existing] }, f.ctx);
  assert.equal(first.continue, true);
  assert.equal(first.entries[0], existing);
  assert.equal(first.entries[1].type, "custom_message");
  assert.equal(first.entries[1].display, false);
  assert.match(first.entries[1].content, /memory_checkpoint/);
  assert.equal(await settle({ entries: [] }, f.ctx), undefined);
});

test("Pi does not continue when no durable work was observed", async (t) => {
  const f = await setup(t);
  assert.equal(await f.handlers.get("agent_before_settle")({ entries: [] }, f.ctx), undefined);
});

test("Pi setup and doctor commands report runtime and shared memory health", async (t) => {
  const f = await setup(t);
  seed(f);
  await f.commands.get("memory:setup").handler("", f.ctx);
  assert.match(f.notifications.at(-1).message, /Node\.js/);
  await f.commands.get("memory:doctor").handler("", f.ctx);
  assert.match(f.notifications.at(-1).message, /active/);
  assert.equal(dataRoot(), fs.realpathSync(f.dataRoot));
  assert.ok(fs.existsSync(f.dataRoot));
});
