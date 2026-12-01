import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MemoryStore } from "../../shared/memory_lib.ts";
import {
  dataRoot,
  recordObservation,
  stateFor,
} from "../../shared/observations.ts";
import { fixture, filesUnder, makeItem, makeProposal, writeJson } from "../memory/helpers.ts";

const extensionPath = new URL("../../adapters/pi/extension.ts", import.meta.url).href;

type StubContext = {
  cwd: string;
  sessionManager: { getSessionId(): string };
  ui: { notify(message: string, level: string): void };
};
type StubMessage = { role: string; content: string; display?: boolean; details?: { request_id: string } };
type StubHandler = (event: Record<string, unknown>, ctx: StubContext) => Promise<{ messages: StubMessage[] } | undefined>;
type StubToolDetails = {
  status: string;
  results?: ReturnType<MemoryStore["search"]>;
  topic?: ReturnType<MemoryStore["readTopic"]>;
  outcome?: string;
  written?: string[];
};
type StubTool = {
  name: string;
  parameters: { type: string };
  execute(id: string, input: unknown, signal: undefined, update: undefined, ctx: StubContext): Promise<{
    details: StubToolDetails;
    content: { type: "text"; text: string }[];
    isError?: boolean;
  }>;
};

async function setup(t: TestContext) {
  const f = fixture(t);
  const previousRoot = process.env.AI_HARNESS_HOME;
  process.env.AI_HARNESS_HOME = f.dataRoot;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.AI_HARNESS_HOME;
    else process.env.AI_HARNESS_HOME = previousRoot;
  });
  const { default: register } = await import(extensionPath) as typeof import("../../adapters/pi/extension.ts");
  const handlers = new Map<string, StubHandler>();
  const tools = new Map<string, StubTool>();
  const commands = new Map<string, { handler(args: string, ctx: StubContext): Promise<void> }>();
  const notifications: { message: string; level: string }[] = [];
  const inactiveTools = new Set<string>();
  const pi = {
    getActiveTools() {
      return [...tools.keys()].filter((name) => !inactiveTools.has(name));
    },
    on(name: string, handler: StubHandler) {
      handlers.set(name, handler);
    },
    registerTool(definition: StubTool) {
      tools.set(definition.name, definition);
    },
    registerCommand(name: string, definition: { handler(args: string, ctx: StubContext): Promise<void> }) {
      commands.set(name, definition);
    },
  };
  register(pi as unknown as ExtensionAPI);
  const ctx: StubContext = {
    cwd: f.project,
    sessionManager: { getSessionId: () => "pi-test" },
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  };
  const execute = (name: string, params: unknown) => tools.get(name)!.execute("call-test", params, undefined, undefined, ctx);
  return { ...f, handlers, tools, commands, notifications, inactiveTools, ctx, execute };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function seed(f: Fixture, id = "shared-topic") {
  const store = new MemoryStore(f.dataRoot);
  store.apply(makeProposal(f.project, makeItem(id, "Shared memory topic")));
  return store;
}

function promptEvent(prompt = "shared memory") {
  return {
    messageType: "user",
    prompt,
    systemPrompt: "original system prompt",
    systemPromptOptions: { sections: { existing: "keep me" } as Record<string, string> },
  };
}

test("Pi registers memory tools, lifecycle events and setup commands", async (t) => {
  const { handlers, tools, commands } = await setup(t);
  assert.deepEqual(new Set(tools.keys()), new Set(["memory_search", "memory_read", "memory_checkpoint"]));
  for (const tool of tools.values()) assert.equal(tool.parameters.type, "object");
  assert.deepEqual(
    new Set(handlers.keys()),
    new Set(["session_start", "before_agent_start", "context_with_system", "tool_execution_start", "tool_execution_end", "session_before_compact", "agent_settled", "session_shutdown"]),
  );
  assert.deepEqual(new Set(commands.keys()), new Set(["memory:setup", "memory:doctor"]));
});

test("Pi reuses one bounded memory snapshot across fresh prompts without replacing the system prompt", async (t) => {
  const f = await setup(t);
  const store = seed(f);
  const start = f.handlers.get("before_agent_start")!;
  const first = promptEvent();
  assert.equal(await start(first, f.ctx), undefined);
  const section = first.systemPromptOptions.sections["memory-pi"];
  assert.match(section, /Shared memory topic/);
  assert.match(section, /TASK MEMORY: shared memory/);
  assert.match(section, /memory_search/);
  assert.match(section, /memory_checkpoint/);
  assert.match(section, /не после каждого сообщения/);
  assert.ok(section.length <= 24000);

  store.apply(makeProposal(f.project, makeItem("later-topic", "Topic added between prompts")));
  const second = promptEvent("A different task");
  assert.equal(await start(second, f.ctx), undefined);
  assert.equal(second.systemPromptOptions.sections["memory-pi"], section);
  for (const event of [first, second]) {
    assert.equal(event.systemPrompt, "original system prompt");
    assert.equal(event.systemPromptOptions.sections.existing, "keep me");
  }
});

test("Pi rebuilds the memory section when a session starts for another project", async (t) => {
  const f = await setup(t);
  const store = seed(f);
  const other = path.join(f.root, "other-project");
  fs.mkdirSync(other);
  store.apply(makeProposal(other, makeItem("other-topic", "Other project memory topic")));
  const start = f.handlers.get("before_agent_start")!;
  const first = promptEvent();
  await start(first, f.ctx);
  assert.match(first.systemPromptOptions.sections["memory-pi"], /Shared memory topic/);

  const otherContext = { ...f.ctx, cwd: other, sessionManager: { getSessionId: () => "pi-other" } };
  await f.handlers.get("session_start")!({ reason: "resume" }, otherContext);
  const second = promptEvent("Other project memory");
  await start(second, otherContext);
  const section = second.systemPromptOptions.sections["memory-pi"];
  assert.match(section, /Other project memory topic/);
  assert.doesNotMatch(section, /Shared memory topic/);
});

test("Pi child sessions retain direct memory access", async (t) => {
  process.env.PI_SUBAGENT_CHILD = "1";
  t.after(() => delete process.env.PI_SUBAGENT_CHILD);
  const f = await setup(t);
  seed(f);
  const current = promptEvent();
  await f.handlers.get("before_agent_start")!(current, f.ctx);
  assert.match(current.systemPromptOptions.sections["memory-pi"], /Shared memory topic/);
  assert.ok(f.tools.has("memory_search"));
});

test("memory_search and memory_read use the shared Markdown store", async (t) => {
  const f = await setup(t);
  seed(f);
  const found = await f.execute("memory_search", { query: "Shared memory", scope: "auto", limit: 5 });
  assert.equal(found.details.status, "ok");
  assert.equal(found.details.results?.[0]?.id, "shared-topic");
  assert.match(found.content[0].text, /shared-topic/);
  const read = await f.execute("memory_read", { id: "shared-topic", scope: "auto" });
  assert.equal(read.details.status, "ok");
  assert.equal(read.details.topic?.meta.id, "shared-topic");
  assert.match(read.details.topic?.content || "", /Store concise decisions/);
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
  const start = f.handlers.get("tool_execution_start")!;
  const end = f.handlers.get("tool_execution_end")!;
  const target = path.join(f.project, "Feature.kt");
  await start({ toolCallId: "edit-1", toolName: "write", args: { path: target, content: "DO NOT STORE THIS CONTENT" } }, f.ctx);
  await end({ toolCallId: "edit-1", toolName: "write", result: {}, isError: false }, f.ctx);
  const state = stateFor(f.dataRoot, "pi-test");
  assert.deepEqual(state.events?.map((event) => event.kind === "edit" ? event.file : undefined), ["Feature.kt"]);
  assert.ok(!JSON.stringify(state).includes("DO NOT STORE THIS CONTENT"));
  await start({ toolCallId: "edit-2", toolName: "edit", args: { path: target } }, f.ctx);
  await end({ toolCallId: "edit-2", toolName: "edit", result: {}, isError: true }, f.ctx);
  assert.equal(stateFor(f.dataRoot, "pi-test").events?.length, 1);
  await f.handlers.get("session_shutdown")!({}, f.ctx);
  await end({ toolCallId: "edit-1", toolName: "write", result: {}, isError: false }, f.ctx);
  assert.equal(stateFor(f.dataRoot, "pi-test").events?.length, 1);
});

test("Pi compaction requests checkpoint using metadata only", async (t) => {
  const f = await setup(t);
  const result = await f.handlers.get("session_before_compact")!({ reason: "manual", branchEntries: [{ content: "not copied" }] }, f.ctx);
  assert.equal(result, undefined);
  const state = stateFor(f.dataRoot, "pi-test");
  assert.equal(state.force, true);
  assert.equal(state.pending, true);
  assert.ok(!JSON.stringify(state).includes("not copied"));
  assert.deepEqual(filesUnder(f.dataRoot).filter((file) => file.endsWith("wire.jsonl")), []);
});

function observeEdit(f: Fixture, file: string) {
  recordObservation({ session_id: "pi-test", cwd: f.project, tool_name: "Edit", tool_input: { path: path.join(f.project, file) } });
}

const beginRun = (f: Fixture) => f.handlers.get("before_agent_start")!(promptEvent(), f.ctx);
const providerContext = () => ({ messages: [{ role: "system", content: "keep me", timestamp: 0 }, { role: "user", content: "User task", timestamp: 0 }] });
const forModel = (f: Fixture, event = providerContext()) => f.handlers.get("context_with_system")?.(event, f.ctx);
const topicFiles = (f: Fixture) => filesUnder(path.join(f.dataRoot, "memory")).filter((file) => path.basename(path.dirname(file)) === "topics");

async function autoRequestId(f: Fixture) {
  await beginRun(f);
  const message = (await forModel(f))?.messages.at(-1);
  const id = message?.details?.request_id;
  assert.ok(message && typeof id === "string", "The checkpoint request is correlated with its acknowledgement");
  assert.ok(message.content.includes(id));
  assert.match(message.content, /no_durable_knowledge/);
  return id;
}

test("Pi does not append a checkpoint message or request another model call after the final reply", async (t) => {
  const f = await setup(t);
  await beginRun(f);
  observeEdit(f, "Feature.kt");
  const afterFinal = await f.handlers.get("agent_before_settle")?.({ entries: [], outcome: "completed" }, f.ctx);
  assert.equal(afterFinal, undefined);
  assert.equal(stateFor(f.dataRoot, "pi-test").checkpoint_request, undefined);
  assert.equal(stateFor(f.dataRoot, "pi-test").pending, true);
  assert.ok(await autoRequestId(f), "pending work is offered on the next real run");
});

test("Pi sends one transient checkpoint in normal provider requests and stops offering it after acknowledgement", async (t) => {
  const f = await setup(t);
  await beginRun(f);
  assert.equal(await forModel(f), undefined);
  observeEdit(f, "Feature.kt");
  const event = providerContext();
  const first = await forModel(f, event);
  assert.equal(event.messages.length, 2, "the transcript is not mutated");
  assert.ok(first);
  assert.deepEqual(first.messages.slice(0, 2), event.messages);
  assert.equal(first.messages.length, 3);
  const note = first.messages.at(-1);
  assert.ok(note?.details);
  assert.equal(note.role, "custom");
  assert.equal(note.display, false);
  assert.match(note.content, /memory_checkpoint/);
  assert.match(note.content, /итог/);
  assert.equal((await forModel(f))?.messages.at(-1)?.details?.request_id, note.details.request_id);
  const ack = await f.execute("memory_checkpoint", { request_id: note.details.request_id, outcome: "no_durable_knowledge" });
  assert.equal(ack.details.status, "ok");
  observeEdit(f, "AfterAck.kt");
  assert.equal(await forModel(f), undefined, "one automatic batch per run even when new events arrive");
  await f.handlers.get("agent_settled")!({}, f.ctx);
  assert.equal(await forModel(f), undefined);
  assert.notEqual(await autoRequestId(f), note.details.request_id);
});

test("Pi leaves checkpoint work pending if the checkpoint tool is not active", async (t) => {
  const f = await setup(t);
  f.inactiveTools.add("memory_checkpoint");
  observeEdit(f, "Feature.kt");
  await beginRun(f);
  assert.equal(await forModel(f), undefined);
  assert.equal(stateFor(f.dataRoot, "pi-test").checkpoint_request, undefined);
  assert.equal(stateFor(f.dataRoot, "pi-test").pending, true);
  f.inactiveTools.clear();
  assert.ok(await autoRequestId(f));
});

test("Pi acknowledges no durable knowledge without writing a topic or repeating after cooldown", async (t) => {
  const f = await setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  observeEdit(f, "First.kt");
  const id = await autoRequestId(f);
  const ack = await f.execute("memory_checkpoint", { request_id: id, outcome: "no_durable_knowledge" });
  assert.equal(ack.details.status, "ok", ack.content[0].text);
  assert.equal(ack.details.outcome, "no_durable_knowledge");
  assert.deepEqual(topicFiles(f), []);
  const state = stateFor(f.dataRoot, "pi-test");
  assert.deepEqual(state.events, []);
  assert.equal(state.pending, false);
  assert.equal(state.last_ack_reason, "no_durable_knowledge");
  now += 901_000;
  await beginRun(f);
  assert.equal(await forModel(f), undefined);
});

for (const outcome of ["no_durable_knowledge", "checkpointed"]) {
  test(`Pi ${outcome} only acknowledges the requested edits, including with bounded observations`, async (t) => {
    const f = await setup(t);
    const now = Date.now();
    t.mock.method(Date, "now", () => now); // All edits have the same timestamp.
    writeJson(path.join(f.dataRoot, "config.json"), { max_observation_events: 2 });
    observeEdit(f, "Old1.kt");
    observeEdit(f, "Old2.kt");
    const id = await autoRequestId(f);
    observeEdit(f, "New.kt"); // Old1 dropped; Old2 must be removed but New kept.
    const proposal = makeProposal(f.project, makeItem("new-knowledge", "New durable knowledge"));
    const params = outcome === "checkpointed" ? { proposal } : { outcome };
    const result = await f.execute("memory_checkpoint", { ...params, request_id: id });
    assert.equal(result.details.status, "ok", result.content[0].text);
    assert.equal(result.details.outcome, outcome);
    if (outcome === "checkpointed") assert.deepEqual(result.details.written, ["new-knowledge"]);
    const state = stateFor(f.dataRoot, "pi-test");
    assert.deepEqual(state.events?.map((event) => event.kind === "edit" ? event.file : undefined), ["New.kt"]);
    assert.equal(state.pending, true);

    const nextId = await autoRequestId(f);
    assert.notEqual(nextId, id);
    const before = stateFor(f.dataRoot, "pi-test");
    const stale = await f.execute("memory_checkpoint", { outcome: "no_durable_knowledge", request_id: id });
    assert.equal(stale.isError, true);
    assert.deepEqual(stateFor(f.dataRoot, "pi-test"), before);
  });
}

test("Pi does not settle an automatic request on invalid acknowledgement or invalid proposal", async (t) => {
  const f = await setup(t);
  observeEdit(f, "First.kt");
  const id = await autoRequestId(f);
  const before = stateFor(f.dataRoot, "pi-test");
  const proposal = makeProposal(f.project, makeItem("valid-note", "Valid note"));
  for (const params of [
    { outcome: "no_durable_knowledge" },
    { request_id: "unknown", outcome: "no_durable_knowledge" },
    { request_id: id, outcome: "no_durable_knowledge", proposal },
    { request_id: id, proposal: { items: [] } },
    { request_id: "unknown", proposal },
  ]) {
    assert.equal((await f.execute("memory_checkpoint", params)).isError, true, JSON.stringify(params));
    assert.deepEqual(stateFor(f.dataRoot, "pi-test"), before);
    assert.deepEqual(topicFiles(f), []);
  }
  const manual = await f.execute("memory_checkpoint", { proposal });
  assert.deepEqual(manual.details.written, ["valid-note"]);
  assert.deepEqual(stateFor(f.dataRoot, "pi-test"), before, "a manual write cannot acknowledge a pending automatic request");
});

test("Pi can retry an unacknowledged compaction request and preserves a newer compaction signal", async (t) => {
  const f = await setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const compact = () => f.handlers.get("session_before_compact")!({}, f.ctx);
  await compact();
  const first = await autoRequestId(f);
  await beginRun(f);
  assert.equal(await forModel(f), undefined);
  now += 901_000;
  const retry = await autoRequestId(f);
  assert.notEqual(retry, first);
  await compact();
  const ack = await f.execute("memory_checkpoint", { request_id: retry, outcome: "no_durable_knowledge" });
  assert.equal(ack.details.status, "ok", ack.content[0].text);
  assert.equal(stateFor(f.dataRoot, "pi-test").force, true);
  assert.notEqual(await autoRequestId(f), retry);
});

test("Pi setup and doctor commands report runtime and shared memory health", async (t) => {
  const f = await setup(t);
  seed(f);
  await f.commands.get("memory:setup")!.handler("", f.ctx);
  assert.match(f.notifications.at(-1)?.message || "", /Node\.js/);
  await f.commands.get("memory:doctor")!.handler("", f.ctx);
  assert.match(f.notifications.at(-1)?.message || "", /active/);
  assert.equal(dataRoot(), fs.realpathSync(f.dataRoot));
  assert.ok(fs.existsSync(f.dataRoot));
});
