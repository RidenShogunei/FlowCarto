import * as vscode from "vscode";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { endpoint } from "./projectRuntime";

const run = promisify(execFile);
const script = (context: vscode.ExtensionContext) => join(context.extensionPath, "dist", "canvas", "canvas.cjs");
export function sharedAvailable(context: vscode.ExtensionContext) {
  return vscode.workspace.isTrusted && !!context.extensionPath && existsSync(script(context));
}

type Request = { id: number; type: string; path?: string; method?: "GET" | "POST"; body?: string };
const routes =
  /^\/(?:updates\?since=-?\d+|(?:file|evidence)\?[^#\r\n]+|settings|design|reviews|stop|business\/(?:retry|clear|review|next|all|enable|pause|source\/(?:full|filtered)|round\/\d+|decision\/\d+\/[a-f0-9]+))$/;

export async function startCanvas(runtime: string, root: string) {
  const { stdout } = await run(process.execPath, [runtime, root, "--start"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    timeout: 120000,
    encoding: "utf8",
  });
  return endpoint(stdout.trim());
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
    private tools: () => void,
  ) {
    this.listener = webview.onDidReceiveMessage((m: Request) => this.receive(m));
  }
  dispose() {
    this.disposed = true;
    this.listener.dispose();
    for (const op of this.active.values()) op.abort();
    this.active.clear();
  }
  async receive(m: Request) {
    if (this.disposed || !m) return;
    if (m.type === "editorTools") {
      if (this.allowed()) this.tools();
      return;
    }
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

export function renderShared(context: vscode.ExtensionContext, webview: vscode.Webview, settings = false) {
  const assets = vscode.Uri.joinPath(context.extensionUri, "dist", "canvas");
  const media = vscode.Uri.joinPath(context.extensionUri, "media");
  const link = (dir: vscode.Uri, file: string) => webview.asWebviewUri(vscode.Uri.joinPath(dir, file)).toString();
  const nonce = randomUUID();
  webview.options = { enableScripts: true, localResourceRoots: [assets, media] };
  webview.html = `<!doctype html><html lang="zh-CN" data-workbench-theme="paper"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}'">
    <link rel="stylesheet" href="${link(assets, "viewer.css")}"></head>
    <body data-shared="true" data-icon="${link(media, "flowcarto.png")}" data-settings="${settings}"><div id="root">正在连接项目画布…</div>
    <script nonce="${nonce}" src="${link(assets, "viewer.js")}"></script></body></html>`;
}

export class SharedCanvases {
  private panels = new Map<string, vscode.WebviewPanel>();
  private pending = new Map<string, Promise<URL>>();
  constructor(
    private context: vscode.ExtensionContext,
    private tools: (folder: vscode.WorkspaceFolder) => void,
  ) {}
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
  async attach(folder: vscode.WorkspaceFolder, webview: vscode.Webview, settings = false, current = () => true) {
    if (!this.allowed(folder)) return;
    const url = await this.connect(folder);
    if (!this.allowed(folder) || !current()) return;
    const bridge = new CanvasBridge(
      webview,
      url,
      () => this.allowed(folder) && current(),
      () => this.tools(folder),
    );
    renderShared(this.context, webview, settings);
    return bridge;
  }
  async open(folder: vscode.WorkspaceFolder, settings = false) {
    const key = folder.uri.toString();
    const old = this.panels.get(key);
    if (old) {
      old.reveal(undefined, false);
      if (settings) await old.webview.postMessage({ type: "canvasSettings" });
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "flowcarto.shared",
      "FlowCarto · " + folder.name,
      vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One,
      { retainContextWhenHidden: true },
    );
    this.panels.set(key, panel);
    let bridge: CanvasBridge | undefined;
    panel.onDidDispose(() => {
      bridge?.dispose();
      this.panels.delete(key);
    });
    try {
      bridge = await this.attach(folder, panel.webview, settings, () => this.panels.get(key) === panel);
    } catch (e) {
      panel.dispose();
      throw e;
    }
  }
  dispose() {
    for (const panel of this.panels.values()) panel.dispose();
  }
}
