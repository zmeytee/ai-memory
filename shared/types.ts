export type MemoryScope = "global" | "project";
export type SearchScope = MemoryScope | "auto";
export type StoreScope = SearchScope | "all";

export interface Source {
  type: string;
  value: string;
  locator?: string;
}

export interface Anchors {
  files?: string[];
  symbols?: string[];
  tasks?: string[];
  urls?: string[];
}

export interface TopicMetadata {
  id: string;
  title?: string;
  summary?: string;
  type?: string;
  status?: string;
  tags?: string[];
  sources?: Source[];
  supersedes?: string[];
  conflicts_with?: string[];
  pinned?: boolean;
  canonical_question?: string;
  kind?: string;
  confidence?: string | null;
  aliases?: string[];
  anchors?: Anchors;
  source_modified?: string;
  imported_at?: string;
  review_required?: boolean;
  review_reasons?: string[];
  usage_count?: number;
  last_used_at?: string | null;
  created?: string;
  updated?: string;
  verified?: string;
  revision?: number;
  schema_version?: number;
  import_source_hash?: string;
  superseded_by?: string;
  merged_into?: string;
}

export interface UpsertItem extends Omit<TopicMetadata, "id" | "title" | "summary"> {
  operation?: "upsert";
  id?: string;
  title: string;
  summary: string;
  content: string;
  expected_revision?: number;
  change_reason?: string;
}

export interface ConflictItem {
  operation: "conflict";
  id: string;
  conflicts_with?: string[];
  reason?: string;
}

export interface ArchiveItem {
  operation: "archive";
  id: string;
  reason?: string;
}

export interface MergeItem {
  operation: "merge";
  source_id: string;
  target_id: string;
  reason?: string;
}

export type ProposalItem = UpsertItem | ConflictItem | ArchiveItem | MergeItem;

export interface Proposal {
  scope?: MemoryScope;
  project_root?: string;
  session_id?: string;
  reason?: string;
  items: ProposalItem[];
}

export interface Scope {
  kind: MemoryScope;
  id: string;
  root: string;
}

export interface Topic {
  meta: TopicMetadata;
  body: string;
}

export interface StoredTopic extends Topic {
  path: string;
  raw: string;
}

export interface ApplyResult {
  written: string[];
  duplicates: string[];
  archived: string[];
  scope: MemoryScope;
  project_id: string;
}

export interface MemoryConfig {
  schema_version: number;
  auto_checkpoint: boolean;
  min_edit_events: number;
  min_research_events: number;
  min_subagent_events?: number;
  request_cooldown_seconds: number;
  index_sync_seconds: number;
  history_keep_revisions: number;
  max_index_bytes: Record<MemoryScope, number>;
  max_topic_chars: number;
  max_observation_events: number;
  task_pattern: string;
}

export type StoredConfig = Partial<Omit<MemoryConfig, "max_index_bytes">> & {
  max_index_bytes?: Partial<MemoryConfig["max_index_bytes"]>;
};

export interface SearchOptions {
  cwd?: string | null;
  scope?: SearchScope;
  limit?: number;
  includeArchived?: boolean;
}

export interface SessionPayload {
  session_id: string;
  cwd: string;
}

export interface ObservationPayload extends SessionPayload {
  tool_name?: string;
  tool_input?: { path?: string; file_path?: string; url?: string };
}

export type Observation = { at: number; checkpoint_request_id?: string } & (
  | { kind: "edit"; file: string }
  | { kind: "research"; source: string }
  | { kind: "subagent" }
);

export interface ObservationState {
  version?: number;
  session_id: string;
  cwd?: string;
  events?: Observation[];
  pending?: boolean;
  force?: boolean;
  requested_at?: number;
  last_ack_at?: number;
  last_ack_reason?: string;
  compact_requested_at?: number;
  checkpoint_request?: { id: string; forced: boolean };
}

export interface CheckpointRequest {
  request_id: string;
  edits: number;
  research: number;
  subagents: number;
  forced: boolean;
}

export type CheckpointInput =
  | { proposal: Proposal; request_id?: string; outcome?: never }
  | { proposal?: never; request_id: string; outcome: "no_durable_knowledge" };
