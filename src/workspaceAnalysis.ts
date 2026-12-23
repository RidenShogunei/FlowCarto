import { composeName } from "./evidenceWorker";
import { execFile } from "node:child_process";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import * as vscode from "vscode";
import { LatestWork, type WorkRequest } from "./latestWork";
import {
  emptyProject,
  emptyStructure,
  sameIndexInputs,
  sourceLanguage,
  type IndexResult,
  type LanguageIndex,
} from "./liveArchitecture";
import type { Analysis } from "./model";
import { Session, type Files, type Revision } from "./session";
import { confirmedOutsideIndex, isProjectMetadata, isScript, pythonSources } from "./workspaceSources";
import { captureGitIdentity, sameGitIdentity, watchGitRepository } from "./gitSnapshot.ts";
import { captureProjectSnapshot, projectPathExcluded } from "./projectSnapshot";
import { scanErrorCode, type CaptureReason, type ScanDiagnostics } from "./scanDiagnostics";
import type { ReadingArchive } from "./historyArchive";
import type { WorkspaceCache } from "./workspaceCache";
import type { SavedModelAnalysis } from "./modelAnalysis";
import { PythonArchitecture } from "./pythonArchitecture";

export function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 400);
}

function runPython<T>(context: vscode.ExtensionContext, input: unknown) {
  const executable = vscode.workspace.getConfiguration("logicWorkbench").get<string>("pythonPath") || "python";
  const script = vscode.Uri.joinPath(context.extensionUri, "analyzer", "analyze.py").fsPath;
  return new Promise<T>((resolve, reject) => {
    const child = execFile(
      executable,
      ["-I", script],
      {
        cwd: context.extensionPath,
        encoding: "utf8",
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              error.code === "ENOENT"
                ? "找不到 Python。请安装 Python 3.11+，或在设置中填写 logicWorkbench.pythonPath。"
                : error.killed
                  ? "本地分析超时。可重新扫描工作区。"
                  : stderr.trim() || error.message,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout) as T);
        } catch {
          reject(new Error("本地分析器返回了无法读取的结果。"));
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(input), "utf8");
  });
}

type ScriptResult = IndexResult & { timing?: import("./scriptStructure").ScriptTiming };
function scriptIndex(context: vscode.ExtensionContext, snapshot: Files): Promise<ScriptResult> {
  const entries = Object.entries(snapshot);
  const files = Object.fromEntries(entries.filter(([file]) => isScript(file)));
  const settings = Object.fromEntries(entries.filter(([file]) => isProjectMetadata(file)));
  if (!Object.keys(files).length) return Promise.resolve({ structure: emptyStructure, issues: [] });
  return scriptWorker<ScriptResult>(context, { type: "architecture", files, settings });
}

function scriptWorker<T>(context: vscode.ExtensionContext, workerData: object) {
  const script = vscode.Uri.joinPath(context.extensionUri, "dist", "script-structure.cjs").fsPath;
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(script, { workerData });
    const timer = setTimeout(() => {
      reject(new Error("JavaScript / TypeScript 架构分析超时。"));
      void worker.terminate();
    }, 30_000);
    worker.once("message", (result: T) => {
      clearTimeout(timer);
      resolve(result);
    });
    worker.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("JavaScript / TypeScript 架构分析已中断。"));
    });
  });
}

function indexInputsDisappeared(previous: Files, files: Files) {
  const source = Object.keys(previous).filter(sourceLanguage);
  if (source.length && !Object.keys(files).some(sourceLanguage)) return source;
  const hasDocuments = (file: string) =>
    isProjectMetadata(file) && !/(?:^|\/)(tsconfig|jsconfig)\.json$/i.test(file);
  if (!Object.keys(files).some((file) => sourceLanguage(file) || hasDocuments(file)))
    return Object.keys(previous).filter(hasDocuments);
  return [];
}

const recoveryDelayMs = 1000;

export class WorkspaceAnalysis implements vscode.Disposable {
  readonly session = new Session();
  notice?: string;
  private readonly resources: vscode.Disposable[] = [];
  private readonly pythonIndex: PythonArchitecture;
  private disposed = false;
  private quickTimer: ReturnType<typeof setTimeout> | undefined;
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private captureQueue = Promise.resolve();
  private queued?: { paths: Map<string, boolean>; reasons: Set<CaptureReason>; generation: number };
  private firstChangeAt?: number;
  private reading = 0;
  get tracking() {
    return {
      waiting: this.reading + (this.queued?.paths.size ?? 0) + this.dirtyPaths.size,
      error: this.needsFullScan ? "读取工作区失败，仍显示上次快照" : undefined,
    };
  }
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private scanGeneration = 0;
  private needsFullScan = false;
  private readonly reasons = new Set<CaptureReason>();
  private readonly dirtyPaths = new Map<string, boolean>();
  private gitDebounce: ReturnType<typeof setTimeout> | undefined;
  private readonly retryIssued = new Set<string>();
  private readonly architectureWork = {
    python: new LatestWork<Revision>(
      (request) => this.indexArchitecture("python", request),
      undefined,
      () => this.indexHistory("python"),
    ),
    script: new LatestWork<Revision>(
      (request) => this.indexArchitecture("script", request),
      undefined,
      () => this.indexHistory("script"),
    ),
  };
  private readonly businessWork = new LatestWork<Revision>(
    (request) => this.analyzeBusiness(request),
    (revision) => this.session.skip(revision),
  );

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly folder: vscode.WorkspaceFolder,
    private readonly onCapture: (
      revision: Revision,
      model?: SavedModelAnalysis,
      readings?: ReadingArchive,
    ) => void,
    private readonly onChange: () => void,
    private readonly diagnostics: ScanDiagnostics,
    private readonly cache?: WorkspaceCache,
    private readonly refreshConfig?: () => void,
  ) {
    this.pythonIndex = new PythonArchitecture(
      vscode.Uri.joinPath(context.extensionUri, "analyzer", "analyze.py").fsPath,
      context.extensionPath,
    );
  }

  start() {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.folder.uri, "**/*"));
    this.resources.push(
      watcher,
      watcher.onDidChange((uri) => this.schedule("watch-change", uri)),
      watcher.onDidCreate((uri) => this.schedule("watch-create", uri, true)),
      watcher.onDidDelete((uri) => this.schedule("watch-delete", uri, true)),
    );
    this.resources.push(
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (document.uri.scheme === "file") this.schedule("save", document.uri);
      }),
    );
    this.resources.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("logicWorkbench.pythonPath")) void this.capture(true, "settings");
      }),
    );
    this.resources.push(watchGitRepository(this.folder, () => this.scheduleGitCapture()));
    void this.capture(false, "open");
  }

  liveGit() {
    return this.session.current()?.git;
  }

  rescan() {
    return this.capture(true, "rescan");
  }

  async workspaceForDiff() {
    await this.capture(true, "compare");
    const revision = this.session.current();
    if (!revision || this.needsFullScan) throw new Error("暂时无法确认当前工作区内容，请重新扫描。");
    return revision;
  }

  selectRevision(revision: number | null) {
    this.session.select(revision);
    if (revision !== null) {
      this.indexHistory("python");
      this.indexHistory("script");
    }
    this.onChange();
  }

  private resetTimers() {
    clearTimeout(this.quickTimer);
    clearTimeout(this.batchTimer);
    this.quickTimer = undefined;
    this.batchTimer = undefined;
  }

  private invalidateRecovery() {
    // A timer may already have queued a full scan, or that scan may still
    // be reading the workspace. Invalidate both as soon as a writer returns.
    ++this.scanGeneration;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  private scheduleGitCapture() {
    if (this.disposed) return;
    clearTimeout(this.gitDebounce);
    this.gitDebounce = setTimeout(() => {
      this.gitDebounce = undefined;
      void captureGitIdentity(this.folder).then((git) => {
        if (this.disposed) return;
        const current = this.session.current();
        if (sameGitIdentity(current?.git, git)) return;
        void this.capture(true, "git");
      });
    }, 450);
  }

  private schedule(reason: CaptureReason, uri?: vscode.Uri, inventory = false) {
    if (uri && composeName.test(uri.path?.split("/").at(-1) ?? "")) {
      this.refreshConfig?.();
      return;
    }
    if (this.disposed) return;
    if (uri) {
      const relative = path.relative(this.folder.uri.fsPath, uri.fsPath);
      if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
        return;
      const file = relative.split(path.sep).join("/");
      if (projectPathExcluded(file)) return;
      this.retryIssued.delete(file);
      this.dirtyPaths.set(file, inventory || file.endsWith(".gitignore") || this.dirtyPaths.get(file) === true);
    }
    this.invalidateRecovery();
    if (!this.batchTimer && !this.queued && this.session.current()) this.onChange();
    this.firstChangeAt ??= Date.now();
    this.reasons.add(reason);
    clearTimeout(this.quickTimer);
    this.quickTimer = setTimeout(() => void this.capture(), 180);
    this.batchTimer ??= setTimeout(() => void this.capture(), 900);
  }

  private capture(force = false, reason?: CaptureReason) {
    this.resetTimers();
    this.invalidateRecovery();
    const generation = this.scanGeneration;
    if (reason) this.reasons.add(reason);
    const firstChangeAt = this.firstChangeAt;
    this.firstChangeAt = undefined;
    const reasons = [...this.reasons];
    this.reasons.clear();
    const paths = new Map(this.dirtyPaths);
    this.dirtyPaths.clear();
    if (!force && !reason) {
      // Keep at most one unstarted save batch. Preserve every changed path
      // and promote it to an inventory scan if any save created/deleted it.
      if (this.queued) {
        const batch = this.queued;
        for (const [path, full] of paths) batch.paths.set(path, full || !!batch.paths.get(path));
        for (const name of reasons) batch.reasons.add(name);
        batch.generation = generation;
        return this.captureQueue;
      }
      const batch = (this.queued = { paths, reasons: new Set(reasons), generation });
      this.captureQueue = this.captureQueue.then(async () => {
        if (this.queued === batch) this.queued = undefined;
        this.reading = paths.size;
        try {
          await this.captureProject(
            this.needsFullScan,
            paths,
            [...batch.reasons],
            batch.generation,
            false,
            firstChangeAt,
          );
        } finally {
          this.reading = 0;
        }
      });
    } else {
      this.queued = undefined;
      this.captureQueue = this.captureQueue.then(() =>
        this.captureProject(force || this.needsFullScan, paths, reasons, generation, false, firstChangeAt),
      );
    }
    return this.captureQueue;
  }

  private analyze(files: Files) {
    const sources = pythonSources(files);
    if (Object.keys(sources).length)
      return runPython<Analysis>(this.context, { files: sources, includeStructure: false });
    return Promise.resolve<Analysis>({ files: 0, issues: [], project: emptyProject });
  }

  private async analyzePythonArchitecture(files: Files, force: boolean) {
    const inputs = pythonSources(files);
    if (!Object.keys(inputs).length) {
      this.pythonIndex.dispose();
      return { index: { structure: emptyStructure, issues: [], project: emptyProject }, parsedFiles: 0 };
    }
    const executable = vscode.workspace.getConfiguration("logicWorkbench").get<string>("pythonPath") || "python";
    const analysis = await this.pythonIndex.index(executable, inputs, force);
    return {
      index: {
        structure: analysis.pythonStructure ?? emptyStructure,
        issues: analysis.issues,
        project: analysis.project,
      },
      parsedFiles: analysis.parsedFiles,
    };
  }

  private async refreshCachedPython(files: Files, revision: number): Promise<IndexResult> {
    const started = Date.now();
    try {
      const result = await this.analyzePythonArchitecture(files, true);
      this.diagnostics.record({
        stage: "python-index",
        outcome: "ready",
        revision,
        elapsedMs: Date.now() - started,
        parsedFiles: result.parsedFiles,
      });
      return result.index;
    } catch (error) {
      this.diagnostics.record({
        stage: "python-index",
        outcome: "failed",
        revision,
        elapsedMs: Date.now() - started,
        error: scanErrorCode(error),
      });
      return {
        structure: emptyStructure,
        issues: [{ file: "", line: 1, message: errorText(error) }],
        failed: true,
      };
    }
  }

  private async readWorkspace(
    previous: Revision | undefined,
    force: boolean,
    paths: ReadonlyMap<string, boolean>,
    confirmEmpty: boolean,
  ) {
    const root = this.folder.uri.fsPath;
    const result = await captureProjectSnapshot(root, previous, paths, force);
    if (!previous) return result;
    const lost = indexInputsDisappeared(previous.files, result.files);
    if (!lost.length) return result;
    const started = performance.now();
    // Only a full scan scheduled after a quiet interval can confirm deletion.
    // Time spent waiting in the queue or running a manual scan doesn't count.
    if (!confirmEmpty) {
      this.diagnostics.record({
        stage: "verify-empty",
        outcome: "retry",
        revision: previous.id,
        elapsedMs: 0,
        changedPaths: lost.length,
        readAttempts: result.readAttempts,
        keptFiles: Object.keys(result.files).length,
      });
      throw Object.assign(new Error("正在确认项目文件是否已移除，暂时显示上一次的架构。"), {
        code: "EMPTY_PENDING",
      });
    }
    const remaining = lost.filter((file) => !result.excludedPaths.has(file));
    if (remaining.length && !(await confirmedOutsideIndex(root, remaining, result.inventory.gitFiltered))) {
      this.diagnostics.record({
        stage: "verify-empty",
        outcome: "failed",
        revision: previous.id,
        elapsedMs: Math.round(performance.now() - started),
        changedPaths: remaining.length,
        error: "EMPTY_INVENTORY",
      });
      throw Object.assign(new Error("本次扫描未找到之前的项目文件，仍显示上次读取的内容。可重新扫描。"), {
        code: "EMPTY_INVENTORY",
      });
    }
    this.diagnostics.record({
      stage: "verify-empty",
      outcome: "ready",
      revision: previous.id,
      elapsedMs: Math.round(performance.now() - started),
      changedPaths: lost.length,
    });
    return result;
  }

  private async captureProject(
    force: boolean,
    paths: ReadonlyMap<string, boolean>,
    reasons: CaptureReason[],
    generation: number,
    confirmEmpty = false,
    firstChangeAt?: number,
  ) {
    const recovery = reasons.includes("recovery");
    const obsolete = () => this.disposed || (recovery && generation !== this.scanGeneration);
    if (obsolete()) return;
    const started = Date.now();
    try {
      const previous = this.session.current();
      const { files, inventory, notice, unstable, readAttempts } = await this.readWorkspace(
        previous,
        force,
        paths,
        confirmEmpty,
      );
      if (obsolete()) return;
      // The file event already identifies an existing file. Never queue a
      // second Git process per save on slow disks. Branch/index events and
      // an asynchronous identity check reconcile SCM metadata separately.
      const local =
        previous?.git &&
        !force &&
        paths.size > 0 &&
        [...paths].every(([file, full]) => !full && Object.hasOwn(previous.files, file));
      const git = local ? previous.git! : await captureGitIdentity(this.folder);
      if (local && !this.gitDebounce) this.scheduleGitCapture();
      if (obsolete()) return;
      this.needsFullScan = false;
      this.reading = 0;
      const retry = new Set(unstable);
      for (const file of this.retryIssued) if (!retry.has(file)) this.retryIssued.delete(file);
      for (const file of retry) {
        if (this.retryIssued.has(file) || this.dirtyPaths.has(file)) continue;
        this.retryIssued.add(file);
        this.dirtyPaths.set(file, false);
      }
      if (retry.size && this.dirtyPaths.size && this.quickTimer === undefined) this.schedule("unstable");
      this.notice = notice;
      const restored = !previous && (await this.cache?.restore(files, inventory, git, true));
      if (this.disposed) return;
      // Refresh any old structure before establishing the opening point or restoring
      // model evidence. The checkpoint and its source revision remain intact.
      const refreshed =
        restored && restored.refreshPython ? await this.refreshCachedPython(files, restored.id) : undefined;
      const refreshedScript =
        restored && restored.refreshScript
          ? await scriptIndex(this.context, files)
              .then(({ structure, issues, failed }) => ({ structure, issues, failed }))
              .catch(
                (error): IndexResult => ({
                  structure: emptyStructure,
                  issues: [{ file: "", line: 1, message: errorText(error) }],
                  failed: true,
                }),
              )
          : undefined;
      if (this.disposed) return;
      if (restored && restored.history && (refreshed || refreshedScript)) {
        // Enrich only byte-identical files. An older report retains its own
        // evidence lines, calling graph and source revision after the upgrade.
        const updated = new Map(
          [refreshed, refreshedScript].flatMap((result) =>
            result && !result.failed ? result.structure.files.map((f) => [f.file, f.procedures] as const) : [],
          ),
        );
        for (const point of restored.history.points) {
          point.structure = {
            ...point.structure,
            files: point.structure.files.map((f) =>
              updated.has(f.file) && point.files[f.file] === files[f.file]
                ? { ...f, procedures: updated.get(f.file) }
                : f,
            ),
          };
        }
      }
      const captured = this.session.capture(
        files,
        inventory,
        git,
        restored || undefined,
        restored ? restored.history : undefined,
      );
      const revision = captured ?? previous;
      this.diagnostics.record({
        stage: "snapshot",
        outcome: captured ? "captured" : "unchanged",
        revision: revision?.id,
        queueMs: firstChangeAt === undefined ? undefined : Math.max(0, started - firstChangeAt),
        reasons,
        elapsedMs: Date.now() - started,
        changedPaths: paths.size,
        readAttempts,
        keptFiles: Object.keys(files).length,
        excluded: inventory.excluded,
        unavailable: inventory.unavailable.length,
      });
      if (captured) {
        if (captured.id === 0) this.session.retain(0);
        if (restored) {
          for (const kind of ["python", "script"] as const) {
            const index = restored.indexes[kind];
            const fresh = kind === "python" ? refreshed : refreshedScript;
            const result = fresh ?? index;
            if (result) this.session.finishIndex(captured, kind, result, fresh ? index : undefined);
          }
          if (restored.analysis) this.session.finish(captured.id, restored.analysis);
        }
        this.onCapture(
          captured,
          restored ? restored.model : undefined,
          restored ? restored.history?.readings : undefined,
        );
      }
      const rebuild = force && !reasons.includes("compare") && !reasons.includes("git");
      if (revision && (captured || rebuild)) {
        if (!restored || !restored.indexes.python) this.architectureWork.python.submit(revision, rebuild);
        if (!restored || !restored.indexes.script) this.architectureWork.script.submit(revision, rebuild);
        if ((!restored && captured) || revision.status !== "ready") this.businessWork.submit(revision, rebuild);
      }
      this.onChange();
    } catch (error) {
      if (obsolete()) return;
      // A failed batch has already consumed its dirty paths. Rescan the whole
      // workspace on recovery so later unrelated saves cannot hide these edits.
      this.reading = 0;
      this.needsFullScan = true;
      const code = scanErrorCode(error);
      const verifyingEmpty = code === "EMPTY_PENDING";
      this.diagnostics.record({
        stage: "snapshot",
        outcome: verifyingEmpty ? "retry" : "failed",
        reasons,
        revision: this.session.current()?.id,
        elapsedMs: Date.now() - started,
        changedPaths: paths.size,
        error: code,
      });
      if ((verifyingEmpty || !recovery) && generation === this.scanGeneration) {
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = undefined;
          this.captureQueue = this.captureQueue.then(() =>
            this.captureProject(true, new Map(), ["recovery"], generation, verifyingEmpty),
          );
        }, recoveryDelayMs);
      }
      this.notice = errorText(error);
      this.onChange();
    }
  }

  private async indexArchitecture(kind: LanguageIndex, { item: revision, force }: WorkRequest<Revision>) {
    if (this.disposed || !this.session.get(revision.id)) return;
    const release = this.session.hold(revision);
    const started = Date.now();
    const stage = kind === "script" ? "script-index" : "python-index";
    let parsedFiles = 0;
    try {
      if (!force && this.session.reuseIndex(revision, kind)) {
        this.diagnostics.record({
          stage,
          outcome: "reused",
          revision: revision.id,
          elapsedMs: Date.now() - started,
          parsedFiles,
        });
        return;
      }
      (revision.indexing ??= new Set()).add(kind);
      this.onChange();
      let result: IndexResult;
      let timing: ScriptResult["timing"];
      if (kind === "script") {
        parsedFiles = Object.keys(revision.files).filter(isScript).length;
        const { timing: measured, ...index } = await scriptIndex(this.context, revision.files);
        timing = measured;
        result = index;
      } else ({ index: result, parsedFiles } = await this.analyzePythonArchitecture(revision.files, force));
      if (!this.disposed) {
        this.session.finishIndex(revision, kind, result);
        this.diagnostics.record({
          stage,
          outcome: result.failed ? "failed" : "ready",
          revision: revision.id,
          elapsedMs: Date.now() - started,
          parsedFiles,
          ...timing,
        });
      }
    } catch (error) {
      if (!this.disposed) {
        this.session.finishIndex(revision, kind, {
          structure: emptyStructure,
          issues: [{ file: "", line: 1, message: errorText(error) }],
          failed: true,
        });
        this.diagnostics.record({
          stage,
          outcome: "failed",
          revision: revision.id,
          elapsedMs: Date.now() - started,
          error: scanErrorCode(error),
        });
      }
    } finally {
      release();
      this.onChange();
    }
  }

  private indexHistory(kind: LanguageIndex) {
    const revision = this.session.active();
    if (
      this.disposed ||
      !revision ||
      revision === this.session.current() ||
      revision.indexes?.[kind] ||
      this.architectureWork[kind].busy
    )
      return;
    this.architectureWork[kind].submit(revision);
  }

  private async analyzeBusiness({ item: revision, force }: WorkRequest<Revision>) {
    if (this.disposed || !this.session.get(revision.id) || (revision.status === "ready" && force)) return;
    const release = this.session.hold(revision);
    const started = Date.now();
    try {
      const ready = this.session.selectGraph(revision.id - 1);
      const reused =
        !force && ready?.analysis && sameIndexInputs("python", ready.files, revision.files)
          ? ready.analysis
          : undefined;
      const analysis = reused ?? (await this.analyze(revision.files));
      if (!this.disposed) {
        this.session.finish(revision.id, analysis);
        this.diagnostics.record({
          stage: "business-index",
          outcome: reused ? "reused" : "ready",
          revision: revision.id,
          elapsedMs: Date.now() - started,
          parsedFiles: reused ? 0 : analysis.files,
        });
      }
    } catch (error) {
      if (!this.disposed) {
        this.session.fail(revision.id, errorText(error));
        this.diagnostics.record({
          stage: "business-index",
          outcome: "failed",
          revision: revision.id,
          elapsedMs: Date.now() - started,
          error: scanErrorCode(error),
        });
      }
    } finally {
      release();
      this.onChange();
    }
  }

  dispose() {
    this.disposed = true;
    this.pythonIndex.dispose();
    clearTimeout(this.recoveryTimer);
    this.resetTimers();
    clearTimeout(this.gitDebounce);
    for (const disposable of this.resources) disposable.dispose();
  }
}
