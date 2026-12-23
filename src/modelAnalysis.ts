import type { ReadingArchive } from "./historyArchive";
import { BusinessWatch, type SavedBaseline } from "./businessWatch";
import { BusinessBaseline, sameSelection } from "./businessChanges";
import { LiveBusiness } from "./liveBusiness";
import { carryInputs } from "./businessRun";
import { sourceModules } from "./sourceModules";
import { reviewScope } from "./changeStructure";
import { collectStructures } from "./programSlices";
import { ReportLogic } from "./reportLogic";
import { ArchitectureReader } from "./architectureReader";
import type { ArchitectureView } from "./architecture";
import type { ViewMessage } from "./model";
import { createHash } from "node:crypto";
import type {
  AnalysisPathScope,
  ModelActivity,
  ModelContext,
  ModelDiagnostics,
  ModelDraft,
  ModelProgressUpdate,
  ModelReport,
  ModelScopeSelection,
  ModelView,
  SourceRef,
} from "./model";
import { AgentRun, type SavedAgentRun } from "./modelAgent";
import { scopeMember } from "./agentSources";
import { emptyPathScope, pathScopeEmpty, samePathScope, validPathScope } from "./analysisScope";
import { ModelDeadlineError } from "./modelDeadline";
import { ModelResponseError } from "./modelStream";
import { requestReport, type ModelProfile } from "./modelApi";
import { buildModelContext, modelContextInputs, validModelFocus } from "./modelContext";
import type { Revision } from "./session";
import { ModelRequest } from "./modelProgress";

interface RevisionAnalysis {
  context: ModelContext;
  inputs: ReturnType<typeof modelContextInputs>;
  focus?: SourceRef;
  report?: ModelReport;
  draft?: ModelDraft;
  agent?: AgentRun;
  diagnostics?: ModelDiagnostics;
  error?: string;
}

// Only a source for fingerprint-checked reuse, never shown as current results.
type PriorTasks = Pick<ModelReport, "business" | "scope">;
type SceneResult = { revision: number; report: ModelReport };

function identicalFiles(a: Revision, b: Revision) {
  if ([a, b].some((r) => r.inventory?.unavailable.length || r.inventory?.byteLimitReached)) return false;
  return (
    a.files === b.files ||
    (Object.keys(a.files).length === Object.keys(b.files).length &&
      Object.entries(a.files).every(([path, text]) => Object.hasOwn(b.files, path) && b.files[path] === text))
  );
}

function priorCount(prior: PriorTasks | undefined, selection: ModelScopeSelection) {
  const scope = prior?.scope;
  return scope &&
    scope.group === selection.scope &&
    samePathScope({ ...scope, grant: scope.grant ?? scope.extended }, selection.paths)
    ? Object.keys(prior?.business?.tasks ?? {}).length
    : 0;
}

function inputsFrom(report: ModelReport, prior?: PriorTasks): PriorTasks {
  const { business, scope } = report;
  const compatible =
    scope && priorCount(prior, { scope: scope.group, paths: { ...scope, grant: scope.grant ?? scope.extended } });
  return { scope, business: business && carryInputs(business, compatible ? prior?.business : undefined) };
}

export interface SavedModelAnalysis {
  profile: string;
  baseline?: SavedBaseline;
  report?: ModelReport;
  agent?: SavedAgentRun;
  priorTasks?: PriorTasks;
}

function profileIdentity(profile: ModelProfile) {
  const identity =
    profile.backend === "cli"
      ? ["cli", profile.cli, profile.path, profile.cliModel]
      : ["api", profile.endpoint, profile.model];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

const analysisCacheSchema = "source-backed-analysis-v1";

function compatibleCacheProfile(saved: string) {
  // v1.0 stored a provider-specific SHA-256 here; v1.1 makes the checkpoint provider-neutral.
  return saved === analysisCacheSchema || /^[a-f\d]{64}$/i.test(saved);
}

export class ModelAnalysis {
  private watch: BusinessWatch;
  private automatic: LiveBusiness;
  private autoPaused = false;
  private priorTasks?: PriorTasks;
  private deferredDraft?: { from: Revision; record: RevisionAnalysis };
  // A stalled draft can guide scheduling without replacing the user's
  // completed graph, the diff baseline, or the start of a manual round.
  private checkedDraft?: BusinessBaseline;
  private checkedDelta?: {
    revision: Revision;
    index: object;
    state: ReturnType<BusinessBaseline["compare"]>["state"];
  };
  private modules?: { revision: Revision; stamp: unknown[]; items: ReturnType<typeof sourceModules> };
  private nextSelection?: ModelScopeSelection;
  private readonly logic = new ReportLogic(() => this.publish());
  private readonly reader = new ArchitectureReader(() => this.publish());
  private cache = new WeakMap<Revision, RevisionAnalysis>();
  private target = 0;
  private latest?: Revision;
  private generation?: { revision: Revision; request: ModelRequest; sameSource?: boolean; previousTasks?: number };
  private lastResult?: SceneResult;
  private readonly recentResults = new Map<string, SceneResult>();
  private timer?: ReturnType<typeof setTimeout>;
  private following = false;
  private requireProject: boolean | "business" = false;
  private visible = false;
  /** A focused run outside the explicit scope, held until the user adds the file or dismisses it. */
  private focusConsent?: ModelView["focusConsent"];
  /** The latest selection a generation started with; automatic follow-up runs reuse it. */
  private selection: ModelScopeSelection = { scope: "product", paths: emptyPathScope };
  roundBudget = () => 0;

  constructor(
    private profile: ModelProfile | undefined,
    private readonly publish: (kind?: "progress") => void,
    private readonly request: typeof requestReport | undefined = undefined,
    private readonly delay = 3000,
    history?: (id: number) => Revision | undefined,
    diagnostics?: Pick<import("./scanDiagnostics").ScanDiagnostics, "record">,
    private guidance: () => string = () => "",
  ) {
    this.watch = new BusinessWatch(() => this.publish(), delay, history, diagnostics);
    this.automatic = new LiveBusiness(delay, (revision, reason) => {
      if (this.latest !== revision || this.running || this.autoPaused || !this.profile) return;
      const { scope, paths } = this.nextSelection ?? this.selection;
      void this.run(
        revision,
        this.target,
        undefined,
        scope,
        this.canResume(revision, { scope, paths }),
        paths,
        "business",
        reason,
      );
    });
  }

  private canResume(revision: Revision, selection: ModelScopeSelection) {
    const record = this.cache.get(revision),
      draft = record?.draft;
    return (
      !!draft?.resumable &&
      !!draft.report.business &&
      !!record?.agent &&
      draft.scope === selection.scope &&
      samePathScope(draft.paths, selection.paths) &&
      draft.report.coverage?.analysis?.remainingTasks !== 0
    );
  }

  syncLive(active: boolean, reading = false) {
    const current = this.latest;
    const changes = current && this.watch.view(current, this.selection);
    const selection = this.nextSelection ?? this.selection;
    const changed =
      selection.scope !== this.selection.scope || !samePathScope(selection.paths, this.selection.paths);
    const resume = !!current && this.canResume(current, selection);
    const draft = current && this.cache.get(current)?.draft;
    const limited =
      draft?.report.business &&
      draft.report.coverage?.analysis?.remainingTasks === 0 &&
      draft.scope === selection.scope &&
      samePathScope(draft.paths, selection.paths);
    let impact = changed ? undefined : changes;
    const base = this.checkedDraft,
      index = current?.indexes?.http;
    if (
      base &&
      current &&
      current.id > base.revision.id &&
      index &&
      active &&
      !reading &&
      !this.running &&
      !changed &&
      !this.autoPaused &&
      this.automatic.enabled &&
      this.profile &&
      sameSelection(base.report, selection)
    ) {
      if (this.checkedDelta?.revision !== current || this.checkedDelta.index !== index)
        this.checkedDelta = { revision: current, index, state: base.compare(current).state };
      impact = this.checkedDelta.state;
    }
    this.automatic.sync(
      current,
      selection,
      active &&
        !!this.profile &&
        !this.autoPaused &&
        !this.running &&
        !limited &&
        !this.focusConsent &&
        (!this.lastResult || (!!impact && this.lastResult.revision !== current?.id) || changed || resume),
      reading,
      impact,
      changed,
      resume,
      priorCount(this.priorTasks, selection),
    );
    // Avoid starting another request during the rebuild debounce. A save
    // can withdraw that rebuild, so only cancel active work when it starts.
    if (this.automatic.view().pending && changes?.status === "waiting") this.watch.cancel();
  }

  setAuto(enabled: boolean, selection?: ModelScopeSelection) {
    this.automatic.clear();
    this.automatic.enabled = enabled;
    if (selection && !this.running) {
      if (this.watch.active) this.nextSelection = selection;
      else this.selection = selection;
    }
    if (enabled) this.autoPaused = false;
  }

  private readonly publishProgress = () => this.publish("progress");

  private get running() {
    return this.generation?.request.active ? this.generation : undefined;
  }

  private activity(): ModelActivity | undefined {
    const job = this.generation;
    if (job)
      return {
        revision: job.revision.id,
        progress: job.request.progress,
        error: this.cache.get(job.revision)?.error,
      };
  }

  liveProgress(): ModelProgressUpdate {
    return { activity: this.running ? this.activity() : undefined };
  }

  evidenceRevisions() {
    return [
      this.generation?.revision.id,
      this.lastResult?.revision,
      this.watch.baseline?.id,
      this.watch.start,
      this.checkedDraft?.revision.id,
      ...[...this.recentResults.values()].map((result) => result.revision),
    ].filter((id): id is number => id !== undefined);
  }

  private remember(result: SceneResult) {
    const key = result.report.generationId;
    if (!key) return;
    this.recentResults.set(key, result);
    while (this.recentResults.size > 8) {
      const oldest = this.recentResults.keys().next().value!;
      this.recentResults.delete(oldest);
    }
  }

  private entry(revision: Revision): RevisionAnalysis {
    const inputs = modelContextInputs(revision);
    const record = this.cache.get(revision);
    if (!record) {
      const next = { context: this.request ? buildModelContext(revision) : { routes: [], excerpts: [] }, inputs };
      this.cache.set(revision, next);
      return next;
    }
    if (
      this.request &&
      !record.report &&
      this.running?.revision !== revision &&
      inputs.some((input, i) => input !== record.inputs[i])
    ) {
      record.context = buildModelContext(revision, record.focus);
      record.inputs = inputs;
    }
    return record;
  }

  setProfile(profile: ModelProfile | undefined) {
    if (
      (!profile && !this.profile) ||
      (profile &&
        this.profile &&
        profileIdentity(profile) === profileIdentity(this.profile) &&
        profile.key === this.profile.key)
    )
      return;
    this.stop();
    this.watch.setFullSource(false);
    this.target++;
    this.profile = profile;
    this.generation = undefined;
    this.focusConsent = undefined;
    this.publish();
  }

  show(open: boolean) {
    this.visible = open;
    this.publish();
  }

  private readingIdentity() {
    return (
      this.profile &&
      createHash("sha256")
        .update(JSON.stringify([profileIdentity(this.profile), this.selection]))
        .digest("hex")
    );
  }

  readingSnapshot(): ReadingArchive | undefined {
    const identity = this.readingIdentity(),
      notes = this.reader.savedNotes(this.selection);
    if (identity && notes) return { identity, notes, scenes: this.reader.savedScenes() };
  }

  restoreReadings(archive: ReadingArchive) {
    if (archive.identity === this.readingIdentity()) {
      this.reader.restoreNotes(archive.notes, this.selection, archive.scenes);
    }
  }

  cacheVersion(revision: Revision) {
    const record = this.cache.get(revision);
    if (this.running && revision === this.latest) return this.cache.get(this.running.revision)?.draft;
    return (
      record?.draft ??
      record?.report ??
      this.watch.view(revision, this.selection) ??
      this.priorTasks ??
      this.profile
    );
  }

  snapshot(revision: Revision): SavedModelAnalysis | undefined {
    const active = revision === this.latest ? this.running : undefined;
    const progress = active && this.cache.get(active.revision);
    const record =
      active?.sameSource && progress?.draft?.report.business
        ? progress
        : ((revision === this.latest ? this.deferredDraft?.record : undefined) ?? this.cache.get(revision));
    const baseline = this.watch.view(revision, this.selection) && this.watch.save(revision);
    // A newer save owns the disk cache even while the previous job advances.
    // Carry exact checkpoints across Git-only revisions, otherwise keep just
    // the latest fingerprint-checked inputs, never an old report as current.
    const advancing = progress !== record && progress?.draft?.report;
    const priorTasks =
      advancing && advancing.business?.tasks.overview ? inputsFrom(advancing, this.priorTasks) : this.priorTasks;
    if (!record || (!record.report && !record.agent?.resumable))
      return baseline || priorTasks ? { profile: analysisCacheSchema, baseline, priorTasks } : undefined;
    return {
      profile: analysisCacheSchema,
      report: record.report,
      baseline,
      priorTasks: record.draft?.report.business ? priorTasks : undefined,
      agent: record.draft && record.agent?.resumable ? record.agent.snapshot() : undefined,
    };
  }

  restore(revision: Revision, saved: SavedModelAnalysis, prior?: Revision) {
    if (!compatibleCacheProfile(saved.profile)) return;
    const reuse =
      saved.priorTasks ??
      (!prior && saved.baseline?.report.business
        ? { business: saved.baseline.report.business, scope: saved.baseline.report.scope }
        : undefined);
    if (
      reuse?.business?.version === 1 &&
      reuse.business.tasks?.overview?.layer &&
      reuse.scope &&
      validPathScope({ ...reuse.scope, grant: reuse.scope.extended })
    )
      this.priorTasks = reuse;
    const base = saved.baseline;
    if (
      base &&
      prior &&
      base.revision === prior.id &&
      prior.id < revision.id &&
      base.report?.business?.version === 1
    ) {
      this.watch.adopt(prior, base.report, base.notes, base.round);
      if (this.watch.active) {
        this.entry(prior).report = base.report;
        this.lastResult = { revision: prior.id, report: base.report };
        this.remember(this.lastResult);
        const s = base.report.scope!;
        this.selection = { scope: s.group, paths: validPathScope({ ...s, grant: s.grant ?? s.extended })! };
      }
    }
    const data = saved.agent;
    const paths = data && validPathScope(data.paths);
    const record = this.entry(revision);
    if (
      data &&
      paths &&
      (data.scope === "all" || data.scope === "product") &&
      (!data.focus || validModelFocus(revision, data.focus))
    ) {
      try {
        const agent = this.startAgent(revision, data.scope, data.focus, paths);
        agent.restore(data, this.priorTasks);
        const report = agent.report();
        record.agent = agent;
        record.draft = {
          taskId: data.generationId,
          sequence: 0,
          revision: revision.id,
          report,
          status: "partial",
          pauseReason: "reloaded",
          scope: data.scope,
          paths: agent.paths,
          resumable: agent.resumable,
        };
        this.selection = { scope: data.scope, paths: agent.paths };
        this.autoPaused = true;
        this.remember(record.draft);
      } catch {
        // Keep only independently revalidatable inputs if the index changed.
        if (data.business?.version === 1 && data.business.tasks?.overview?.layer && !this.priorTasks) {
          this.priorTasks = {
            business: data.business,
            scope: { group: data.scope, ...paths, extended: paths.grant ?? [], files: 0, projectFiles: 0 },
          };
        }
      }
    }
    if (saved.report) {
      const scope = saved.report.scope;
      const restored = scope && validPathScope({ ...scope, grant: scope.grant ?? scope.extended });
      if (scope && restored && !record.draft) this.selection = { scope: scope.group, paths: restored };
      record.report = saved.report;
      if (!this.watch.report || !sameSelection(this.watch.report, this.selection))
        this.watch.adopt(revision, saved.report);
      else if (saved.report.business && saved.report.scope)
        this.checkedDraft = new BusinessBaseline(revision, saved.report);
      this.lastResult = { revision: revision.id, report: saved.report };
      this.remember(this.lastResult);
    }
  }

  private startAgent(
    revision: Revision,
    scope: "product" | "all",
    focus: SourceRef | undefined,
    paths: AnalysisPathScope,
  ) {
    return new AgentRun(
      revision,
      scope,
      focus,
      paths,
      () => {
        this.running?.request.update({ phase: "reading", message: "等待确认是否读取分析范围外的文件" });
        this.publish();
      },
      this.guidance,
    );
  }

  // A branch switch or history eviction can leave a saved report without its
  // original source snapshot. A current-only graph needs no old source or AI.
  private localModules(revision: Revision) {
    const selection = this.nextSelection ?? this.selection;
    const stamp = [selection, revision.indexes?.python, revision.indexes?.script, revision.indexes?.http];
    if (this.modules?.revision === revision && stamp.every((s, i) => this.modules!.stamp[i] === s))
      return this.modules.items;
    const { member, auxiliary } = reviewScope(revision, selection, revision);
    const index = collectStructures(revision, member);
    const files = [...member].filter(
      (file) =>
        !auxiliary.has(file) &&
        !revision.inventory?.unavailable.some((p) => file === p || (p.endsWith("/") && file.startsWith(p))),
    );
    const items = sourceModules(revision, index, files);
    this.modules = { revision, stamp, items };
    return items;
  }

  view(revision: Revision | undefined, includeFallback = false): ModelView {
    const record = revision && (this.visible ? this.entry(revision) : this.cache.get(revision));
    const runningRecord = this.running && this.cache.get(this.running.revision);
    const shownAgent = includeFallback ? (runningRecord?.agent ?? record?.agent) : record?.agent;
    const previous =
      this.lastResult ??
      (this.checkedDraft && sameSelection(this.checkedDraft.report, this.selection)
        ? { revision: this.checkedDraft.revision.id, report: this.checkedDraft.report }
        : undefined);
    const fallback =
      includeFallback && revision && !record?.report && previous && previous.revision < revision.id
        ? previous
        : undefined;
    const live = includeFallback && revision === this.latest && revision;
    const liveChanges = live ? this.watch.view(live, this.selection) : undefined;
    return {
      automatic:
        includeFallback && this.profile
          ? {
              ...this.automatic.view(),
              paused: this.autoPaused && this.automatic.enabled,
              sameSource: this.running?.sameSource,
              previousTasks: this.running?.previousTasks,
            }
          : undefined,
      endpoint: this.profile?.endpoint,
      model: this.profile?.model,
      target: this.target,
      revision: revision?.id ?? null,
      running: this.running?.revision.id ?? null,
      following: this.following,
      activity: this.activity(),
      context: this.visible && this.request ? record?.context : undefined,
      report: record?.report,
      error: record?.error,
      available: !!revision && Object.keys(revision.files).length > 0,
      draft: includeFallback ? (runningRecord?.draft ?? record?.draft) : record?.draft,
      classifications: this.visible ? shownAgent?.sources.classifications : undefined,
      scopeRequests: shownAgent?.scopeRequests.length
        ? { revision: shownAgent.revision.id, files: shownAgent.scopeRequests }
        : undefined,
      focusConsent: this.focusConsent,
      followScope: this.nextSelection ?? this.selection,
      coverage: record?.agent?.coverage(),
      diagnostics: record?.diagnostics ?? (includeFallback ? runningRecord?.diagnostics : undefined),
      localError: revision?.error,
      fallback,
      liveChanges,
      fullSource: this.watch.fullSource,
      localModules: live ? this.localModules(live) : undefined,
    };
  }

  get readingActive() {
    return this.reader.active;
  }

  projectLogic(message: Extract<ViewMessage, { type: "projectLogic" }>) {
    if (
      message.target !== this.target ||
      (message.action !== "expand" &&
        (!this.profile || (message.action !== "stop" && this.latest?.id !== message.revision)))
    )
      return;
    this.logic.command(message);
    this.publish();
  }

  readArchitecture(message: Extract<ViewMessage, { type: "architectureReading" }>) {
    if (
      message.target !== this.target ||
      !this.profile ||
      (message.action !== "stop" && this.latest?.id !== message.revision)
    )
      return;
    this.reader.command(message, this.selection);
    this.publish();
  }

  architectureReading(revision: Revision, data: ArchitectureView, view: ModelView, live: boolean) {
    const running = live && this.latest === revision;
    const result = this.reader.view(revision, data, view, this.profile, running);
    result.logic = this.logic.view(revision, data, view, this.profile, running, this.watch.baseline);
    return result;
  }

  // Retain a paused draft when a checkout only changed Git metadata.
  // Restore revalidates every packet and rebinds all references to the new ID.
  private carryDraft(from: Revision, to: Revision, record: RevisionAnalysis) {
    const draft = record.draft;
    if (!draft?.report.business || !record.agent?.resumable || !identicalFiles(from, to)) return false;
    if (from.indexes?.http && !to.indexes?.http) {
      this.deferredDraft = { from, record };
      return true;
    }
    try {
      const agent = this.startAgent(to, record.agent.scope, undefined, record.agent.paths);
      agent.restore(record.agent.snapshot(), this.priorTasks);
      const next = this.entry(to);
      next.agent = agent;
      next.draft = { ...draft, revision: to.id, report: agent.report() };
      next.diagnostics = record.diagnostics;
      next.error = record.error;
      this.remember(next.draft);
      return true;
    } catch {
      return false;
    }
  }

  private keepDraft(revision: Revision, draft: ModelDraft) {
    if (!draft.report.business?.tasks.overview || !draft.report.scope) return;
    this.priorTasks = inputsFrom(draft.report, this.priorTasks);
    // A validation stall belongs to that snapshot. Explicit cancellations,
    // budgets and service failures must not silently resume.
    if (draft.pauseReason === "no-progress" || draft.pauseReason === "project-incomplete") {
      this.autoPaused = false;
      this.checkedDraft = new BusinessBaseline(revision, draft.report);
      this.checkedDelta = undefined;
    }
  }

  latestChanged(revision: Revision | undefined) {
    if (this.latest === revision) return;
    const before = this.deferredDraft?.from ?? this.latest;
    const record = this.deferredDraft?.record ?? (before && this.cache.get(before)),
      draft = record?.draft;
    this.deferredDraft = undefined;
    const active = this.running;
    if (active) active.sameSource = !!revision && identicalFiles(active.revision, revision);
    const carried = !active && before && revision && record && this.carryDraft(before, revision, record);
    if (!carried && draft && before) this.keepDraft(before, draft);
    this.automatic.clear(false);
    this.reader.changed(revision);
    this.logic.changed(revision);
    this.latest = revision;
    this.schedule();
  }

  reviewProfile(target: number) {
    return target === this.target ? this.profile : undefined;
  }
  get evidenceInput() {
    return {
      selection: this.selection,
      base: this.watch.roundSource ?? this.watch.baseline,
      previous: this.watch.roundSource ? undefined : this.watch.report?.business,
    };
  }

  indexed(revision: Revision | undefined) {
    if (!revision || revision !== this.latest) return;
    if (this.deferredDraft && revision.indexes?.http) {
      const { from, record } = this.deferredDraft;
      this.deferredDraft = undefined;
      if (!this.carryDraft(from, revision, record) && record.draft) this.keepDraft(from, record.draft);
    }
    if (this.watch.needsIndex(revision)) this.schedule();
  }

  startChangeRound(revision: Revision) {
    if (this.latest !== revision) return;
    this.watch.startRound(revision);
    this.schedule();
    this.publish();
  }

  setFullSource(enabled: boolean, target: number) {
    if (target !== this.target) return;
    this.watch.setFullSource(enabled);
    this.schedule();
    this.publish();
  }

  follow(enable: boolean, target: number, projectOverview: boolean | "business" = false) {
    if (enable && target !== this.target) return;
    this.following = enable && !!this.profile;
    if (this.following && projectOverview) this.requireProject = projectOverview;
    this.schedule();
    this.publish();
  }

  private schedule() {
    clearTimeout(this.timer);
    const revision = this.latest;
    if (revision && this.watch.active) {
      this.watch.sync(revision, this.selection, this.following && !this.running ? this.profile : undefined);
      return;
    }
    if (this.requireProject === "business") return;
    if (!this.following || this.running || !revision) return;
    const record = this.cache.get(revision);
    if (record?.report && (!this.requireProject || record.report.project)) return;
    const resume = record?.draft?.resumable === true || (!!record?.report && !!record.agent?.resumable);
    const { scope, paths } = this.selection;
    this.timer = setTimeout(() => {
      void this.run(revision, this.target, undefined, scope, resume, paths, this.requireProject);
    }, this.delay);
  }

  async run(
    revision: Revision | undefined,
    target: number,
    focus?: SourceRef,
    scope: "product" | "all" = "product",
    resume = false,
    paths: AnalysisPathScope = emptyPathScope,
    requireProject: boolean | "business" = false,
    automaticReason?: string,
  ) {
    if (!revision || !this.profile || this.running || target !== this.target) return;
    if (focus !== undefined && !validModelFocus(revision, focus)) return;
    const explicit = !pathScopeEmpty(paths);
    const member = explicit ? scopeMember(revision, scope, paths) : undefined;
    if (focus && member && !member(focus.file)) {
      // Never widen an explicit scope on the model's behalf; the user decides.
      this.focusConsent = { revision: revision.id, focus, scope, paths };
      this.publish();
      return;
    }
    const record = this.entry(revision);
    if (this.request && focus) {
      record.focus = focus;
      record.context = buildModelContext(revision, focus);
    }
    const context = member ? buildModelContext(revision, focus ?? record.focus, member) : record.context;
    if (this.request ? !context.excerpts.length : !Object.keys(revision.files).length) return;
    const resumed =
      resume && record.agent?.scope === scope && samePathScope(record.agent.paths, paths)
        ? record.agent
        : undefined;
    const agent = this.request ? undefined : (resumed ?? this.startAgent(revision, scope, focus, paths));
    if (agent && !agent.sources.scopeFiles.length) return;
    this.deferredDraft = undefined;
    if (agent && requireProject === "business" && !focus) {
      agent.useBusiness(
        (automaticReason || this.following) && this.lastResult?.revision !== revision.id
          ? (this.priorTasks ?? this.lastResult?.report)
          : undefined,
      );
    }
    this.automatic.clear();
    this.automatic.last = automaticReason;
    this.autoPaused = false;
    this.nextSelection = undefined;
    this.focusConsent = undefined;
    this.watch.cancel();
    this.selection = { scope, paths: agent?.paths ?? paths };
    this.requireProject = requireProject;
    if (record.draft) this.remember(record.draft);
    clearTimeout(this.timer);
    const request = new ModelRequest(this.publishProgress);
    this.generation = {
      revision,
      request,
      previousTasks: automaticReason
        ? resumed
          ? record.draft?.report.coverage?.analysis?.verifiedPaths
          : priorCount(this.priorTasks ?? this.lastResult?.report, this.selection)
        : undefined,
    };
    record.error = undefined;
    record.diagnostics = undefined;
    record.agent = agent;
    const draftScope = () => ({ scope, paths: agent?.paths });
    record.draft = agent && {
      ...request.version(),
      revision: revision.id,
      report: agent.report(),
      status: "running",
      ...draftScope(),
      resumable: agent.resumable,
    };
    this.publish();
    let lastPublished = 0;
    let pendingPublish: ReturnType<typeof setTimeout> | undefined;
    let pendingDraft: ModelReport | undefined;
    const publishDraft = () => {
      clearTimeout(pendingPublish);
      pendingPublish = undefined;
      const next = pendingDraft;
      pendingDraft = undefined;
      if (!next || !request.active || this.generation?.request !== request) return;
      record.draft = {
        ...request.version(),
        revision: revision.id,
        report: next,
        status: "running",
        ...draftScope(),
        resumable: agent?.resumable,
      };
      lastPublished = Date.now();
      this.publish();
    };
    try {
      let report: ModelReport;
      if (agent) {
        const answer = await agent.run(
          this.profile,
          request.signal,
          request.update,
          (next, text) => {
            if (!request.active || this.generation?.request !== request) return;
            // Partial provider text does not change the user-facing graph.
            if (text !== undefined) return;
            pendingDraft = next;
            const wait = Math.max(0, 240 - (Date.now() - lastPublished));
            if (!wait) publishDraft();
            else if (!pendingPublish) pendingPublish = setTimeout(publishDraft, wait);
          },
          (diagnostics) => {
            if (request.active && this.generation?.request === request) record.diagnostics = diagnostics;
          },
          this.roundBudget(),
          !!requireProject,
        );
        if (!request.active) return;
        record.diagnostics = answer.diagnostics;
        report = answer.report;
        if (answer.partial) {
          pendingDraft = undefined;
          clearTimeout(pendingPublish);
          pendingPublish = undefined;
          record.draft = {
            ...request.version(),
            revision: revision.id,
            report,
            status: "partial",
            pauseReason: answer.pauseReason,
            ...draftScope(),
            resumable: agent.resumable,
          };
          this.remember(record.draft);
          if (!this.watch.active) this.following = false;
          this.autoPaused = true;
          if (this.latest && this.latest !== revision && !this.carryDraft(revision, this.latest, record))
            this.keepDraft(revision, record.draft);
          request.finish("partial");
          return;
        }
      } else {
        report = await (this.request ?? requestReport)(this.profile, context, request.signal, request.update);
      }
      if (request.active) {
        pendingDraft = undefined;
        clearTimeout(pendingPublish);
        pendingPublish = undefined;
        request.finish("done");
        record.draft = undefined;
        record.report = report;
        const result = { revision: revision.id, report };
        this.remember(result);
        if (!this.lastResult || revision.id >= this.lastResult.revision) {
          this.lastResult = result;
          this.priorTasks = undefined;
          this.checkedDelta = undefined;
          // Keep the user's comparison point across successful background
          // rebuilds. Decide whether to rebuild again against the latest map.
          if (
            report.business &&
            report.scope &&
            this.watch.report &&
            this.watch.baseline &&
            this.watch.baseline.id < revision.id &&
            sameSelection(this.watch.report, this.selection)
          ) {
            this.checkedDraft = new BusinessBaseline(revision, report);
          } else {
            this.checkedDraft = undefined;
            this.watch.adopt(revision, report);
          }
        }
      }
    } catch (error) {
      if (request.active) {
        publishDraft();
        const stalled =
          !!agent?.resumable &&
          ((error instanceof ModelDeadlineError && error.kind !== "total") || error instanceof ModelResponseError);
        request.finish(stalled ? "partial" : "failed");
        record.error = stalled ? undefined : error instanceof Error ? error.message : "模型请求失败。";
        if (record.draft && agent) {
          record.draft = {
            ...record.draft,
            ...request.version(),
            status: stalled ? "partial" : "failed",
            pauseReason: stalled
              ? error instanceof ModelResponseError
                ? "service-interrupted"
                : "service-stalled"
              : undefined,
            ...draftScope(),
            resumable: agent.resumable,
            report: agent.report(),
          };
          this.remember(record.draft);
        }
        this.following = false;
        this.autoPaused = true;
        if (this.latest && this.latest !== revision) this.carryDraft(revision, this.latest, record);
      }
    } finally {
      clearTimeout(pendingPublish);
      pendingPublish = undefined;
      pendingDraft = undefined;
      if (this.generation?.request === request) {
        this.schedule();
        this.publish();
      }
    }
  }

  /** Records the user's answer to the model's request for a dependency outside the selected paths. */
  resolveScope(revision: Revision | undefined, file: string, allow: boolean) {
    const record = revision && this.cache.get(revision);
    const agent = record?.agent;
    if (!record || !agent?.resolveScope(file, allow)) return;
    if (record.draft)
      record.draft = { ...record.draft, paths: agent.paths, report: agent.report(), resumable: agent.resumable };
    if (allow && this.generation?.revision === revision)
      this.selection = { scope: agent.scope, paths: agent.paths };
    this.publish();
  }

  dismissFocus() {
    if (!this.focusConsent) return;
    this.focusConsent = undefined;
    this.publish();
  }

  private cancelRunning() {
    const job = this.running;
    if (!job) return;
    this.autoPaused = true;
    const record = this.cache.get(job.revision);
    job.request.cancel();
    if (record?.draft && record.agent) {
      record.draft = {
        ...record.draft,
        ...job.request.version(),
        status: "cancelled",
        resumable: record.agent.resumable,
        report: record.agent.report(),
      };
      this.remember(record.draft);
      if (this.latest && this.latest !== job.revision) this.carryDraft(job.revision, this.latest, record);
    }
  }

  cancelGeneration() {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.following = false;
    this.cancelRunning();
    this.publish();
  }

  stop(keepHistory = false) {
    this.reader.stop(keepHistory);
    this.logic.stop();
    this.stopForeground();
  }

  // The separately authorised reader belongs to the workspace, not a webview.
  stopForeground() {
    this.automatic.clear();
    clearTimeout(this.timer);
    this.watch.cancel();
    this.following = false;
    this.cancelRunning();
    this.publish();
  }
}
