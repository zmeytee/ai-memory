import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PLUGIN_ROOT, environment, filesUnder, fixture, run } from "./helpers.ts";

const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "kimi.plugin.json"), "utf8")) as {
  name: string;
  version: string;
  skills: string;
  commands: string;
  systemPromptPath: string;
  sessionStart: { skill: string };
  agents?: unknown;
  mcpServers?: unknown;
  hooks: { event: string; command: string }[];
};
const KIMI_ROOT = path.join(PLUGIN_ROOT, "adapters", "kimi");

function productionFiles() {
  return [
    path.join(PLUGIN_ROOT, "kimi.plugin.json"),
    path.join(PLUGIN_ROOT, "package.json"),
    path.join(PLUGIN_ROOT, "README.md"),
    ...["adapters", "shared"].flatMap((directory) => filesUnder(path.join(PLUGIN_ROOT, directory))),
  ].filter((file) => fs.existsSync(file));
}

test("Kimi manifest uses shared core and its own adapter", () => {
  assert.equal(manifest.name, "memory-kimi");
  assert.equal(manifest.skills, "./adapters/kimi/skills/");
  assert.equal(manifest.commands, "./adapters/kimi/commands/");
  assert.equal(manifest.systemPromptPath, "./adapters/kimi/SYSTEM.md");
  assert.equal(manifest.sessionStart.skill, "memory-bootstrap");
  assert.equal(manifest.agents, undefined);
  assert.equal(manifest.mcpServers, undefined);
  assert.deepEqual(
    new Set(manifest.hooks.map((hook) => hook.event)),
    new Set(["SessionStart", "PostToolUse", "PreCompact", "Stop", "SubagentStop"]),
  );
  for (const hook of manifest.hooks) {
    if (hook.event === "SessionStart") {
      assert.equal(hook.command, "node ./shared/run.ts setup --json");
    } else {
      assert.match(hook.command, /^node \.\/adapters\/kimi\/hooks\/[a-z_]+\.ts$/);
    }
    const target = hook.command.match(/^node (\S+)/)?.[1];
    assert.ok(target, hook.command);
    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, target)), hook.command);
  }
});

test("all Kimi skills and commands keep their names", () => {
  const skills = ["memory-bootstrap", "memory-checkpoint", "memory-search", "memory-maintenance", "memory-doctor", "memory-setup"];
  for (const name of skills) {
    const text = fs.readFileSync(path.join(KIMI_ROOT, "skills", name, "SKILL.md"), "utf8");
    assert.match(text, new RegExp(`^name: ${name}$`, "m"));
    assert.match(text, /^description: .+/m);
  }
  for (const name of ["checkpoint", "search", "maintenance", "doctor", "setup"]) {
    assert.ok(fs.existsSync(path.join(KIMI_ROOT, "commands", name + ".md")));
  }
});

test("bootstrap, checkpoint and maintenance retain bounded workflow", () => {
  const read = (name: string) => fs.readFileSync(path.join(KIMI_ROOT, "skills", name, "SKILL.md"), "utf8");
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
  const system = fs.readFileSync(path.join(KIMI_ROOT, "SYSTEM.md"), "utf8");
  for (const required of ["memory-kimi:memory-search", "memory-kimi:memory-checkpoint", "git log", "Skill"]) {
    assert.ok(system.includes(required), required);
  }
  assert.ok(!system.includes("override: true"));
  assert.ok(fs.readFileSync(path.join(PLUGIN_ROOT, "README.md"), "utf8").includes("${plugin_sections}"));
});

test("plugin has no laptop-specific Claude synchronization", () => {
  assert.equal(fs.existsSync(path.join(KIMI_ROOT, "commands", "sync-claude.md")), false);
  assert.equal(fs.existsSync(path.join(KIMI_ROOT, "skills", "memory-sync-claude")), false);
  for (const file of productionFiles()) {
    if (![".json", ".md", ".ts", ".mjs"].includes(path.extname(file))) continue;
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/sync-claude|migrate-claude|migrateClaude|\.claude\/memory/.test(text), file);
  }
});

test("plugin uses the Node.js runtime with TypeScript entry points and explicit legacy shims", () => {
  const files = productionFiles();
  assert.deepEqual(files.filter((file) => file.endsWith(".py")), []);
  assert.deepEqual(files.filter((file) => file.endsWith(".mjs")).map((file) => path.relative(PLUGIN_ROOT, file)).sort(),
    ["shared/fs_lib.mjs", "shared/memory_lib.mjs", "shared/run.mjs"]);
  for (const file of files) {
    if (![".json", ".md", ".ts", ".mjs"].includes(path.extname(file))) continue;
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/python3?|MEMORY_KIMI_PYTHON|runtime\.json/i.test(text), file);
  }
});

test("legacy Node entry points forward to the canonical TypeScript modules", (t) => {
  const f = fixture(t);
  const env = environment(f.dataRoot);
  const cli = run(process.execPath, ["shared/run.mjs", "setup", "--json"], { cwd: PLUGIN_ROOT, env });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).status, "ok");
  const imports = run(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { MemoryStore as legacyStore } from './shared/memory_lib.mjs';
    import { MemoryStore } from './shared/memory_lib.ts';
    import { sha256 as legacyHash } from './shared/fs_lib.mjs';
    import { sha256 } from './shared/fs_lib.ts';
    assert.equal(legacyStore, MemoryStore);
    assert.equal(legacyHash, sha256);
  `], { cwd: PLUGIN_ROOT, env });
  assert.equal(imports.status, 0, imports.stderr);
});

test("Pi package exposes only the Pi adapter without runtime dependencies", () => {
  const packagePath = path.join(PLUGIN_ROOT, "package.json");
  assert.ok(fs.existsSync(packagePath));
  const manifestPi = JSON.parse(fs.readFileSync(packagePath, "utf8"));
  assert.equal(manifestPi.name, "ai-memory");
  assert.equal(manifestPi.version, manifest.version);
  assert.ok(manifestPi.keywords.includes("pi-package"));
  assert.deepEqual(manifestPi.pi.extensions, ["./adapters/pi/extension.ts"]);
  assert.equal(manifestPi.pi.changelogPath, "");
  assert.equal(manifestPi.engines.node, ">=24");
  assert.deepEqual(manifestPi.dependencies || {}, {});
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, "adapters", "pi", "extension.ts")));
});

test("checkpoint proposal format belongs to shared core", () => {
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, "shared", "proposal-format.md")));
  const checkpoint = fs.readFileSync(path.join(KIMI_ROOT, "skills", "memory-checkpoint", "SKILL.md"), "utf8");
  assert.ok(checkpoint.includes("${KIMI_SKILL_DIR}/../../../../shared/proposal-format.md"));
});
