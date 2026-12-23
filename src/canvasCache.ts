import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { digest } from "./businessEvidence";
import { businessAtlas } from "./businessAtlas";
import { protect } from "./canvasModels";
import type { SavedBaseline } from "./businessWatch";
import type { BusinessState } from "./businessRun";
import type { ModelReport } from "./model";
import type { Revision } from "./session";

const pack = promisify(gzip),
  unpack = promisify(gunzip);
const maxBytes = 128 * 1024 * 1024;
const saveAttempts = process.platform === "win32" ? 5 : 3;
const saveRetryMs = process.platform === "win32" ? 40 : 10;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type StoredMap = {
  serviceKey?: string;
  baseline: Pick<Revision, "id" | "createdAt" | "files" | "inventory">;
  report: ModelReport;
  // Analysis completion never acknowledges a change.
  review?: Pick<StoredMap, "baseline" | "report">;
  round?: StoredMap["baseline"];
  retryBuild?: string;
  draft?: BusinessState;
  notes: SavedBaseline["notes"];
  depth: number;
  follow: boolean;
  imported?: boolean;
  last: { id: number; hash: string };
};

export function sourceHash(files: Revision["files"]) {
  return digest(
    JSON.stringify(
      Object.keys(files)
        .sort()
        .map((f) => [f, digest(files[f])]),
    ),
  );
}

export function cachedView(saved: StoredMap): NonNullable<ReturnType<typeof businessAtlas>> {
  const { baseline, report, depth, last } = saved;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (
    !valid(baseline.id) ||
    !valid(last.id) ||
    last.id < baseline.id ||
    !valid(depth) ||
    depth < 1 ||
    depth > 7 ||
    typeof saved.follow !== "boolean" ||
    !report.coverage?.analysis ||
    report.scope?.group !== "all" ||
    report.business?.version !== 1 ||
    !Object.values(baseline.files).every((s) => typeof s === "string")
  )
    throw Error("无效的业务图记录");
  if (baseline.id === last.id && sourceHash(baseline.files) !== last.hash) throw Error("源码与记录不符");
  if (
    saved.round &&
    (!valid(saved.round.id) ||
      saved.round.id <= (saved.review?.baseline.id ?? baseline.id) ||
      saved.round.id > last.id ||
      !Object.values(saved.round.files).every((s) => typeof s === "string") ||
      (saved.round.id === last.id && sourceHash(saved.round.files) !== last.hash))
  )
    throw Error("无效的本轮起点");
  if (saved.review) {
    if (saved.review.baseline.id >= baseline.id) throw Error("无效的改动对比修订");
    cachedView({ ...saved, baseline: saved.review.baseline, report: saved.review.report, review: undefined });
  }
  const atlas = businessAtlas(report, baseline.id, !report.coverage.complete, baseline);
  if (!atlas || !atlas.layers.project || !Array.isArray(saved.notes)) throw Error("缺少业务总图");
  for (const task of Object.values(report.business.tasks)) {
    const refs = [
      ...(task.layer?.nodes.flatMap((n) => [...n.evidence, ...n.inspect]) ?? []),
      ...(task.layer?.links.flatMap((l) => l.evidence) ?? []),
      ...(task.overview?.assignments.map((a) => a.source) ?? []),
    ];
    if (refs.some((r) => r.revision !== baseline.id)) throw Error("业务图修订不一致");
  }
  const sizes = new Map<string, number>();
  for (const layer of Object.values(atlas.layers)) {
    for (const item of [...layer.nodes, ...layer.edges]) {
      for (const r of item.evidence) {
        if (!Object.hasOwn(baseline.files, r.file)) throw Error("找不到源码依据");
        if (!sizes.has(r.file)) sizes.set(r.file, baseline.files[r.file].split("\n").length);
        if (!valid(r.line) || !r.line || !valid(r.endLine) || r.endLine < r.line || r.endLine > sizes.get(r.file)!)
          throw Error("无效的源码位置");
      }
    }
  }
  return atlas;
}

// Shared atomic storage for project maps and indexes.
export class LocalCache<T> {
  protected readonly path: string;
  private waiting?: T;
  private active?: Promise<void>;
  private previous?: string;
  private saveFailed = false;
  constructor(
    private key: string,
    protected readonly notify: (error?: string, time?: number) => void,
    protected readonly dir: string,
    private validate: (data: T) => unknown,
    private label: string,
  ) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error("无效的项目标识");
    this.path = join(dir, key + ".gz");
  }
  async read(): Promise<{ map: T; time: number } | undefined> {
    try {
      const info = await stat(this.path);
      if (info.size > maxBytes) throw Error();
      const bytes = await readFile(this.path);
      const compressed =
        process.platform === "win32"
          ? Buffer.from(await protect(bytes.toString("base64"), "Unprotect", this.key), "base64")
          : bytes;
      const json = (await unpack(compressed, { maxOutputLength: maxBytes })).toString("utf8");
      const data = JSON.parse(json);
      if (data.format !== 1 || data.key !== this.key) throw Error();
      this.validate(data.map);
      this.previous = digest(json);
      return { map: data.map, time: info.mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.notify("本地" + this.label + "不可读或版本不兼容，已跳过恢复。");
    }
  }
  write(map: T) {
    this.waiting = map;
    if (!this.active) this.active = this.drain();
  }
  private async persist(map: T): Promise<boolean> {
    const temp = this.path + "." + randomUUID() + ".tmp";
    try {
      const json = JSON.stringify({ format: 1, key: this.key, map });
      if (Buffer.byteLength(json) > maxBytes) throw Error();
      const hash = digest(json);
      if (hash === this.previous) {
        if (this.saveFailed) this.notify(undefined, Date.now());
        return true;
      }
      const compressed = await pack(json, { level: 3 });
      const bytes =
        process.platform === "win32"
          ? Buffer.from(await protect(compressed.toString("base64"), "Protect", this.key), "base64")
          : compressed;
      // Retry short-lived sharing violations without recompressing or invoking
      // the Windows protection subprocess again for the same snapshot.
      for (let attempt = 1; ; attempt++) {
        try {
          await mkdir(this.dir, { recursive: true, mode: 0o700 });
          await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
          await rename(temp, this.path);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (
            attempt >= saveAttempts ||
            !code ||
            !["EBUSY", "EPERM", "EACCES", "EMFILE", "ENFILE", "EAGAIN"].includes(code)
          )
            throw error;
          await rm(temp, { force: true }).catch(() => {});
          await pause(saveRetryMs * attempt);
          if (this.waiting) return false;
        }
      }
      this.previous = hash;
      this.notify(undefined, Date.now());
      return true;
    } catch {
      await rm(temp, { force: true }).catch(() => {});
      return false;
    }
  }
  private async drain() {
    // Collapse progress bursts; a late write can never overtake its successor.
    await Promise.resolve();
    const failed = "本地" + this.label + "保存失败，当前画布仍可使用。";
    while (this.waiting) {
      const map = this.waiting;
      this.waiting = undefined;
      this.saveFailed = !(await this.persist(map));
      if (this.saveFailed && !this.waiting) this.notify(failed);
    }
    this.active = undefined;
  }
  async flush() {
    while (this.active) await this.active;
  }
  async clear() {
    this.waiting = undefined;
    await this.flush();
    await rm(this.path, { force: true });
    this.previous = undefined;
  }
}

export class CanvasCache extends LocalCache<StoredMap> {
  constructor(
    key: string,
    notify: (error?: string, time?: number) => void,
    dir = join(homedir(), ".flowcarto", "codex", "maps"),
  ) {
    super(key, notify, dir, cachedView, "业务图");
  }
  async forService(serviceKey?: string, alternatives: string[] = [], manual = false) {
    const saved = await this.read();
    if (saved) {
      // A project map is reusable across providers. Automatic access to the
      // next provider is never inherited from an older saved configuration.
      if (manual || !serviceKey || saved.map.serviceKey !== serviceKey) saved.map.follow = false;
      return saved;
    }
    // Only try old service keys derived for this exact project, never
    // enumerate or guess the owner of a different project's encrypted maps.
    if (!serviceKey) return;
    const migrated = this.path + ".migrated";
    for (const path of [this.path, migrated]) {
      try {
        await stat(path);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
    }
    let prior;
    for (const key of [serviceKey, ...alternatives]) {
      prior = await new CanvasCache(key, this.notify, this.dir).read();
      if (!prior) continue;
      prior.map.serviceKey = key;
      if (manual || key !== serviceKey) prior.map.follow = false;
      break;
    }
    if (!prior) return;
    this.write(prior.map);
    await this.flush();
    // Preserve the old installation's copy but don't resurrect it after
    // the user explicitly clears a migrated project.
    if (await stat(this.path).catch(() => undefined)) {
      await writeFile(migrated, "", { mode: 0o600 }).catch(() => this.notify("无法保存旧图迁移标记。"));
    }
    return prior;
  }
}
