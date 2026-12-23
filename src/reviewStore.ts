import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { designHome, projectStorageKey, withFileLock } from "./designStore";

export type ReviewValue = "new" | "seen" | "todo" | "confirmed";
export type ReviewPatch = { key: string; version: string; value: ReviewValue };
const limit = 4000;

function valid(entry: ReviewPatch) {
  return (
    entry &&
    typeof entry.key === "string" &&
    /^(?:[a-f0-9]{20}|G-[A-Z0-9]{8})$/.test(entry.key) &&
    typeof entry.version === "string" &&
    /^[a-zA-Z0-9-]{1,40}$/.test(entry.version) &&
    ["new", "seen", "todo", "confirmed"].includes(entry.value)
  );
}

// Keep personal review history out of exported project designs. Only opaque
// identifiers, revision fingerprints and decisions are stored on disk.
export function reviews(root: string, patch?: ReviewPatch[]): ReviewPatch[] {
  const path = join(designHome(), projectStorageKey(root) + ".reviews.json");
  function read() {
    if (!existsSync(path)) return [];
    const items: ReviewPatch[] = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(items) || items.length > limit || !items.every(valid))
      throw Error("查看记录损坏，请检查本机存储。");
    return items;
  }
  if (patch === undefined) return read();
  if (!Array.isArray(patch) || patch.length > limit || !patch.every(valid)) throw Error("查看记录无效或过多。");
  return withFileLock(root, () => {
    // Windows on different snapshots may both remain live. An opaque version
    // cannot be sorted, so keep separate decisions even after a client refresh.
    const id = (p: ReviewPatch) => p.key + ":" + p.version;
    const index = new Map(read().map((e) => [id(e), e]));
    for (const { key, version, value } of patch) {
      const slot = id({ key, version, value });
      const existing = index.get(slot);
      if (value === "seen" && (existing?.value === "todo" || existing?.value === "confirmed")) continue;
      index.delete(slot);
      if (value !== "new") index.set(slot, { key, version, value });
    }
    const data = [...index.values()].slice(-limit);
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    return data;
  });
}
