import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PLUGIN_ROOT, filesUnder } from "./helpers.mjs";

const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "kimi.plugin.json"), "utf8"));

function productionFiles() {
  return [
    path.join(PLUGIN_ROOT, "kimi.plugin.json"),
    path.join(PLUGIN_ROOT, "README.md"),
    path.join(PLUGIN_ROOT, "SYSTEM.md"),
    ...["commands", "hooks", "scripts", "skills"].flatMap((directory) => filesUnder(path.join(PLUGIN_ROOT, directory))),
  ].filter((file) => fs.existsSync(file));
}

test("manifest declares Kimi-only memory with direct Node hooks", () => {
  assert.equal(manifest.name, "memory-kimi");
  assert.equal(manifest.systemPromptPath, "./SYSTEM.md");
  assert.equal(manifest.sessionStart.skill, "memory-bootstrap");
  assert.equal(manifest.agents, undefined);
  assert.equal(manifest.mcpServers, undefined);
  assert.deepEqual(
    new Set(manifest.hooks.map((hook) => hook.event)),
    new Set(["SessionStart", "PostToolUse", "PreCompact", "Stop", "SubagentStop"]),
  );
  for (const hook of manifest.hooks) {
    if (hook.event === "SessionStart") {
      assert.equal(hook.command, "node ./scripts/run.mjs setup --json");
    } else {
      assert.match(hook.command, /^node \.\/hooks\/[a-z_]+\.mjs$/);
      const target = hook.command.replace("node ./", "");
      assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, target)), hook.command);
    }
  }
});

test("all skills and commands keep their names", () => {
  const skills = ["memory-bootstrap", "memory-checkpoint", "memory-search", "memory-maintenance", "memory-doctor", "memory-setup"];
  for (const name of skills) {
    const text = fs.readFileSync(path.join(PLUGIN_ROOT, "skills", name, "SKILL.md"), "utf8");
    assert.match(text, new RegExp(`^name: ${name}$`, "m"));
    assert.match(text, /^description: .+/m);
  }
  for (const name of ["checkpoint", "search", "maintenance", "doctor", "setup"]) {
    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, "commands", name + ".md")));
  }
});

test("bootstrap, checkpoint and maintenance retain bounded workflow", () => {
  const read = (name) => fs.readFileSync(path.join(PLUGIN_ROOT, "skills", name, "SKILL.md"), "utf8");
  assert.match(read("memory-bootstrap"), /setup/);
  assert.match(read("memory-bootstrap"), /context/);
  assert.match(read("memory-bootstrap"), /не после каждого сообщения/);
  for (const required of ["expected_revision", "supersedes", "conflict", "sources", "ack"]) {
    assert.ok(read("memory-checkpoint").includes(required), required);
  }
  for (const required of ["dry-run", "duplicate", "archive", "CATALOG.md"]) {
    assert.ok(read("memory-maintenance").includes(required), required);
  }
});

test("subagent instructions do not override built-in agents", () => {
  const system = fs.readFileSync(path.join(PLUGIN_ROOT, "SYSTEM.md"), "utf8");
  for (const required of ["memory-kimi:memory-search", "memory-kimi:memory-checkpoint", "git log", "Skill"]) {
    assert.ok(system.includes(required), required);
  }
  assert.ok(!system.includes("override: true"));
  assert.ok(fs.readFileSync(path.join(PLUGIN_ROOT, "README.md"), "utf8").includes("${plugin_sections}"));
});

test("plugin has no laptop-specific Claude synchronization", () => {
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "commands", "sync-claude.md")), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "skills", "memory-sync-claude")), false);
  for (const file of productionFiles()) {
    if (![".json", ".md", ".mjs"].includes(path.extname(file))) continue;
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/sync-claude|migrate-claude|migrateClaude|\.claude\/memory/.test(text), file);
  }
});

test("plugin contains only JS runtime and no Python dependency", () => {
  const files = productionFiles();
  assert.deepEqual(files.filter((file) => file.endsWith(".py")), []);
  for (const file of files) {
    if (![".json", ".md", ".mjs"].includes(path.extname(file))) continue;
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!text.includes("ai-memory"), file);
    assert.ok(!/python3?|MEMORY_KIMI_PYTHON|runtime\.json/i.test(text), file);
  }
});
