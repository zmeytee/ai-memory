import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataRoot } from "../../shared/observations.mjs";
import { runtimeReport } from "../../shared/runtime_lib.mjs";
import { environment, fixture, runCli } from "./helpers.mjs";

test("setup validates current Node and FTS5 without runtime.json", (t) => {
  const f = fixture(t);
  const result = runCli(["setup", "--json"], { cwd: f.project, env: environment(f.dataRoot) });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "ok");
  assert.ok(Number(report.node.major) >= 24);
  assert.equal(report.node.sqlite, true);
  assert.equal(report.node.fts5, true);
  assert.equal(report.git.required, false);
  assert.equal(report.python, undefined);
  assert.equal(fs.existsSync(path.join(f.dataRoot, "runtime.json")), false);
});

test("runtime report rejects old Node", () => {
  const report = runtimeReport({ nodeVersion: "v20.19.0", sqlite: true, fts5: true, gitAvailable: true });
  assert.equal(report.status, "missing");
  assert.match(report.issues.join("\n"), /Node\.js 24/);
});

test("runtime report rejects unavailable FTS5", () => {
  const report = runtimeReport({ nodeVersion: "v24.0.0", sqlite: true, fts5: false, gitAvailable: true });
  assert.equal(report.status, "missing");
  assert.match(report.issues.join("\n"), /FTS5/);
});

test("Git remains optional with an empty PATH", (t) => {
  const f = fixture(t);
  const result = runCli(["setup", "--json"], { cwd: f.project, env: environment(f.dataRoot, { PATH: "" }) });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.git.available, false);
  assert.equal(report.git.required, false);
  assert.equal(report.status, "ok");
});

test("CLI search and apply work without creating runtime state", (t) => {
  const f = fixture(t);
  const proposal = {
    scope: "project", project_root: f.project, reason: "runtime",
    items: [{ operation: "upsert", id: "node-only", type: "decision", title: "Node only", summary: "Node only", content: "Node only memory", sources: [{ type: "file", value: "docs/memory.md" }] }],
  };
  const applied = runCli(["apply", "-", "--cwd", f.project], { cwd: f.project, env: environment(f.dataRoot), input: JSON.stringify(proposal) });
  assert.equal(applied.status, 0, applied.stderr);
  const found = runCli(["search", "Node only", "--cwd", f.project, "--json"], { cwd: f.project, env: environment(f.dataRoot) });
  assert.equal(found.status, 0, found.stderr);
  assert.equal(JSON.parse(found.stdout)[0].id, "node-only");
  assert.equal(fs.existsSync(path.join(f.dataRoot, "runtime.json")), false);
});

test("CLI and observations default to the dedicated ai-memory directory", (t) => {
  const previous = process.env.AI_HARNESS_HOME;
  delete process.env.AI_HARNESS_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.AI_HARNESS_HOME;
    else process.env.AI_HARNESS_HOME = previous;
  });
  const env = { ...process.env };
  delete env.AI_HARNESS_HOME;
  const result = runCli(["setup", "--json"], { env });
  assert.equal(result.status, 0, result.stderr);
  const expected = path.join(os.homedir(), ".ai-memory");
  assert.equal(JSON.parse(result.stdout).data_root, expected);
  assert.equal(dataRoot(), expected);
});
