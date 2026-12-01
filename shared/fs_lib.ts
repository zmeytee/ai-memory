import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function sha256(value: crypto.BinaryLike) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, sortKeysDeep(object[key])]));
  }
  return value;
}

export function jsonStringify(value: unknown, space = 2) {
  return JSON.stringify(sortKeysDeep(value), null, space);
}

export function loadJson<Value>(file: string, fallback: Value): Value {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Value;
  } catch {
    return fallback;
  }
}

export function atomicWrite(file: string, content: string | Buffer) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.memory-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  const binary = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, binary);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, target);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

export function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const result: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...filesUnder(target));
    else if (entry.isFile()) result.push(target);
  }
  return result.sort();
}

export function normalizeTitle(value: unknown) {
  return String(value || "").toLowerCase().match(/[\p{L}\p{N}_]+/gu)?.join(" ") || "";
}

export function isInside(parent: string, candidate: string) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function realpath(value: string): string {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(realpath(parent), path.basename(resolved));
  }
}
