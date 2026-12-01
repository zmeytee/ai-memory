import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from "node:sqlite";
import { nowIso } from "./metadata_lib.ts";
import { jsonStringify, normalizeTitle, sha256 } from "./fs_lib.ts";
import { withFileLock } from "./coordination_lib.ts";
import type { Anchors, MemoryConfig, Scope, SearchOptions, StoredTopic } from "./types.ts";

export interface IndexRow {
  key: string;
  topic_id: string;
  path: string;
  type: string;
  kind: string;
  status: string;
  confidence: string;
  canonical_question: string;
  title: string;
  summary: string;
  aliases: string;
  anchors_json: string;
  tags: string;
  source_modified: string;
  imported_at: string;
  updated: string;
  verified: string;
  pinned: number;
  review_required: number;
  review_reasons: string;
  content: string;
  content_hash: string;
  mtime_ns: number | string;
  size: number;
  archived: number;
  usage_count: number;
  last_used_at: string | null;
  normalized_title: string;
}

type TopicUsage = Pick<IndexRow, "usage_count" | "last_used_at">;
type WritableIndexRow = Omit<IndexRow, "mtime_ns"> & { anchors: string; mtime_ns: number | bigint };
type ReviewCandidate = Pick<IndexRow, "topic_id" | "title" | "summary" | "source_modified" | "path" | "review_reasons">;

const QUERY_STOPWORDS = new Set([
  "a", "an", "is", "what", "why", "how", "do", "does", "missing",
  "как", "какой", "какая", "какое", "какие", "у", "что", "почему", "это", "где", "когда",
]);

const QUERY_ALIASES: Record<string, string[]> = {
  "автопамять": ["auto-memory", "memory", "память"],
  memory: ["memory", "память"],
  "память": ["memory", "память"],
  "диспетчер": ["dispatcher", "dispatchers", "диспетчер", "диспатчер"],
  "диспатчер": ["dispatcher", "dispatchers", "диспетчер", "диспатчер"],
  dispatcher: ["dispatcher", "dispatchers", "диспетчер", "диспатчер"],
  dispatchers: ["dispatcher", "dispatchers", "диспетчер", "диспатчер"],
  structured: ["structured", "bounded", "структурированная", "структурированной"],
};

const COLUMNS = [
  "key", "topic_id", "path", "type", "kind", "status", "confidence", "canonical_question",
  "title", "summary", "aliases", "anchors_json", "tags", "source_modified", "imported_at",
  "updated", "verified", "pinned", "review_required", "review_reasons", "content", "content_hash",
  "mtime_ns", "size", "archived", "usage_count", "last_used_at", "normalized_title",
] as const satisfies readonly (keyof IndexRow)[];

function normalizeReadRow(row: Record<string, SQLOutputValue> | undefined) {
  if (!row) return row;
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (typeof value !== "bigint") return [key, value];
    return [key, value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString()];
  }));
}

function prepareRead<Row extends object = Record<string, SQLOutputValue>>(connection: DatabaseSync, sql: string) {
  const statement = connection.prepare(sql);
  statement.setReadBigInts(true);
  // Each SELECT describes its row shape after SQLite's bigint normalization.
  return {
    get: (...params: SQLInputValue[]) => normalizeReadRow(statement.get(...params)) as Row | undefined,
    all: (...params: SQLInputValue[]) => statement.all(...params).map((row) => normalizeReadRow(row) as Row),
    run: (...params: SQLInputValue[]) => statement.run(...params),
  };
}

export function queryTokens(query: string) {
  return (String(query || "").toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [])
    .filter((token) => !QUERY_STOPWORDS.has(token));
}

export function queryGroups(tokens: string[]) {
  return tokens.map((token) => [...new Set(QUERY_ALIASES[token] || [token])].sort());
}

export function ftsExpression(groups: string[][], operator: "AND" | "OR") {
  return groups.map((variants) => {
    const quoted = variants.map((value) => `"${value.replaceAll('"', '""')}"`);
    return quoted.length > 1 ? `(${quoted.join(" OR ")})` : quoted[0];
  }).join(` ${operator} `);
}

export class ScopeIndex {
  dataRoot: string;
  scope: Scope;
  topicProvider: (scope: Scope, archived: boolean) => StoredTopic[];
  config: Partial<MemoryConfig>;
  path: string;

  constructor(dataRoot: string, scope: Scope, topicProvider: ScopeIndex["topicProvider"], config: Partial<MemoryConfig> = {}) {
    this.dataRoot = path.resolve(dataRoot);
    this.scope = scope;
    this.topicProvider = topicProvider;
    this.config = config;
    const filename = (scope.kind === "global" ? "global" : `project-${scope.id}`) + ".sqlite";
    this.path = path.join(this.dataRoot, "state", "indexes", filename);
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
  }

  connect() {
    const connection = new DatabaseSync(this.path);
    connection.exec("PRAGMA busy_timeout = 30000");
    connection.exec("PRAGMA journal_mode = WAL");
    connection.exec("PRAGMA synchronous = NORMAL");
    connection.exec(`CREATE TABLE IF NOT EXISTS topics (
      key TEXT PRIMARY KEY, topic_id TEXT, path TEXT UNIQUE, type TEXT, kind TEXT, status TEXT,
      confidence TEXT, canonical_question TEXT, title TEXT, summary TEXT, aliases TEXT, anchors_json TEXT,
      tags TEXT, source_modified TEXT, imported_at TEXT, updated TEXT, verified TEXT, pinned INTEGER,
      review_required INTEGER, review_reasons TEXT, content TEXT, content_hash TEXT, mtime_ns INTEGER,
      size INTEGER, archived INTEGER, usage_count INTEGER, last_used_at TEXT, normalized_title TEXT)`);
    connection.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(key UNINDEXED, title, summary, canonical_question, aliases, anchors, tags, content)");
    connection.exec("CREATE TABLE IF NOT EXISTS index_state (key TEXT PRIMARY KEY, value TEXT)");
    return connection;
  }

  withConnection<Result>(callback: (connection: DatabaseSync) => Result): Result {
    return withFileLock(this.dataRoot, `index-${this.scope.id}`, () => {
      const connection = this.connect();
      let transaction = false;
      try {
        connection.exec("BEGIN");
        transaction = true;
        const result = callback(connection);
        connection.exec("COMMIT");
        transaction = false;
        return result;
      } catch (error) {
        if (transaction) {
          try {
            connection.exec("ROLLBACK");
          } catch {}
        }
        throw error;
      } finally {
        connection.close();
      }
    });
  }

  ensure() {
    const current = this.withConnection((connection) =>
      prepareRead(connection, "SELECT value FROM index_state WHERE key = 'last_full_rebuild_at'").get());
    if (!current) this.fullRebuild();
  }

  state() {
    this.ensure();
    return this.withConnection((connection) =>
      Object.fromEntries(prepareRead<{ key: string; value: string }>(connection, "SELECT key, value FROM index_state").all().map((row) => [row.key, row.value])));
  }

  setState(connection: DatabaseSync, key: string, value: string | number) {
    prepareRead(connection, `INSERT INTO index_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, String(value));
  }

  row(topic: StoredTopic, archived: boolean): WritableIndexRow {
    const meta = topic.meta;
    const file = path.resolve(topic.path);
    let mtime: number | bigint = 0;
    let size = Buffer.byteLength(topic.raw);
    try {
      const stat = fs.statSync(file, { bigint: true });
      mtime = stat.mtimeNs;
      size = Number(stat.size);
    } catch {}
    const anchors = meta.anchors || {};
    const anchorText = (["files", "symbols", "tasks", "urls"] as const).flatMap((key) => anchors[key] || []).join(" ");
    return {
      key: `${meta.id}:${archived ? 1 : 0}`,
      topic_id: meta.id,
      path: file,
      type: meta.type || "reference",
      kind: meta.kind || meta.type || "reference",
      status: meta.status || "active",
      confidence: meta.confidence || "inferred",
      canonical_question: meta.canonical_question || meta.title || "",
      title: meta.title || "",
      summary: meta.summary || "",
      aliases: (meta.aliases || []).join(" "),
      anchors_json: jsonStringify(anchors),
      anchors: anchorText,
      tags: (meta.tags || []).join(" "),
      source_modified: meta.source_modified || meta.verified || meta.updated || "",
      imported_at: meta.imported_at || "",
      updated: meta.updated || "",
      verified: meta.verified || "",
      pinned: meta.pinned ? 1 : 0,
      review_required: meta.review_required ? 1 : 0,
      review_reasons: JSON.stringify(meta.review_reasons || []),
      content: topic.body,
      content_hash: sha256(topic.raw),
      mtime_ns: mtime,
      size,
      archived: archived ? 1 : 0,
      usage_count: Number(meta.usage_count || 0),
      last_used_at: meta.last_used_at || null,
      normalized_title: normalizeTitle(meta.title),
    };
  }

  writeRow(connection: DatabaseSync, row: WritableIndexRow) {
    const columns = COLUMNS;
    prepareRead(connection, `INSERT OR REPLACE INTO topics (${columns.join(", ")})
      VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((column) => row[column]));
    prepareRead(connection, "DELETE FROM memory_fts WHERE key = ?").run(row.key);
    prepareRead(connection, `INSERT INTO memory_fts (key, title, summary, canonical_question, aliases, anchors, tags, content)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.key, row.title, row.summary, row.canonical_question, row.aliases, row.anchors, row.tags, row.content,
    );
  }

  upsertTopic(topic: StoredTopic, archived = false) {
    this.ensure();
    const row = this.row(topic, archived);
    withFileLock(this.dataRoot, `index-${this.scope.id}`, () => this.withConnection((connection) => {
      const previous = prepareRead<TopicUsage>(connection, "SELECT usage_count, last_used_at FROM topics WHERE key = ?").get(row.key);
      if (previous) {
        row.usage_count = previous.usage_count;
        row.last_used_at = previous.last_used_at;
      }
      this.writeRow(connection, row);
    }));
  }

  deleteTopic(topicId: string, archived = false) {
    this.ensure();
    const key = `${topicId}:${archived ? 1 : 0}`;
    withFileLock(this.dataRoot, `index-${this.scope.id}`, () => this.withConnection((connection) => {
      prepareRead(connection, "DELETE FROM topics WHERE key = ?").run(key);
      prepareRead(connection, "DELETE FROM memory_fts WHERE key = ?").run(key);
    }));
  }

  fullRebuild() {
    return withFileLock(this.dataRoot, `index-${this.scope.id}`, () => this.withConnection((connection) => {
      const usage = Object.fromEntries(prepareRead<TopicUsage & { topic_id: string }>(connection, "SELECT topic_id, usage_count, last_used_at FROM topics").all()
        .map((row) => [row.topic_id, [row.usage_count, row.last_used_at] as const]));
      prepareRead(connection, "DELETE FROM topics").run();
      prepareRead(connection, "DELETE FROM memory_fts").run();
      let count = 0;
      for (const archived of [false, true]) {
        for (const topic of this.topicProvider(this.scope, archived)) {
          const row = this.row(topic, archived);
          if (usage[row.topic_id]) [row.usage_count, row.last_used_at] = usage[row.topic_id];
          this.writeRow(connection, row);
          count += 1;
        }
      }
      const timestamp = nowIso();
      this.setState(connection, "last_full_rebuild_at", timestamp);
      this.setState(connection, "last_sync_at", timestamp);
      this.setState(connection, "schema_version", 2);
      return count;
    }));
  }

  syncScope(force = false) {
    this.ensure();
    return withFileLock(this.dataRoot, `index-${this.scope.id}`, () => {
      const state = this.state();
      const lastSync = Number(state.last_sync_epoch || 0);
      const interval = Number(this.config.index_sync_seconds ?? 60);
      if (!force && Date.now() / 1000 - lastSync < interval) return { changed: 0, skipped: true };
      let changed = 0;
      const seen = new Set();
      this.withConnection((connection) => {
        for (const archived of [false, true]) {
          for (const topic of this.topicProvider(this.scope, archived)) {
            const file = path.resolve(topic.path);
            seen.add(`${file}:${archived ? 1 : 0}`);
            const row = this.row(topic, archived);
            const existing = prepareRead(connection, "SELECT content_hash, mtime_ns, size FROM topics WHERE key = ?").get(row.key);
            if (existing && existing.content_hash === row.content_hash) continue;
            this.writeRow(connection, row);
            changed += 1;
          }
        }
        for (const stored of prepareRead<Pick<IndexRow, "key" | "path" | "archived">>(connection, "SELECT key, path, archived FROM topics").all()) {
          if (!seen.has(`${stored.path}:${stored.archived}`)) {
            prepareRead(connection, "DELETE FROM topics WHERE key = ?").run(stored.key);
            prepareRead(connection, "DELETE FROM memory_fts WHERE key = ?").run(stored.key);
            changed += 1;
          }
        }
        this.setState(connection, "last_sync_at", nowIso());
        this.setState(connection, "last_sync_epoch", Date.now() / 1000);
      });
      return { changed, skipped: false };
    });
  }

  findSameTitle(title: string, excludeId: string | null = null) {
    this.ensure();
    const normalized = normalizeTitle(title);
    return this.withConnection((connection) => {
      const row = prepareRead<Pick<IndexRow, "topic_id">>(connection, "SELECT topic_id FROM topics WHERE normalized_title = ? AND archived = 0 AND topic_id != ? LIMIT 1")
        .get(normalized, excludeId || "");
      return row ? row.topic_id : null;
    });
  }

  active() {
    this.ensure();
    return this.withConnection((connection) => prepareRead<IndexRow>(connection, "SELECT * FROM topics WHERE archived = 0").all());
  }

  queryRows(expression: string, includeArchived: boolean) {
    return this.withConnection((connection) => {
      let sql = `SELECT topics.*, bm25(memory_fts) AS lexical_score FROM memory_fts
        JOIN topics ON topics.key = memory_fts.key WHERE memory_fts MATCH ?`;
      if (!includeArchived) sql += " AND topics.archived = 0";
      sql += " LIMIT 200";
      return prepareRead<IndexRow & { lexical_score: number }>(connection, sql).all(expression);
    });
  }

  exactIdRows(query: string, includeArchived: boolean) {
    const id = String(query || "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/.test(id)) return [];
    return this.withConnection((connection) => {
      let sql = "SELECT topics.*, 0 AS lexical_score FROM topics WHERE topic_id = ?";
      if (!includeArchived) sql += " AND archived = 0";
      sql += " LIMIT 200";
      return prepareRead<IndexRow & { lexical_score: number }>(connection, sql).all(id);
    });
  }

  rows(query: string, options: Pick<SearchOptions, "limit" | "includeArchived"> = {}) {
    const limit = options.limit ?? 5;
    const includeArchived = options.includeArchived ?? false;
    this.syncScope();
    const tokens = queryTokens(query);
    if (tokens.length === 0) return [];
    const groups = queryGroups(tokens);
    let rows = this.queryRows(ftsExpression(groups, "AND"), includeArchived);
    const exactRows = this.exactIdRows(query, includeArchived);
    for (const exact of exactRows.reverse()) {
      if (!rows.some((row) => row.key === exact.key)) rows.unshift(exact);
    }
    let fallback = false;
    if (rows.length === 0 && tokens.some((token) => QUERY_ALIASES[token])) {
      rows = this.queryRows(ftsExpression(groups, "OR"), includeArchived);
      fallback = true;
    }
    const confidenceWeight: Record<string, number> = { owner: 4, verified: 2, discussed: 1, imported: -1, inferred: -2 };
    const statusWeight: Record<string, number> = { active: 2, needs_review: -2, superseded: -10, archived: -5, historical: -3 };
    const ranked = rows.map((row) => {
      let score = -Number(row.lexical_score);
      if (row.topic_id === String(query).trim()) score += 25;
      const anchorsText = row.anchors_json.toLowerCase();
      const titleText = row.title.toLowerCase();
      const questionText = row.canonical_question.toLowerCase();
      for (const token of tokens) {
        if (anchorsText.includes(token)) score += 3;
        if (titleText.includes(token)) score += 2;
        if (questionText.includes(token)) score += 1;
      }
      score += confidenceWeight[row.confidence] || 0;
      score += statusWeight[row.status] || 0;
      score += row.pinned ? 3 : 0;
      score -= row.review_required ? 2 : 0;
      score += Math.min(Number(row.usage_count), 10) * 0.1;
      if (fallback) score -= 3;
      return { ...row, score };
    });
    ranked.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
    ranked.sort((a, b) => String(b.source_modified || b.updated).localeCompare(String(a.source_modified || a.updated)));
    ranked.sort((a, b) => b.score - a.score);
    const results = ranked.slice(0, limit).map((row) => {
      const body = row.content;
      const lower = body.toLowerCase();
      const positions = tokens.map((token) => lower.indexOf(token)).filter((position) => position >= 0);
      const start = positions.length ? Math.max(0, Math.min(...positions) - 100) : 0;
      return {
        id: row.topic_id,
        scope: this.scope.kind,
        project_id: this.scope.id,
        path: row.path,
        type: row.type,
        kind: row.kind,
        status: row.status,
        confidence: row.confidence,
        canonical_question: row.canonical_question,
        title: row.title,
        summary: row.summary,
        aliases: row.aliases.split(/\s+/).filter(Boolean),
        anchors: JSON.parse(row.anchors_json || "{}") as Anchors,
        source_modified: row.source_modified,
        updated: row.updated,
        review_required: Boolean(row.review_required),
        review_reasons: JSON.parse(row.review_reasons || "[]") as string[],
        usage_count: row.usage_count,
        last_used_at: row.last_used_at,
        snippet: body.slice(start, start + 360).trim(),
        score: row.score,
        lexical_score: row.lexical_score,
        fallback,
      };
    });
    if (results.length) {
      const now = nowIso();
      const keys = results.map((row) => `${row.id}:0`);
      this.withConnection((connection) => {
        prepareRead(connection, `UPDATE topics SET usage_count = usage_count + 1, last_used_at = ? WHERE key IN (${keys.map(() => "?").join(",")})`)
          .run(now, ...keys);
      });
      for (const row of results) {
        row.usage_count += 1;
        row.last_used_at = now;
      }
    }
    return results;
  }

  doctor() {
    const state = this.state();
    const counts = this.withConnection((connection) => ({
      active: prepareRead<{ value: number }>(connection, "SELECT COUNT(*) AS value FROM topics WHERE archived = 0").get()!.value,
      archived: prepareRead<{ value: number }>(connection, "SELECT COUNT(*) AS value FROM topics WHERE archived = 1").get()!.value,
      review: prepareRead<{ value: number }>(connection, "SELECT COUNT(*) AS value FROM topics WHERE archived = 0 AND review_required = 1").get()!.value,
      usage: prepareRead<{ value: number }>(connection, "SELECT COALESCE(SUM(usage_count), 0) AS value FROM topics").get()!.value,
    }));
    return {
      last_full_rebuild_at: state.last_full_rebuild_at || null,
      last_sync_at: state.last_sync_at || null,
      schema_version: Number(state.schema_version || 2),
      active_topics: counts.active,
      archived_topics: counts.archived,
      review_candidates: counts.review,
      usage_count: counts.usage,
      database_bytes: fs.existsSync(this.path) ? fs.statSync(this.path).size : 0,
      database_path: this.path,
    };
  }

  reviewCandidates() {
    this.ensure();
    return this.withConnection((connection) => prepareRead<ReviewCandidate>(connection, `SELECT topic_id, title, summary, source_modified, path, review_reasons
      FROM topics WHERE archived = 0 AND review_required = 1 ORDER BY source_modified DESC LIMIT 200`).all());
  }
}
