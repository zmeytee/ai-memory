import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./fs_lib.mjs";

export class ScopeTransaction {
  constructor() {
    this.snapshots = new Map();
    this.created = new Set();
  }

  capture(file) {
    const target = path.resolve(file);
    if (!this.snapshots.has(target)) {
      this.snapshots.set(target, fs.existsSync(target) ? fs.readFileSync(target) : null);
    }
  }

  write(file, content) {
    const target = path.resolve(file);
    this.capture(target);
    if (!fs.existsSync(target)) this.created.add(target);
    atomicWrite(target, content);
  }

  delete(file) {
    const target = path.resolve(file);
    this.capture(target);
    if (fs.existsSync(target)) fs.unlinkSync(target);
  }

  append(file, line) {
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
