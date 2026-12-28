import { CanvasSession } from "./canvasSession";
import { EvidenceQueue } from "./evidenceWorker";
import { localChanges, projectRules, ruleEdits, type RuleEdit } from "./canvasRules";
import { randomUUID } from "node:crypto";
import { sourceHash, cachedView, type StoredMap } from "./canvasCache";
import { BusinessRun, carryInputs, type BusinessState } from "./businessRun";
import { businessAtlas } from "./businessAtlas";
import { BusinessWatch } from "./businessWatch";
import { BusinessBaseline } from "./businessChanges";
import { selectedFiles } from "./agentSources";
import { recordIndex, emptyStructure, sourceLanguage } from "./liveArchitecture";
import { setCliWorkspaceTrust } from "./codexCli";
import type { ModelProfile } from "./modelCompletion";
import type { ModelReport } from "./model";
import type { BusinessView } from "./canvasProtocol";
import type { Revision } from "./session";
import type { analyzeSnapshot } from "./codexAnalysis";
import type { scanSources } from "./workspaceSources";

export function canvasRevision(
  id: number,
  input: Awaited<ReturnType<typeof scanSources>>,
  analysis: ReturnType<typeof analyzeSnapshot>,
  previous?: Revision,
) {
  const { files, inventory } = input;
  const touched = [...new Set([...Object.keys(previous?.files ?? {}), ...Object.keys(files)])].filter(
    (file) => previous && files[file] !== previous.files[file],
  );
  const revision: Revision = {
    id,
    parent: previous?.id ?? null,
    createdAt: Date.now(),
    status: "ready",
    files,
    inventory,
    changes: touched.map((file) => ({
      file,
      kind: !Object.hasOwn(files, file) ? "deleted" : !Object.hasOwn(previous!.files, file) ? "added" : "edited",
      ranges: [],
    })),
  };
  const { script, pythonIndex, graph, issues } = analysis;
  const errors = issues.map((i) => ({ ...i, message: "语法问题" }));
  revision.indexes = {
    script: recordIndex(revision, { structure: script, issues: errors.filter((e) => !e.file.endsWith(".py")) }),
    python: recordIndex(revision, {
      structure: pythonIndex ?? emptyStructure,
      issues: errors.filter((e) => e.file.endsWith(".py")),
      failed: !pythonIndex && Object.keys(files).some((f) => f.endsWith(".py")),
    }),
    http: recordIndex(revision, {
      structure: { ...emptyStructure, links: graph.links.filter((l) => l.kind === "http") },
      issues: [],
    }),
  };
  return revision;
}

function snapshot({ id, createdAt, files, inventory }: Revision) {
  return { id, createdAt, files, inventory };
}
const selection = { scope: "all" as const, paths: { include: [], exclude: [] } };
function sourceIssue(rev: Revision) {
  const unavailable = new Set(rev.inventory?.unavailable);
  if (Object.keys(rev.files).some((file) => sourceLanguage(file) && !unavailable.has(file))) return;
  return unavailable.size || rev.inventory?.byteLimitReached
    ? "源码暂时不可读或超出快照限制。请检查文件权限和大小后重新扫描。"
    : "未找到可读取的 Python、JavaScript 或 TypeScript 源码。请检查项目目录和 Git 忽略规则。";
}
// Keep the first verified map for comparison, even after a newer map replaces
// the displayed one. Source reads always belong to the displayed map's revision.
export class CanvasBusiness {
  readonly evidenceQueue?: EvidenceQueue;
  private latest?: Revision;
  private shown?: Revision;
  private initial?: { revision: Revision; report: ModelReport };
  private profile?: ModelProfile;
  private checkpoint?: { revision: Revision; report: ModelReport };
  private automatic = false;
  private architectureBaseline?: BusinessBaseline;
  private stamp?: { id: number; hash: string };
  private draft?: BusinessState;
  private draftRevision?: Revision;
  private request?: AbortController;
  private timer?: NodeJS.Timeout;
  private readonly session = new CanvasSession();
  private watch: BusinessWatch;
  async shutdown() {
    this.pause(false);
    await this.session.settled();
  }
  private makeWatch() {
    return new BusinessWatch(() => this.refreshNotes(), this.delay, undefined, undefined, this.session);
  }
  private state: BusinessView = { enabled: false, rounds: 0, verified: 0, tasks: 0 };
  private started?: Revision;
  private depth = 1;
  private local?: { atlas: NonNullable<BusinessView["atlas"]>; revision: Revision; edits: RuleEdit[] };
  private running?: Revision;
  private early?: BusinessView["changes"];

  constructor(
    private send: (view: BusinessView, source?: Revision["files"]) => void,
    private connect: () => ModelProfile,
    private delay = 220,
    private store?: (data: StoredMap) => void,
    private guidance: () => string = () => "",
    engine?: { root: string; analyzer: string },
  ) {
    if (engine) this.evidenceQueue = new EvidenceQueue(engine.root, engine.analyzer, () => this.emit());
    this.watch = this.makeWatch();
  }
  get evidence() {
    return this.shown?.files;
  }
  get baselineFiles() {
    return this.checkpoint?.revision.files;
  }
  get revision() {
    return this.latest;
  }
  get view() {
    const currentDraft = this.draftRevision === this.latest && this.draft?.tasks.overview ? this.draft : undefined;
    return {
      ...this.state,
      evidenceReport:
        this.evidenceQueue?.view?.revision === this.latest?.id
          ? this.evidenceQueue?.report(
              currentDraft ?? this.checkpoint?.report.business,
              !currentDraft && !!this.checkpoint && this.checkpoint.revision.id !== this.latest?.id,
              this.watch.roundSource ? undefined : this.initial?.report.business,
            )
          : undefined,
      fullSource: this.watch.fullSource,
      session: this.session.status,
      changes: this.watch.state ?? this.early,
      depth: this.depth,
    };
  }
  private emit(source?: Revision["files"]) {
    this.send(this.view, source);
  }
  private persist() {
    const base = this.checkpoint,
      latest = this.latest;
    if (
      !this.store ||
      !base ||
      !latest ||
      latest.inventory?.byteLimitReached ||
      latest.inventory?.unavailable.length
    )
      return;
    const review =
      this.initial && this.initial.revision.id < base.revision.id
        ? { baseline: snapshot(this.initial.revision), report: this.initial.report }
        : undefined;
    if (this.stamp?.id !== latest.id) this.stamp = { id: latest.id, hash: sourceHash(latest.files) };
    this.store({
      baseline: snapshot(base.revision),
      report: base.report,
      review,
      round: this.watch.roundSource && snapshot(this.watch.roundSource),
      retryBuild: this.state.retryBuild ? this.state.error : undefined,
      draft: this.draft === base.report.business ? undefined : this.draft,
      depth: this.depth,
      notes: this.watch.savedNotes(),
      follow: this.automatic,
      imported: this.state.imported,
      last: this.stamp,
    });
  }
  restored(data: StoredMap, base: Revision, current: Revision, time: number, review?: Revision, round?: Revision) {
    const atlas = cachedView(data);
    this.stamp = data.last;
    this.checkpoint = { revision: base, report: data.report };
    this.initial = review && data.review ? { revision: review, report: data.review.report } : this.checkpoint;
    this.started = this.shown = base;
    this.latest = current;
    this.depth = data.depth;
    this.draft = data.draft ?? data.report.business;
    this.draftRevision = base;
    // Older builds persisted a transient empty scan as a model failure.
    const analysis = data.report.coverage?.analysis;
    const retry =
      data.retryBuild === "没有可分析的源码。"
        ? analysis?.remainingTasks
          ? (analysis.gaps[0]?.reason ?? "源码已恢复，可继续未完成的建图任务。")
          : undefined
        : data.retryBuild;
    this.state = {
      enabled: false,
      rounds: 0,
      verified: 0,
      tasks: 0,
      restored: true,
      retryBuild: !!retry,
      error: retry,
      sourceIssue: sourceIssue(current),
      imported: data.imported,
      cachedAt: time,
      atlas,
    };
    this.metrics(data.report);
    this.watch.adopt(this.initial.revision, this.initial.report, data.notes, round);
    this.evidenceQueue?.schedule(current, selection, this.watch.roundSource ?? this.watch.baseline);
    this.automatic = data.follow;
    if (data.follow) {
      try {
        this.profile = this.connect();
        setCliWorkspaceTrust(() => !!this.profile);
        this.state.enabled = true;
      } catch {
        this.state.error = "业务图已恢复，请检查模型设置后恢复智能更新。";
      }
    }
    const unchanged = current.id === data.last.id;
    if (unchanged && (base.id === current.id || !atlas.layers.project?.architecture)) {
      this.follow();
    } else {
      this.sync(false);
      this.persist();
    }
    this.emit(this.evidence);
  }
  cacheStatus(error?: string, time?: number) {
    this.state.cacheError = error;
    if (time || !error) this.state.cachedAt = time;
    this.emit();
  }
  clear() {
    this.session.reset();
    this.evidenceQueue?.cancelReview();
    this.stopBuild();
    this.watch.cancel();
    this.watch = this.makeWatch();
    this.automatic = false;
    this.architectureBaseline = undefined;
    this.stamp = undefined;
    this.profile =
      this.checkpoint =
      this.shown =
      this.draft =
      this.initial =
      this.started =
      this.local =
      this.early =
        undefined;
    this.draftRevision = undefined;
    this.depth = 1;
    this.state = { enabled: false, rounds: 0, verified: 0, tasks: 0, sourceIssue: this.state.sourceIssue };
    this.emit({});
  }
  private refreshNotes() {
    const local = this.local;
    if (local && this.latest === local.revision && this.watch.state?.revision === local.revision.id)
      this.state.atlas = projectRules(local.atlas, local.revision.id, local.edits, this.watch.state);
    this.emit();
    this.persist();
  }
  async reviewDecision(revision: number, key: string | number, profile?: ModelProfile) {
    // An explicit one-off request does not enable automatic analysis.
    if (typeof key === "number") return this.evidenceQueue?.page(revision, key);
    if (profile?.backend === "cli" && !this.profile) {
      setCliWorkspaceTrust(() => !!this.profile || !!this.evidenceQueue?.reviewing);
    }
    await this.evidenceQueue?.supplement(revision, key, profile);
  }
  retryNotes() {
    const review = this.watch.state?.round ?? this.watch.state;
    if (this.state.sourceIssue || !this.profile || !this.latest || review?.status !== "failed") return;
    this.watch.sync(this.latest, selection, this.profile);
    this.emit();
  }
  startRound(id: number) {
    const current = this.latest;
    if (
      this.state.sourceIssue ||
      !current ||
      current.id !== id ||
      this.watch.state?.incomplete ||
      this.watch.state?.index !== "ready"
    )
      return;
    this.watch.startRound(current);
    this.evidenceQueue?.schedule(current, selection, this.watch.roundSource ?? this.watch.baseline);
    this.watch.sync(current, selection, this.profile);
    this.persist();
    this.emit();
  }
  setFullSource(enabled: boolean) {
    this.watch.setFullSource(enabled);
    if (this.latest && !this.state.sourceIssue) this.watch.sync(this.latest, selection, this.profile);
    this.emit();
  }
  private metrics(report: ModelReport) {
    const coverage = report.coverage,
      analysis = coverage?.analysis;
    this.state.verified = analysis?.verifiedPaths ?? 0;
    this.state.tasks = analysis?.paths ?? 0;
    this.state.files = coverage?.scopeRead;
    this.state.total = coverage?.scopeFiles;
    this.state.deferred = report.business?.deferred?.length;
    this.state.gaps = analysis?.gaps.map((g) => g.module + " · " + g.reason);
  }
  private display(rev: Revision, report: ModelReport, partial: boolean) {
    const atlas = businessAtlas(report, rev.id, partial, rev);
    if (!atlas) return;
    const changed = this.shown !== rev;
    this.metrics(report);
    this.state.atlas = atlas;
    this.state.previousModel = false;
    this.state.localBase = undefined;
    this.local = undefined;
    this.shown = rev;
    this.emit(changed ? rev.files : undefined);
  }
  // Called before the expensive cross-file index. Never publish prior calls as
  // current. A fast snapshot is replaced atomically when indexing finishes.
  preview(files: Revision["files"], id: number): BusinessView | undefined {
    const base = this.initial?.revision ?? this.started;
    if (!base || !this.profile || this.state.previousModel || this.watch.roundSource) return;
    const edits = ruleEdits(base, files, id);
    if (!edits) return;
    const report = this.initial?.report;
    const atlas = report && businessAtlas(report, base.id, !report.coverage?.complete, base);
    return {
      ...this.view,
      ...(!this.request && { rounds: 0, retries: 0 }),
      changes: localChanges(base.id, id, edits),
      atlas: atlas && projectRules(atlas, id, edits),
      localBase: edits.length ? base.id : undefined,
    };
  }
  private stopBuild() {
    if (this.state.architectureRefresh?.phase === "building" && this.checkpoint)
      this.metrics(this.checkpoint.report);
    clearTimeout(this.timer);
    this.timer = undefined;
    this.request?.abort();
    this.request = undefined;
    this.running = undefined;
    this.state.busy = undefined;
  }
  pause(explicit = true) {
    this.session.reset();
    this.evidenceQueue?.cancelReview();
    if (explicit) this.automatic = false;
    this.state.paused = explicit;
    this.stopBuild();
    this.state.architectureRefresh = undefined;
    this.profile = undefined;
    this.watch.cancel();
    this.state.enabled = false;
    this.persist();
    this.emit();
  }
  resumeFollowing() {
    if (this.automatic && !this.state.enabled) this.enable();
  }
  modelChanged() {
    // Provider consent belongs to the connection. The verified map, sources,
    // accepted notes and pending child tasks still belong to this workspace.
    this.pause();
    this.setFullSource(false);
    this.state.previousModel = !!this.state.atlas;
    if (!this.state.retryBuild) this.state.error = undefined;
    this.state.rounds = 0;
    this.state.retries = 0;
    this.emit();
  }
  enable(expand?: "next" | "all" | "review") {
    if (!this.latest || this.state.sourceIssue) return this.emit();
    if (this.state.enabled && this.request) return;
    try {
      this.profile = this.connect();
      this.automatic = true;
      if (expand && expand !== "review") this.depth = expand === "all" ? 7 : Math.min(7, this.depth + 1);
      setCliWorkspaceTrust(() => !!this.profile);
      this.state.enabled = true;
      this.state.previousModel = false;
      this.state.paused = false;
      if (this.state.retryBuild) expand ??= "review";
      this.state.retryBuild = false;
      this.state.error = undefined;
      if (!this.initial) this.started = this.latest;
      const pending = this.checkpoint?.report.coverage?.analysis?.remainingTasks;
      // Re-enabling a completed checkpoint must not re-analyse the project,
      // even if the initial comparison map is older than the checkpoint.
      if (!expand && !pending && this.checkpoint && this.latest === this.checkpoint.revision) {
        this.watch.sync(this.latest, selection, this.profile);
        this.emit();
      } else this.sync(!!expand || !this.initial || (!!pending && !this.state.imported));
      this.persist();
    } catch (error) {
      this.fail(error);
    }
  }
  private fail(error: unknown) {
    this.state.error = error instanceof Error ? error.message.slice(0, 300) : "模型连接失败";
    this.pause(false);
  }
  update(revision: Revision) {
    this.latest = revision;
    this.state.sourceIssue = sourceIssue(revision);
    if (this.state.sourceIssue) {
      this.stopBuild();
      this.state.architectureRefresh = undefined;
      this.watch.cancel();
      this.session.reset();
    }
    this.evidenceQueue?.schedule(revision, selection, this.watch.roundSource ?? this.watch.baseline);
    if (this.started && !this.initial) {
      const edits = ruleEdits(this.started, revision.files, revision.id);
      this.early = edits?.length ? localChanges(this.started.id, revision.id, edits) : undefined;
    }
    if (this.running && this.running !== this.started && this.running !== revision) {
      const previous = this.running.id;
      this.stopBuild();
      if (this.state.atlas?.layers.project?.architecture)
        this.state.architectureRefresh = {
          revision: revision.id,
          phase: "superseded",
          reason: "源码已保存到 R" + revision.id + "，已取消针对 R" + previous + " 的核对",
        };
    }
    this.sync(false);
    this.persist();
  }
  private follow() {
    const initial = this.initial,
      rev = this.latest;
    if (!initial || !rev) return false;
    const { revision: base, report } = initial;
    this.watch.sync(rev, selection, this.state.sourceIssue ? undefined : this.profile);
    // The comparison origin can precede a user-requested upgrade. Keep the newer
    // architecture on screen even when the old rule set matches again.
    if (this.checkpoint?.report.business?.tasks.overview?.layer?.architecture && this.checkpoint.revision !== base)
      return false;
    const changes = this.watch.state;
    if (!changes || changes.incomplete || changes.impact?.mode === "wait") return false;
    let edits = ruleEdits(base, rev.files, rev.id);
    if (
      !edits &&
      changes.impact?.mode === "local" &&
      changes.items.length &&
      changes.items.every(
        (i) => i.fact?.isolated && i.fact.before && i.fact.after && i.before?.line === i.after?.line,
      )
    ) {
      // Preserve evidence coordinates only for single-line, in-place edits.
      edits = changes.items.map((i) => ({
        ref: i.after!,
        title: i.direct[0]?.title ?? i.fact!.label,
        previous: i.fact!.before!,
        condition: i.fact!.after!,
        oldText: i.oldText,
        newText: i.newText,
      }));
    }
    if (!edits) return false;
    if (!edits.length) {
      const atlas = businessAtlas(report, base.id, !report.coverage?.complete, base);
      if (!atlas) return false;
      const changed = this.shown !== rev;
      this.metrics(report);
      this.local = undefined;
      this.state.localBase = undefined;
      this.state.previousModel = false;
      this.state.atlas = projectRules(atlas, rev.id, []);
      this.shown = rev;
      if (!this.request && rev !== base) this.state.rounds = this.state.retries = 0;
      this.emit(changed ? rev.files : undefined);
      return true;
    }
    if (
      changes.index !== "ready" ||
      changes.items.some((i) => i.localReason || i.clipped || i.connections?.length)
    )
      return false;
    const atlas = businessAtlas(report, base.id, !report.coverage?.complete, base);
    if (!atlas) return false;
    this.metrics(report);
    this.local = { atlas, revision: rev, edits };
    this.state.localBase = base.id;
    this.state.previousModel = false;
    this.state.atlas = projectRules(atlas, rev.id, edits, changes);
    const changed = this.shown !== rev;
    this.shown = rev;
    if (!this.request) this.state.rounds = this.state.retries = 0;
    this.emit(changed ? rev.files : undefined);
    return true;
  }
  private sync(explicit: boolean) {
    const rev = this.latest;
    if (!rev) return;
    const followed = this.follow();
    if (!followed) this.local = undefined;
    else if (this.initial && this.checkpoint?.revision !== this.initial.revision) {
      this.checkpoint = this.initial;
      this.draft = this.initial.report.business;
      this.draftRevision = this.initial.revision;
    }
    if (this.state.sourceIssue || !this.profile || this.request || (this.state.retryBuild && !explicit)) return;
    if (!explicit && this.state.atlas?.layers.project?.architecture) {
      this.refreshArchitecture(rev);
      return;
    }
    const changes = this.watch.state?.round ?? this.watch.state;
    const ruleChanged =
      !changes?.impact?.patchable && changes?.items.some((item) => item.direct.length && !item.localReason);
    if (
      !explicit &&
      this.initial &&
      (this.state.imported ||
        followed ||
        changes?.impact?.mode === "wait" ||
        (!ruleChanged &&
          changes?.impact?.mode !== "overview" &&
          (this.shown === this.initial.revision || !changes?.items.length)))
    ) {
      this.stopBuild();
      return;
    }
    this.scheduleBuild(
      explicit,
      explicit && this.state.atlas?.layers.project?.architecture ? "手动核对项目架构" : undefined,
    );
  }
  private refreshArchitecture(rev: Revision) {
    const base = this.checkpoint;
    if (!base || base.revision.id === rev.id || this.local?.revision === rev) {
      this.stopBuild();
      this.state.architectureRefresh = undefined;
      return;
    }
    const prior = this.state.architectureRefresh;
    const superseded = prior?.revision === rev.id && prior.phase === "superseded" ? prior.reason + "。 " : "";
    const stop = (phase: "waiting" | "retained", reason: string) => {
      this.stopBuild();
      this.state.architectureRefresh = { revision: rev.id, phase, reason: superseded + reason };
    };
    const indexProblem = [rev, base.revision].find((snapshot) =>
      Object.values(snapshot.indexes ?? {}).some((index) => index?.failed || index?.issues.length),
    );
    if (indexProblem) {
      const indexes = indexProblem.indexes;
      const cause = indexes?.python?.failed
        ? "Python 索引不可用"
        : indexes?.script?.failed
          ? "JS/TS 索引不可用"
          : "存在语法问题，调用索引尚不完整";
      stop("waiting", "R" + indexProblem.id + " · " + cause);
      return;
    }
    // Compare against the architecture in the viewport. The review baseline
    // can deliberately stay much older, even after the architecture advances.
    const watch = this.watch.state;
    let impact =
      this.watch.baseline === base.revision && watch?.revision === rev.id && watch.index === "ready"
        ? watch.impact
        : undefined;
    if (!impact) {
      if (
        this.architectureBaseline?.revision !== base.revision ||
        this.architectureBaseline.report !== base.report
      )
        this.architectureBaseline = new BusinessBaseline(base.revision, base.report);
      impact = this.architectureBaseline.compare(rev).state.impact;
    }
    if (!impact || impact.mode === "wait") {
      stop("waiting", impact?.reason ?? "等待读取和索引完成");
      return;
    }
    if ((impact.review || impact.mode === "overview") && !impact.patchable) {
      this.scheduleBuild(false, superseded + (impact.review ?? impact.reason));
      return;
    }
    stop("retained", "本地未发现需要重新核对架构的结构变化，继续审阅源码差异");
  }
  private scheduleBuild(explicit: boolean, reason?: string) {
    if (!this.latest) return;
    // A fresh save must restart the quiet window for an architecture rebuild.
    if (this.timer && !explicit && (!reason || this.state.architectureRefresh?.revision === this.latest.id))
      return;
    clearTimeout(this.timer);
    this.state.architectureRefresh = reason ? { revision: this.latest.id, phase: "queued", reason } : undefined;
    this.state.busy = explicit ? "正在整理源码依据" : "已保存，等待核对新修订";
    this.emit();
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.build(explicit).catch((error) => {
          this.state.retryBuild = true;
          this.fail(error);
        });
      },
      explicit ? 0 : reason ? Math.max(700, this.delay * 2) : this.delay * 2,
    );
  }
  private async build(explicit: boolean) {
    const requested = this.latest,
      profile = this.profile;
    if (!profile || !requested || this.request) return;
    // Expanding after an undo must enrich the original map too. Otherwise a
    // subsequent local edit would project onto the shallower, pre-undo graph.
    const base = this.initial?.revision;
    const rev =
      base &&
      explicit &&
      ruleEdits(base, requested.files, requested.id)?.length === 0 &&
      JSON.stringify(base.inventory) === JSON.stringify(requested.inventory)
        ? base
        : requested;
    const selected = [...selectedFiles(rev, selection.scope, selection.paths)];
    if (!selected.length) {
      this.stopBuild();
      this.state.architectureRefresh = undefined;
      this.state.sourceIssue = sourceIssue(rev) ?? "当前范围没有可读取的源码。请检查项目目录后重新扫描。";
      this.emit();
      return;
    }
    const cancel = (this.request = new AbortController());
    this.running = rev;
    if (this.state.architectureRefresh) {
      this.state.architectureRefresh = { ...this.state.architectureRefresh, phase: "building", revision: rev.id };
      this.state.busy = "正在整理源码依据";
      this.state.verified = this.state.tasks = 0;
      this.state.files = this.state.total = undefined;
    }
    const scope = {
      ...selection.paths,
      group: selection.scope,
      extended: [],
      projectFiles: selected.length,
      files: selected.length,
    };
    const previousDraft = this.draft;
    const run = new BusinessRun(
      rev,
      selected,
      randomUUID(),
      scope,
      explicit && this.draft ? { ...this.draft, stalled: undefined } : this.draft,
      this.depth,
      this.guidance(),
    );
    const delta = this.watch.state;
    if (
      !explicit &&
      base &&
      this.initial?.report.business &&
      delta?.impact?.mode === "local" &&
      delta.revision === rev.id &&
      delta.items.length &&
      delta.items.every(
        (item) =>
          item.kind === "edited" &&
          !item.clipped &&
          !item.localReason &&
          !item.connections?.length &&
          item.before &&
          item.after &&
          item.before.line === item.after.line &&
          item.before.endLine === item.after.endLine &&
          item.direct.some((target) => target.id.split("/").length > 2),
      )
    ) {
      run.reuseParent(base, this.initial.report.business);
    }
    let last = "",
      previous = -1;
    const current = () => this.request === cancel;
    const publish = (report: ModelReport, final = false) => {
      if (!current()) return;
      this.draftRevision = rev;
      this.draft = carryInputs(run.snapshot(), previousDraft);
      this.metrics(report);
      if (!report.project || (!final && previous === this.state.verified)) {
        this.emit();
        return;
      }
      previous = this.state.verified;
      this.state.restored = false;
      // A saved report and its evidence always refer to exactly the same revision.
      if (this.latest === rev || this.initial?.revision === rev || !this.initial) {
        this.checkpoint = { revision: rev, report };
        this.state.imported = undefined;
        if (final) this.draft = report.business;
        this.persist();
      }
      // Grow the baseline from the first accepted overview. Re-resolve changes
      // against each new branch, even if a save overtook the original request.
      if (!this.initial || this.initial.revision === rev) {
        this.early = undefined;
        this.initial = { revision: rev, report };
        this.watch.refine(rev, report);
        if (!this.follow() && (!this.shown || this.shown === rev || this.state.previousModel))
          this.display(rev, report, !report.coverage?.complete);
      } else if (this.latest === rev) this.display(rev, report, !report.coverage?.complete);
    };
    try {
      this.state.rounds = 0;
      this.state.retries = 0;
      if (this.state.architectureRefresh) this.emit();
      const result = await run.run(
        profile,
        cancel.signal,
        (event) => {
          if (event.phase === "generating" && event.message && last !== event.message) {
            last = event.message;
            this.state.busy = last;
            this.emit();
          }
        },
        (report) => publish(report),
        (d) => {
          this.state.rounds = d.rounds ?? 0;
          this.state.retries = d.retryCount;
        },
        0,
        this.session,
      );
      if (!current()) return;
      const report = result.report;
      if (!report.project) {
        this.state.retryBuild = true;
        const problem = report.coverage?.analysis?.gaps[0]?.reason ?? "尚未得到可核对的业务图";
        if (!this.initial) throw Error(problem);
        this.stopBuild();
        this.state.error = problem + " 已保留原图，改动解读继续运行。";
        this.watch.sync(this.latest!, selection, this.profile);
        this.persist();
        this.emit();
        return;
      }
      this.state.busy = undefined;
      this.state.architectureRefresh = undefined;
      publish(report, true);
      if (report.coverage?.analysis?.remainingTasks) {
        this.state.retryBuild = true;
        this.state.error = report.coverage.analysis.gaps[0]?.reason ?? "还有未核对的分支。";
        this.persist();
      }
      this.request = undefined;
      this.running = undefined;
      if (this.latest !== requested) this.sync(false);
      this.emit();
    } catch (error) {
      if (!current()) return;
      if (run.snapshot().tasks.overview) {
        this.draftRevision = rev;
        this.draft = carryInputs(run.snapshot(), previousDraft);
      }
      this.state.retryBuild = true;
      this.fail(error);
    }
  }
}
