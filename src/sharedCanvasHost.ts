import * as vscode from "vscode";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { validDestination, type CanvasDestination, type CanvasOutline } from "./canvasNavigation";
import { endpoint } from "./projectRuntime";
import { isTheme, type Theme } from "./workbenchThemes";

const run = promisify(execFile);
const script = (context: vscode.ExtensionContext) => join(context.extensionPath, "dist", "canvas", "canvas.cjs");
export function sharedAvailable(context: vscode.ExtensionContext) {
  return vscode.workspace.isTrusted && !!context.extensionPath && existsSync(script(context));
}

type CanvasAction =
  | { type: "openCanvas" | "sidebarReady" }
  | { type: "canvasSource"; file: string; revision: number; line: number }
  | { type: "canvasOutline"; outline?: CanvasOutline }
  | { type: "canvasNavigate"; target: CanvasDestination }
  | { type: "workbenchTheme"; theme: unknown };
type MainPanel = { view: vscode.WebviewPanel; attached: boolean; outline?: CanvasOutline };
type Request = {
  id: number;
  type: "canvasRequest" | "canvasAbort";
  path?: string;
  method?: "GET" | "POST";
  body?: string;
};
const routes =
  /^\/(?:updates\?since=-?\d+|(?:file|evidence)\?[^#\r\n]+|settings|design|reviews|stop|business\/(?:retry|rescan|clear|review|next|all|enable|pause|source\/(?:full|filtered)|round\/\d+|decision\/\d+\/[a-f0-9]+))$/;

export async function startCanvas(runtime: string, root: string) {
  const { stdout } = await run(process.execPath, [runtime, root, "--start"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    timeout: 180000,
    encoding: "utf8",
  });
  return endpoint(stdout.trim());
}

// A webview path alone cannot authorize opening a document. Check the indexed
// revision on the same authenticated service and reject links leaving the root.
async function openCanvasSource(
  folder: vscode.WorkspaceFolder,
  url: URL,
  { file, revision, line }: Extract<CanvasAction, { type: "canvasSource" }>,
  column: vscode.ViewColumn,
  allowed: () => boolean,
) {
  if (
    typeof file !== "string" ||
    !file ||
    /[:\\\x00]/.test(file) ||
    file.split("/").some((part) => !part || part === "." || part === "..") ||
    !Number.isSafeInteger(revision) ||
    !Number.isSafeInteger(line) ||
    line < 1
  )
    return;
  const response = await fetch(url.origin + "/file?" + new URLSearchParams({ file, revision: String(revision) }), {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: "Bearer " + url.hash.slice(1) },
  });
  const text = response.ok ? (await response.json()).current : undefined;
  if (typeof text !== "string") throw Error("文件或修订已变化，请在画布里重新定位。");
  const uri = vscode.Uri.joinPath(folder.uri, file);
  const local = relative(await realpath(folder.uri.fsPath), await realpath(uri.fsPath));
  if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep) || !allowed()) return;
  const document = await vscode.workspace.openTextDocument(uri);
  const normalize = (s: string) => s.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (line > document.lineCount || normalize(document.getText()) !== normalize(text))
    throw Error("编辑器内容与当前画布不同，请在画布中核对该修订的源码。");
  const pos = new vscode.Position(line - 1, 0);
  if (allowed())
    await vscode.window.showTextDocument(document, {
      viewColumn: column,
      preview: true,
      selection: new vscode.Range(pos, pos),
    });
}

// Same bundle as Codex. Keep the token and access to loopback on the host.
// Restrict the relay to this project's API, even if the webview sends bad input.
export class CanvasBridge {
  private active = new Map<number, AbortController>();
  private listener: vscode.Disposable;
  private disposed = false;
  constructor(
    private webview: vscode.Webview,
    private url: URL,
    private allowed: () => boolean,
    private action?: (message: CanvasAction) => Promise<void>,
  ) {
    this.listener = webview.onDidReceiveMessage((m: Request) => this.receive(m));
  }
  dispose() {
    this.disposed = true;
    this.listener.dispose();
    for (const op of this.active.values()) op.abort();
    this.active.clear();
  }
  async receive(m: Request | CanvasAction) {
    if (this.disposed || !m) return;
    if (
      m.type === "openCanvas" ||
      m.type === "sidebarReady" ||
      m.type === "canvasSource" ||
      m.type === "canvasOutline" ||
      m.type === "canvasNavigate" ||
      (m.type === "workbenchTheme" && "theme" in m)
    ) {
      if (this.allowed()) await this.action?.(m);
      return;
    }
    if (!("id" in m)) return;
    const { id, path, method, body } = m;
    if (!Number.isSafeInteger(id)) return;
    if (m.type === "canvasAbort") {
      this.active.get(id)?.abort();
      return;
    }
    if (m.type !== "canvasRequest" || this.active.has(id)) return;
    const send = (reply: object) => this.webview.postMessage({ type: "canvasReply", id, ...reply });
    if (
      !this.allowed() ||
      typeof path !== "string" ||
      !routes.test(path) ||
      path.length > 32768 ||
      (method !== "POST" && method !== "GET") ||
      (body !== undefined && (typeof body !== "string" || body.length > 1048576))
    ) {
      await send({ error: "请求超出当前项目范围" });
      return;
    }
    const op = new AbortController();
    this.active.set(id, op);
    try {
      const response = await fetch(this.url.origin + path, {
        method,
        body,
        signal: op.signal,
        redirect: "error",
        headers: { Authorization: "Bearer " + this.url.hash.slice(1), "Content-Type": "application/json" },
      });
      await send({ status: response.status });
      if (response.body) {
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (this.disposed || !this.allowed() || !(await send({ chunk: chunk.value }))) {
            op.abort();
            return;
          }
        }
      }
      await send({ end: true });
    } catch {
      if (!op.signal.aborted && !this.disposed) await send({ error: "本地画布连接已断开" });
    } finally {
      this.active.delete(id);
    }
  }
}

type CanvasOptions = {
  surface: "sidebar" | "editor";
  settings?: boolean;
  current: () => boolean;
  onDidChangeVisibility?: vscode.Event<void>;
};
const themeKey = "flowcarto.canvasTheme";

function renderShared(
  context: vscode.ExtensionContext,
  webview: vscode.Webview,
  { surface, settings = false }: CanvasOptions,
  theme: Theme,
) {
  const assets = vscode.Uri.joinPath(context.extensionUri, "dist", "canvas");
  const media = vscode.Uri.joinPath(context.extensionUri, "media");
  const link = (dir: vscode.Uri, file: string) => webview.asWebviewUri(vscode.Uri.joinPath(dir, file)).toString();
  const nonce = randomUUID();
  webview.options = { enableScripts: true, localResourceRoots: [assets, media] };
  webview.html = `<!doctype html><html lang="zh-CN" data-workbench-theme="${theme}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}'">
    <link rel="stylesheet" href="${link(assets, "viewer.css")}"></head>
    <body data-shared="true" data-surface="${surface}" data-icon="${link(media, "flowcarto.png")}" data-settings="${settings}"><div id="root">正在连接项目画布…</div>
    <script nonce="${nonce}" src="${link(assets, "viewer.js")}"></script></body></html>`;
}

export class SharedCanvases {
  private panels = new Map<string, MainPanel>();
  private pending = new Map<string, Promise<URL>>();
  private sidebars = new Map<string, vscode.Webview>();
  private views = new Set<vscode.Webview>();
  private theme: Theme;
  constructor(private context: vscode.ExtensionContext) {
    const theme = context.globalState?.get(themeKey);
    this.theme = isTheme(theme) ? theme : "paper";
  }
  private connect(folder: vscode.WorkspaceFolder) {
    const key = folder.uri.toString();
    let promise = this.pending.get(key);
    if (!promise) {
      promise = startCanvas(script(this.context), folder.uri.fsPath).finally(() => this.pending.delete(key));
      this.pending.set(key, promise);
    }
    return promise;
  }
  private allowed(folder: vscode.WorkspaceFolder) {
    return (
      vscode.workspace.isTrusted &&
      !!vscode.workspace.workspaceFolders?.some((f) => f.uri.toString() === folder.uri.toString())
    );
  }
  private async syncSidebar(key: string) {
    const view = this.sidebars.get(key);
    const panel = this.panels.get(key);
    if (!view) return;
    const visible = panel?.attached === true && panel.view.visible;
    await view.postMessage({
      type: "mainCanvasVisible",
      visible,
      ...(visible && panel.outline ? { outline: panel.outline } : {}),
    });
  }
  async attach(folder: vscode.WorkspaceFolder, webview: vscode.Webview, options: CanvasOptions) {
    const { current, surface } = options;
    const key = folder.uri.toString();
    if (!this.allowed(folder)) return;
    const url = await this.connect(folder);
    if (!this.allowed(folder) || !current()) return;
    const bridge = new CanvasBridge(
      webview,
      url,
      () => this.allowed(folder) && current(),
      async (message) => {
        try {
          if (message.type === "canvasSource")
            await openCanvasSource(
              folder,
              url,
              message,
              surface === "editor" ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
              () => this.allowed(folder) && current(),
            );
          const main = this.panels.get(key);
          if (surface === "editor" && main?.view.webview === webview && message.type === "canvasOutline") {
            main.outline = message.outline;
            if (main.view.visible) await this.syncSidebar(key);
          }
          if (surface === "sidebar") {
            if (
              message.type === "canvasNavigate" &&
              main?.attached &&
              main.view.visible &&
              main.outline &&
              validDestination(main.outline, message.target)
            )
              await main.view.webview.postMessage({ type: "canvasNavigate", target: message.target });
            if (message.type === "sidebarReady") await this.syncSidebar(key);
            if (message.type === "openCanvas") await this.open(folder);
          }
          if (message.type === "workbenchTheme" && isTheme(message.theme)) {
            this.theme = message.theme;
            for (const view of this.views)
              if (view !== webview) void view.postMessage({ type: "workbenchTheme", theme: this.theme });
            await this.context.globalState.update(themeKey, this.theme);
          }
        } catch (error) {
          void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        }
      },
    );
    this.views.add(webview);
    if (surface === "sidebar") this.sidebars.set(key, webview);
    const visibility = options.onDidChangeVisibility?.(() => void this.syncSidebar(key));
    renderShared(this.context, webview, options, this.theme);
    return {
      dispose: () => {
        visibility?.dispose();
        bridge.dispose();
        this.views.delete(webview);
        if (this.sidebars.get(key) === webview) this.sidebars.delete(key);
      },
    };
  }
  async open(folder: vscode.WorkspaceFolder, settings = false) {
    const key = folder.uri.toString();
    const old = this.panels.get(key)?.view;
    if (old) {
      old.reveal(undefined, false);
      if (settings) await old.webview.postMessage({ type: "canvasSettings" });
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "flowcarto.shared",
      "FlowCarto · 项目画布 · " + folder.name,
      vscode.ViewColumn.Active,
      { retainContextWhenHidden: true },
    );
    const entry = { view: panel, attached: false };
    this.panels.set(key, entry);
    let bridge: vscode.Disposable | undefined;
    const visibility = panel.onDidChangeViewState(() => {
      if (bridge) void this.syncSidebar(key);
    });
    panel.onDidDispose(() => {
      visibility.dispose();
      bridge?.dispose();
      this.panels.delete(key);
      void this.syncSidebar(key);
    });
    try {
      bridge = await this.attach(folder, panel.webview, {
        surface: "editor",
        settings,
        current: () => this.panels.get(key) === entry,
      });
      entry.attached = !!bridge;
      if (bridge) await this.syncSidebar(key);
    } catch (e) {
      panel.dispose();
      throw e;
    }
  }
  dispose() {
    for (const { view } of this.panels.values()) view.dispose();
  }
}
