import type { AnalysisCoverageView, SourceRef } from "./model";
import type { Revision } from "./session";
import {
  buildProgramSlices,
  programContext as compactProgramContext,
  type ProgramSlice,
} from "./programSlices.ts";

type Location = Pick<SourceRef, "file" | "line">;

interface Priority extends Location {
  module: string;
  pathId?: string;
}

export interface Target extends Location {
  primary?: string;
  module: string;
  id: string;
  kind: "entry" | "module" | "call";
  landing?: Location;
  requiresBranch?: true;
  branchPoints?: SourceWindow[];
  verified?: true;
  gap?: string;
  attempted?: Location[];
}

interface Path {
  target: Target;
  branches: SourceRef[];
  receivers: Location[];
  windows: SourceWindow[];
  slices: ProgramSlice[];
  attempted: Location[];
}

type SourceWindow = Pick<SourceRef, "file" | "line" | "endLine">;
type IndexedCall = { source: SourceRef; target: SourceRef; branches: SourceRef[] };
type SavedCoverage = {
  paths: {
    identity: string;
    verified: boolean;
    gap?: string;
    reportedGap?: boolean;
    deferred?: boolean;
    attempted?: Location[];
  }[];
  failedReads?: string[];
};

function pathIdentity({ target, branches, windows }: Path) {
  const refs = branches.map(({ file, line, endLine }) => [file, line, endLine]);
  const landing = target.landing && [target.landing.file, target.landing.line];
  return JSON.stringify([target.file, target.line, landing, target.kind !== "module", refs, windows]);
}

interface Module {
  name: string;
  files: string[];
  paths: Path[];
}

const runtimeSource =
  /\.(?:py|[cm]?[jt]sx?|rs|go|java|kts?|scala|cs|fsx?|vb|c|cc|cpp|cxx|h|hpp|m|mm|swift|rb|php|lua|pl|exs?|dart|vue|svelte|astro|sh|ps1|sql|zig|r|jl|clj|cljs|ml|mli|hs|erl|elm|groovy)$/i;
const declarationSource = /\.d\.[cm]?ts$/i;
const containers = new Set([
  "src",
  "app",
  "lib",
  "packages",
  "apps",
  "services",
  "crates",
  "modules",
  "internal",
  "components",
]);
const auxiliary =
  /(?:^|\/)(?:tests?|__tests__|fixtures|__fixtures__|examples?|samples?|docs?|\.github)(?:\/|$)|(?:^|\/)test_[^/]+$|(?:\.test\.|\.spec\.|_test\.)/i;
const runtimeLinks = new Set(["call", "render", "http"]);
const targetBatchSize = 6;

function scopeModule(file: string): string {
  const parts = file.split("/");
  if (parts.length === 1) return ".";
  return containers.has(parts[0].toLowerCase()) && parts.length >= 3 ? parts.slice(0, 2).join("/") : parts[0];
}

function contains(ref: SourceRef, point: { file: string; line: number }) {
  return ref.file === point.file && ref.line <= point.line && ref.endLine >= point.line;
}

function overlap(a: SourceRef, b: SourceRef) {
  return a.file === b.file && a.line <= b.endLine && b.line <= a.endLine;
}

function addScore(scores: Map<string, number>, file: string, amount: number) {
  scores.set(file, (scores.get(file) ?? 0) + amount);
}

export class AnalysisCoverage {
  private readonly modules: Module[];
  private paths: Path[];
  private readonly byId: Map<string, Path>;
  private readonly sourceLines: Map<string, number>;
  private readonly multiLine = new Set<string>();
  private readonly revision: Revision;
  private readonly slices: ProgramSlice[];
  private readonly hasRead: (file: string) => boolean;
  private readonly firstUnreadLine: (file: string, start: number, end: number) => number | undefined;
  private readonly verified = new Set<string>();
  private readonly deferred = new Set<string>();
  private readonly gaps = new Map<string, string>();
  private readonly reportedGaps = new Set<string>();
  private readonly failedReads = new Set<string>();
  private readonly unavailable: string[];
  private readonly firstSymbols = new Map<string, number>();

  constructor(
    revision: Revision,
    scopeFiles: readonly string[],
    hasRead: (file: string) => boolean,
    focus?: SourceRef,
    /** Restricts unreadable-file gaps to the user's explicit scope. */
    withinScope: (file: string) => boolean = () => true,
    firstUnreadLine: (file: string, start: number, end: number) => number | undefined = (file, start) =>
      hasRead(file) ? undefined : start,
    /** Files selected for reading can still be auxiliary to the required paths. */
    isRequiredFile: (file: string) => boolean = () => true,
    primary: readonly { title: string; source: SourceRef }[] = [],
  ) {
    this.revision = revision;
    this.hasRead = hasRead;
    this.firstUnreadLine = firstUnreadLine;
    const scope = new Set(scopeFiles);
    const merged = new Map<string, Module>();
    const scores = new Map<string, number>();
    this.sourceLines = new Map(
      [...scope]
        .filter(
          (file) =>
            runtimeSource.test(file) &&
            !declarationSource.test(file) &&
            Object.hasOwn(revision.files, file) &&
            revision.files[file].trim(),
        )
        .map((file) => {
          const lines = revision.files[file].split(/\r?\n/);
          if (lines.filter((line) => line.trim()).length > 1) this.multiLine.add(file);
          return [file, lines.length];
        }),
    );
    const symbols = new Map<string, number>();
    const symbolWindows = new Map<string, SourceRef[]>();
    const entries = new Map<string, SourceRef>();
    const cross = new Map<string, IndexedCall>();
    const outgoing = new Map<string, IndexedCall[]>();
    const requiredFiles = new Set([...this.sourceLines.keys()].filter(isRequiredFile));
    const roots = new Map<string, string>();
    for (const { source, title } of primary) {
      if (
        !requiredFiles.has(source.file) ||
        !this.inScope(source) ||
        (source.revision !== undefined && source.revision !== revision.id)
      )
        continue;
      const key = JSON.stringify([source.file, source.line]);
      roots.set(key, title);
      this.primaryOrder.set(key, roots.size);
      entries.set(key, source);
      addScore(scores, source.file, 100);
    }
    this.slices = buildProgramSlices(revision, [...requiredFiles]);
    for (const slice of this.slices) {
      const source = slice.entry.source;
      const key = JSON.stringify([source.file, source.line]);
      if (!entries.has(key)) entries.set(key, source);
      addScore(scores, slice.entry.source.file, 24);
      for (const node of slice.nodes) addScore(scores, node.source.file, 4);
      if (slice.outcome.source) addScore(scores, slice.outcome.source.file, 10);
    }
    if (
      focus &&
      requiredFiles.has(focus.file) &&
      this.inScope(focus) &&
      (focus.revision === undefined || focus.revision === revision.id)
    ) {
      addScore(scores, focus.file, 50);
      entries.set(JSON.stringify([focus.file, focus.line]), focus);
    }

    for (const index of Object.values(revision.indexes ?? {})) {
      if (!index || index.failed) continue;
      const current = (ref: SourceRef) =>
        this.inScope(ref) && (ref.revision === undefined || ref.revision === index.revision);
      const required = (ref: SourceRef) => requiredFiles.has(ref.file) && current(ref);
      for (const entry of index.structure.entries) {
        if (entry.pending || !required(entry.source)) continue;
        const key = JSON.stringify([entry.source.file, entry.source.line]);
        if (!entries.has(key)) {
          entries.set(key, entry.source);
          addScore(scores, entry.source.file, 16);
        }
      }
      for (const file of index.structure.files)
        for (const symbol of file.symbols) {
          if (!required(symbol.source) || !["function", "class"].includes(symbol.kind)) continue;
          const previous = symbols.get(file.file);
          if (previous === undefined || symbol.source.line < previous) symbols.set(file.file, symbol.source.line);
          if (symbol.source.endLine > symbol.source.line) {
            const list = symbolWindows.get(file.file) ?? [];
            list.push(symbol.source);
            symbolWindows.set(file.file, list);
          }
        }
      for (const link of index.structure.links) {
        if (link.pending || link.unresolved || !link.target || !required(link.source) || !required(link.target))
          continue;
        const from = scopeModule(link.source.file),
          to = scopeModule(link.target.file);
        const runtime = runtimeLinks.has(link.kind);
        if (from !== to) {
          addScore(scores, link.source.file, runtime ? 4 : 1);
          addScore(scores, link.target.file, runtime ? 6 : 2);
        }
        if (!runtime) continue;
        const branches = (link.proofs ?? [])
          .filter((proof) => /条件|分支|branch|condition|guard/i.test(proof.label) && current(proof.ref))
          .map((proof) => proof.ref);
        if (!branches.length && link.conditions?.length) branches.push(link.source);
        const candidate = { source: link.source, target: link.target, branches };
        const calls = outgoing.get(link.source.file) ?? [];
        calls.push(candidate);
        outgoing.set(link.source.file, calls);
        if (from === to) continue;
        const key = JSON.stringify([from, to]);
        const previous = cross.get(key);
        if (!previous || candidate.branches.length > previous.branches.length) cross.set(key, candidate);
      }
    }
    for (const [file, line] of symbols) this.firstSymbols.set(file, line);

    for (const file of requiredFiles) {
      const name = scopeModule(file);
      let module = merged.get(name);
      if (!module) merged.set(name, (module = { name, files: [], paths: [] }));
      module.files.push(file);
    }
    for (const module of merged.values())
      module.files.sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || a.localeCompare(b));
    this.modules = [...merged.values()].sort(
      (a, b) => (scores.get(b.files[0]) ?? 0) - (scores.get(a.files[0]) ?? 0) || a.name.localeCompare(b.name),
    );

    const entryLines = new Map<string, number[]>();
    for (const entry of entries.values()) {
      const lines = entryLines.get(entry.file) ?? [];
      lines.push(entry.line);
      entryLines.set(entry.file, lines);
    }
    for (const lines of entryLines.values()) lines.sort((a, b) => a - b);
    const windowFor = ({ file, line }: Pick<SourceRef, "file" | "line">): SourceWindow => {
      let symbol: SourceRef | undefined;
      for (const candidate of symbolWindows.get(file) ?? []) {
        if (candidate.line > line || candidate.endLine < line) continue;
        if (!symbol || candidate.endLine - candidate.line < symbol.endLine - symbol.line) symbol = candidate;
      }
      const nextEntry = entryLines.get(file)?.find((next) => next > line);
      const endLine = Math.min(
        symbol?.endLine ?? this.sourceLines.get(file)!,
        nextEntry === undefined ? Infinity : nextEntry - 1,
      );
      return { file, line, endLine };
    };
    this.paths = [];
    const add = (
      module: Module,
      file: string,
      line: number,
      kind: Target["kind"],
      landing?: Target["landing"],
      branches: SourceRef[] = [],
    ) => {
      const target: Target = { id: "P" + (this.paths.length + 1), module: module.name, file, line, kind };
      const root = kind === "entry" && roots.get(JSON.stringify([file, line]));
      if (root) target.primary = root;
      if (landing) target.landing = landing;
      if (branches.length) {
        target.requiresBranch = true;
        target.branchPoints = branches.map(({ file, line, endLine }) => ({ file, line, endLine }));
      }
      const windows = landing ? [windowFor(target), windowFor(landing)] : [windowFor(target)];
      const calls = windows.flatMap((window) =>
        (outgoing.get(window.file) ?? []).filter((call) => contains(window, call.source)),
      );
      const byReceiver = new Map<string, Location>();
      for (const {
        target: { file, line },
      } of calls)
        byReceiver.set(JSON.stringify([file, line]), { file, line });
      const receivers = [...byReceiver.values()];
      const relevantSlices = this.slices
        .filter((slice) => {
          if (kind === "entry") return slice.entry.source.file === file && slice.entry.source.line === line;
          if (kind === "call" && landing)
            return slice.edges.some(
              (edge) =>
                edge.source.file === file &&
                edge.source.line === line &&
                edge.target.file === landing.file &&
                edge.target.line === landing.line,
            );
          return slice.nodes.some(
            (node) => node.source.file === file && node.source.line <= line && line <= node.source.endLine,
          );
        })
        .slice(0, 3);
      const path = {
        target,
        branches,
        receivers,
        windows: [...windows, ...receivers.map(windowFor)],
        slices: relevantSlices,
        attempted: [],
      };
      this.paths.push(path);
      module.paths.push(path);
    };
    const entriesByModule = new Map<string, SourceRef[]>();
    for (const ref of entries.values()) {
      const module = scopeModule(ref.file);
      const list = entriesByModule.get(module) ?? [];
      list.push(ref);
      entriesByModule.set(module, list);
    }
    for (const module of this.modules) {
      const actual = entriesByModule.get(module.name);
      if (actual?.length) {
        actual.sort(
          (a, b) =>
            (scores.get(b.file) ?? 0) - (scores.get(a.file) ?? 0) ||
            a.file.localeCompare(b.file) ||
            a.line - b.line,
        );
        for (const ref of actual) add(module, ref.file, ref.line, "entry");
      } else {
        const file = module.files[0];
        const line = focus?.file === file ? focus.line : (this.firstSymbols.get(file) ?? 1);
        add(module, file, line, "module");
      }
    }
    for (const { source, target, branches } of cross.values()) {
      const module = merged.get(scopeModule(source.file));
      if (module)
        add(module, source.file, source.line, "call", { file: target.file, line: target.line }, branches);
    }
    this.paths.sort((a, b) => this.primaryRank(a.target) - this.primaryRank(b.target));
    this.byId = new Map(this.paths.map((path) => [path.target.id, path]));
    this.unavailable = (revision.inventory?.unavailable ?? []).filter(
      (file) =>
        (file.endsWith("/") || runtimeSource.test(file)) &&
        (scope.has(file) || !auxiliary.test(file)) &&
        withinScope(file.replace(/\/$/, "")),
    );
  }

  /** Accepts evidence from a file the user added to the scope during the run. */
  include(file: string) {
    if (this.sourceLines.has(file) || !Object.hasOwn(this.revision.files, file)) return;
    const lines = this.revision.files[file].split(/\r?\n/);
    if (lines.filter((line) => line.trim()).length > 1) this.multiLine.add(file);
    this.sourceLines.set(file, lines.length);
  }

  private inScope(ref: SourceRef) {
    const lines = this.sourceLines.get(ref.file);
    return (
      lines !== undefined &&
      Number.isSafeInteger(ref.line) &&
      Number.isSafeInteger(ref.endLine) &&
      ref.line >= 1 &&
      ref.endLine >= ref.line &&
      ref.endLine <= lines
    );
  }

  private pending() {
    return this.paths.filter(({ target }) => !this.verified.has(target.id) && !this.deferred.has(target.id));
  }

  private readonly primaryOrder = new Map<string, number>();
  private primaryRank(target: Target) {
    return this.primaryOrder.get(JSON.stringify([target.file, target.line])) ?? Infinity;
  }

  snapshot(): SavedCoverage {
    return {
      failedReads: [...this.failedReads],
      paths: this.paths.map((path) => ({
        identity: pathIdentity(path),
        attempted: path.attempted,
        verified: this.verified.has(path.target.id),
        deferred: this.deferred.has(path.target.id),
        gap: this.gaps.get(path.target.id),
        reportedGap: this.reportedGaps.has(path.target.id),
      })),
    };
  }

  restore(saved: SavedCoverage, resetPrimary = false) {
    const previous = new Map(saved.paths.map((path, position) => [path.identity, { path, position }]));
    const paths = this.paths.map((path) => ({ path, previous: previous.get(pathIdentity(path)) }));
    paths.sort((a, b) => (a.previous?.position ?? paths.length) - (b.previous?.position ?? paths.length));
    this.paths = paths.map(({ path }) => path);
    this.paths.sort((a, b) => this.primaryRank(a.target) - this.primaryRank(b.target));
    for (const { path, previous } of paths) {
      const state = previous?.path;
      if (!state || (resetPrimary && path.target.primary)) continue;
      const { id } = path.target;
      if (state.verified) this.verified.add(id);
      if (state.deferred) this.deferred.add(id);
      if (state.gap) this.gaps.set(id, state.gap);
      if (state.reportedGap) this.reportedGaps.add(id);
      path.attempted = state.attempted ?? [];
    }
    for (const read of saved.failedReads ?? []) this.failedReads.add(read);
  }

  /** Keep target IDs stable while moving past paths that have exhausted their current evidence. */
  targets(limit = targetBatchSize): Target[] {
    return [...this.pending(), ...this.paths.filter((path) => this.verified.has(path.target.id))]
      .slice(0, limit)
      .map(({ target, attempted }) => ({
        ...target,
        gap: this.gaps.get(target.id),
        verified: this.verified.has(target.id) ? (true as const) : undefined,
        attempted: attempted.length ? attempted.slice(-3) : undefined,
      }));
  }

  /** A cross-section of the selected project, independent of the active review batch. */
  architectureAnchors(limit = 18) {
    const firstByFile = new Map<string, Target>();
    for (const { target } of this.paths) {
      if (target.kind === "entry" && !firstByFile.has(target.file)) firstByFile.set(target.file, target);
    }
    const entries = [...firstByFile.values()];
    const modules = this.modules.flatMap((module) => {
      const target = module.paths[0]?.target;
      return target && !firstByFile.has(target.file) ? [target] : [];
    });
    const half = Math.ceil(limit / 2);
    const visible = [
      ...entries.slice(0, Math.max(half, limit - modules.length)),
      ...modules.slice(0, Math.max(half, limit - entries.length)),
    ].slice(0, limit);
    return {
      entries: entries.length,
      modules: this.modules.length,
      anchors: visible.map(({ module, file, line, kind }) => ({ module, file, line, kind })),
    };
  }

  programContext(targets: readonly Target[]) {
    const active = targets.filter((t) => !t.verified).map((t) => this.byId.get(t.id)?.slices ?? []);
    // First offer one candidate per active target, then fill the remaining space with alternatives.
    const ordered = new Set<ProgramSlice>();
    for (const slice of this.slices) {
      if (active.some((group) => group[0] === slice)) ordered.add(slice);
    }
    for (const group of active) for (const slice of group) ordered.add(slice);
    return compactProgramContext(ordered.size ? [...ordered] : this.slices);
  }

  /** Only a fresh review may resolve a gap explicitly reported by the model. */
  reusableTargets() {
    return this.pending()
      .map((path) => path.target)
      .filter((target) => !this.reportedGaps.has(target.id));
  }

  defer(targets: readonly Target[], reasons?: ReadonlyMap<string, string>, wholeBatch = false) {
    const pending = targets.filter(({ id }) => !this.verified.has(id) && !this.deferred.has(id));
    const stalled = pending.filter(({ id }) => this.gaps.has(id));
    for (const { id } of wholeBatch ? pending : stalled.length ? stalled : pending.slice(0, 1)) {
      if (!this.gaps.has(id)) this.noteGap(id, reasons?.get(id) ?? "模型尚未提交通过校验的入口和结果证据。");
      this.deferred.add(id);
    }
    return this.pending().length > 0;
  }

  retryDeferred() {
    if (!this.deferred.size) return;
    this.paths = [
      ...this.paths.filter((path) => !this.deferred.has(path.target.id)),
      ...this.paths.filter((path) => this.deferred.has(path.target.id)),
    ];
    this.deferred.clear();
  }

  recordEvidence(reading: SourceWindow) {
    if (!this.deferred.size) return;
    for (const id of this.deferred) {
      const path = this.byId.get(id)!;
      if ([...path.windows, ...path.branches].some((window) => overlap(reading, window))) this.deferred.delete(id);
    }
  }

  recordAttempt({ file, line, pathId }: Priority, error?: string) {
    if (error) this.failedReads.add(JSON.stringify([file, line]));
    if (!pathId) return;
    this.byId.get(pathId)!.attempted.push({ file, line });
    if (error && !this.gaps.has(pathId)) this.noteGap(pathId, `补读 ${file}:${line} 时遇到问题。 ${error}`);
  }

  priorities(limit = 4): Priority[] {
    if (limit <= 0) return [];
    const chosen: Priority[] = [];
    const selected = new Set<string>();
    const pending = this.pending().slice(0, targetBatchSize);
    const pendingModules = new Set(pending.map((path) => path.target.module));
    const modules = this.modules.filter((module) => pendingModules.has(module.name));
    const untouched = modules.filter((module) => !module.files.some(this.hasRead));
    const add = (module: string, file: string, line: number, pathId?: string) => {
      if (selected.has(file) || chosen.length >= limit || this.failedReads.has(JSON.stringify([file, line])))
        return;
      selected.add(file);
      chosen.push({ module, file, line, ...(pathId ? { pathId } : {}) });
    };
    for (const module of untouched) {
      if (chosen.length >= limit) return chosen;
      const target = pending.find((path) => path.target.module === module.name)!.target;
      add(module.name, target.file, target.line, target.id);
    }
    const points = (path: Path): SourceWindow[] => {
      const { target, branches } = path;
      const anchors = (target.landing ? [target, target.landing] : [target]).map((point) => ({
        ...point,
        endLine: point.line,
      }));
      return [...anchors, ...branches, ...path.receivers.map((point) => ({ ...point, endLine: point.line }))];
    };
    // Read known entries, receiving lines and branches before scanning for results within a function.
    const slicePoints = (path: Path) =>
      path.slices.flatMap((slice) => slice.evidence.map(({ file, line }) => ({ file, line, endLine: line })));
    for (const windows of [points, slicePoints, (path: Path) => path.windows]) {
      for (const path of pending) {
        for (const { file, line, endLine } of windows(path)) {
          if (chosen.length >= limit) return chosen;
          if (selected.has(file)) continue;
          const unread = this.firstUnreadLine(file, line, endLine);
          if (unread !== undefined) add(path.target.module, file, unread, path.target.id);
        }
      }
    }
    // Finish one pass over distinct untouched modules before taking their second candidate.
    for (const module of modules) {
      for (const file of module.files) {
        if (chosen.length >= limit) return chosen;
        if (!this.hasRead(file)) add(module.name, file, this.firstSymbols.get(file) ?? 1);
      }
    }
    return chosen;
  }

  noteGap(pathId: string, reason: string, reported = false): void {
    if (!this.byId.has(pathId)) throw new Error("分析记录引用了未知关键路径。");
    if (reason.trim() && !this.verified.has(pathId)) {
      if (reported) this.reportedGaps.add(pathId);
      this.gaps.set(pathId, reason.trim().slice(0, 240));
    }
  }

  noteRejectedReview(pathId: string, reason: string) {
    if (this.byId.has(pathId)) this.noteGap(pathId, reason);
  }

  targetKind(pathId: string): Target["kind"] {
    const path = this.byId.get(pathId);
    if (!path) throw new Error("分析记录引用了未知关键路径。");
    return path.target.kind;
  }

  review(pathId: string, entry: SourceRef, outcome: SourceRef, branchProofs: SourceRef[], gap?: string): void {
    const path = this.byId.get(pathId);
    if (!path) throw new Error("分析记录引用了未知关键路径。");
    for (const ref of [entry, outcome, ...branchProofs]) {
      if (ref.revision !== this.revision.id || !this.inScope(ref)) {
        throw new Error("路径证据不属于本次源码修订或已选范围。");
      }
    }
    const target = path.target;
    if (entry.file !== target.file || (target.kind !== "module" && !contains(entry, target))) {
      throw new Error("路径缺少对实际入口的源码引用。");
    }
    if (gap?.trim()) {
      this.noteGap(pathId, gap, true);
      return;
    }
    if (target.landing && !contains(outcome, target.landing)) {
      throw new Error("跨模块路径缺少接收侧源码证据。");
    }
    if (
      entry.file === outcome.file &&
      entry.line === outcome.line &&
      entry.endLine === outcome.endLine &&
      this.multiLine.has(entry.file)
    ) {
      throw new Error("路径需要分别提供入口和结果的源码证据。");
    }
    if (path.branches.some((required) => !branchProofs.some((proof) => overlap(required, proof)))) {
      throw new Error("路径仍缺少决定结果的分支证据。");
    }
    this.gaps.delete(pathId);
    this.reportedGaps.delete(pathId);
    this.deferred.delete(pathId);
    this.verified.add(pathId);
  }

  get verifiedPaths() {
    return this.verified.size;
  }
  get nextPath() {
    return this.priorities(1)[0] ?? this.pending()[0]?.target;
  }

  summary(outlineReady: boolean): AnalysisCoverageView {
    const gaps: AnalysisCoverageView["gaps"] = [];
    let checked = 0,
      blocked = 0;
    for (const module of this.modules) {
      const pending = module.paths.filter((path) => !this.verified.has(path.target.id));
      if (!pending.length) {
        checked++;
        continue;
      }
      for (const {
        target: { id, file, line },
        attempted,
      } of pending) {
        const reason = this.gaps.get(id);
        if (!reason) continue;
        blocked++;
        gaps.push({ module: module.name, reason, path: { id, file, line }, attempted: [...attempted] });
      }
      const unchecked = pending.filter((path) => !this.gaps.has(path.target.id)).length;
      if (unchecked) {
        gaps.push({
          module: module.name,
          reason: module.files.some(this.hasRead)
            ? "已取材，尚有 " + unchecked + " 条路径缺入口、结果或分支证据"
            : "尚未读取模块内的关键源码",
        });
      }
    }
    for (const file of this.unavailable) {
      blocked++;
      gaps.push({ module: scopeModule(file.replace(/\/$/, "/内容")), reason: "暂时无法读取 " + file });
    }
    if (this.revision.inventory?.byteLimitReached) {
      blocked++;
      gaps.push({ module: ".", reason: "源码快照已达读取上限，范围可能不完整" });
    }
    if (!this.modules.length && outlineReady) gaps.push({ module: ".", reason: "当前范围未找到可核对的运行源码" });
    const grounded = this.modules.length > 0 && checked === this.modules.length && blocked === 0;
    const nextPath = this.nextPath;
    return {
      status: (grounded ? "grounded" : outlineReady ? "gaps" : "outline") as "outline" | "gaps" | "grounded",
      modules: this.modules.length,
      checked,
      paths: this.paths.length,
      verifiedPaths: this.verifiedPaths,
      blocked,
      next: nextPath?.module,
      nextPath: nextPath && { file: nextPath.file, line: nextPath.line },
      gaps,
    };
  }
}
