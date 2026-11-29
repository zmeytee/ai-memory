import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export function runtimeReport(options = {}) {
  const nodeVersion = options.nodeVersion || process.version;
  const major = Number(nodeVersion.replace(/^v/, "").split(".")[0]);
  const sqlite = options.sqlite === true;
  const fts5 = options.fts5 === true;
  const issues = [];
  if (!Number.isInteger(major) || major < 24) issues.push("Node.js 24+ is required for the built-in SQLite runtime");
  if (!sqlite) issues.push("node:sqlite is unavailable in this Node.js runtime");
  if (sqlite && !fts5) issues.push("SQLite FTS5 is unavailable in this Node.js runtime");
  return {
    status: issues.length ? "missing" : "ok",
    node: { version: nodeVersion, major, sqlite, fts5 },
    git: {
      available: options.gitAvailable === true,
      required: false,
      purpose: "Shared project identity across Git worktrees; without Git, cwd remains the project identity",
    },
    issues,
    install_hints: issues.length ? ["Install or upgrade Node.js 24+: https://nodejs.org/"] : [],
  };
}

export function detectRuntime() {
  let sqlite = false;
  let fts5 = false;
  try {
    const { DatabaseSync } = require("node:sqlite");
    sqlite = true;
    const database = new DatabaseSync(":memory:");
    database.exec("CREATE VIRTUAL TABLE memory_kimi_probe USING fts5(content)");
    database.close();
    fts5 = true;
  } catch {}
  const git = spawnSync("git", ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  return runtimeReport({
    nodeVersion: process.version,
    sqlite,
    fts5,
    gitAvailable: !git.error && git.status === 0,
  });
}
