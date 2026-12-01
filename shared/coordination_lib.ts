import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

let depth = 0;

export function withFileLock<Result>(dataRoot: string, _name: string, callback: () => Result): Result {
  if (depth > 0) {
    depth += 1;
    try {
      return callback();
    } finally {
      depth -= 1;
    }
  }
  const directory = path.join(path.resolve(dataRoot), "state");
  fs.mkdirSync(directory, { recursive: true });
  const database = new DatabaseSync(path.join(directory, "coordination.sqlite"));
  depth += 1;
  let transaction = false;
  try {
    database.exec("PRAGMA busy_timeout = 30000");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec("BEGIN IMMEDIATE");
    transaction = true;
    const result = callback();
    database.exec("COMMIT");
    transaction = false;
    return result;
  } catch (error) {
    if (transaction) {
      try {
        database.exec("ROLLBACK");
      } catch {}
    }
    throw error;
  } finally {
    depth -= 1;
    database.close();
  }
}
