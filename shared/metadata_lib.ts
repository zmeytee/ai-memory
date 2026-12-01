import type { Anchors, TopicMetadata } from "./types.ts";

export const DEFAULT_TASK_PATTERN = "\\b[A-Z][A-Z0-9]{1,19}-\\d+\\b";

const FILE_PATTERN = /(?<![\w./-])[\w./-]+\.(?:kt|kts|java|py|mjs|js|ts|md|json|toml|xml|ya?ml|gradle)\b/gi;
const SYMBOL_PATTERN = /\b[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+\b/g;
const URL_PATTERN = /https?:\/\/[^\s)\]}"']+/g;
const CLOSED_PATTERN = /закрыт|закрыто|влит|мерж|closed|merged/i;
const WAITING_PATTERN = /ждёт|ждет|ожидает/i;
const STALE_PATTERN = /устарел|устарело|неактуальн/i;

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function matches(pattern: RegExp, text: string) {
  return Array.from(text.matchAll(pattern), (match) => match[0]);
}

export function extractAnchors(text: string, taskPattern = DEFAULT_TASK_PATTERN): Required<Anchors> {
  const files = matches(FILE_PATTERN, text).filter((value) => !value.startsWith("http://") && !value.startsWith("https://"));
  const symbols = matches(SYMBOL_PATTERN, text).filter((value) => {
    if (value.startsWith("http") || value.startsWith("www")) return false;
    if (/\.(?:kt|kts|java|py|mjs|js|ts|md|json)$/i.test(value)) return false;
    if (/^\d+(?:\.\d+)+$/.test(value)) return false;
    return true;
  });
  const urls = matches(URL_PATTERN, text).map((value) => value.replace(/[.,;:!?]+$/, ""));
  const taskRegex = new RegExp(taskPattern, "gi");
  const tasks = matches(taskRegex, text).map((value) => value.toUpperCase());
  return {
    files: [...new Set(files)].sort().slice(0, 50),
    symbols: [...new Set(symbols)].sort().slice(0, 50),
    tasks: [...new Set(tasks)].sort().slice(0, 20),
    urls: [...new Set(urls)].sort().slice(0, 20),
  };
}

export function extractAliases(meta: TopicMetadata, body: string, anchors: Anchors) {
  const text = `${meta.title || ""}\n${meta.summary || ""}\n${body}`.toLowerCase();
  const aliases = new Set(meta.aliases || []);
  if (text.includes("auto-memory") || text.includes("автопамять")) {
    ["auto-memory", "автопамять", "structured memory"].forEach((value) => aliases.add(value));
  }
  if (text.includes("memory") || text.includes("память")) {
    aliases.add("memory");
    aliases.add("память");
  }
  if (text.includes("dispatcher") || text.includes("диспетчер") || text.includes("диспатчер")) {
    ["dispatcher", "dispatchers", "диспетчер", "диспатчер"].forEach((value) => aliases.add(value));
  }
  if (text.includes("structured") || text.includes("структурированн")) aliases.add("structured");
  for (const symbol of anchors.symbols || []) {
    if (symbol.length >= 5) aliases.add(symbol);
  }
  return [...aliases].sort().slice(0, 100);
}

export function reviewReasons(meta: TopicMetadata, body: string, maxTopicChars = 6000) {
  const reasons = [...(meta.review_reasons || [])];
  if (body.length > Number(maxTopicChars) && !reasons.includes("oversize")) reasons.push("oversize");
  if (STALE_PATTERN.test(body) && !reasons.includes("stale_marker")) reasons.push("stale_marker");
  if (CLOSED_PATTERN.test(body) && !reasons.includes("closed_status")) reasons.push("closed_status");
  if (WAITING_PATTERN.test(body) && !reasons.includes("waiting_status")) reasons.push("waiting_status");
  if ((meta.status === "needs_review" || (meta.conflicts_with || []).length > 0) && !reasons.includes("conflict")) {
    reasons.push("conflict");
  }
  return reasons;
}

export function enrichTopic(meta: TopicMetadata, body: string, options: { maxTopicChars?: number; taskPattern?: string; imported?: boolean } = {}) {
  const maxTopicChars = options.maxTopicChars ?? 6000;
  const taskPattern = options.taskPattern || DEFAULT_TASK_PATTERN;
  const imported = options.imported ?? Boolean(meta.import_source_hash);
  const result = { ...meta };
  const sourceModified = result.source_modified || result.verified || result.updated || nowIso();
  const importedAt = result.imported_at || result.updated || result.created || sourceModified;
  const anchors = extractAnchors(`${result.title || ""}\n${result.summary || ""}\n${body}`, taskPattern);
  for (const [key, values] of Object.entries(result.anchors || {})) {
    if (key === "files" || key === "symbols" || key === "tasks" || key === "urls") {
      const limit = key === "tasks" || key === "urls" ? 20 : 50;
      anchors[key] = [...new Set([...(anchors[key] || []), ...values])].sort().slice(0, limit);
    }
  }
  const reasons = reviewReasons(result, body, maxTopicChars);
  Object.assign(result, {
    schema_version: 2,
    canonical_question: result.canonical_question || result.title || "",
    kind: result.kind || result.type || "reference",
    confidence: result.confidence || (imported ? "imported" : "verified"),
    aliases: extractAliases(result, body, anchors),
    anchors,
    source_modified: sourceModified,
    imported_at: importedAt,
    created: result.created || sourceModified,
    updated: imported ? sourceModified : result.updated || nowIso(),
    verified: result.verified || sourceModified,
    review_required: reasons.length > 0 || Boolean(result.review_required),
    review_reasons: reasons,
    usage_count: Number(result.usage_count || 0),
    last_used_at: result.last_used_at || null,
  });
  if (imported) result.created = sourceModified;
  return result;
}
