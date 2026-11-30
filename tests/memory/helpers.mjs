import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PLUGIN_ROOT = REPO_ROOT;
export const RUNNER = path.join(PLUGIN_ROOT, "shared", "run.mjs");

export function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-kimi-js-"));
  const project = path.join(root, "project");
  const dataRoot = path.join(root, "data");
  fs.mkdirSync(project, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, project, dataRoot };
}

export function environment(dataRoot, overrides = {}) {
  return { ...process.env, AI_HARNESS_HOME: dataRoot, ...overrides };
}

export function run(command, args, options = {}) {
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

export function runCli(args, options = {}) {
  return run(process.execPath, [RUNNER, ...args], options);
}

export function runHook(name, payload, options = {}) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  return run(process.execPath, [path.join(PLUGIN_ROOT, "adapters", "kimi", "hooks", name), ...options.args || []], {
    ...options,
    input,
  });
}

export function filesUnder(directory) {
  if (!fs.existsSync(directory)) return [];
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...filesUnder(target));
    else if (entry.isFile()) result.push(target);
  }
  return result.sort();
}

export function topicPath(dataRoot, topicId, scope = "project") {
  if (scope === "global") return path.join(dataRoot, "memory", "global", "topics", topicId + ".md");
  const matches = filesUnder(path.join(dataRoot, "memory", "projects"))
    .filter((file) => file.endsWith(path.join("topics", topicId + ".md")));
  if (matches.length !== 1) throw new Error(`Expected one ${topicId}, got ${matches.join(", ")}`);
  return matches[0];
}

export function readMeta(file) {
  const raw = fs.readFileSync(file, "utf8");
  return JSON.parse(raw.split("---\n")[1]);
}

export function makeItem(topicId = "memory-design", title = "Kimi memory design", overrides = {}) {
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

export function makeProposal(project, items, options = {}) {
  const normalized = Array.isArray(items) ? items : [items];
  const scope = options.scope || "project";
  const result = { scope, reason: options.reason || "test", items: normalized };
  if (scope === "project") result.project_root = project;
  return result;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}
