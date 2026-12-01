import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type { MemoryScope, Proposal, ProposalItem, TopicMetadata, UpsertItem } from "../../shared/types.ts";

type RunOptions = { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; args?: string[] };

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PLUGIN_ROOT = REPO_ROOT;
export const RUNNER = path.join(PLUGIN_ROOT, "shared", "run.ts");

export function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-kimi-js-"));
  const project = path.join(root, "project");
  const dataRoot = path.join(root, "data");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, project, dataRoot };
}

export function environment(dataRoot: string, overrides: NodeJS.ProcessEnv = {}) {
  return { ...process.env, AI_HARNESS_HOME: dataRoot, ...overrides };
}

export function run(command: string, args: string[], options: RunOptions = {}) {
  const result = spawnSync(command, args, {
    input: options.input,
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout || 20000,
  });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    error: result.error,
  };
}

export function runCli(args: string[], options: RunOptions = {}) {
  return run(process.execPath, [RUNNER, ...args], options);
}

export function runHook(name: string, payload: unknown, options: RunOptions = {}) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  return run(process.execPath, [path.join(PLUGIN_ROOT, "adapters", "kimi", "hooks", name), ...options.args || []], {
    ...options,
    input,
  });
}

export function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...filesUnder(target));
    else if (entry.isFile()) result.push(target);
  }
  return result.sort();
}

export function topicPath(dataRoot: string, topicId: string, scope: MemoryScope = "project") {
  if (scope === "global") return path.join(dataRoot, "memory", "global", "topics", topicId + ".md");
  const matches = filesUnder(path.join(dataRoot, "memory", "projects"))
    .filter((file) => file.endsWith(path.join("topics", topicId + ".md")));
  if (matches.length !== 1) throw new Error(`Expected one ${topicId}, got ${matches.join(", ")}`);
  return matches[0];
}

export function readMeta(file: string): TopicMetadata {
  const raw = fs.readFileSync(file, "utf8");
  return JSON.parse(raw.split("---\n")[1]) as TopicMetadata;
}

export function makeItem(topicId = "memory-design", title = "Kimi memory design", overrides: Partial<UpsertItem> = {}): UpsertItem {
  return {
    operation: "upsert",
    id: topicId,
    type: "decision",
    title,
    summary: "Structured durable memory with bounded retrieval",
    content: "Store concise decisions and source links, not transcripts.",
    tags: ["kimi", "memory"],
    sources: [{ type: "file", value: "docs/memory.md" }],
    ...overrides,
  };
}

export function makeProposal(project: string, items: ProposalItem | ProposalItem[], options: { scope?: MemoryScope; reason?: string } = {}): Proposal {
  const normalized = Array.isArray(items) ? items : [items];
  const scope = options.scope || "project";
  const result: Proposal = { scope, reason: options.reason || "test", items: normalized };
  if (scope === "project") result.project_root = project;
  return result;
}

export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
