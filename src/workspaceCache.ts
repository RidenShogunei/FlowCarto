import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sameGitIdentity } from "./gitSnapshotCli.ts";
import {
  packHistory,
  sameHistoryBranch,
  unpackHistory,
  type HistoryArchive,
  type PackedHistory,
  type ReadingArchive,
} from "./historyArchive.ts";
import type { LanguageIndex, ArchitectureIndex } from "./liveArchitecture";
import type { Analysis, RevisionGitIdentity } from "./model";
import type { SavedModelAnalysis } from "./modelAnalysis";
import type { ProjectInventory } from "./projectSnapshot";
import { scanErrorCode, type ScanDiagnostics } from "./scanDiagnostics.ts";
import type { Files, Revision } from "./session";

interface SavedWorkspace {
  id: number;
  createdAt: number;
  git?: RevisionGitIdentity;
  files: Files;
  gitFiltered: boolean;
  analysis?: Analysis;
  indexes: Partial<Record<LanguageIndex, ArchitectureIndex>>;
  pythonIndexVersion?: number;
  scriptIndexVersion?: number;
  model?: SavedModelAnalysis;
  journal?: PackedHistory;
}

const cacheFormat = "workbench-cache-1";
const pythonIndexVersion = 7;
const scriptIndexVersion = 4;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const completeInventory = (inventory: ProjectInventory, git?: RevisionGitIdentity) =>
  !inventory.byteLimitReached && !inventory.unavailable.length && (!inventory.gitFiltered || git?.kind === "git");

function cachedIndex(index?: ArchitectureIndex) {
  return index && !index.failed && !index.issues.length && !index.evidence.length ? index : undefined;
}

async function replaceCache(temporary: string, filename: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, filename);
      return;
    } catch (error) {
      const code = scanErrorCode(error);
      if (attempt >= 4 || !["EACCES", "EPERM", "EBUSY"].includes(code)) throw error;
      await delay(30 * (attempt + 1));
    }
  }
}

export class WorkspaceCache {
  private queue = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private writeNext?: () => Promise<void>;
  private clearedThrough = -1;
  private previous?: {
    revision: Revision;
    python?: ArchitectureIndex;
    script?: ArchitectureIndex;
    analysis?: Analysis;
    model: unknown;
    history?: HistoryArchive;
    notes?: ReadingArchive["notes"];
    scenes?: ReadingArchive["scenes"];
    graphs?: ReadingArchive["graphs"];
  };
  private status?: string;

  historyStatus() {
    return !this.limit() ? "本地缓存已关闭" : (this.status ?? "本地历史缓存已启用");
  }

  constructor(
    private readonly filename: string,
    private readonly limit: () => number,
    private readonly diagnostics: ScanDiagnostics,
  ) {}

  async restore(
    files: Files,
    inventory: ProjectInventory,
    git: RevisionGitIdentity,
    allowHistory = false,
  ): Promise<
    (SavedWorkspace & { history?: HistoryArchive; refreshPython: boolean; refreshScript: boolean }) | undefined
  > {
    const limit = this.limit();
    if (!limit || !completeInventory(inventory, git)) return;
    const started = Date.now();
    try {
      const file = await open(this.filename, "r");
      let text: string;
      try {
        if ((await file.stat()).size > limit) return;
        text = await file.readFile("utf8");
      } finally {
        await file.close();
      }
      const newline = text.indexOf("\n");
      if (newline < 0 || newline > 128) return;
      const body = text.slice(newline + 1);
      if (text.slice(0, newline) !== cacheFormat + " " + digest(body)) return;
      const saved = JSON.parse(body) as SavedWorkspace;
      if (
        !Number.isSafeInteger(saved.id) ||
        saved.id < 0 ||
        saved.id >= Number.MAX_SAFE_INTEGER ||
        !Number.isFinite(saved.createdAt) ||
        !saved.indexes ||
        saved.gitFiltered !== inventory.gitFiltered
      )
        return;
      const sameFiles =
        Object.keys(files).length === Object.keys(saved.files).length &&
        Object.entries(files).every(
          ([file, content]) => Object.hasOwn(saved.files, file) && saved.files[file] === content,
        );
      const same = sameFiles && sameGitIdentity(saved.git, git);
      let history: HistoryArchive | undefined;
      if (
        allowHistory &&
        sameHistoryBranch(saved.git, git) &&
        saved.journal &&
        // The new fact fields are optional. Reindex live files, retain older map anchors.
        [5, 6, pythonIndexVersion].includes(saved.pythonIndexVersion ?? 0) &&
        [3, scriptIndexVersion].includes(saved.scriptIndexVersion ?? 0)
      ) {
        try {
          history = unpackHistory(saved.journal, saved.files, git, saved.id);
          if (history) history.report = saved.model?.baseline?.revision;
        } catch {
          this.status = "历史记录无法校验，已跳过";
        }
      }
      if (!same) {
        // Keep a completed map only as a historical reference. An offline edit
        // must never promote its report, draft or index to the new endpoint.
        const baseline =
          saved.model?.baseline ??
          (saved.model?.report?.business?.version === 1
            ? { revision: saved.id, report: saved.model.report }
            : undefined);
        const prior = saved.model?.priorTasks,
          agent = saved.model?.agent;
        const keep = baseline && history?.points.some((p) => p.id === baseline.revision) ? baseline : undefined;
        // Never carry history between branches. Identical files can still
        // supply inputs for local fingerprint checks after a Git checkout.
        const exact = allowHistory && sameFiles && git.kind === "git" && saved.git?.kind === "git";
        if (exact && agent?.business && saved.id < Number.MAX_SAFE_INTEGER - 1) {
          // Re-open a verified draft paused. ModelAnalysis validates all
          // task fingerprints and rewrites the revision of each source ref.
          return {
            id: saved.id + 1,
            createdAt: Date.now(),
            files,
            git,
            gitFiltered: inventory.gitFiltered,
            history,
            indexes: saved.indexes,
            model: { profile: saved.model!.profile, agent, priorTasks: prior },
            refreshPython: saved.pythonIndexVersion !== pythonIndexVersion,
            refreshScript: saved.scriptIndexVersion !== scriptIndexVersion,
          };
        }
        const old = agent?.business?.tasks.overview
          ? {
              business: agent.business,
              scope: {
                group: agent.scope,
                ...agent.paths,
                extended: agent.paths.grant ?? [],
                files: 0,
                projectFiles: 0,
              },
            }
          : (prior ??
            (!keep && baseline
              ? { business: baseline.report.business, scope: baseline.report.scope }
              : undefined));
        if ((!history && !(exact && old?.business?.tasks.overview)) || saved.id >= Number.MAX_SAFE_INTEGER - 1)
          return;
        this.diagnostics.record({
          stage: "cache",
          outcome: "reused",
          revision: saved.id,
          elapsedMs: Date.now() - started,
        });
        const model =
          saved.model && (keep || old)
            ? { profile: saved.model.profile, baseline: keep, priorTasks: old }
            : undefined;
        return {
          id: saved.id + 1,
          createdAt: Date.now(),
          files,
          git,
          gitFiltered: inventory.gitFiltered,
          history,
          model,
          indexes: {},
          refreshPython: false,
          refreshScript: false,
        };
      }
      this.diagnostics.record({
        stage: "cache",
        outcome: "reused",
        revision: saved.id,
        elapsedMs: Date.now() - started,
      });
      const refreshPython =
        !!saved.indexes.python &&
        saved.pythonIndexVersion !== pythonIndexVersion &&
        Object.keys(files).some((file) => file.endsWith(".py"));
      // Old indexes lack call bindings. Keep the original snapshot and resumable draft.
      const refreshScript = !!saved.indexes.script && saved.scriptIndexVersion !== scriptIndexVersion;
      return { ...saved, journal: undefined, history, refreshPython, refreshScript };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.diagnostics.record({
          stage: "cache",
          outcome: "failed",
          elapsedMs: Date.now() - started,
          error: "CACHE_READ",
        });
      }
    }
  }

  remember(
    revision: Revision,
    model: unknown,
    saveModel: () => SavedModelAnalysis | undefined,
    history?: HistoryArchive,
    readings?: ReadingArchive,
  ) {
    if (revision.id <= this.clearedThrough) return;
    if (!revision.inventory || !completeInventory(revision.inventory, revision.git) || !this.limit()) return;
    const python = cachedIndex(revision.indexes?.python),
      script = cachedIndex(revision.indexes?.script);
    const analysis = revision.status === "ready" ? revision.analysis : undefined;
    const before = this.previous;
    if (
      before?.revision === revision &&
      before.python === python &&
      before.script === script &&
      before.analysis === analysis &&
      before.model === model &&
      before.history === history &&
      before.notes === readings?.notes &&
      before.scenes === readings?.scenes &&
      before.graphs === readings?.graphs
    )
      return;
    this.previous = {
      revision,
      python,
      script,
      analysis,
      model,
      history,
      notes: readings?.notes,
      scenes: readings?.scenes,
      graphs: readings?.graphs,
    };
    this.writeNext = () =>
      this.write(
        {
          id: revision.id,
          createdAt: revision.createdAt,
          git: revision.git,
          files: revision.files,
          gitFiltered: revision.inventory!.gitFiltered,
          indexes: { python, script },
          pythonIndexVersion,
          scriptIndexVersion,
          analysis,
          model: saveModel(),
        },
        history && { ...history, readings },
      );
    this.timer ??= setTimeout(() => void this.flush(), 400);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const write = this.writeNext;
    this.writeNext = undefined;
    if (write)
      this.queue = this.queue.then(write).catch((error) => {
        this.previous = undefined;
        this.status = "本地历史保存失败";
        const code = scanErrorCode(error);
        this.diagnostics.record({
          stage: "cache",
          outcome: "failed",
          elapsedMs: 0,
          error: code === "STAGE_FAILED" ? "CACHE_WRITE" : code,
        });
      });
    return this.queue;
  }

  async clear(current = this.previous?.revision.id ?? -1) {
    this.clearedThrough = current;
    this.status = "正在清除本地缓存";
    this.previous = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.writeNext = undefined;
    const clear = this.queue.then(async () => {
      await rm(this.filename, { force: true });
      this.status = "本地缓存已清除，从下次保存起记录";
    });
    this.queue = clear.catch(() => {});
    await clear;
  }

  private async write(saved: SavedWorkspace, history?: HistoryArchive) {
    const start = Date.now(),
      limit = this.limit();
    if (!limit) return;
    let body = JSON.stringify(saved);
    const overhead = cacheFormat.length + 1 + 64 + 1;
    if (Buffer.byteLength(body) + overhead > limit && (saved.analysis || Object.keys(saved.indexes).length)) {
      body = JSON.stringify({ ...saved, analysis: undefined, indexes: {} });
    }
    if (Buffer.byteLength(body) + overhead > limit) {
      this.status = "快照超过本地缓存上限";
      this.diagnostics.record({
        stage: "cache",
        outcome: "failed",
        revision: saved.id,
        elapsedMs: Date.now() - start,
        error: "CACHE_LIMIT",
      });
      return;
    }
    let nextStatus: string | undefined;
    if (history) {
      const kept = history.points.filter((p) => p.id > this.clearedThrough);
      if (kept.length) {
        const packed = packHistory(
          { ...history, points: kept },
          saved.files,
          saved.git,
          limit - Buffer.byteLength(body) - overhead - 16,
          saved.model?.baseline?.revision,
        );
        if (packed) {
          body = body.slice(0, -1) + ',"journal":' + JSON.stringify(packed) + "}";
          nextStatus =
            "已缓存 " + packed.items.length + " 个完整修订" + (packed.truncated ? " · 部分历史已裁剪" : "");
        } else nextStatus = "缓存空间不足，仅保留最新快照";
      }
    }
    if (Buffer.byteLength(body) + overhead > limit) throw Error("CACHE_LIMIT");
    await mkdir(dirname(this.filename), { recursive: true, mode: 0o700 });
    const temporary = this.filename + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporary, cacheFormat + " " + digest(body) + "\n" + body, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await replaceCache(temporary, this.filename);
      this.status = nextStatus;
      this.diagnostics.record({
        stage: "cache",
        outcome: "ready",
        revision: saved.id,
        elapsedMs: Date.now() - start,
      });
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
