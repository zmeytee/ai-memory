import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { DEFAULT_TASK_PATTERN, enrichTopic, nowIso } from "./metadata_lib.ts";
import { ScopeIndex, type IndexRow } from "./index_lib.ts";
import { ScopeTransaction } from "./transaction_lib.ts";
import { withFileLock } from "./coordination_lib.ts";
import {
  atomicWrite,
  filesUnder,
  isInside,
  jsonStringify,
  loadJson,
  normalizeTitle,
  realpath,
  sha256,
} from "./fs_lib.ts";
import type {
  ApplyResult, ArchiveItem, ConflictItem, MemoryConfig, MergeItem, ObservationState,
  Proposal, ProposalItem, Scope, SearchOptions, StoreScope, StoredConfig, StoredTopic,
  Topic, TopicMetadata, UpsertItem,
} from "./types.ts";

type ProjectRegistration = { id: string; name: string; common: string; roots: string[] };
type ProjectRegistry = { version?: number; projects: ProjectRegistration[] };
type WriteScope = Scope & { transaction: ScopeTransaction };
type TopicMap = Record<string, StoredTopic>;
type HistoryOperation = "create" | "update" | "conflict" | "archive" | "merge";
type AuditFinding = { scope: string } & (
  | { kind: "oversize"; id: string; chars: number }
  | { kind: "conflict" | "unindexed"; id: string }
  | { kind: "duplicate_title" | "duplicate_content"; ids: string[] }
  | { kind: "broken_link"; file: string; target: string }
  | { kind: "index_oversize"; bytes: number }
);

export { atomicWrite, loadJson, normalizeTitle, nowIso, withFileLock };

export const DEFAULT_CONFIG: MemoryConfig = {
  schema_version: 2,
  auto_checkpoint: true,
  min_edit_events: 1,
  min_research_events: 3,
  request_cooldown_seconds: 900,
  index_sync_seconds: 60,
  history_keep_revisions: 20,
  max_index_bytes: { global: 8192, project: 12288 },
  max_topic_chars: 6000,
  max_observation_events: 200,
  task_pattern: DEFAULT_TASK_PATTERN,
};

const SECRET_PATTERNS = [
  /authorization\s*:\s*bearer\s+[a-z0-9._~=-]{24,}/i,
  /(?:api[_-]?key|token|password|secret)\s*[:=]\s*['"]?[a-z0-9._~=-]{20,}/i,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

function expandHome(value: string) {
  const text = String(value || "");
  if (text === "~") return os.homedir();
  if (text.startsWith("~/")) return path.join(os.homedir(), text.slice(2));
  return text;
}

export function safeSessionId(sessionId: string) {
  return String(sessionId || "unknown").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 160) || "unknown";
}

export function observationPath(dataRoot: string, sessionId: string) {
  return path.join(dataRoot, "state", "observations", safeSessionId(sessionId) + ".json");
}

export function normalizeId(value: unknown) {
  const id = String(value || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/.test(id)) throw new Error("invalid topic id");
  return id;
}

export function generatedId(title: string, content: string) {
  const digest = sha256(`${title}\n${content}`).slice(0, 12);
  const ascii = String(title).normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\x00-\x7F]/g, "").toLowerCase();
  const slug = ascii.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/g, "");
  return `${slug || "topic"}-${digest}`;
}

export function checkSecrets(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) throw new Error("secret-like content is not allowed in durable memory");
  }
}

export function parseTopic(file: string): StoredTopic {
  const target = path.resolve(file);
  const raw = fs.readFileSync(target, "utf8");
  if (!raw.startsWith("---\n")) throw new Error(`missing topic frontmatter: ${target}`);
  const parts = raw.split("---\n");
  if (parts.length < 3) throw new Error(`invalid topic frontmatter: ${target}`);
  const meta = JSON.parse(parts[1]) as TopicMetadata;
  const body = parts.slice(2).join("---\n");
  return { path: target, meta, body: body.trim() + "\n", raw };
}

export function serializeTopic(meta: TopicMetadata, body: string) {
  return `---\n${jsonStringify(meta)}\n---\n\n${body.trim()}\n`;
}

export function topicSignature(meta: TopicMetadata, body: string) {
  return jsonStringify({
    title: meta.title || "",
    summary: meta.summary || "",
    type: meta.type || "reference",
    tags: [...(meta.tags || [])].sort(),
    sources: meta.sources || [],
    supersedes: [...(meta.supersedes || [])].sort(),
    import_source_hash: meta.import_source_hash || null,
    body: body.trim(),
  }, 0);
}

function sortedUnique(values: string[]) {
  return [...new Set(values)].sort();
}

export class MemoryStore {
  dataRoot: string;
  memoryRoot: string;
  stateRoot: string;
  config: MemoryConfig;
  indexInstances = new Map<string, ScopeIndex>();

  constructor(dataRoot: string) {
    this.dataRoot = realpath(expandHome(dataRoot));
    this.memoryRoot = path.join(this.dataRoot, "memory");
    this.stateRoot = path.join(this.dataRoot, "state");
    this.config = this.readConfig();
  }

  readConfig(): MemoryConfig {
    const stored = loadJson<StoredConfig>(path.join(this.dataRoot, "config.json"), {});
    return {
      ...DEFAULT_CONFIG, ...stored,
      max_index_bytes: { ...DEFAULT_CONFIG.max_index_bytes, ...(stored.max_index_bytes || {}) },
    };
  }

  globalScope(): Scope {
    return { kind: "global", id: "global", root: path.join(this.memoryRoot, "global") };
  }

  ensureScopeDirs(scope: Scope) {
    for (const relative of ["topics", "archive", "history", "history/snapshots"]) {
      fs.mkdirSync(path.join(scope.root, relative), { recursive: true });
    }
  }

  ensureBaseWithoutReindex() {
    fs.mkdirSync(path.join(this.memoryRoot, "projects"), { recursive: true });
    const registry = path.join(this.memoryRoot, "projects", "registry.json");
    if (!fs.existsSync(registry)) atomicWrite(registry, JSON.stringify({ version: 1, projects: [] }, null, 2) + "\n");
    this.ensureScopeDirs(this.globalScope());
  }

  ensureBase() {
    this.ensureBaseWithoutReindex();
    const scope = this.globalScope();
    if (!fs.existsSync(path.join(scope.root, "MEMORY.md"))) this.rebuildScopeIndex(scope);
  }

  init() {
    this.ensureBase();
    const configPath = path.join(this.dataRoot, "config.json");
    if (!fs.existsSync(configPath)) atomicWrite(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n");
    this.reindex();
    return { data_root: this.dataRoot, status: "ok" };
  }

  projectIdentity(cwd?: string | null) {
    const current = realpath(expandHome(cwd || process.cwd()));
    let root = current;
    let key = current;
    let name = path.basename(current) || "project";
    const top = spawnSync("git", ["-C", current, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000 });
    const common = spawnSync("git", ["-C", current, "rev-parse", "--git-common-dir"], { encoding: "utf8", timeout: 5000 });
    if (top.status === 0 && common.status === 0) {
      root = realpath(top.stdout.trim());
      // --git-common-dir can be relative to the directory passed to git -C.
      const commonPath = realpath(path.resolve(current, common.stdout.trim()));
      key = commonPath;
      name = path.basename(commonPath) === ".git" ? path.basename(path.dirname(commonPath)) : path.basename(root);
    }
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "project";
    return { id: `${slug}-${sha256(key).slice(0, 10)}`, name, root: String(root), common: String(key) };
  }

  projectScope(cwd: string): Scope {
    this.ensureBase();
    const identity = this.projectIdentity(cwd);
    const registryPath = path.join(this.memoryRoot, "projects", "registry.json");
    withFileLock(this.dataRoot, "project-registry", () => {
      const registry = loadJson<ProjectRegistry>(registryPath, { version: 1, projects: [] });
      if (!Array.isArray(registry.projects)) registry.projects = [];
      let current = registry.projects.find((row) => row.id === identity.id);
      if (!current) {
        current = { id: identity.id, name: identity.name, common: identity.common, roots: [identity.root] };
        registry.projects.push(current);
      } else {
        if (!Array.isArray(current.roots)) current.roots = [];
        if (!current.roots.includes(identity.root)) current.roots.push(identity.root);
      }
      atomicWrite(registryPath, jsonStringify(registry) + "\n");
    });
    const scope: Scope = { kind: "project", id: identity.id, root: path.join(this.memoryRoot, "projects", identity.id) };
    this.ensureScopeDirs(scope);
    if (!fs.existsSync(path.join(scope.root, "MEMORY.md"))) this.rebuildScopeIndex(scope);
    return scope;
  }

  scopes(scope: StoreScope = "all", cwd: string | null = null): Scope[] {
    this.ensureBase();
    if (scope === "global") return [this.globalScope()];
    if (scope === "project") return [this.projectScope(cwd || process.cwd())];
    if (scope === "auto") return [this.globalScope(), this.projectScope(cwd || process.cwd())];
    const registry = loadJson<ProjectRegistry>(path.join(this.memoryRoot, "projects", "registry.json"), { projects: [] });
    return [this.globalScope(), ...(registry.projects || []).map((item): Scope => ({
      kind: "project", id: item.id, root: path.join(this.memoryRoot, "projects", item.id),
    }))];
  }

  context(cwd: string, options: { maxChars?: number; query?: string | null } = {}) {
    const maxChars = options.maxChars ?? 20000;
    const parts = [];
    for (const scope of this.scopes("auto", cwd)) {
      this.rebuildScopeIndex(scope);
      const title = scope.kind === "global" ? "GLOBAL MEMORY" : `PROJECT MEMORY: ${scope.id}`;
      parts.push(`${title}\n\n${fs.readFileSync(path.join(scope.root, "MEMORY.md"), "utf8")}`);
    }
    if (options.query) {
      const rows = this.search(options.query, { cwd, scope: "auto", limit: 5 });
      if (rows.length) {
        const lines = [`TASK MEMORY: ${options.query}`, ""];
        for (const row of rows) lines.push(`- [${row.title}](${row.path}) — ${row.summary} \`${row.confidence}\``);
        parts.push(lines.join("\n"));
      }
    }
    let result = parts.join("\n\n---\n\n");
    if (result.length > maxChars) result = result.slice(0, maxChars) + "\n\n[Context truncated; use memory search.]\n";
    return result;
  }

  event(scope: WriteScope, operation: HistoryOperation, topic: StoredTopic, reason: string) {
    const event = {
      at: nowIso(),
      operation,
      id: topic.meta.id,
      revision: topic.meta.revision || 1,
      content_hash: sha256(topic.raw),
      reason,
    };
    scope.transaction.append(path.join(scope.root, "history", "events.jsonl"), jsonStringify(event, 0) + "\n");
  }

  snapshotTopic(scope: WriteScope, topic: StoredTopic) {
    const revision = topic.meta.revision || 1;
    const file = path.join(scope.root, "history", "snapshots", `${topic.meta.id}-r${revision}.md`);
    if (!fs.existsSync(file)) scope.transaction.write(file, topic.raw);
  }

  writeTopic(scope: WriteScope, topics: TopicMap, topic: Topic, operation: HistoryOperation, reason: string, previous: StoredTopic | null = null) {
    if (previous) this.snapshotTopic(scope, previous);
    const file = path.join(scope.root, "topics", `${topic.meta.id}.md`);
    const stored = Object.assign(topic, { path: file, raw: serializeTopic(topic.meta, topic.body) });
    scope.transaction.write(file, stored.raw);
    topics[topic.meta.id] = stored;
    this.event(scope, operation, stored, reason);
  }

  archiveTopic(scope: WriteScope, topics: TopicMap, topicId: string, status: string, reason: string,
    linkedId: string | null = null, linkedField: "superseded_by" | "merged_into" | null = null) {
    const topic = topics[topicId];
    this.snapshotTopic(scope, topic);
    const meta = { ...topic.meta };
    meta.revision = (meta.revision || 1) + 1;
    meta.updated = nowIso();
    meta.status = status;
    if (linkedId && linkedField) meta[linkedField] = linkedId;
    const now = new Date();
    const file = path.join(scope.root, "archive", String(now.getUTCFullYear()).padStart(4, "0"),
      String(now.getUTCMonth() + 1).padStart(2, "0"), `${topicId}.md`);
    const raw = serializeTopic(meta, topic.body);
    scope.transaction.write(file, raw);
    scope.transaction.delete(topic.path);
    const archived = { path: file, meta, body: topic.body, raw };
    this.event(scope, "archive", archived, reason);
    delete topics[topicId];
  }

  applyUpsert(scope: WriteScope, topics: TopicMap, item: UpsertItem, reason: string, results: ApplyResult) {
    const title = String(item.title ?? "").trim();
    const summary = String(item.summary ?? "").trim();
    const content = String(item.content ?? "").trim();
    if (!title || !summary || !content) throw new Error("upsert requires title, summary and content");
    checkSecrets(item);
    const topicId = normalizeId(item.id || generatedId(title, content));
    const existing = topics[topicId];
    const timestamp = nowIso();
    const meta: TopicMetadata = {
      id: topicId,
      title,
      summary,
      type: item.type || "reference",
      status: item.status || "active",
      tags: sortedUnique((item.tags || []).map(String)),
      sources: item.sources || [],
      supersedes: [...(item.supersedes || [])],
      conflicts_with: [...(item.conflicts_with || [])],
      pinned: Boolean(item.pinned),
      canonical_question: item.canonical_question || title,
      kind: item.kind || item.type || "reference",
      confidence: item.confidence || null,
      aliases: [...(item.aliases || [])],
      anchors: item.anchors || {},
      source_modified: item.source_modified || item.verified || timestamp,
      imported_at: item.imported_at || timestamp,
      review_required: Boolean(item.review_required),
      review_reasons: [...(item.review_reasons || [])],
      usage_count: Number(item.usage_count || 0),
      last_used_at: item.last_used_at || null,
      created: existing ? existing.meta.created || timestamp : timestamp,
      updated: timestamp,
      verified: item.verified || timestamp,
      revision: existing ? (existing.meta.revision || 0) + 1 : 1,
    };
    if (item.import_source_hash) meta.import_source_hash = item.import_source_hash;
    if (existing) {
      for (const key of [
        "canonical_question", "kind", "confidence", "aliases", "anchors", "source_modified",
        "imported_at", "review_required", "review_reasons", "usage_count", "last_used_at",
      ] as const) {
        if (Object.hasOwn(existing.meta, key)) Object.assign(meta, { [key]: Object.hasOwn(item, key) ? item[key] : existing.meta[key] });
      }
    }
    const enriched = enrichTopic(meta, content, {
      maxTopicChars: this.config.max_topic_chars,
      taskPattern: this.config.task_pattern,
    });
    const incoming = topicSignature(enriched, content);
    if (existing && topicSignature(existing.meta, existing.body) === incoming) {
      results.duplicates.push(topicId);
      return;
    }
    const duplicate = this.indexFor(scope).findSameTitle(title, topicId);
    if (duplicate) throw new Error(`same title already exists: ${duplicate}`);
    if (existing) {
      if (!Object.hasOwn(item, "expected_revision")) throw new Error("expected_revision required for an existing topic");
      if (item.expected_revision !== (existing.meta.revision || 1)) throw new Error(`revision mismatch for ${topicId}`);
    } else if (item.expected_revision) {
      throw new Error(`revision mismatch for new topic ${topicId}`);
    }
    const topic = { meta: enriched, body: content + "\n" };
    this.writeTopic(scope, topics, topic, existing ? "update" : "create", item.change_reason || reason, existing);
    results.written.push(topicId);
    for (const oldId of enriched.supersedes || []) {
      if (oldId === topicId || !topics[oldId]) throw new Error(`invalid superseded topic: ${oldId}`);
      this.archiveTopic(scope, topics, oldId, "superseded", `superseded by ${topicId}`, topicId, "superseded_by");
      results.archived.push(oldId);
    }
  }

  applyConflict(scope: WriteScope, topics: TopicMap, item: ConflictItem, reason: string, results: ApplyResult) {
    const topicId = normalizeId(item.id);
    if (!topics[topicId]) throw new Error(`topic not found: ${topicId}`);
    const previous = topics[topicId];
    const meta = { ...previous.meta };
    meta.status = "needs_review";
    meta.conflicts_with = sortedUnique([...(meta.conflicts_with || []), ...(item.conflicts_with || [])]);
    meta.updated = nowIso();
    meta.revision = (meta.revision || 1) + 1;
    const topic = { meta, body: previous.body };
    this.writeTopic(scope, topics, topic, "conflict", item.reason || reason, previous);
    results.written.push(topicId);
  }

  applyArchive(scope: WriteScope, topics: TopicMap, item: ArchiveItem, reason: string, results: ApplyResult) {
    const topicId = normalizeId(item.id);
    if (!topics[topicId]) throw new Error(`topic not found: ${topicId}`);
    this.archiveTopic(scope, topics, topicId, "archived", item.reason || reason);
    results.archived.push(topicId);
  }

  applyMerge(scope: WriteScope, topics: TopicMap, item: MergeItem, reason: string, results: ApplyResult) {
    const sourceId = normalizeId(item.source_id);
    const targetId = normalizeId(item.target_id);
    if (!topics[sourceId] || !topics[targetId] || sourceId === targetId) throw new Error("invalid merge");
    const previous = topics[targetId];
    const meta = { ...previous.meta };
    meta.tags = sortedUnique([...(meta.tags || []), ...(topics[sourceId].meta.tags || [])]);
    const sources = [...(meta.sources || []), ...(topics[sourceId].meta.sources || [])];
    const seen = new Set();
    meta.sources = sources.filter((source) => {
      const marker = jsonStringify(source, 0);
      if (seen.has(marker)) return false;
      seen.add(marker);
      return true;
    });
    meta.updated = nowIso();
    meta.revision = (meta.revision || 1) + 1;
    const target = { meta, body: previous.body };
    this.writeTopic(scope, topics, target, "merge", item.reason || reason, previous);
    this.archiveTopic(scope, topics, sourceId, "archived", item.reason || reason, targetId, "merged_into");
    results.written.push(targetId);
    results.archived.push(sourceId);
  }

  apply(proposal: Proposal): ApplyResult {
    this.config = this.readConfig();
    if (!proposal || !Array.isArray(proposal.items) || proposal.items.length === 0) throw new Error("proposal items are required");
    checkSecrets(proposal);
    const scopeName = proposal.scope || "project";
    if (!["global", "project"].includes(scopeName)) throw new Error("scope must be global or project");
    this.ensureBase();
    const initialScope = scopeName === "global" ? this.globalScope() : this.projectScope(proposal.project_root || process.cwd());
    const reason = String(proposal.reason || "checkpoint");
    const results = withFileLock(this.dataRoot, `scope-${initialScope.id}`, () => {
      const scope = { ...initialScope, transaction: new ScopeTransaction() };
      const topics = this.loadProposalTopics(scope, proposal.items);
      const result: ApplyResult = { written: [], duplicates: [], archived: [], scope: scope.kind, project_id: scope.id };
      try {
        for (const item of proposal.items) {
          const operation = item.operation;
          if (!item.operation || item.operation === "upsert") this.applyUpsert(scope, topics, item, reason, result);
          else if (item.operation === "conflict") this.applyConflict(scope, topics, item, reason, result);
          else if (item.operation === "archive") this.applyArchive(scope, topics, item, reason, result);
          else if (item.operation === "merge") this.applyMerge(scope, topics, item, reason, result);
          else throw new Error(`unknown operation: ${operation}`);
        }
        if (result.written.length || result.archived.length) {
          this.syncIndexChanges(scope, result);
          this.rebuildScopeIndex(scope);
        }
        return result;
      } catch (error) {
        scope.transaction.rollback();
        this.indexFor(scope).fullRebuild();
        throw error;
      }
    });
    if (proposal.session_id) this.ack(proposal.session_id, proposal.project_root, "checkpointed");
    return results;
  }

  loadProposalTopics(scope: Scope, items: ProposalItem[]): TopicMap {
    const ids = new Set<string>();
    for (const item of items) {
      const refs: { id?: string; source_id?: string; target_id?: string; supersedes?: string[] } = item;
      for (const id of [refs.id, refs.source_id, refs.target_id]) if (id) ids.add(id);
      for (const id of refs.supersedes || []) ids.add(id);
    }
    const topics: TopicMap = {};
    for (const topicId of [...ids].sort()) {
      const file = path.join(scope.root, "topics", `${topicId}.md`);
      if (fs.existsSync(file)) topics[topicId] = parseTopic(file);
    }
    return topics;
  }

  indexFor(scope: Scope): ScopeIndex {
    const key = `${scope.kind}:${scope.id}`;
    let index = this.indexInstances.get(key);
    if (!index) {
      index = new ScopeIndex(this.dataRoot, scope, (current, archived) => this.topicRows(current, archived), this.config);
      this.indexInstances.set(key, index);
    }
    index.config = this.config;
    return index;
  }

  syncIndexChanges(scope: Scope, results: ApplyResult) {
    const index = this.indexFor(scope);
    for (const topicId of results.written) {
      const file = path.join(scope.root, "topics", `${topicId}.md`);
      if (fs.existsSync(file)) index.upsertTopic(parseTopic(file), false);
    }
    for (const topicId of results.archived) {
      index.deleteTopic(topicId, false);
      const matches = filesUnder(path.join(scope.root, "archive")).filter((file) => file.endsWith(`${path.sep}${topicId}.md`));
      if (matches.length) index.upsertTopic(parseTopic(matches[matches.length - 1]), true);
    }
  }

  topicRows(scope: Scope, archived = false): StoredTopic[] {
    const root = path.join(scope.root, archived ? "archive" : "topics");
    const paths = filesUnder(root).filter((file) => file.endsWith(".md"));
    const topics = [];
    for (const file of paths) {
      try {
        topics.push(parseTopic(file));
      } catch {}
    }
    return topics;
  }

  topicFromIndex(row: IndexRow) {
    const meta = { ...row, id: row.topic_id, pinned: Boolean(row.pinned), review_required: Boolean(row.review_required) };
    return { meta, body: row.content, path: row.path };
  }

  writeIndexFile(scope: Scope & { transaction?: ScopeTransaction }, file: string, text: string) {
    if (scope.transaction) scope.transaction.write(file, text);
    else atomicWrite(file, text);
  }

  rebuildScopeIndex(scope: Scope & { transaction?: ScopeTransaction }, topics: TopicMap | null = null) {
    this.ensureScopeDirs(scope);
    const rows = topics ? Object.values(topics) : this.indexFor(scope).active().map((row) => this.topicFromIndex(row));
    rows.sort((a, b) => String(a.meta.title || "").toLowerCase().localeCompare(String(b.meta.title || "").toLowerCase()));
    rows.sort((a, b) => String(b.meta.source_modified || b.meta.updated || "").localeCompare(String(a.meta.source_modified || a.meta.updated || "")));
    rows.sort((a, b) => Number(Boolean(b.meta.pinned)) - Number(Boolean(a.meta.pinned)));
    const lines = [];
    const byType: Record<string, string[]> = {};
    for (const row of rows) {
      const meta = row.meta;
      const summary = String(meta.summary || "").replace(/\s+/g, " ").trim();
      const kind = meta.kind || meta.type || "reference";
      const line = normalizeTitle(meta.title) === normalizeTitle(summary)
        ? `- [${meta.title || meta.id}](topics/${meta.id}.md) \`${kind}\``
        : `- [${meta.title || meta.id}](topics/${meta.id}.md) — ${summary} \`${kind}\``;
      lines.push(line);
      const type = meta.type || "reference";
      if (!byType[type]) byType[type] = [];
      byType[type].push(line);
    }
    const catalog = ["# Memory Catalog", "", `${rows.length} active topics.`, ""];
    for (const kind of Object.keys(byType).sort()) catalog.push(`## ${kind}`, "", ...byType[kind], "");
    this.writeIndexFile(scope, path.join(scope.root, "CATALOG.md"), catalog.join("\n").trimEnd() + "\n");
    const limit = Number(this.config.max_index_bytes[scope.kind] || 8192);
    const header = ["# Memory Index", "", "Bounded active index. Use CATALOG.md or memory search for the remaining topics.", ""];
    const chosen = [];
    let used = Buffer.byteLength(header.join("\n"));
    for (const line of lines) {
      if (used + Buffer.byteLength(line + "\n") + 120 > limit) break;
      chosen.push(line);
      used += Buffer.byteLength(line + "\n");
    }
    const omitted = lines.length - chosen.length;
    if (omitted) chosen.push("", `${omitted} more active topics are in CATALOG.md; use memory search.`);
    let text = [...header, ...chosen].join("\n").trimEnd() + "\n";
    if (Buffer.byteLength(text) > limit) text = Buffer.from(text).subarray(0, Math.max(0, limit - 40)).toString("utf8") + "\n[Truncated]\n";
    this.writeIndexFile(scope, path.join(scope.root, "MEMORY.md"), text);
  }

  reindex() {
    this.ensureBaseWithoutReindex();
    let count = 0;
    for (const scope of this.scopes("all")) {
      count += this.indexFor(scope).fullRebuild();
      this.rebuildScopeIndex(scope);
    }
    return { indexed: count };
  }

  search(query: string, options: SearchOptions = {}) {
    if (!String(query || "").trim()) return [];
    const results = [];
    for (const scope of this.scopes(options.scope || "auto", options.cwd)) {
      results.push(...this.indexFor(scope).rows(query, {
        limit: options.limit ?? 5,
        includeArchived: options.includeArchived ?? false,
      }));
    }
    results.sort((a, b) => String(b.source_modified || b.updated || "").localeCompare(String(a.source_modified || a.updated || "")));
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, options.limit ?? 5);
  }

  readTopic(cwd: string, id: string, options: Pick<SearchOptions, "scope" | "includeArchived"> = {}) {
    const scopeName = options.scope || "auto";
    const rows = this.search(id, {
      cwd,
      scope: scopeName,
      limit: 100,
      includeArchived: options.includeArchived === true,
    });
    const match = rows.find((row) => row.id === id);
    if (!match) throw new Error(`memory topic not found: ${id}`);
    const scope = this.scopes(scopeName, cwd).find((current) => current.kind === match.scope && current.id === match.project_id);
    const file = realpath(match.path);
    if (!scope || !isInside(realpath(scope.root), file)) throw new Error(`memory topic path is outside its scope: ${id}`);
    const topic = parseTopic(file);
    if (topic.meta.id !== id) throw new Error(`memory topic id mismatch: ${id}`);
    return { ...match, path: file, meta: topic.meta, content: topic.body };
  }

  doctor(cwd: string | null = null) {
    const indexes: Record<string, ReturnType<ScopeIndex["doctor"]>> = {};
    const review = [];
    for (const scope of this.scopes(cwd === null ? "all" : "auto", cwd)) {
      const index = this.indexFor(scope);
      indexes[scope.id] = index.doctor();
      for (const candidate of index.reviewCandidates()) review.push({ ...candidate, scope: scope.kind, project_id: scope.id });
    }
    return { schema_version: 2, indexes, review_candidates: review };
  }

  compactHistory(cwd: string | null = null, keepRevisions = 20) {
    let compressed = 0;
    let kept = 0;
    let archives = 0;
    for (const scope of this.scopes(cwd === null ? "all" : "auto", cwd)) {
      const byTopic: Record<string, [revision: number, file: string][]> = {};
      for (const file of filesUnder(path.join(scope.root, "history", "snapshots")).filter((name) => name.endsWith(".md"))) {
        const match = path.basename(file).match(/^(.*)-r(\d+)\.md$/);
        if (!match) continue;
        if (!byTopic[match[1]]) byTopic[match[1]] = [];
        byTopic[match[1]].push([Number(match[2]), file]);
      }
      for (const entries of Object.values(byTopic)) {
        entries.sort((a, b) => b[0] - a[0]);
        kept += Math.min(entries.length, keepRevisions);
        for (const [, file] of entries.slice(keepRevisions)) {
          const content = fs.readFileSync(file);
          const targetDir = path.join(scope.root, "history", "archive", String(new Date().getUTCFullYear()));
          fs.mkdirSync(targetDir, { recursive: true });
          const target = path.join(targetDir, path.basename(file) + ".gz");
          const packed = gzipSync(content);
          if (!gunzipSync(packed).equals(content)) throw new Error(`gzip verification failed: ${target}`);
          atomicWrite(target, packed);
          fs.unlinkSync(file);
          compressed += 1;
          archives += 1;
        }
      }
    }
    return { compressed, kept, archives };
  }

  audit(cwd: string | null = null, scope: StoreScope = "all") {
    this.config = this.readConfig();
    const findings: AuditFinding[] = [];
    let topicCount = 0;
    for (const current of this.scopes(scope, cwd)) {
      const topics = this.topicRows(current, false);
      topicCount += topics.length;
      const byTitle: Record<string, string[]> = {};
      const byContent: Record<string, string[]> = {};
      for (const topic of topics) {
        const meta = topic.meta;
        const title = normalizeTitle(meta.title);
        if (!byTitle[title]) byTitle[title] = [];
        byTitle[title].push(meta.id);
        const digest = sha256(`${meta.summary || ""}\n${topic.body}`);
        if (!byContent[digest]) byContent[digest] = [];
        byContent[digest].push(meta.id);
        if (topic.body.length > Number(this.config.max_topic_chars)) {
          findings.push({ kind: "oversize", scope: current.id, id: meta.id, chars: topic.body.length });
        }
        if (meta.status === "needs_review" || (meta.conflicts_with || []).length) {
          findings.push({ kind: "conflict", scope: current.id, id: meta.id });
        }
      }
      for (const [title, ids] of Object.entries(byTitle)) {
        if (title && ids.length > 1) findings.push({ kind: "duplicate_title", scope: current.id, ids });
      }
      for (const ids of Object.values(byContent)) {
        if (ids.length > 1) findings.push({ kind: "duplicate_content", scope: current.id, ids });
      }
      for (const indexName of ["MEMORY.md", "CATALOG.md"]) {
        const indexPath = path.join(current.root, indexName);
        if (!fs.existsSync(indexPath)) continue;
        const text = fs.readFileSync(indexPath, "utf8");
        for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
          const target = match[1];
          if (!target.includes("://") && !fs.existsSync(path.join(current.root, target))) {
            findings.push({ kind: "broken_link", scope: current.id, file: indexName, target });
          }
        }
        if (indexName === "MEMORY.md" && Buffer.byteLength(text) > Number(this.config.max_index_bytes[current.kind] || 8192)) {
          findings.push({ kind: "index_oversize", scope: current.id, bytes: Buffer.byteLength(text) });
        }
      }
      const catalogPath = path.join(current.root, "CATALOG.md");
      const catalog = fs.existsSync(catalogPath) ? fs.readFileSync(catalogPath, "utf8") : "";
      for (const topic of topics) {
        if (!catalog.includes(`topics/${topic.meta.id}.md`)) findings.push({ kind: "unindexed", scope: current.id, id: topic.meta.id });
      }
    }
    return { findings, topic_count: topicCount, finding_count: findings.length };
  }

  migrateSchemaV2(dryRun = false) {
    this.ensureBase();
    const stored = loadJson<StoredConfig>(path.join(this.dataRoot, "config.json"), {});
    if (stored.schema_version !== 2) {
      const updated = { ...this.config };
      for (const key of ["schema_version", "index_sync_seconds", "history_keep_revisions"] as const) {
        if (updated[key] === undefined) updated[key] = DEFAULT_CONFIG[key];
      }
      if (!dryRun) atomicWrite(path.join(this.dataRoot, "config.json"), jsonStringify(updated) + "\n");
      this.config = updated;
    }
    let changed = 0;
    let unchanged = 0;
    let wouldChange = 0;
    for (const scope of this.scopes("all")) {
      for (const archived of [false, true]) {
        for (const topic of this.topicRows(scope, archived)) {
          const meta = enrichTopic(topic.meta, topic.body, {
            maxTopicChars: this.config.max_topic_chars,
            imported: topic.meta.schema_version !== 2 || Boolean(topic.meta.import_source_hash),
            taskPattern: this.config.task_pattern,
          });
          const raw = serializeTopic(meta, topic.body);
          if (raw === topic.raw) {
            unchanged += 1;
            continue;
          }
          wouldChange += 1;
          if (!dryRun) {
            atomicWrite(topic.path, raw);
            changed += 1;
          }
        }
      }
    }
    if (changed) this.reindex();
    return { changed, unchanged, would_change: wouldChange, schema_version: 2 };
  }

  ack(sessionId: string, cwd: string | null = null, reason = "checkpointed") {
    return withFileLock(this.dataRoot, `observation-${safeSessionId(sessionId)}`, () => {
      const file = observationPath(this.dataRoot, sessionId);
      const current = loadJson<Partial<ObservationState>>(file, {});
      Object.assign(current, {
        session_id: sessionId,
        cwd: String(cwd || current.cwd || process.cwd()),
        events: [],
        pending: false,
        force: false,
        requested_at: 0,
        last_ack_at: Date.now() / 1000,
        last_ack_reason: reason,
      });
      delete current.checkpoint_request;
      atomicWrite(file, jsonStringify(current) + "\n");
      return { status: "ok", session_id: sessionId };
    });
  }
}
