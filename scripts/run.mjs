#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jsonStringify } from "./fs_lib.mjs";
import { detectRuntime } from "./runtime_lib.mjs";

function expandHome(value) {
  const text = String(value || "");
  if (text === "~") return os.homedir();
  if (text.startsWith("~/")) return path.join(os.homedir(), text.slice(2));
  return text;
}

function dataRoot(args) {
  return path.resolve(expandHome(option(args, "--data-root") || process.env.AI_HARNESS_HOME || path.join(os.homedir(), ".ai-harness")));
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
}

function printJson(value) {
  process.stdout.write(jsonStringify(value) + "\n");
}

async function store(args) {
  const runtime = detectRuntime();
  if (runtime.status !== "ok") {
    const error = new Error(`memory-kimi runtime is unavailable: ${runtime.issues.join("; ")}. Run /memory-kimi:setup. ${runtime.install_hints.join(" ")}`);
    error.exitCode = 1;
    throw error;
  }
  const { MemoryStore } = await import("./memory_lib.mjs");
  return new MemoryStore(dataRoot(args));
}

function required(value, name) {
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function usage() {
  process.stdout.write(`memory-kimi (Node.js 24+)\n\nCommands:\n  setup [--json]\n  init\n  context [--cwd path] [--query text] [--max-chars n]\n  apply <proposal.json|-> [--cwd path] [--session-id id]\n  search <query> [--cwd path] [--scope auto|global|project] [--json] [--archived]\n  audit [--cwd path] [--scope all|auto|global|project] [--json]\n  reindex\n  ack --session-id id [--cwd path] [--reason reason]\n  doctor [--cwd path]\n  compact-history [--cwd path] [--keep-revisions n]\n  migrate-v2 [--dry-run|--apply]\n\nEnvironment: AI_HARNESS_HOME\n`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    usage();
    return 0;
  }
  const command = args[0];
  if (command === "setup") {
    const report = { ...detectRuntime(), data_root: dataRoot(args) };
    if (args.includes("--json")) printJson(report);
    else if (report.status === "ok") process.stdout.write(`memory-kimi is ready. Node.js ${report.node.version}; FTS5 available. Git optional: ${report.git.available ? "found" : "not found"}.\n`);
    if (report.status !== "ok") {
      process.stderr.write(`memory-kimi: ${report.issues.join("; ")}. ${report.install_hints.join(" ")}\n`);
      return 1;
    }
    return 0;
  }
  const memory = await store(args);
  const cwd = option(args, "--cwd") || process.cwd();
  if (command === "init") {
    printJson(memory.init());
    return 0;
  }
  if (command === "context") {
    process.stdout.write(memory.context(cwd, {
      maxChars: Number(option(args, "--max-chars") || 20000),
      query: option(args, "--query"),
    }));
    return 0;
  }
  if (command === "apply") {
    const file = required(args[1], "proposal file");
    const proposal = JSON.parse(file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(file), "utf8"));
    if ((proposal.scope || "project") === "project" && !proposal.project_root) proposal.project_root = cwd;
    const sessionId = option(args, "--session-id");
    if (sessionId) proposal.session_id = sessionId;
    printJson(memory.apply(proposal));
    return 0;
  }
  if (command === "search") {
    const query = required(args[1], "search query");
    const rows = memory.search(query, {
      cwd,
      scope: option(args, "--scope") || "auto",
      limit: Number(option(args, "--limit") || 5),
      includeArchived: args.includes("--archived"),
    });
    if (args.includes("--json")) {
      printJson(rows);
      return 0;
    }
    if (!rows.length) {
      process.stdout.write("No memory topics found.\n");
      return 0;
    }
    const maxChars = Number(option(args, "--max-chars") || 6000);
    const text = rows.map((row) => `${row.title} [${row.scope}/${row.type}]\n${row.path}\n${row.summary}\n${row.snippet}`).join("\n\n---\n\n");
    process.stdout.write(text.slice(0, maxChars) + "\n");
    return 0;
  }
  if (command === "audit") {
    const report = memory.audit(cwd, option(args, "--scope") || "all");
    if (args.includes("--json")) printJson(report);
    else {
      process.stdout.write(`Topics: ${report.topic_count}; findings: ${report.finding_count}\n`);
      for (const finding of report.findings) process.stdout.write(jsonStringify(finding, 0) + "\n");
    }
    return 0;
  }
  if (command === "reindex") {
    printJson(memory.reindex());
    return 0;
  }
  if (command === "ack") {
    printJson(memory.ack(required(option(args, "--session-id"), "--session-id"), cwd, option(args, "--reason") || "checkpointed"));
    return 0;
  }
  if (command === "doctor") {
    printJson(memory.doctor(option(args, "--cwd") || null));
    return 0;
  }
  if (command === "compact-history") {
    printJson(memory.compactHistory(option(args, "--cwd") || null, Number(option(args, "--keep-revisions") || 20)));
    return 0;
  }
  if (command === "migrate-v2") {
    printJson(memory.migrateSchemaV2(!args.includes("--apply")));
    return 0;
  }
  throw new Error(`unknown command: ${command}`);
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`memory-kimi: ${error.message}\n`);
  process.exitCode = error.exitCode || 2;
}
