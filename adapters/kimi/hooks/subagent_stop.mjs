import fs from "node:fs";
import { recordSubagentCompletion, validPayload } from "../../../shared/observations.mjs";

function main() {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return 0;
  }
  if (!validPayload(payload)) return 0;
  try {
    recordSubagentCompletion(payload);
  } catch {}
  return 0;
}

process.exitCode = main();
