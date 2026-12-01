import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CONFIG,
  MemoryStore,
  atomicWrite,
  loadJson,
  observationPath,
  safeSessionId,
  withFileLock,
} from "./memory_lib.ts";
import { isInside, realpath } from "./fs_lib.ts";
import type { ApplyResult, MemoryConfig, Observation, ObservationPayload, ObservationState, SessionPayload } from "./types.ts";

const SENSITIVE_NAMES = new Set([".env", "local.properties", "id_rsa", "id_ed25519", "credentials.json"]);

export function dataRoot() {
  const configured = process.env.AI_HARNESS_HOME || path.join(os.homedir(), ".ai-memory");
  return realpath(configured.startsWith("~/") ? path.join(os.homedir(), configured.slice(2)) : configured);
}

export function config(root: string): MemoryConfig {
  return { ...DEFAULT_CONFIG, ...loadJson<Partial<MemoryConfig>>(path.join(root, "config.json"), {}) };
}

export function validPayload(payload: unknown): payload is ObservationPayload {
  if (!payload || typeof payload !== "object") return false;
  const { session_id, cwd } = payload as Partial<SessionPayload>;
  return typeof session_id === "string" && !!session_id && typeof cwd === "string" && !!cwd;
}

export function stateFor(root: string, sessionId: string): ObservationState {
  return loadJson<ObservationState>(observationPath(root, sessionId), {
    version: 1,
    session_id: sessionId,
    events: [],
    pending: false,
    force: false,
    requested_at: 0,
    last_ack_at: 0,
  });
}

export function saveState(root: string, state: ObservationState) {
  atomicWrite(observationPath(root, state.session_id), JSON.stringify(state, null, 2) + "\n");
}

function sensitivePath(file: string) {
  const name = path.basename(file).toLowerCase();
  return SENSITIVE_NAMES.has(name) || [".key", ".pem", ".p12", ".keystore"].some((suffix) => name.endsWith(suffix));
}

export function recordObservation(payload: ObservationPayload) {
  const root = dataRoot();
  const sessionId = payload.session_id;
  const cwd = path.resolve(payload.cwd);
  const tool = payload.tool_name || "";
  const input = payload.tool_input || {};
  let event: Observation | null = null;
  if (["Edit", "Write"].includes(tool)) {
    const rawPath = input.file_path || input.path;
    if (!rawPath || sensitivePath(rawPath)) return;
    const target = path.resolve(rawPath.startsWith("~/") ? path.join(os.homedir(), rawPath.slice(2)) : rawPath);
    if (isInside(root, target) || !isInside(cwd, target)) return;
    event = { kind: "edit", at: Date.now() / 1000, file: path.relative(cwd, target) };
  } else if (["FetchURL", "WebSearch"].includes(tool)) {
    let host = "web-search";
    try {
      host = new URL(input.url || "").hostname || host;
    } catch {}
    event = { kind: "research", at: Date.now() / 1000, source: host };
  }
  if (!event) return;
  withFileLock(root, `observation-${safeSessionId(sessionId)}`, () => {
    const state = stateFor(root, sessionId);
    state.cwd = String(cwd);
    state.events ||= [];
    state.events.push(event);
    state.events = state.events.slice(-Number(config(root).max_observation_events));
    state.pending = true;
    saveState(root, state);
  });
}

export function recordSubagentCompletion(payload: SessionPayload) {
  const root = dataRoot();
  const sessionId = payload.session_id;
  withFileLock(root, `observation-${safeSessionId(sessionId)}`, () => {
    const state = stateFor(root, sessionId);
    state.cwd = payload.cwd;
    state.events ||= [];
    state.events.push({ kind: "subagent", at: Date.now() / 1000 });
    state.events = state.events.slice(-Number(config(root).max_observation_events));
    state.pending = true;
    saveState(root, state);
  });
}

export function requestCompactionCheckpoint(payload: SessionPayload) {
  const root = dataRoot();
  const sessionId = payload.session_id;
  withFileLock(root, `observation-${safeSessionId(sessionId)}`, () => {
    const state = stateFor(root, sessionId);
    state.cwd = payload.cwd;
    state.pending = true;
    state.force = true;
    state.compact_requested_at = Date.now() / 1000;
    saveState(root, state);
  });
  const handoff = path.join(root, "HANDOFF-KIMI.md");
  if (fs.existsSync(handoff)) {
    const target = path.join(root, "state", "sessions", safeSessionId(sessionId), `HANDOFF-${Math.floor(Date.now() / 1000)}.md`);
    atomicWrite(target, fs.readFileSync(handoff));
  }
}

function decideCheckpoint(state: ObservationState, settings: MemoryConfig, forced = Boolean(state.force)) {
  const events = state.events || [];
  const edits = events.filter((event) => event.kind === "edit").length;
  const research = events.filter((event) => event.kind === "research").length;
  const subagents = events.filter((event) => event.kind === "subagent").length;
  if (!forced && edits < Number(settings.min_edit_events) && research < Number(settings.min_research_events) && subagents < Number(settings.min_subagent_events || 1)) return null;
  const requestedAt = Number(state.requested_at || 0);
  if (requestedAt && Date.now() / 1000 - requestedAt < Number(settings.request_cooldown_seconds)) return null;
  return { edits, research, subagents, forced, state };
}

export function checkpointDecision(payload: SessionPayload) {
  const root = dataRoot();
  const settings = config(root);
  if (settings.auto_checkpoint === false) return null;
  return decideCheckpoint(stateFor(root, payload.session_id), settings);
}

export function claimCheckpointRequest(payload: SessionPayload) {
  const root = dataRoot();
  const sessionId = payload.session_id;
  const settings = config(root);
  if (settings.auto_checkpoint === false) return null;
  function decide() {
    const state = stateFor(root, sessionId);
    return decideCheckpoint(state, settings, Boolean(state.force || state.checkpoint_request?.forced));
  }
  // Requests without eligible observations need no write lock.
  if (!decide()) return null;
  return withFileLock(root, `observation-${safeSessionId(sessionId)}`, () => {
    const decision = decide();
    if (!decision) return null;
    const { state, ...counts } = decision;
    const id = randomUUID();
    state.cwd = payload.cwd;
    state.requested_at = Date.now() / 1000;
    state.pending = true;
    state.force = false;
    state.checkpoint_request = { id, forced: counts.forced };
    // Tag only observations in this batch; later appends and list trimming do not move its boundary.
    state.events = (state.events || []).map((event) => ({ ...event, checkpoint_request_id: id }));
    saveState(root, state);
    return { ...counts, request_id: id };
  });
}

export function finishCheckpoint(payload: SessionPayload, requestId: string | undefined, apply?: () => ApplyResult) {
  if (requestId === undefined && !apply) throw new Error("request_id is required to acknowledge a checkpoint without a proposal");
  const root = dataRoot();
  const sessionId = payload.session_id;
  return withFileLock(root, `observation-${safeSessionId(sessionId)}`, () => {
    const state = stateFor(root, sessionId);
    const request = state.checkpoint_request;
    if (requestId !== undefined && request?.id !== requestId) {
      throw new Error("checkpoint request is not active for this session");
    }
    // Apply synchronously under the same lock. A failed write does not acknowledge the request.
    const result = apply?.();
    if (requestId === undefined) {
      if (request) return { ...result, auto_checkpoint_pending: true };
      new MemoryStore(root).ack(sessionId, payload.cwd);
      return result;
    }
    const outcome = apply ? "checkpointed" : "no_durable_knowledge";
    state.events = (state.events || []).filter((event) => event.checkpoint_request_id !== requestId);
    state.pending = Boolean(state.events.length || state.force);
    state.requested_at = 0;
    state.last_ack_at = Date.now() / 1000;
    state.last_ack_reason = outcome;
    delete state.checkpoint_request;
    saveState(root, state);
    return { ...result, request_id: requestId, outcome, pending: state.pending };
  });
}

export function markCheckpointRequested(payload: SessionPayload) {
  const root = dataRoot();
  const sessionId = payload.session_id;
  withFileLock(root, `observation-${safeSessionId(sessionId)}`, () => {
    const state = stateFor(root, sessionId);
    state.cwd = payload.cwd;
    state.requested_at = Date.now() / 1000;
    state.pending = true;
    state.force = false;
    saveState(root, state);
  });
}

export function acknowledge(sessionId: string, cwd: string, reason = "checkpointed") {
  return new MemoryStore(dataRoot()).ack(sessionId, cwd, reason);
}
