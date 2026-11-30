import fs from "node:fs";
import { recordObservation, validPayload } from "../../../shared/observations.mjs";

function main() {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return 0;
  }
  if (!validPayload(payload)) return 0;
  try {
    recordObservation(payload);
  } catch {}
  return 0;
}

process.exitCode = main();
