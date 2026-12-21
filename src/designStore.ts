import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { emptyDesign, parseDesign, type Design } from "./designRules.ts";

export type DesignSnapshot = { revision: string; design: Design };

const FORMAT = 1;
const MAX_BYTES = 512 * 1024;

export function designHome(): string {
  const override = process.env.FLOWCARTO_DESIGN_HOME;
  if (override) return resolve(override);
  return join(homedir(), ".flowcarto", "designs");
}

export function normalizeProjectRoot(root: string): string {
  try {
    let real = realpathSync.native(root);
    if (process.platform === "win32") real = real.toLowerCase();
    return real;
  } catch {
    let fallback = resolve(root);
    if (process.platform === "win32") fallback = fallback.toLowerCase();
    return fallback;
  }
}

export function projectStorageKey(root: string): string {
  return createHash("sha256").update(normalizeProjectRoot(root)).digest("hex");
}

function storePath(root: string): string {
  return join(designHome(), projectStorageKey(root) + ".json");
}

function lockPath(root: string): string {
  return join(designHome(), projectStorageKey(root) + ".lock");
}

export function withFileLock<T>(root: string, run: () => T): T {
  const lock = lockPath(root);
  mkdirSync(designHome(), { recursive: true });
  let handle: number;
  try {
    handle = openSync(lock, "wx");
    writeFileSync(handle, String(process.pid), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new Error("无法获取项目文件锁，请稍后重试。");
    throw error;
  }
  try {
    return run();
  } finally {
    closeSync(handle);
    try {
      unlinkSync(lock);
    } catch {
      /* lock may already be gone */
    }
  }
}

function digestRevision(design: Design): string {
  return createHash("sha256").update(JSON.stringify(design)).digest("hex");
}

type Stored = { format: number; revision: string; design: unknown };

function readStored(root: string): DesignSnapshot | undefined {
  const path = storePath(root);
  if (!existsSync(path)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error("设计存储已损坏或不可读。");
  }
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error("设计存储已损坏或不可读。");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("设计存储已损坏或不可读。");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("设计存储已损坏或不可读。");
  }
  const record = parsed as Stored;
  if (record.format !== FORMAT || typeof record.revision !== "string") {
    throw new Error("设计存储已损坏或不可读。");
  }
  const design = parseDesign(record.design);
  const expected = digestRevision(design);
  if (record.revision !== expected) throw new Error("设计存储已损坏或不可读。");
  return { revision: record.revision, design };
}

function writeStored(root: string, snapshot: DesignSnapshot): void {
  const path = storePath(root);
  const dir = designHome();
  mkdirSync(dir, { recursive: true });
  const payload: Stored = { format: FORMAT, revision: snapshot.revision, design: snapshot.design };
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("设计过大，无法保存。");
  const temp = join(
    dir,
    projectStorageKey(root) + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp",
  );
  try {
    writeFileSync(temp, json, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* ignore */
    }
    throw new Error("设计保存失败。");
  }
}

export function readDesign(root: string): DesignSnapshot {
  const stored = readStored(root);
  if (stored) return stored;
  const design = emptyDesign();
  return { revision: digestRevision(design), design };
}

export function saveDesign(root: string, revision: string, design: Design): DesignSnapshot {
  const validated = parseDesign(design);
  const nextRevision = digestRevision(validated);
  return withFileLock(root, () => {
    const current = readStored(root);
    const expected = current?.revision ?? digestRevision(emptyDesign());
    if (revision !== expected) {
      throw new Error("设计已被其他进程更新，请重新读取后再保存。");
    }
    const snapshot = { revision: nextRevision, design: validated };
    if (revision === nextRevision) return snapshot;
    writeStored(root, snapshot);
    return snapshot;
  });
}
