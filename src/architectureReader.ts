import { createHash } from "node:crypto";
import { scopeMember } from "./agentSources";
import { pathScopeEmpty, samePathScope, validPathScope } from "./analysisScope";
import type { ArchitectureReading, ArchitectureView, BusinessNote } from "./architecture";
import { collectScenes, type SceneMap } from "./sceneMap";
import { projectNotes, noteKey } from "./architectureNotes";
import { architecturePaths, procedures } from "./architecturePaths";
import type { EvidenceExcerpt, ModelScopeSelection, ModelView, SourceRef, ViewMessage } from "./model";
import { requestActions, type ActionText, type ModelProfile } from "./modelApi";
import { responsibilityMap } from "./responsibilityMap";
import type { Revision } from "./session";

type Command = Extract<ViewMessage, { type: "architectureReading" }>;
interface Target {
  key: string;
  source: SourceRef;
  excerpt: EvidenceExcerpt;
}
const limit = 24 * 1024;
const maxNodes = 32;

/** Independent of the full-project agent: no writes to its checkpoints, scopes or history. */
export class ArchitectureReader {
  private enabled = false;
  get active() {
    return this.enabled;
  }
  private replan = false;
  private focusNotice?: string;
  private scope?: string;
  private focus?: SourceRef;
  private revision?: Revision;
  private scenes = new Map<number, SceneMap>();
  private explanations = new Map<number, BusinessNote[]>();
  private archivedScope?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private error?: string;
  private targets: Target[] = [];
  private readonly cache = new Map<string, ActionText>();
  private readonly attempted = new Set<string>();

  constructor(
    private readonly publish: () => void,
    private readonly request = requestActions,
    private readonly delay = 1200,
  ) {}

  private invalidate() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.targets = [];
    this.replan = false;
    this.focusNotice = undefined;
    this.revision = undefined;
    this.attempted.clear();
    this.error = undefined;
  }

  stop(keepHistory = false) {
    this.invalidate();
    this.enabled = false;
    this.scope = undefined;
    this.focus = undefined;
    this.cache.clear();
    if (!keepHistory) {
      this.explanations = new Map();
      this.scenes = new Map();
      this.archivedScope = undefined;
    }
  }

  savedNotes(selection: ModelScopeSelection) {
    return this.archivedScope === JSON.stringify(selection) && (this.explanations.size || this.scenes.size)
      ? this.explanations
      : undefined;
  }

  savedScenes() {
    return this.scenes;
  }

  restoreNotes(
    notes: Map<number, BusinessNote[]>,
    selection: ModelScopeSelection,
    scenes?: Map<number, SceneMap>,
  ) {
    this.scenes = new Map(scenes);
    this.archivedScope = JSON.stringify(selection);
    this.explanations = new Map(notes);
  }

  // Called at capture time too, including when there is no visible surface to publish to.
  changed(revision?: Revision) {
    if (this.revision && this.revision !== revision) {
      this.invalidate();
      this.focus = undefined;
    }
  }

  command(message: Command, selection: ModelScopeSelection) {
    if (message.action === "stop") {
      this.stop(true);
      return;
    }
    const paths = validPathScope(message.selection?.paths);
    if (!paths || selection.scope !== message.selection?.scope || !samePathScope(paths, selection.paths)) return;
    if (message.action === "start") this.enabled = true;
    else if (!this.enabled || !["focus", "retry"].includes(message.action)) return;
    if (message.action === "focus") {
      if (!message.focus || typeof message.focus.file !== "string" || !Number.isSafeInteger(message.focus.line))
        return;
      this.focus = {
        file: message.focus.file,
        line: message.focus.line,
        endLine: message.focus.line,
        revision: message.revision,
      };
      // Selecting a node must not cancel an in-flight batch, retry failed jobs,
      // or change which project scope the user authorised.
      if (this.revision?.id === message.revision && this.scope === JSON.stringify(selection)) {
        this.focusNotice = undefined;
        const id = noteKey(this.focus);
        if (!this.targets.some((t) => noteKey(t.source) === id)) this.replan = true;
        return;
      }
    }
    this.invalidate();
    this.scope = JSON.stringify(selection);
  }

  private plan(rev: Revision, data: ArchitectureView, selection: ModelScopeSelection, known: Set<string>) {
    const allowed = scopeMember(rev, selection.scope, selection.paths);
    const aux = new Set(data.auxiliary);
    const files = new Map(data.files.map((file) => [file.file, file]));
    const selected = new Map<string, SourceRef>();
    const fingerprints = new Map<string, string>();
    const add = (source: SourceRef) => {
      if (
        selected.size >= maxNodes ||
        !allowed(source.file) ||
        (selection.scope === "product" && pathScopeEmpty(selection.paths) && aux.has(source.file))
      )
        return;
      const file = files.get(source.file);
      const matches = file && procedures(file).filter((p) => p.line === source.line);
      const fn = matches?.length === 1 ? matches[0] : undefined;
      if (!fn || known.has(noteKey(source))) return;
      if (fn.facts) fingerprints.set(noteKey(source), fn.name + ":" + fn.facts.hash);
      selected.set(noteKey(source), { file: source.file, line: fn.line, endLine: fn.endLine, revision: rev.id });
    };
    if (this.focus?.revision === rev.id) add(this.focus);
    const plans = architecturePaths(data, responsibilityMap(data));
    const main = plans.routes.slice(0, plans.primary || 3);
    for (const route of main) for (const stop of route.stops) add(stop.source);
    for (const row of data.round?.rules ?? []) if (row.kind !== "unchanged") add(row.source);
    for (const route of main) for (const stop of route.stops) for (const step of stop.steps) add(step.source);
    const split = new Map<string, string[]>();
    const result: Target[] = [];
    for (const source of selected.values()) {
      const { file, line, endLine } = source;
      const lines = split.get(file) ?? rev.files[file].split(/\r?\n/);
      split.set(file, lines);
      if (line < 1 || endLine > lines.length || endLine < line) continue;
      const code = lines.slice(line - 1, endLine);
      const edit = data.round?.changes
        .find((c) => c.file === file)
        ?.ranges.find((r) => r.newStart >= line && r.newStart <= endLine);
      const start = edit && edit.newStart > line + 38 ? Math.max(line, edit.newStart - 12) : line;
      const excerptLines = lines
        .slice(start - 1, Math.min(endLine, start + 47))
        .map((s) => (s.length > 320 ? s.slice(0, 319) + "…" : s));
      while (excerptLines.length > 1 && Buffer.byteLength(JSON.stringify(excerptLines)) > 5500) excerptLines.pop();
      const excerpt = {
        id: "E" + (result.length + 1),
        file,
        line: start,
        endLine: start + excerptLines.length - 1,
        text: excerptLines.join("\n"),
      };
      // Rebase fully covered functions on an identical syntax tree. For partial
      // snippets use the full text and offset so that evidence never drifts.
      const complete = start === line && excerpt.endLine === endLine && code.every((s) => s.length <= 320);
      const fingerprint = complete && fingerprints.get(noteKey(source));
      const key = createHash("sha256")
        .update(JSON.stringify([file, fingerprint || code, start - line]))
        .digest("hex");
      result.push({ key, source, excerpt });
    }
    if (this.focus && !selected.has(noteKey(this.focus)) && !known.has(noteKey(this.focus))) {
      this.focus = undefined;
      this.focusNotice = "该函数不在已授权范围内，或声明位置尚未核对。";
    }
    return result;
  }

  view(
    rev: Revision,
    data: ArchitectureView,
    model: ModelView,
    profile: ModelProfile | undefined,
    live: boolean,
  ): ArchitectureReading {
    const selection = model.followScope;
    // A previous result can remain visible while a job in another scope is running.
    // It must not populate the new selection's annotations or saved scene index.
    function inScope(report: NonNullable<ModelView["report"]>, draft?: ModelView["draft"]) {
      if (!selection) return true;
      const summary = report.scope;
      const paths = validPathScope(
        summary ? { ...summary, grant: summary.grant ?? summary.extended } : draft?.paths,
      );
      return (
        !!paths &&
        (summary?.group ?? draft?.scope ?? "product") === selection.scope &&
        samePathScope(paths, selection.paths) &&
        (!draft?.scope || draft.scope === selection.scope) &&
        (!draft?.paths || samePathScope(draft.paths, selection.paths))
      );
    }
    const eligible = {
      ...model,
      report: model.report && inScope(model.report) ? model.report : undefined,
      draft: model.draft && inScope(model.draft.report, model.draft) ? model.draft : undefined,
    };
    const notes = projectNotes(data, eligible);
    if (this.enabled && (!profile || this.scope !== JSON.stringify(selection))) this.stop();
    if (this.archivedScope && this.archivedScope !== JSON.stringify(selection)) {
      this.explanations = new Map();
      this.scenes = new Map();
      this.archivedScope = undefined;
    }
    // Retain only scene titles and unambiguous declaration anchors for navigation.
    // A fallback result belongs to its original revision, never to the live file.
    const retained = new Set(data.history?.points.map((p) => p.id) ?? [rev.id, data.round?.base]);
    const draft =
      eligible.draft?.revision === rev.id && eligible.draft.report.flows.length ? eligible.draft : undefined;
    const report = model.revision === rev.id ? (draft?.report ?? eligible.report) : undefined;
    const sample = report && collectScenes(data, report, !!draft);
    if (sample && JSON.stringify(sample) !== JSON.stringify(this.scenes.get(rev.id))) {
      this.archivedScope = JSON.stringify(selection);
      this.scenes = new Map([...this.scenes].filter(([id]) => retained.has(id)));
      this.scenes.set(rev.id, sample);
    }
    const scenes =
      sample ??
      [...this.scenes.values()]
        .filter((s) => s.revision <= rev.id && retained.has(s.revision))
        .sort((a, b) => b.revision - a.revision)[0];
    const status = (missing = 0) => {
      // Preserve only the original explanations we actually had. No old snapshots
      // are sent when reading a new revision, or attached as current evidence.
      if (!data.pending && !data.partial && !data.round?.pending) {
        const previous = this.explanations.get(rev.id);
        if (previous && (!live || !this.enabled)) {
          const seen = new Set(notes.map((n) => noteKey(n.source)));
          for (const n of previous) if (!seen.has(noteKey(n.source))) notes.push(n);
        }
        if (live && notes.length && JSON.stringify(previous) !== JSON.stringify(notes.slice(0, 256))) {
          this.archivedScope = JSON.stringify(selection);
          this.explanations = new Map([...this.explanations].filter(([id]) => retained.has(id)));
          this.explanations.set(rev.id, notes.slice(0, 256));
        }
      }
      const baseline =
        data.round && rev.id !== data.round.base ? this.explanations.get(data.round.base) : undefined;
      return {
        revision: rev.id,
        notes,
        baseline,
        scenes,
        enabled: this.enabled,
        busy: !!(this.timer || this.controller),
        missing,
        error: this.error ?? this.focusNotice,
      };
    };
    if (!live || data.pending || data.partial || data.round?.pending || !selection || !profile || !this.enabled) {
      if (this.revision) this.invalidate();
      return status();
    }
    if (this.revision !== rev) {
      this.invalidate();
      this.revision = rev;
      this.targets = this.plan(rev, data, selection, new Set(notes.map((n) => noteKey(n.source))));
    }
    if (this.replan && !this.controller) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.replan = false;
      const next = this.plan(rev, data, selection, new Set(notes.map((n) => noteKey(n.source))));
      const selected = new Set(next.map((t) => noteKey(t.source)));
      this.targets = [...next, ...this.targets.filter((t) => !selected.has(noteKey(t.source)))].slice(
        0,
        maxNodes + 16,
      );
    }
    const seen = new Set(notes.map((n) => noteKey(n.source)));
    const missing: Target[] = [];
    for (const t of this.targets) {
      if (seen.has(noteKey(t.source))) continue;
      const action = this.cache.get(t.key);
      if (!action) {
        missing.push(t);
        continue;
      }
      const evidence = { file: t.source.file, revision: rev.id, line: t.excerpt.line, endLine: t.excerpt.endLine };
      const note: BusinessNote = { ...action, origin: "reading", source: t.source, evidence: [evidence] };
      notes.push(note);
    }
    const queue = missing.filter((t) => !this.attempted.has(t.key));
    if (queue.length && !this.error && !this.controller && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.run(profile, rev, queue);
      }, this.delay);
    }
    return status(missing.length);
  }

  private async run(profile: ModelProfile, revision: Revision, queue: Target[]) {
    const controller = (this.controller = new AbortController());
    const batch: Target[] = [];
    let bytes = 0;
    for (const target of queue) {
      const size = Buffer.byteLength(JSON.stringify(target.excerpt));
      if (batch.length === 6 || bytes + size > limit) break;
      // A newly focused function and the old plan can have identical snippet ids.
      batch.push({ ...target, excerpt: { ...target.excerpt, id: "E" + (batch.length + 1) } });
      bytes += size;
    }
    if (!batch.length) {
      this.controller = undefined;
      this.error = "片段过长，无法发送。";
      this.publish();
      return;
    }
    try {
      const actions = await this.request(
        profile,
        { revision: revision.id, routes: [], excerpts: batch.map((t) => t.excerpt) },
        controller.signal,
      );
      if (this.controller !== controller || this.revision !== revision) return;
      for (const target of batch) {
        this.attempted.add(target.key);
        const action = actions.get(target.excerpt.id);
        if (action) this.cache.set(target.key, action);
      }
      while (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!);
    } catch (error) {
      if (this.controller === controller)
        this.error = error instanceof Error ? error.message : "无法获取业务解读。";
    } finally {
      if (this.controller === controller) {
        this.controller = undefined;
        this.publish();
      }
    }
  }
}
