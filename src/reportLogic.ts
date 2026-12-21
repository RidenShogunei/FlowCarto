import type { ArchitectureView } from "./architecture";
import { emptyPathScope, samePathScope } from "./analysisScope";
import { selectedFiles } from "./agentSources";
import { detailPacket, logicFiles } from "./logicContext";
import { requestLogic } from "./logicModel";
import type { ModelProfile } from "./modelCompletion";
import type { ModelScopeSelection, ModelView, ViewMessage } from "./model";
import { fromReport, type LogicAtlas, type LogicAction, type LogicState } from "./projectLogic";
import { attachMachine } from "./logicMachine";
import { identity, SourceDrill } from "./logicDrill";
import type { Revision } from "./session";

type Command = Extract<ViewMessage, { type: "projectLogic" }>;
type Job = { revision: number; path: string; key: string; controller: AbortController };

export class ReportLogic {
  private layers = new Map<string, ReturnType<SourceDrill["open"]>>();
  private readers = new WeakMap<Revision, SourceDrill>();
  private explanation?: { key: string; title: string; lines: string[] };
  private wanted?: Command;
  private task?: Job;
  private failure?: { revision: number; path: string; message: string };
  private last?: LogicAtlas;

  constructor(private readonly publish: () => void) {}

  changed(revision?: Revision) {
    if (this.task?.revision !== revision?.id) this.cancel();
    if (this.failure?.revision !== revision?.id) this.failure = undefined;
  }

  private cancel() {
    this.task?.controller.abort();
    this.task = undefined;
    this.wanted = undefined;
  }

  stop() {
    this.cancel();
    this.layers.clear();
    this.explanation = undefined;
    this.readers = new WeakMap();
    this.failure = undefined;
    this.last = undefined;
  }

  command(message: Command) {
    if (message.action === "stop") this.cancel();
    if (message.action === "expand" || message.action === "explain") {
      this.failure = undefined;
      this.wanted = message;
    }
  }

  view(
    revision: Revision,
    data: ArchitectureView,
    model: ModelView,
    profile: ModelProfile | undefined,
    live: boolean,
    base?: Revision,
  ): LogicState {
    const draft = model.draft;
    const draftAtlas =
      draft && (live || draft.revision === revision.id)
        ? fromReport(draft.report, draft.revision, true, revision)
        : undefined;
    const current = model.report && fromReport(model.report, revision.id, false, revision);
    const fallback =
      live && model.fallback
        ? fromReport(
            model.fallback.report,
            model.fallback.revision,
            model.fallback.report.coverage?.complete === false,
            base,
          )
        : undefined;
    const draftCurrent = draft?.revision === revision.id ? draftAtlas : undefined;
    const previous = live ? this.last : undefined;
    const previousProject = [current, fallback, previous].find(
      (candidate) => candidate?.project && !candidate.projectPending,
    );
    // Keep the previous usable architecture while a new draft only has disconnected claims.
    const atlas =
      (draftCurrent?.project && !draftCurrent.projectPending ? draftCurrent : undefined) ??
      (draftCurrent || draft?.status === "running" ? previousProject : undefined) ??
      draftCurrent ??
      current ??
      draftAtlas ??
      fallback ??
      previous;
    if (!atlas) return { enabled: false };
    if (live) this.last = atlas;
    const currentDraft = draftAtlas === atlas && draft?.revision === revision.id ? draft : undefined;
    const currentReport = currentDraft?.report ?? (atlas === current ? model.report : undefined);
    const scope = currentDraft?.scope ?? currentReport?.scope?.group ?? "product";
    const reportScope = currentReport?.scope;
    const paths =
      currentDraft?.paths ??
      (reportScope ? { ...reportScope, grant: reportScope.grant ?? reportScope.extended } : emptyPathScope);
    const selection: ModelScopeSelection = { scope, paths };
    const ready =
      !!currentReport && atlas.revision === revision.id && !data.pending && !data.partial && !data.round?.pending;
    const wanted = this.wanted;
    this.wanted = undefined;
    const historical =
      live &&
      atlas.business &&
      model.liveChanges?.base === atlas.revision &&
      base?.id === atlas.revision &&
      model.followScope &&
      atlas.revision !== revision.id
        ? base
        : undefined;
    if ((!ready || !currentReport) && !historical) return { atlas, enabled: false };
    if (atlas.business) {
      const evidence = historical ?? revision;
      const allowed = historical
        ? selectedFiles(evidence, model.followScope!.scope, model.followScope!.paths)
        : new Set(logicFiles(revision, data, selection));
      // Business layers have already been checked by the host. Provide small
      // leaf excerpts from this revision only, never a second syntax tree.
      const sources = new Map<string, string[]>();
      for (const layer of Object.values(atlas.layers))
        for (const node of layer.nodes) {
          if (!node.terminal || node.pending) continue;
          node.code = [];
          for (const at of node.evidence) {
            if (at.revision !== evidence.id || !allowed.has(at.file) || !Number.isSafeInteger(at.line)) continue;
            const lines = sources.get(at.file) ?? evidence.files[at.file].split(/\r?\n/);
            sources.set(at.file, lines);
            if (
              at.line < 1 ||
              at.line > lines.length ||
              node.code.some((c) => c.ref.file === at.file && c.ref.line <= at.line && c.ref.endLine >= at.line)
            )
              continue;
            const last = node.evidence
              .filter((ref) => ref.file === at.file && ref.line <= at.line + 7)
              .reduce((last, ref) => Math.max(last, ref.line), at.line);
            const endLine = Math.min(lines.length, Math.max(last, at.line + 3));
            const code = lines.slice(at.line - 1, endLine);
            node.code.push({
              ref: { ...at, endLine },
              lines: code.map((s) => s.slice(0, 320)),
              clipped: code.some((s) => s.length > 320),
            });
          }
        }
      return { enabled: true, atlas };
    }
    if (!currentReport) return { atlas, enabled: false };
    const allowed = new Set(logicFiles(revision, data, selection));
    attachMachine(atlas, currentReport, data, allowed);
    const explainable =
      live &&
      !!profile &&
      !!model.followScope &&
      selection.scope === model.followScope.scope &&
      samePathScope(selection.paths, model.followScope.paths);
    const reader = this.readers.get(revision) ?? new SourceDrill(revision);
    this.readers.set(revision, reader);
    const roots = (atlas.routes ?? []).map((route) => ({ path: route.path, key: ["scene", route.id] }));
    if (atlas.project) roots.push({ path: "project", key: ["project"] });
    if (atlas.layers.machine) roots.push({ path: "machine", key: ["machine"] });
    let explanation: LogicState["explanation"];
    for (const root of roots) {
      const project = (path: string, ancestors: LogicAction[]) => {
        const layer = atlas.layers[path];
        layer.nodes.forEach((node, index) => {
          const childPath = path + "/" + index;
          const match =
            wanted?.revision === revision.id &&
            wanted.path === childPath &&
            wanted.node === (node.id ?? node.title) &&
            (!wanted.generation || wanted.generation === atlas.generation);
          if (atlas.layers[childPath]) {
            project(childPath, [...ancestors, node]);
            return;
          }
          const key = JSON.stringify([
            atlas.revision,
            atlas.generation,
            selection,
            root.key,
            ...ancestors.map(identity),
            identity(node),
          ]);
          let opened = this.layers.get(key);
          if (match && wanted.action === "expand" && !opened && !node.terminal) {
            try {
              opened = reader.open(node, ancestors, atlas, data, allowed);
              if (this.layers.size >= 320) {
                // Evict a branch outside the current path. Do not orphan the reader's ancestors.
                const candidate = Array.from(this.layers.keys()).find((k) => !key.startsWith(k.slice(0, -1)));
                if (candidate) this.layers.delete(candidate);
              }
              this.layers.set(key, opened);
            } catch {
              this.failure = {
                revision: revision.id,
                path: childPath,
                message: "无法解析这段源码，可直接打开对应文件。",
              };
            }
          }
          if (opened) {
            const currentNode = (layer.nodes[index] = { ...node, ...opened.patch });
            if (opened.child) {
              atlas.layers[childPath] = { ...opened.child, nodes: [...opened.child.nodes] };
              project(childPath, [...ancestors, currentNode]);
            }
          }
          if (match && wanted.action === "explain" && explainable && profile && !this.task) {
            const packet = detailPacket(revision, data, Array.from(allowed), node);
            if (!packet.evidence.length)
              this.failure = { revision: revision.id, path: childPath, message: "本次分析范围内没有可用的源码。" };
            else this.run(profile, packet, revision.id, childPath, key);
          }
          if (this.explanation?.key === key) explanation = { ...this.explanation, path: childPath };
        });
      };
      project(root.path, []);
    }
    return {
      enabled: true,
      explainable,
      explanation,
      atlas,
      busy: this.task?.path,
      error: this.failure?.message,
      failed: this.failure?.path,
    };
  }

  private run(
    profile: ModelProfile,
    packet: Parameters<typeof requestLogic>[1],
    revision: number,
    path: string,
    key: string,
  ) {
    const job = { revision, path, key, controller: new AbortController() };
    this.task = job;
    void requestLogic(profile, packet, job.controller.signal)
      .then((layer) => {
        if (this.task !== job) return;
        this.explanation = {
          key: job.key,
          title: layer.title,
          lines: layer.nodes.map((n) => n.title + " · " + n.rule),
        };
      })
      .catch((error) => {
        if (this.task !== job) return;
        this.failure = { revision, path, message: error instanceof Error ? error.message : "局部逻辑分析中断。" };
      })
      .finally(() => {
        if (this.task !== job) return;
        this.task = undefined;
        this.publish();
      });
  }
}
