import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./fs_lib.ts";

export class ScopeTransaction {
  snapshots = new Map<string, Buffer | null>();
  created = new Set<string>();

  capture(file: string) {
    const target = path.resolve(file);
    if (!this.snapshots.has(target)) {
      this.snapshots.set(target, fs.existsSync(target) ? fs.readFileSync(target) : null);
    }
  }

  write(file: string, content: string | Buffer) {
    const target = path.resolve(file);
    this.capture(target);
    if (!fs.existsSync(target)) this.created.add(target);
    atomicWrite(target, content);
  }

  delete(file: string) {
    const target = path.resolve(file);
    this.capture(target);
    if (fs.existsSync(target)) fs.unlinkSync(target);
  }

  append(file: string, line: string) {
    const target = path.resolve(file);
    this.capture(target);
    if (!fs.existsSync(target)) this.created.add(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, line, "utf8");
  }

  rollback() {
    for (const [file, content] of this.snapshots) {
      if (content === null) {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } else {
        atomicWrite(file, content);
      }
    }
    for (const file of this.created) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  }
}
