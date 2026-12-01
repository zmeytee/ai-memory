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

export interface SessionPayload {
  session_id: string;
  cwd: string;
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
