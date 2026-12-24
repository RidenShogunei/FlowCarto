import { decisionSeeds, reviewDecisions } from "./decisionReview";
import { decisionNote } from "./decisionNote";
import type { BusinessState } from "./businessRun";
import type { ModelProfile } from "./modelCompletion";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { selectedFiles } from "./agentSources";
import { pathScopeEmpty } from "./analysisScope";
import {
  compareEvidence,
  evidenceByRevision,
  type EvidenceReport,
  type EvidenceSnapshot,
  type Finding,
} from "./flowEvidence";
import type { Revision, Files } from "./session";
import type { ModelScopeSelection, SourceRef } from "./model";

export const composeName = /^(?:docker-)?compose(?:\.[\w-]+)*\.ya?ml$/i;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const unavailable = "可选 Python 分析器不可用，继续使用本地索引";
// The fingerprint follows the implementation of the evidence producers, independently of the UI release.
const version = "4.4.0/dispatch-3/beniget-0.5.1/gast-0.7.0/pycg-1.0.0/yaml-6.0.3/ts-5.9.3";

async function configurations(root: string) {
  const configs: Files = {};
  const paths = (await readdir(root)).filter((n) => composeName.test(n)).sort();
  if (paths.length > 16) throw Error("limit");
  for (const f of paths) {
    const path = join(root, f),
      stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64000) throw Error("config");
    configs[f] = await readFile(path, "utf8");
  }
  return configs;
}
type Parsed = Pick<EvidenceSnapshot, "findings" | "warnings" | "pycg" | "resultFlow">;
const noEngine = (warning: string): Parsed => ({ pycg: false, warnings: [warning], findings: [] });

// Do not try PATH, workspace interpreters or a project venv. Never install on
// activation. A separate process bounds wall time, stdout and import paths.
export async function pythonEvidence(
  analyzer: string,
  files: Files,
  configs: Files,
  signal: AbortSignal,
): Promise<Parsed> {
  if (!Object.keys(files).length) return { pycg: false, warnings: [], findings: [] };
  const python = join(
    homedir(),
    ".flowcarto",
    "engines",
    "python-v4",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  if (!existsSync(python) || !existsSync(join(analyzer, "snapshot_evidence.py"))) return noEngine(unavailable);
  const scratch = await mkdtemp(join(tmpdir(), "flowcarto-"));
  try {
    return await new Promise<Parsed>((resolve, reject) => {
      signal.throwIfAborted();
      const child = spawn(python, ["-I", "-B", "-X", "utf8", join(analyzer, "snapshot_evidence.py")], {
        windowsHide: true,
        cwd: analyzer,
        stdio: ["pipe", "pipe", "ignore"],
        env: {
          SystemRoot: process.env.SystemRoot,
          TEMP: scratch,
          TMP: scratch,
          TMPDIR: scratch,
          FLOWCARTO_SCRATCH: scratch,
        },
      });
      const chunks: Buffer[] = [];
      let size = 0,
        expired = false;
      const stop = () => {
        child.kill();
      };
      const timer = setTimeout(() => {
        expired = true;
        stop();
      }, 60000);
      signal.addEventListener("abort", stop, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) stop();
        else chunks.push(chunk);
      });
      child.stdin.on("error", () => {});
      child.once("error", reject);
      child.once("close", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        if (code !== 0 || expired)
          return resolve(noEngine(expired ? "后台解析超时，继续使用本地索引" : unavailable));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(Error("evidence"));
        }
      });
      child.stdin.end(JSON.stringify({ files, configs }));
    });
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export async function analyzeEvidence(
  rev: Revision,
  paths: Set<string>,
  configs: Files,
  analyzer: string,
  signal: AbortSignal,
  previous?: EvidenceSnapshot,
): Promise<EvidenceSnapshot> {
  const files: Files = {},
    hashes: Files = {};
  const warnings: string[] = [];
  const indexes = rev.indexes;
  if (
    rev.inventory?.byteLimitReached ||
    rev.inventory?.unavailable.length ||
    Object.values(indexes ?? {}).some((i) => i?.failed || i?.issues?.length)
  )
    warnings.push("部分源码不可用，不能推断路径已删除");
  let bytes = 0;
  for (const file of [...paths].sort()) {
    if (!Object.hasOwn(rev.files, file)) continue;
    const source = rev.files[file];
    hashes[file] = digest(source);
    if (file.endsWith(".py")) {
      bytes += Buffer.byteLength(source);
      files[file] = source;
    }
  }
  const pythonKey = digest(
    JSON.stringify([version, Object.keys(files).map((f) => [f, hashes[f]]), digest(JSON.stringify(configs))]),
  );
  const snapshot = digest(JSON.stringify([version, hashes, pythonKey, warnings]));
  if (previous?.snapshot === snapshot && !previous.warnings.length) return previous;
  const parsed =
    previous?.pythonKey === pythonKey && previous.pycg && !previous.warnings.length
      ? {
          pycg: true,
          resultFlow: previous.resultFlow,
          warnings: [],
          findings: previous.findings.filter((f) => f.producer.name !== "TypeScript"),
        }
      : bytes > 8 * 1024 * 1024 || Object.keys(files).length > 400
        ? noEngine("超过后台分析上限，沿用本地索引")
        : await pythonEvidence(analyzer, files, configs, signal).catch(() => noEngine(unavailable));
  const lines = new Map<string, string[]>();
  function valid(r: SourceRef) {
    if (!r || (!Object.hasOwn(hashes, r.file) && !Object.hasOwn(configs, r.file))) return false;
    const rows = lines.get(r.file) ?? (configs[r.file] ?? rev.files[r.file]).split(/\r?\n/);
    lines.set(r.file, rows);
    if (
      !Number.isInteger(r.line) ||
      !Number.isInteger(r.endLine) ||
      r.line < 1 ||
      r.endLine < r.line ||
      r.endLine > rows.length
    )
      return false;
    if (r.column == null && r.endColumn == null) return true;
    return (
      r.column != null &&
      r.endColumn != null &&
      Number.isInteger(r.column) &&
      Number.isInteger(r.endColumn) &&
      r.column >= 0 &&
      r.column <= rows[r.line - 1].length &&
      r.endColumn >= 0 &&
      r.endColumn <= rows[r.endLine - 1].length &&
      (r.line !== r.endLine || r.column <= r.endColumn)
    );
  }
  const findings: Finding[] = [];
  for (const item of parsed.findings) {
    const f = {
      ...item,
      snapshot,
      conditions: item.conditions ?? [],
      support: item.support ?? [],
      conflicts: item.conflicts ?? (item.status === "conflict" ? item.targets : []),
    };
    if (
      (!f.decisionUses || f.decisionUses.every((r) => r.file === f.site.file && valid(r))) &&
      [f.site, ...f.targets, ...f.conditions, ...f.support, ...f.conflicts, ...(f.guards ?? []).flat()].every(
        valid,
      )
    )
      findings.push(f);
  }
  const script = indexes?.script;
  if (script && !script.failed)
    for (const link of script.structure.links) {
      if (link.kind !== "call" || link.pending || link.source.revision !== script.revision || !valid(link.source))
        continue;
      const to = link.target;
      if (to && (to.revision !== script.revision || !valid(to))) continue;
      const unknown = link.unresolved || !to;
      findings.push({
        snapshot,
        kind: "call",
        site: link.source,
        targets: to ? [to] : [],
        conditions: [],
        conflicts: [],
        support: [],
        producer: { name: "TypeScript", version: "5.9.3", rule: "resolved-signature" },
        status: unknown ? "unknown" : "observed",
        reason: unknown ? "只有声明或签名不唯一，未找到可核对的实现体" : "已定位源码实现体",
      });
    }
  return {
    snapshot,
    hashes,
    pythonKey,
    pycg: parsed.pycg,
    resultFlow: parsed.resultFlow,
    findings,
    warnings: [...warnings, ...parsed.warnings],
  };
}

type Job = { rev: Revision; base: Revision; selection: ModelScopeSelection };
export class EvidenceQueue {
  private pending?: Job;
  private running = false;
  private first?: Revision;
  private last?: Job;
  private stop = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private retained?: EvidenceSnapshot;
  private cached?: EvidenceSnapshot;
  private configKey?: string;
  private seeds?: ReturnType<typeof decisionSeeds>;
  private reviewed?: { state?: BusinessState; stale: boolean; baseline?: BusinessState };
  private request?: AbortController;
  private notes = new Map<string, { note?: string; busy?: boolean; error?: string }>();
  private pageIndex = 0;
  get reviewing() {
    return !!this.request;
  }
  page(revision: number, index: number) {
    if (
      this.last?.rev.id !== revision ||
      this.request ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= (this.view?.decisions?.pages ?? 0)
    )
      return;
    this.pageIndex = index;
    this.reviewed = undefined;
    this.publish();
  }
  view?: EvidenceReport;
  report(state?: BusinessState, stale = false, baseline?: BusinessState) {
    const view = this.view;
    if (!view || !this.seeds || view.pending) return view;
    if (
      !this.reviewed ||
      this.reviewed.state !== state ||
      this.reviewed.stale !== stale ||
      this.reviewed.baseline !== baseline
    ) {
      const decisions = reviewDecisions(this.seeds, state, stale, baseline, this.pageIndex);
      for (const row of decisions.rows) Object.assign(row, this.notes.get(row.key));
      this.view = { ...view, decisions };
      this.reviewed = { state, stale, baseline };
    }
    return this.view;
  }
  cancelReview() {
    this.request?.abort();
    this.request = undefined;
    this.notes.clear();
    this.pageIndex = 0;
    this.reviewed = undefined;
  }
  async supplement(revision: number, key: string, profile?: ModelProfile) {
    const rev = this.last?.rev;
    const row = this.view?.decisions?.rows.find((r) => r.key === key);
    if (!rev || rev.id !== revision || !row || this.request || this.stop.signal.aborted) return;
    const controller = (this.request = new AbortController());
    const show = (value: { note?: string; busy?: boolean; error?: string }) => {
      this.notes.set(key, value);
      this.reviewed = undefined;
      this.publish();
    };
    try {
      if (!profile) return show({ error: "请先配置模型，再补充分析。" });
      show({ busy: true });
      const note = await decisionNote(rev, row, profile, controller.signal);
      if (!controller.signal.aborted) show({ note });
    } catch {
      if (!controller.signal.aborted) show({ error: "本次补充说明未通过核对，请检查模型或源码后重试。" });
    } finally {
      if (this.request === controller) this.request = undefined;
    }
  }
  constructor(
    private root: string,
    private analyzer: string,
    private publish: () => void,
    private compute = analyzeEvidence,
    private delay = 450,
  ) {}
  schedule(rev: Revision, selection: ModelScopeSelection, base?: Revision, refresh = false) {
    if (this.stop.signal.aborted) return;
    if (!rev.indexes?.http) {
      if (this.last?.rev !== rev) {
        this.cancelReview();
        this.last = this.pending = undefined;
        this.view = undefined;
      }
      return;
    }
    this.first ??= rev;
    const origin = base ?? this.first;
    if (!refresh && this.last?.rev === rev && this.last.base === origin && this.last.selection === selection)
      return;
    const changed = this.last?.rev !== rev || this.last?.base !== origin || this.last?.selection !== selection;
    if (changed) {
      this.cancelReview();
      this.seeds = undefined;
      if (this.last?.rev === rev && this.last.selection !== selection) evidenceByRevision.delete(rev);
    }
    this.pending = this.last = { rev, base: origin, selection };
    if (changed)
      this.view = {
        revision: rev.id,
        base: origin.id,
        items: [],
        warnings: [],
        omitted: 0,
        calls: 0,
        pycg: false,
        pending: true,
      };
    // Start a bounded batch even during a continuous stream of saves.
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.delay);
  }
  refresh() {
    const j = this.last;
    if (j) this.schedule(j.rev, j.selection, j.base, true);
  }
  private async drain() {
    if (this.running || !this.pending || this.stop.signal.aborted) return;
    this.running = true;
    const job = this.pending;
    this.pending = undefined;
    const { rev, base, selection } = job;
    const paths = (r: Revision) => selectedFiles(r, selection.scope, selection.paths);
    try {
      let configs: Files = {},
        skipped = false;
      if (pathScopeEmpty(selection.paths)) {
        try {
          configs = await configurations(this.root);
        } catch {
          skipped = true;
        }
      }
      const key = digest(JSON.stringify(configs));
      if (
        !this.cached?.warnings.length &&
        this.configKey === key &&
        this.view?.revision === rev.id &&
        this.view.base === base.id &&
        !this.view.pending &&
        this.cached &&
        evidenceByRevision.get(rev) === this.cached &&
        Object.keys(this.cached.hashes).join("\n") === [...paths(rev)].sort().join("\n") &&
        !skipped
      )
        return;
      // A retained baseline was observed with its own config. Never interpret
      // today's Compose file as part of a restored historical revision.
      const previous = evidenceByRevision.get(base);
      const initialPaths = base === rev ? undefined : paths(base);
      const reuse =
        initialPaths &&
        previous &&
        Object.keys(previous.hashes).join("\n") === [...initialPaths].sort().join("\n");
      const before = initialPaths
        ? reuse
          ? previous
          : await this.compute(base, initialPaths, {}, this.analyzer, this.stop.signal, this.retained)
        : undefined;
      this.retained = before;
      if (this.last !== job || this.stop.signal.aborted) return;
      const now = await this.compute(rev, paths(rev), configs, this.analyzer, this.stop.signal, this.cached);
      this.cached = now;
      if (this.last !== job || this.stop.signal.aborted) return;
      this.configKey = key;
      evidenceByRevision.set(rev, now);
      this.view = compareEvidence(now, before, rev.id, base.id);
      this.cancelReview();
      this.seeds = decisionSeeds(rev, now, base, before);
      if (skipped) this.view.warnings.push("部署配置不可读或超限，未核对服务");
      this.publish();
    } catch {
      if (this.last === job && !this.stop.signal.aborted) {
        this.seeds = undefined;
        this.view = {
          revision: rev.id,
          base: base.id,
          items: [],
          warnings: [unavailable],
          omitted: 0,
          calls: 0,
          pycg: false,
        };
        this.publish();
      }
    } finally {
      this.running = false;
      if (this.pending && !this.timer) void this.drain();
    }
  }
  dispose() {
    clearTimeout(this.timer);
    this.cancelReview();
    this.stop.abort();
    this.pending = undefined;
  }
}
