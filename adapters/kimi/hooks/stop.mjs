import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkpointDecision, markCheckpointRequested, validPayload } from "../../../shared/observations.mjs";

function main() {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return 0;
  }
  if (!validPayload(payload)) return 0;
  try {
    const decision = checkpointDecision(payload);
    if (!decision) return 0;
    markCheckpointRequested(payload, decision);
    const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../shared/run.mjs");
    const message = `Автопамять: накоплены значимые события работы (edits=${decision.edits}, research=${decision.research}, subagents=${decision.subagents}). Вызови Skill memory-kimi:memory-checkpoint, сохрани только долговременные знания и источники, не копируй диалог. После checkpoint выполни: node "${script}" ack --session-id "${payload.session_id}" --cwd "${payload.cwd}". Если долговременных знаний нет, не создавай запись и выполни ту же команду ack с --reason no_durable_knowledge.`;
    process.stderr.write(message + "\n");
    return 2;
  } catch {
    return 0;
  }
}

process.exitCode = main();
