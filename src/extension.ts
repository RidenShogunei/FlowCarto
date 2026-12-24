import { SharedCanvases, sharedAvailable } from "./sharedCanvasHost";
import { EvidenceQueue } from "./evidenceWorker";
import { reviews } from "./reviewStore";
import { readDesign, saveDesign } from "./designStore";
import { parseDesign } from "./designRules";
import { createHash, randomUUID } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import type { EditorSection, ModelScopeSelection, SourceRef, ViewMessage } from "./model";
import { sidebarSummary } from "./sidebarSummary";
import type { Revision } from "./session";
import { WorkspaceAnalysis, errorText } from "./workspaceAnalysis";
import { readLayoutReport } from "./layoutDiagnostics";
import { ScanDiagnostics } from "./scanDiagnostics";
import { isTheme } from "./workbenchThemes";
import { useScriptBlocks } from "./logicDrill";
import { ModelAnalysis } from "./modelAnalysis";
import { browseScope, previewScope } from "./agentSources";
import { normalizeScopePath, validPathScope } from "./analysisScope";
import type { ModelProfile } from "./modelApi";
import { readGitBlobAtCommit, resolveGitBlobPath, validatedSnapshotDiffPath } from "./gitSnapshot";
import { snapshotDiffLabel, workspaceHeadLabel } from "./revisionIdentity";
import { setCliWorkspaceTrust } from "./codexCli";
import { ModelSettingsEditor, backendSecret, modelSecret, readModelProfile } from "./modelSettings";
import { WorkspaceCache } from "./workspaceCache";
import { architectureMermaid, evidenceJson, scenesMarkdown } from "./analysisExport";

const scheme = "logic-workbench-snapshot";
const sidebarId = "logicWorkbench.project";
type Surface = "editor" | "sidebar";
let flushOnDeactivate: (() => Promise<void>) | undefined;

async function renderWorkbench(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  surface: Surface | "settings",
) {
  const assets = vscode.Uri.joinPath(context.extensionUri, "dist");
  webview.options = { enableScripts: true, localResourceRoots: [assets] };
  const template = Buffer.from(
    await vscode.workspace.fs.readFile(vscode.Uri.joinPath(assets, "index.html")),
  ).toString("utf8");
  const asset = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(assets, file)).toString();
  const theme = context.globalState?.get("workbenchTheme");
  webview.html = template
    .replace("__THEME__", isTheme(theme) ? theme : "paper")
    .replaceAll("__CSP_SOURCE__", webview.cspSource)
    .replaceAll("__NONCE__", randomUUID().replaceAll("-", ""))
    .replace("__SURFACE__", surface)
    .replaceAll("./tokens.css", asset("tokens.css"))
    .replaceAll("./workbench.css", asset("workbench.css"))
    .replaceAll("./styles.css", asset("styles.css"))
    .replaceAll("./workbench.js", asset("workbench.js"));
}

function snapshotUri(revision: number, file: string, session: string) {
  return vscode.Uri.from({ scheme, path: `/${file}`, query: `r=${revision}&s=${session}` });
}

class Workbench implements vscode.Disposable {
  private readonly workspace: WorkspaceAnalysis;
  private readonly evidence?: EvidenceQueue;
  private readonly cache?: WorkspaceCache;
  private get session() {
    return this.workspace.session;
  }
  private readonly sessionId = randomUUID();
  private panel?: vscode.WebviewPanel;
  private sidebar?: vscode.WebviewView;
  private editorReady = false;
  private editorSection: EditorSection = "architecture";
  private get paired() {
    return this.editorReady && this.panel?.visible === true;
  }
  private requestedTab?: EditorSection;
  private disposed = false;
  private notice: string | undefined;
  private readonly modelAnalysis: ModelAnalysis;
  private readonly modelSurfaces = new Set<Surface>();
  private get autoKey() {
    return "logicWorkbench.auto." + this.folder.uri.toString();
  }
  private readonly modelRevisions = new Map<number, () => void>();
  private readonly headSnapshots = new Map<string, string>();
  private readonly headSnapshotOrder: string[] = [];
  private static readonly headSnapshotLimit = 48;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly folder: vscode.WorkspaceFolder,
    private readonly settings: ModelSettingsEditor,
    private readonly diagnostics: ScanDiagnostics,
    profile?: ModelProfile,
  ) {
    this.modelAnalysis = new ModelAnalysis(
      profile,
      (kind) => (kind === "progress" ? this.publishModelProgress() : this.publish()),
      undefined,
      undefined,
      (id) => this.session.get(id),
      this.diagnostics,
      () => readDesign(folder.uri.fsPath).design.guidance,
    );
    const saved = context.workspaceState?.get<ModelScopeSelection>(this.autoKey + ".selection");
    const paths = saved && validPathScope(saved.paths);
    this.modelAnalysis.setAuto(
      context.workspaceState?.get<boolean>(this.autoKey) === true,
      paths && saved ? { scope: saved.scope === "all" ? "all" : "product", paths } : undefined,
    );
    this.modelAnalysis.roundBudget = () => {
      const rounds = vscode.workspace
        .getConfiguration("logicWorkbench", folder.uri)
        .get<number>("analysisRoundBudget", 0);
      return Number.isFinite(rounds) ? Math.max(0, Math.floor(rounds)) : 0;
    };
    if (context.storageUri?.scheme === "file") {
      const key = createHash("sha256").update(folder.uri.toString()).digest("hex");
      const filename = path.join(context.storageUri.fsPath, "analysis-" + key + ".json");
      const limit = () => {
        const size = vscode.workspace
          .getConfiguration("logicWorkbench", folder.uri)
          .get<number>("analysisCacheLimitMiB", 64);
        return Number.isFinite(size) ? Math.floor(Math.min(128, Math.max(0, size))) * 1024 * 1024 : 0;
      };
      this.cache = new WorkspaceCache(filename, limit, diagnostics);
    }
    if (vscode.workspace.isTrusted && folder.uri.scheme === "file" && context.extensionPath)
      this.evidence = new EvidenceQueue(folder.uri.fsPath, path.join(context.extensionPath, "analyzer"), () =>
        this.publish(),
      );
    this.workspace = new WorkspaceAnalysis(
      context,
      folder,
      (revision, model, readings) => {
        if (model)
          this.modelAnalysis.restore(
            revision,
            model,
            model.baseline ? this.session.get(model.baseline.revision) : undefined,
          );
        if (readings) this.modelAnalysis.restoreReadings(readings);
        this.modelAnalysis.latestChanged(revision);
      },
      () => {
        this.modelAnalysis.indexed(this.session.current());
        this.publish();
      },
      diagnostics,
      this.cache,
      () => this.evidence?.refresh(),
    );
    this.workspace.start();
  }

  async open(tab?: EditorSection) {
    if (tab) this.requestedTab = tab;
    if (this.panel) {
      this.publish();
      this.panel.reveal(undefined, false);
      this.focusEditorTab();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "logicWorkbench",
      "FlowCarto · 编辑器工具",
      vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One,
      { retainContextWhenHidden: true },
    );
    this.panel = panel;
    // Focus can move to a split editor while the workbench is still on screen.
    let visible = panel.visible;
    const visibility = panel.onDidChangeViewState(() => {
      if (this.panel !== panel || visible === panel.visible) return;
      visible = panel.visible;
      if (this.editorReady) this.publish();
    });
    const messages = panel.webview.onDidReceiveMessage((message) => this.receive(message, "editor"));
    const settings = this.settings.connect(panel.webview);
    panel.onDidDispose(() => {
      visibility.dispose();
      messages.dispose();
      settings.dispose();
      if (this.panel !== panel) return;
      this.panel = undefined;
      this.editorReady = false;
      this.editorSection = "architecture";
      this.requestedTab = undefined;
      // The sidebar keeps the project generation visible.
      if (!this.sidebar) this.modelAnalysis.stopForeground();
      this.showModel("editor", false);
    });
    await renderWorkbench(this.context, panel.webview, "editor");
  }

  setSidebar(view: vscode.WebviewView | undefined) {
    const changed = this.sidebar !== view;
    this.sidebar = view;
    if (changed) this.showModel("sidebar", false);
    else this.publish();
  }

  private showModel(surface: Surface, open: boolean) {
    if (open) this.modelSurfaces.add(surface);
    else this.modelSurfaces.delete(surface);
    this.modelAnalysis.show(this.modelSurfaces.size > 0);
  }

  async receive(message: ViewMessage, surface: Surface) {
    if (this.disposed) return;
    try {
      await this.handle(message, surface);
    } catch (error) {
      this.notice = errorText(error);
      this.publish();
    }
  }

  private focusEditorTab() {
    if (!this.panel || !this.editorReady || !this.requestedTab) return;
    const tab = this.requestedTab;
    this.requestedTab = undefined;
    void this.panel.webview.postMessage({ type: "focusTab", tab });
  }

  matches(folder: vscode.WorkspaceFolder) {
    return !this.disposed && this.folder.uri.toString() === folder.uri.toString();
  }

  snapshotContent(uri: vscode.Uri) {
    const params = new URLSearchParams(uri.query);
    const session = params.get("s");
    if (session !== this.sessionId) return "";
    const file = uri.path.slice(1);
    const commit = params.get("c");
    if (commit) return this.headSnapshots.get(`${commit}\0${file}`) ?? "";
    const revision = Number(params.get("r"));
    if (!Number.isSafeInteger(revision) || revision < 0) return "";
    return this.session.get(revision)?.files[file] ?? "";
  }

  private rememberHeadSnapshot(commit: string, file: string, content: string) {
    const key = `${commit}\0${file}`;
    if (!this.headSnapshots.has(key)) this.headSnapshotOrder.push(key);
    this.headSnapshots.set(key, content);
    while (this.headSnapshotOrder.length > Workbench.headSnapshotLimit) {
      const oldest = this.headSnapshotOrder.shift();
      if (oldest) this.headSnapshots.delete(oldest);
    }
  }

  private publishModelProgress() {
    if (this.disposed) return;
    const message = { type: "modelProgress", progress: this.modelAnalysis.liveProgress() };
    void this.panel?.webview.postMessage(message);
    if (this.sidebar?.visible && !this.paired) void this.sidebar.webview.postMessage(message);
  }

  private holdModelRevisions() {
    const needed = new Set(this.modelAnalysis.evidenceRevisions());
    for (const [id, release] of this.modelRevisions)
      if (!needed.has(id)) {
        release();
        this.modelRevisions.delete(id);
      }
    for (const id of needed) {
      const revision = this.session.get(id);
      if (revision && !this.modelRevisions.has(id)) this.modelRevisions.set(id, this.session.hold(revision));
    }
  }

  private rememberCache() {
    const revision = this.session.current();
    if (revision)
      this.cache?.remember(
        revision,
        this.modelAnalysis.cacheVersion(revision),
        () => this.modelAnalysis.snapshot(revision),
        this.session.historySnapshot(),
        this.modelAnalysis.readingSnapshot(),
      );
  }

  clearCache() {
    return this.cache?.clear(this.session.current()?.id);
  }

  flushCache() {
    return this.cache?.flush();
  }

  async exportAnalysis() {
    const revision = this.session.active(),
      architecture = this.session.architecture();
    if (!revision || !architecture) throw new Error("工作区还没有可导出的源码修订。");
    const model = this.modelAnalysis.view(revision);
    const draft = !!model.draft?.report.flows.length;
    const report = draft ? model.draft?.report : model.report;
    const choices = [
      { label: "架构图 · Mermaid", extension: "mmd", name: "architecture" },
      { label: "源码证据 · JSON", extension: "json", name: "evidence" },
      ...(report ? [{ label: "业务场景 · Markdown", extension: "md", name: "scenes" }] : []),
    ];
    const selected = await vscode.window.showQuickPick(choices, {
      placeHolder: "导出当前显示的源码修订 R" + revision.id,
    });
    if (!selected) return;
    const file = await vscode.window.showSaveDialog({
      title: selected.label,
      saveLabel: "导出",
      filters: { [selected.label]: [selected.extension] },
      defaultUri: vscode.Uri.joinPath(
        this.folder.uri,
        selected.name + "-r" + revision.id + "." + selected.extension,
      ),
    });
    if (!file) return;
    const contents =
      selected.extension === "mmd"
        ? architectureMermaid(revision, architecture)
        : selected.extension === "md" && report
          ? scenesMarkdown(revision, report, draft)
          : evidenceJson(revision, architecture, report, draft);
    await vscode.workspace.fs.writeFile(file, Buffer.from(contents, "utf8"));
  }

  private publish() {
    if (this.disposed) return;
    const graph = this.paired
      ? this.editorSection === "architecture" && this.modelSurfaces.has("editor")
      : !!this.sidebar?.visible && this.modelSurfaces.has("sidebar");
    const scan = this.workspace.tracking;
    this.modelAnalysis.syncLive(
      graph && vscode.workspace.isTrusted && this.session.isLive,
      !!scan?.waiting || !!scan?.error,
    );
    const latest = this.session.current();
    if (latest && this.evidence && vscode.workspace.isTrusted) {
      const { selection, base } = this.modelAnalysis.evidenceInput;
      this.evidence.schedule(latest, selection, base);
    }
    this.rememberCache();
    this.holdModelRevisions();
    if (!this.panel && !this.sidebar?.visible) {
      // A user-enabled reader follows local saves even when the editor panel is
      // closed. A pinned historical revision must never start a fresh request.
      const revision = this.session.current();
      if (this.modelAnalysis.readingActive && revision && this.session.isLive) {
        const data = this.session.architecture();
        if (data) {
          this.modelAnalysis.architectureReading(revision, data, this.modelAnalysis.view(revision, true), true);
          this.rememberCache();
        }
      }
      return;
    }
    const state = this.session.view(this.folder.name, this.notice ?? this.workspace.notice);
    const active = this.session.active();
    state.architecture = this.session.architecture();
    state.liveGit = this.workspace.liveGit();
    state.modelView = this.modelAnalysis.view(active, state.pinned === null);
    if (active && this.evidence?.view?.revision === active.id && state.pinned === null) {
      const view = state.modelView;
      const draft = view.draft?.revision === active.id ? view.draft.report.business : undefined;
      const current = draft?.tasks.overview ? draft : view.report?.business;
      view.evidenceReport = this.evidence.report(
        current ?? view.fallback?.report.business,
        !current && !!view.fallback,
        this.modelAnalysis.evidenceInput.previous,
      );
    }
    if (!vscode.workspace.isTrusted) state.modelView.automatic = undefined;
    if (state.modelView.liveChanges) {
      state.modelView.liveChanges = { ...state.modelView.liveChanges, scan: this.workspace.tracking };
    }
    if (active && state.architecture) {
      state.architecture.reading = this.modelAnalysis.architectureReading(
        active,
        state.architecture,
        state.modelView,
        state.pinned === null,
      );
      if (state.architecture.history)
        state.architecture.history.storage = this.cache?.historyStatus() ?? "仅当前会话";
      this.rememberCache();
    }
    const progress = this.modelAnalysis.liveProgress();
    state.modelActivity = progress.activity;
    const message = { type: "state", state };
    void this.panel?.webview.postMessage(message);
    if (this.sidebar?.visible) {
      void this.sidebar.webview.postMessage(
        this.paired ? { type: "editorSidebar", summary: sidebarSummary(state, this.editorSection) } : message,
      );
    }
  }

  setModelProfile(profile?: ModelProfile) {
    this.evidence?.cancelReview();
    this.modelAnalysis.setProfile(profile);
  }

  private sourceColumn(surface: Surface) {
    if (surface === "sidebar" && !this.paired) return vscode.ViewColumn.Active;
    return this.panel?.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
  }

  private async openSource(revision: number, ref: SourceRef, surface: Surface, selectRange = false) {
    if (!Number.isSafeInteger(ref?.line) || ref.line < 1 || typeof ref.file !== "string") return;
    const content = this.session.get(revision)?.files[ref.file];
    if (content === undefined) return;
    const current = vscode.Uri.joinPath(this.folder.uri, ref.file);
    let document;
    if (!this.session.get(revision)?.analysis?.project) {
      try {
        const editorDocument = await vscode.workspace.openTextDocument(current);
        if (editorDocument.getText() === content) document = editorDocument;
      } catch {
        // A deleted file is still available in its captured revision.
      }
    }
    document ??= await vscode.workspace.openTextDocument(snapshotUri(revision, ref.file, this.sessionId));
    const line = Math.min(ref.line - 1, document.lineCount - 1);
    const end =
      selectRange && Number.isSafeInteger(ref.endLine)
        ? document.lineAt(Math.max(line, Math.min(ref.endLine - 1, document.lineCount - 1))).range.end
        : new vscode.Position(line, 0);
    await vscode.window.showTextDocument(document, {
      viewColumn: this.sourceColumn(surface),
      preview: true,
      selection: new vscode.Range(new vscode.Position(line, 0), end),
    });
  }

  private async pickDiffFile(revisions: readonly Revision[]) {
    const changes = new Map(
      revisions.flatMap((revision) => revision.changes.map((change) => [change.file, change] as const)),
    );
    const files = revisions.flatMap((revision) => Object.keys(revision.files)).sort();
    const allowed = [...new Set([...changes.keys(), ...files])].filter((file) =>
      revisions.some((revision) => validatedSnapshotDiffPath(revision, file)),
    );
    if (!allowed.length) throw new Error("当前修订没有可供比较的文件。");
    if (allowed.length === 1) return allowed[0];
    const picked = await vscode.window.showQuickPick(
      allowed.map((file) => {
        const change = changes.get(file);
        return {
          label: file,
          description:
            change?.kind === "added"
              ? "新增"
              : change?.kind === "deleted"
                ? "已删除"
                : change
                  ? "已编辑"
                  : undefined,
          file,
        };
      }),
      { placeHolder: "选择要比较的文件" },
    );
    return picked?.file;
  }

  private async openDiff(
    revision: number,
    file: string | undefined,
    surface: Surface,
    base?: number,
    focusLine?: number,
    against: "parent" | "workspace" | "head" | "round" = "parent",
  ) {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("这笔差异所需的快照已不可用。");
    const snapshot = this.session.get(revision);
    if (!snapshot) throw new Error("这笔差异所需的快照已不可用。");
    const round =
      against === "round" && typeof file === "string"
        ? this.session.architectureRoundDiff(revision, file, base)
        : undefined;
    if (against === "round" && !round) {
      void vscode.window.showInformationMessage("对比范围已更新，请从架构图重新打开差异。");
      return;
    }
    const workspaceSide =
      against === "workspace" || against === "head" ? await this.workspace.workspaceForDiff() : undefined;
    const sides = round
      ? [round.base, snapshot]
      : workspaceSide
        ? against === "head"
          ? [workspaceSide]
          : [snapshot, workspaceSide]
        : [snapshot];
    if (file !== undefined && !sides.some((side) => validatedSnapshotDiffPath(side, file!))) return;
    const chosen = file ?? (await this.pickDiffFile(sides));
    if (!chosen) return;
    file = chosen;
    const range = (round?.change ?? snapshot.changes.find((change) => change.file === file))?.ranges[0];
    const requested = focusLine && Number.isSafeInteger(focusLine) ? focusLine : (range?.newStart ?? 1);
    const line = Math.max(0, Math.min(requested, (snapshot.files[file] ?? "").split(/\r?\n/).length) - 1);
    const view = {
      viewColumn: this.sourceColumn(surface),
      preview: true,
      selection: new vscode.Range(line, 0, line, 0),
    };

    if (workspaceSide) {
      const release = this.session.hold(snapshot);
      try {
        const current = workspaceSide;
        if (
          current.inventory?.unavailable.some(
            (item) => item === file || (item.endsWith("/") && file!.startsWith(item)),
          )
        ) {
          throw new Error("当前工作区文件暂时无法读取。");
        }
        const workspaceUri = snapshotUri(current.id, file, this.sessionId);
        const workspaceLabel = "工作区 · " + workspaceHeadLabel(current.git);
        if (against === "workspace") {
          const title = `${path.posix.basename(file)} · ${workspaceLabel} ↔ ${snapshotDiffLabel(snapshot.git, snapshot.id, snapshot.createdAt)}`;
          await vscode.commands.executeCommand(
            "vscode.diff",
            workspaceUri,
            snapshotUri(revision, file, this.sessionId),
            title,
            view,
          );
          return;
        }
        const live = current.git;
        if (!live?.commit) throw new Error("当前工作区没有可比较的 Git 提交。");
        const layout = await resolveGitBlobPath(this.folder.uri.fsPath, file);
        if (!layout) throw new Error("无法在安全范围内定位该文件的 Git 路径。");
        const head = await readGitBlobAtCommit(layout.gitRoot, live.commit, layout.repoPath);
        this.rememberHeadSnapshot(live.commit, file, head);
        const headUri = vscode.Uri.from({
          scheme,
          path: `/${file}`,
          query: `r=0&s=${this.sessionId}&c=${live.commit}`,
        });
        const title = `${path.posix.basename(file)} · HEAD ${live.commit.slice(0, 7)} ↔ ${workspaceLabel}`;
        await vscode.commands.executeCommand("vscode.diff", headUri, workspaceUri, title, view);
      } finally {
        release();
      }
      return;
    }

    const right = snapshot;
    const left = round?.base ?? this.session.get(base ?? right.parent ?? null);
    if (!left || left.id >= right.id) throw new Error("这笔差异所需的快照已不可用。");
    const leftText = left.files[file];
    const rightText = right.files[file];
    if (leftText === undefined && rightText === undefined) throw new Error("这笔差异所需的快照已不可用。");
    const leftLabel = snapshotDiffLabel(left.git, left.id, left.createdAt);
    const rightLabel = snapshotDiffLabel(right.git, right.id, right.createdAt);
    await vscode.commands.executeCommand(
      "vscode.diff",
      snapshotUri(left.id, file, this.sessionId),
      snapshotUri(right.id, file, this.sessionId),
      `${path.posix.basename(file)} · ${leftLabel} ↔ ${rightLabel}`,
      view,
    );
  }

  private scopePreview(message: Extract<ViewMessage, { type: "modelScopePreview" }>, surface: Surface) {
    const webview = surface === "sidebar" ? this.sidebar?.webview : this.panel?.webview;
    const { request, revision } = message;
    const paths = validPathScope(message.paths);
    const snapshot = Number.isSafeInteger(revision) ? this.session.get(revision) : undefined;
    if (!webview || !Number.isSafeInteger(request)) return;
    const offset = Number.isSafeInteger(message.offset) && message.offset! >= 0 ? message.offset : 0;
    const query = typeof message.query === "string" ? message.query.slice(0, 200) : undefined;
    const preview =
      snapshot && paths
        ? previewScope(snapshot, message.scope === "all" ? "all" : "product", paths, { offset, query })
        : undefined;
    void webview.postMessage({
      type: "modelScopePreview",
      request,
      preview,
      error: preview ? undefined : paths ? "这个源码修订已不可用。" : "分析范围包含无效路径。",
    });
  }

  private scopeBrowse(message: Extract<ViewMessage, { type: "modelScopeBrowse" }>, surface: Surface) {
    const webview = surface === "sidebar" ? this.sidebar?.webview : this.panel?.webview;
    const { request, revision } = message;
    if (!webview || !Number.isSafeInteger(request)) return;
    const paths = validPathScope(message.paths);
    const directory =
      message.directory === undefined || message.directory === "" ? "" : normalizeScopePath(message.directory);
    const snapshot = Number.isSafeInteger(revision) ? this.session.get(revision) : undefined;
    const offset = Number.isSafeInteger(message.offset) && message.offset! >= 0 ? message.offset : 0;
    const listing =
      snapshot && paths && directory !== undefined
        ? browseScope(snapshot, message.scope === "all" ? "all" : "product", paths, directory, offset)
        : undefined;
    void webview.postMessage({
      type: "modelScopeBrowse",
      request,
      listing,
      error: listing ? undefined : snapshot ? "目录或分析范围无效。" : "这个源码修订已不可用。",
    });
  }

  private async handle(message: ViewMessage, surface: Surface) {
    switch (message?.type) {
      case "architectureDesign": {
        const view = surface === "sidebar" ? this.sidebar?.webview : this.panel?.webview;
        if (!view || typeof message.request !== "string") break;
        const root = this.folder.uri.fsPath;
        const reply = (value?: unknown, error?: string) =>
          view.postMessage({ type: "architectureDesignResult", request: message.request, value, error });
        try {
          if (message.action === "reviews") {
            if (message.patch && !vscode.workspace.isTrusted) throw Error("请信任工作区后再保存查看记录。");
            void reply(reviews(root, message.patch));
            break;
          }
          if (message.action === "read") {
            void reply(readDesign(root));
            break;
          }
          if (!vscode.workspace.isTrusted) throw Error("请先信任工作区，再修改或导入架构定义。");
          const filters = { "FlowCarto 项目定义": ["json"] };
          if (message.action === "save") {
            void reply(saveDesign(root, message.revision ?? "", parseDesign(message.design)));
          } else if (message.action === "export") {
            const uri = await vscode.window.showSaveDialog({
              filters,
              defaultUri: vscode.Uri.joinPath(this.folder.uri, "flowcarto.design.json"),
            });
            if (uri)
              await vscode.workspace.fs.writeFile(
                uri,
                Buffer.from(JSON.stringify(parseDesign(message.design), null, 2) + "\n", "utf8"),
              );
            void reply();
          } else if (message.action === "import") {
            const [uri] = (await vscode.window.showOpenDialog({ filters, canSelectMany: false })) ?? [];
            if (!uri) {
              void reply();
              break;
            }
            if ((await vscode.workspace.fs.stat(uri)).size > 524288) throw Error("定义文件不能超过 512 KiB。");
            void reply(
              parseDesign(JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8"))),
            );
          }
        } catch (e) {
          void reply(undefined, e instanceof Error ? e.message : "架构定义操作失败。");
        }
        break;
      }
      case "layoutReport": {
        const layout = readLayoutReport(message.report);
        if (layout)
          this.diagnostics.record({
            stage: "business-layout",
            outcome: "ready",
            revision: this.session.current()?.id,
            elapsedMs: layout.elapsedMs,
            layout,
          });
        break;
      }
      case "openEditor":
        if (surface === "sidebar" && (message.tab === "architecture" || message.tab === "settings"))
          await this.open(message.tab);
        break;
      case "modelConfigure":
        await vscode.commands.executeCommand("logicWorkbench.configureModel");
        break;
      case "modelTab":
        if (surface === "editor" && (message.section === "architecture" || message.section === "settings")) {
          this.editorSection = message.section;
        }
        this.showModel(surface, message.open === true);
        break;
      case "workbenchTheme":
        if (isTheme(message.theme)) {
          const update = { type: "workbenchTheme", theme: message.theme };
          void this.panel?.webview.postMessage(update);
          void this.sidebar?.webview.postMessage(update);
          await this.context.globalState.update("workbenchTheme", message.theme);
        }
        break;
      case "projectLogic":
        if (
          message.action === "stop" ||
          this.session.isLive ||
          (message.action === "expand" && message.revision === this.session.active()?.id)
        )
          this.modelAnalysis.projectLogic(message);
        break;
      case "architectureReading":
        if (message.action === "stop" || this.session.isLive) this.modelAnalysis.readArchitecture(message);
        break;
      case "modelRun": {
        const paths = validPathScope(message.paths);
        if (
          paths &&
          message.projectOverview &&
          this.session.current()?.id === message.revision &&
          this.modelAnalysis.view(this.session.current()).target === message.target
        )
          void this.context.workspaceState?.update(this.autoKey + ".selection", { scope: message.scope, paths });
        if (paths)
          await this.modelAnalysis.run(
            this.session.get(message.revision),
            message.target,
            message.focus,
            message.scope === "all" ? "all" : "product",
            message.resume === true,
            paths,
            message.projectOverview === true ? "business" : false,
          );
        break;
      }
      case "modelScopePreview":
        this.scopePreview(message, surface);
        break;
      case "modelScopeBrowse":
        this.scopeBrowse(message, surface);
        break;
      case "modelFocusDismiss":
        this.modelAnalysis.dismissFocus();
        break;
      case "modelScopeDecision":
        if (
          Number.isSafeInteger(message.revision) &&
          typeof message.file === "string" &&
          message.file.length <= 4096
        ) {
          this.modelAnalysis.resolveScope(
            this.session.get(message.revision),
            message.file,
            message.allow === true,
          );
        }
        break;
      case "modelCancel":
        this.modelAnalysis.cancelGeneration();
        break;
      case "decisionReview":
        if (this.session.isLive && vscode.workspace.isTrusted && this.session.current()?.id === message.revision) {
          if (typeof message.key === "number") this.evidence?.page(message.revision, message.key);
          else
            void this.evidence?.supplement(
              message.revision,
              message.key,
              this.modelAnalysis.reviewProfile(message.target),
            );
        }
        break;
      case "fullChangeSource":
        if (this.session.isLive && vscode.workspace.isTrusted)
          this.modelAnalysis.setFullSource(message.enabled === true, message.target);
        break;
      case "modelAuto": {
        const paths = validPathScope(message.paths);
        if (
          !paths ||
          !this.session.isLive ||
          !vscode.workspace.isTrusted ||
          this.modelAnalysis.view(this.session.current()).target !== message.target
        )
          break;
        const selection: ModelScopeSelection = { scope: message.scope === "all" ? "all" : "product", paths };
        this.modelAnalysis.setAuto(message.enable === true, selection);
        this.publish();
        await this.context.workspaceState?.update(this.autoKey + ".selection", selection);
        await this.context.workspaceState?.update(this.autoKey, message.enable === true);
        break;
      }
      case "modelFollow":
        if (!message.enable || this.session.current()?.id === message.revision)
          this.modelAnalysis.follow(
            message.enable === true,
            message.target,
            message.projectOverview === true ? "business" : false,
          );
        break;
      case "ready":
        if (surface === "editor") this.editorReady = true;
        this.publish();
        if (surface === "editor") this.focusEditorTab();
        break;
      case "history":
        this.workspace.selectRevision(message.revision);
        break;
      case "live":
        this.workspace.selectRevision(null);
        break;
      case "compareArchitecture":
        if (!this.session.compareArchitecture(message.revision, message.base, message.end)) {
          void vscode.window.showInformationMessage("修订已更新或索引未完成，请重新选择两个可核对的修订。");
        }
        this.publish();
        break;
      case "startArchitectureRound":
        if (!this.session.startArchitectureRound(message.revision)) {
          void vscode.window.showInformationMessage("请回到最新结构，等索引完成后再开始本轮。");
        } else {
          const active = this.session.current();
          if (active) this.modelAnalysis.startChangeRound(active);
        }
        this.publish();
        break;
      case "source":
        await this.openSource(message.revision, message.ref, surface, message.selectRange);
        break;
      case "diff":
        await this.openDiff(message.revision, message.file, surface, message.base, message.line, message.against);
        break;
      case "rescan":
        this.notice = undefined;
        await this.workspace.rescan();
        break;
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.modelAnalysis.stop(true);
    this.rememberCache();
    void this.flushCache();
    for (const release of this.modelRevisions.values()) release();
    this.modelRevisions.clear();
    this.evidence?.dispose();
    this.workspace.dispose();
    this.panel?.dispose();
  }
}

export async function activate(context: vscode.ExtensionContext) {
  const scanChannel = vscode.window.createOutputChannel("FlowCarto · 扫描诊断");
  const diagnostics = new ScanDiagnostics(scanChannel);
  setCliWorkspaceTrust(() => vscode.workspace.isTrusted);
  // Reuse the packaged TypeScript parser. Load it only when opening source detail.
  const parserPath = vscode.Uri.joinPath(context.extensionUri, "dist", "script-structure.cjs").fsPath;
  useScriptBlocks((file, text) => require(parserPath).scriptBlocks(file, text));
  let project: Workbench | undefined;
  flushOnDeactivate = async () => {
    project?.dispose();
    await project?.flushCache();
  };
  let sidebar: vscode.WebviewView | undefined;
  let profile = await readModelProfile(context.secrets).catch(() => undefined);
  let profileRead = 0;

  function applyProfile(value?: ModelProfile) {
    profile = value;
    project?.setModelProfile(value);
  }

  const reloadProfile = async () => {
    const sequence = ++profileRead;
    const selected = await readModelProfile(context.secrets);
    if (sequence === profileRead) applyProfile(selected);
  };

  function localFolders() {
    return vscode.workspace.workspaceFolders?.filter((folder) => folder.uri.scheme === "file") ?? [];
  }

  function connectProject(folder: vscode.WorkspaceFolder) {
    if (!project?.matches(folder)) {
      project?.dispose();
      project = new Workbench(context, folder, settings, diagnostics, profile);
    }
    project.setSidebar(sidebar);
    return project;
  }

  async function chooseFolder(folders: readonly vscode.WorkspaceFolder[]) {
    if (folders.length < 2) return folders[0];
    const choices = folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder }));
    const selected = await vscode.window.showQuickPick(choices, { placeHolder: "选择要分析的项目文件夹" });
    return selected?.folder;
  }

  function refreshSidebar() {
    if (!sidebar?.visible) {
      project?.setSidebar(sidebar);
      return;
    }
    const folders = localFolders();
    const active = vscode.window.activeTextEditor?.document.uri;
    const activeFolder = active && vscode.workspace.getWorkspaceFolder(active);
    const folder =
      folders.find((item) => project?.matches(item)) ??
      (folders.length === 1
        ? folders[0]
        : folders.find((item) => item.uri.toString() === activeFolder?.uri.toString()));
    if (folder) connectProject(folder);
    else void sidebar.webview.postMessage({ type: "selectWorkspace", hasFolders: folders.length > 0 });
  }

  const shared = new SharedCanvases(context);
  context.subscriptions.push(shared);
  let sharedSide: vscode.Disposable | undefined;
  let sharedView: vscode.WebviewView | undefined;
  let sideFolder: vscode.WorkspaceFolder | undefined;
  let sideGeneration = 0;
  async function refreshShared(folder?: vscode.WorkspaceFolder) {
    const view = sharedView;
    if (!view) return;
    const generation = ++sideGeneration;
    sharedSide?.dispose();
    sharedSide = undefined;
    sideFolder = folder;
    if (!folder) {
      view.webview.html = "<p>请通过顶部的 FlowCarto 按钮选择项目文件夹。</p>";
      return;
    }
    view.webview.html = "<p>正在连接项目画布…</p>";
    try {
      const connection = await shared.attach(folder, view.webview, {
        surface: "sidebar",
        onDidChangeVisibility: view.onDidChangeVisibility,
        current: () => sharedView === view && generation === sideGeneration,
      });
      if (generation === sideGeneration) sharedSide = connection;
      else connection?.dispose();
    } catch {
      if (generation === sideGeneration)
        view.webview.html = "<p>无法启动共享画布。可通过命令面板打开 FlowCarto 编辑器工具。</p>";
    }
  }
  async function open(settings = false, tools = false) {
    const folders = localFolders();
    if (!folders.length) {
      void vscode.window.showInformationMessage("请在 VS Code 通过「文件 → 打开文件夹」打开本地项目目录。");
      return;
    }
    const folder =
      folders.find((item) => item.uri.toString() === sideFolder?.uri.toString()) ??
      folders.find((item) => project?.matches(item)) ??
      (await chooseFolder(folders));
    if (!folder) return;
    if (!tools && sharedAvailable(context)) {
      if (sharedView && !sideFolder) void refreshShared(folder);
      await shared.open(folder, settings);
    } else await connectProject(folder).open(settings ? "settings" : undefined);
  }

  async function selectProjectFolder() {
    const folders = localFolders();
    if (!folders.length) {
      await vscode.commands.executeCommand("vscode.openFolder");
      return;
    }
    const folder = await chooseFolder(folders);
    if (folder) {
      if (sharedView) await refreshShared(folder);
      else if (sharedAvailable(context)) await shared.open(folder);
      else connectProject(folder);
    }
  }

  const safely = (action: () => Thenable<unknown> | Promise<unknown>) => async () => {
    try {
      await action();
    } catch (error) {
      void vscode.window.showErrorMessage(errorText(error));
    }
  };

  const settings = new ModelSettingsEditor(
    context.secrets,
    (webview) => renderWorkbench(context, webview, "settings"),
    reloadProfile,
  );
  context.subscriptions.push(
    scanChannel,
    vscode.commands.registerCommand(
      "logicWorkbench.exportAnalysis",
      safely(async () => {
        if (!project) throw new Error("请先打开项目逻辑图。");
        await project.exportAnalysis();
      }),
    ),
    vscode.commands.registerCommand(
      "logicWorkbench.clearAnalysisCache",
      safely(async () => {
        const folders = localFolders();
        const folder = folders.find((item) => project?.matches(item)) ?? (await chooseFolder(folders));
        if (!folder) return;
        await connectProject(folder).clearCache();
        void vscode.window.setStatusBarMessage("此项目的本地分析缓存已清除", 2400);
      }),
    ),
    vscode.commands.registerCommand(
      "logicWorkbench.exportScanDiagnostics",
      safely(async () => {
        const target = await vscode.window.showSaveDialog({
          title: "导出最近的扫描诊断",
          saveLabel: "导出",
          filters: { "JSON Lines": ["jsonl"] },
        });
        if (target) await vscode.workspace.fs.writeFile(target, Buffer.from(diagnostics.exportText(), "utf8"));
      }),
    ),
    settings,
    vscode.window.registerWebviewViewProvider(
      sidebarId,
      {
        async resolveWebviewView(view) {
          if (sharedAvailable(context)) {
            sharedView = view;
            view.onDidDispose(() => {
              if (sharedView !== view) return;
              sharedView = undefined;
              sideGeneration++;
              sharedSide?.dispose();
              sharedSide = undefined;
            });
            const folders = localFolders();
            const active = vscode.window.activeTextEditor?.document.uri;
            const selected = active && vscode.workspace.getWorkspaceFolder(active);
            await refreshShared(
              folders.find((f) => f.uri.toString() === sideFolder?.uri.toString()) ??
                (folders.length === 1
                  ? folders[0]
                  : folders.find((f) => f.uri.toString() === selected?.uri.toString())),
            );
            return;
          }
          sidebar = view;
          const messages = view.webview.onDidReceiveMessage(async (message: ViewMessage) => {
            if (sidebar !== view) return;
            if (message?.type === "ready") refreshSidebar();
            else if (message?.type === "modelConfigure" && !project) await safely(() => settings.open())();
            else if (message?.type === "selectWorkspace") await safely(selectProjectFolder)();
            else await project?.receive(message, "sidebar");
          });
          const visibility = view.onDidChangeVisibility(() => {
            if (sidebar === view) refreshSidebar();
          });
          view.onDidDispose(() => {
            messages.dispose();
            visibility.dispose();
            if (sidebar !== view) return;
            sidebar = undefined;
            project?.setSidebar(undefined);
          });
          await renderWorkbench(context, view.webview, "sidebar");
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand(
      "logicWorkbench.configureModel",
      safely(() =>
        sharedAvailable(context) && localFolders().length
          ? open(true)
          : project
            ? project.open("settings")
            : settings.open(),
      ),
    ),
    vscode.commands.registerCommand(
      "logicWorkbench.clearModel",
      safely(async () => {
        await context.secrets.delete(modelSecret);
        await context.secrets.delete(backendSecret);
        await reloadProfile();
        await settings.cleared();
        void vscode.window.setStatusBarMessage("分析模型配置已清除", 2400);
      }),
    ),
    context.secrets.onDidChange((event) => {
      if (event.key === modelSecret || event.key === backendSecret)
        void reloadProfile().catch(() => applyProfile(undefined));
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      settings.refresh();
      project?.setSidebar(sidebar);
    }),
    vscode.commands.registerCommand(
      "logicWorkbench.open",
      safely(() => open()),
    ),
    vscode.commands.registerCommand(
      "logicWorkbench.editorTools",
      safely(() => open(false, true)),
    ),
    vscode.commands.registerCommand("logicWorkbench.selectProjectFolder", safely(selectProjectFolder)),
    vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: (uri) => project?.snapshotContent(uri) ?? "",
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (sharedView && !localFolders().some((f) => f.uri.toString() === sideFolder?.uri.toString()))
        void refreshShared(localFolders().length === 1 ? localFolders()[0] : undefined);
      if (!localFolders().some((folder) => project?.matches(folder))) {
        project?.dispose();
        project = undefined;
      }
      refreshSidebar();
    }),
    {
      dispose: () => {
        sharedSide?.dispose();
        project?.dispose();
      },
    },
  );
}

export async function deactivate() {
  await flushOnDeactivate?.();
  flushOnDeactivate = undefined;
}
