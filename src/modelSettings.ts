import * as vscode from "vscode";
import {
  CliModelRejectedError,
  cliProfileFromDraft,
  inspectCliCandidates,
  inspectLocalCli,
  listLocalCliModels,
} from "./codexCli";
import { isAdditionalCli } from "./cliAdapters";
import { cliProvider, cliProviders, type CliProvider } from "./cliProviders";
import {
  endpointFor,
  probeCapabilities,
  probeModel,
  profileFromDraft,
  type ApiProfile,
  type ModelProfile,
} from "./modelApi";
import type {
  AnalysisBackend,
  CliCandidate,
  ModelSettingsMessage,
  ModelSettingsReply,
} from "./modelSettingsProtocol";
import { ModelRequest } from "./modelProgress";

export const modelSecret = "logicWorkbench.modelProfile.v1";
// Absent for settings saved before the CLI backend existed, which keeps them on the API backend.
export const backendSecret = "logicWorkbench.analysisBackend.v1";

interface BackendChoice {
  backend: AnalysisBackend;
  cli?: { path: string; model: string; provider?: CliProvider };
}

async function readApiProfile(secrets: vscode.SecretStorage): Promise<ApiProfile | undefined> {
  const value = await secrets.get(modelSecret);
  if (!value) return undefined;
  try {
    const data = JSON.parse(value);
    if (typeof data?.model !== "string" || !data.model.trim() || typeof data.key !== "string") return undefined;
    return { endpoint: endpointFor(data.endpoint), model: data.model, key: data.key };
  } catch {
    return undefined;
  }
}

async function readBackend(secrets: vscode.SecretStorage): Promise<BackendChoice> {
  try {
    const data = JSON.parse((await secrets.get(backendSecret)) ?? "null");
    const cli =
      typeof data?.cli?.path === "string" && typeof data.cli.model === "string"
        ? { path: data.cli.path, model: data.cli.model, provider: cliProvider(data.cli.provider) }
        : undefined;
    return { backend: data?.backend === "cli" && cli ? "cli" : "api", cli };
  } catch {
    return { backend: "api" };
  }
}

export async function readModelProfile(secrets: vscode.SecretStorage): Promise<ModelProfile | undefined> {
  const choice = await readBackend(secrets);
  if (choice.backend === "cli" && choice.cli) {
    try {
      return cliProfileFromDraft(choice.cli);
    } catch {
      return undefined;
    }
  }
  return readApiProfile(secrets);
}

interface SettingsSurface {
  testing?: ModelRequest;
  discovering?: AbortController;
  listingModels?: AbortController;
  inspecting?: AbortController;
  rejectedModels?: Map<string, string>;
  subscription?: vscode.Disposable;
}

function pythonPath() {
  return vscode.workspace.getConfiguration("logicWorkbench").get<string>("pythonPath") || "python";
}

const settingsMessages = new Set([
  "modelSettingsReady",
  "modelSettingsApply",
  "modelSettingsCancel",
  "pythonSettingsSave",
  "cliSettingsApply",
  "cliSettingsDiscover",
  "cliSettingsListModels",
  "cliSettingsBrowse",
]);

export class ModelSettingsEditor implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private readonly surfaces = new Map<vscode.Webview, SettingsSurface>();
  private saving = false;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly render: (webview: vscode.Webview) => Promise<void>,
    private readonly saved: () => Promise<void>,
  ) {}

  connect(webview: vscode.Webview): vscode.Disposable {
    const surface: SettingsSurface = {};
    this.surfaces.set(webview, surface);
    const detach = () => {
      surface.testing?.cancel();
      surface.discovering?.abort();
      surface.listingModels?.abort();
      surface.inspecting?.abort();
      surface.subscription?.dispose();
      this.surfaces.delete(webview);
    };
    surface.subscription = webview.onDidReceiveMessage((message: ModelSettingsMessage) => {
      if (settingsMessages.has(message?.type)) void this.receive(webview, surface, message);
    });
    return { dispose: detach };
  }

  async open() {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "logicWorkbench.modelSettings",
      "分析模型设置",
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this.panel = panel;
    const settings = this.connect(panel.webview);
    panel.onDidDispose(() => {
      settings.dispose();
      if (this.panel === panel) this.panel = undefined;
    });
    try {
      await this.render(panel.webview);
    } catch (error) {
      panel.dispose();
      throw error;
    }
  }

  private post(webview: vscode.Webview, reply: ModelSettingsReply) {
    if (this.surfaces.has(webview)) void webview.postMessage(reply);
  }

  private async state(webview: vscode.Webview) {
    const [profile, choice] = await Promise.all([
      readApiProfile(this.secrets).catch(() => undefined),
      readBackend(this.secrets).catch((): BackendChoice => ({ backend: "api" })),
    ]);
    this.post(webview, {
      type: "modelSettingsState",
      backend: choice.backend,
      address: profile?.endpoint ?? "",
      model: profile?.model ?? "",
      hasKey: !!profile?.key,
      cliPath: choice.cli?.path ?? "",
      cliModel: choice.cli?.model ?? "",
      cliProvider: choice.cli?.provider,
      trusted: vscode.workspace.isTrusted,
      pythonPath: pythonPath(),
    });
  }

  cleared() {
    return this.refresh(true);
  }

  async refresh(cancelTests = false) {
    const pending: Promise<void>[] = [];
    for (const [webview, surface] of this.surfaces) {
      if (cancelTests) surface.testing?.cancel();
      else if (surface.testing?.active) continue;
      pending.push(this.state(webview));
    }
    await Promise.all(pending);
  }

  private async discover(
    webview: vscode.Webview,
    surface: SettingsSurface,
    request: number,
    provider: CliProvider = "codex",
    manual?: string,
  ) {
    surface.discovering?.abort();
    const abort = new AbortController();
    surface.discovering = abort;
    const trusted = vscode.workspace.isTrusted;
    let candidates: CliCandidate[] = [];
    if (trusted) {
      candidates = await inspectCliCandidates(provider, manual, abort.signal);
    }
    if (surface.discovering !== abort) return;
    surface.discovering = undefined;
    if (!abort.signal.aborted) this.post(webview, { type: "cliSettingsCandidates", request, trusted, candidates });
  }

  private async storeBackend(choice: BackendChoice) {
    await this.secrets.store(backendSecret, JSON.stringify(choice));
  }

  private async receive(webview: vscode.Webview, surface: SettingsSurface, message: ModelSettingsMessage) {
    if (message.type === "modelSettingsCancel") {
      surface.testing?.cancel();
      return;
    }
    if (message.type === "modelSettingsReady") {
      await this.state(webview);
      return;
    }
    if (message.type === "cliSettingsDiscover") {
      if (
        !Number.isSafeInteger(message.request) ||
        (message.path !== undefined && typeof message.path !== "string")
      )
        return;
      await this.discover(webview, surface, message.request, cliProvider(message.provider), message.path);
      return;
    }
    if (message.type === "cliSettingsListModels") {
      const provider = cliProvider(message.provider);
      if (!provider || !Number.isSafeInteger(message.request) || typeof message.path !== "string") return;
      surface.listingModels?.abort();
      const abort = new AbortController();
      surface.listingModels = abort;
      const catalog = await listLocalCliModels(provider, message.path, { signal: abort.signal });
      if (surface.listingModels === abort && !abort.signal.aborted) {
        surface.listingModels = undefined;
        this.post(webview, { type: "cliSettingsModels", request: message.request, ...catalog });
      }
      return;
    }
    if (message.type === "cliSettingsBrowse") {
      if (!Number.isSafeInteger(message.request)) return;
      const provider = cliProvider(message.provider) ?? "codex";
      const files = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        title: "选择 " + cliProviders[provider].name,
        filters: process.platform === "win32" ? { "CLI 可执行文件": ["exe", "cmd", "ps1"] } : undefined,
      });
      this.post(webview, {
        type: "cliSettingsBrowsed",
        request: message.request,
        path: files?.[0]?.fsPath,
        provider,
      });
      return;
    }
    if (message.type === "pythonSettingsSave") {
      if (!Number.isSafeInteger(message.request) || typeof message.path !== "string") return;
      const path = message.path.trim() || "python";
      try {
        if (/[\r\n\0]/.test(path)) throw new Error("请输入单行 Python 命令或路径。");
        await vscode.workspace
          .getConfiguration("logicWorkbench")
          .update("pythonPath", path, vscode.ConfigurationTarget.Global);
        this.post(webview, {
          type: "pythonSettingsResult",
          request: message.request,
          ok: true,
          message: "Python 路径已保存。",
          path,
        });
      } catch (error) {
        this.post(webview, {
          type: "pythonSettingsResult",
          request: message.request,
          ok: false,
          message: error instanceof Error ? error.message : "无法保存 Python 路径。",
        });
      }
      return;
    }
    if (
      (message.type !== "modelSettingsApply" && message.type !== "cliSettingsApply") ||
      !Number.isSafeInteger(message.request) ||
      (message.action !== "test" && message.action !== "save")
    )
      return;

    surface.testing?.cancel();
    const update = () => {
      if (test?.active)
        this.post(webview, { type: "modelSettingsProgress", request: message.request, progress: test.progress });
    };
    const test = message.action === "test" ? new ModelRequest(update) : undefined;
    const result = (ok: boolean, text: string, cliModelRejected?: boolean) =>
      this.post(webview, {
        type: "modelSettingsResult",
        ok,
        request: message.request,
        message: text,
        progress: test?.progress,
        cliModelRejected,
      });

    if (!test && this.saving) {
      result(false, "另一份模型设置正在保存，请稍后重试。");
      return;
    }
    surface.testing = test;
    const inspectionAbort = !test && message.type === "cliSettingsApply" ? new AbortController() : undefined;
    if (inspectionAbort) surface.inspecting = inspectionAbort;
    update();
    if (!test) this.saving = true;
    let cliTestKey: string | undefined;
    try {
      const [previous, choice] = await Promise.all([readApiProfile(this.secrets), readBackend(this.secrets)]);
      if (!this.surfaces.has(webview)) return;
      if (test?.signal.aborted) {
        result(false, "已取消测试连接。");
        return;
      }
      if (message.type === "cliSettingsApply") {
        const profile = cliProfileFromDraft(message.draft);
        const name = cliProviders[profile.cli].name;
        if (profile.cli !== "codex" && !isAdditionalCli(profile.cli))
          throw new Error(name + " 已检测到的版本暂不可用于分析。");
        const key = JSON.stringify([profile.endpoint, profile.cliModel]);
        if (test) cliTestKey = key;
        const rejected = surface.rejectedModels?.get(key);
        if (!test && rejected) throw new CliModelRejectedError(rejected);
        const inspection =
          test || vscode.workspace.isTrusted
            ? await inspectLocalCli(profile.cli, profile.path, { signal: test?.signal ?? inspectionAbort?.signal })
            : undefined;
        if (!this.surfaces.has(webview) || inspectionAbort?.signal.aborted) return;
        if (test?.signal.aborted) {
          result(false, "已取消测试连接。");
          return;
        }
        if (inspection && inspection.status !== "ready" && inspection.status !== "detected")
          throw new Error(inspection.message);
        if (test) {
          await probeModel(profile, test.signal, test.update);
          if (test.active) {
            surface.rejectedModels?.delete(key);
            test.finish("done");
            result(true, "测试通过。已用当前模型完成内置样例分析。");
          } else result(false, "已取消测试连接。");
        } else {
          await this.storeBackend({
            backend: "cli",
            cli: { path: profile.path, model: profile.cliModel, provider: profile.cli },
          });
          await this.saved();
          await this.refresh();
          result(
            true,
            vscode.workspace.isTrusted
              ? "已切换到 " + name + "。"
              : "已保存 " + name + " 配置。信任工作区后可运行本机 CLI。",
          );
        }
        return;
      }
      const profile = profileFromDraft(message.draft, previous);
      if (test) {
        const capabilities = await probeCapabilities(profile, test.signal, test.update);
        if (test.active) {
          test.finish("done");
          result(
            true,
            "连接成功 · " +
              (capabilities.stream ? "支持流式" : "整包响应") +
              " · " +
              (capabilities.tool ? "已验证原生工具调用" : "未确认原生工具调用，分析时可用兼容模式"),
          );
        } else result(false, "已取消测试连接。");
      } else {
        await this.secrets.store(modelSecret, JSON.stringify(profile));
        await this.storeBackend({ backend: "api", cli: choice.cli });
        await this.saved();
        await this.refresh();
        result(true, "模型 API 配置已保存。");
      }
    } catch (error) {
      if (test?.signal.aborted) result(false, "已取消测试连接。");
      else {
        test?.finish("failed");
        const text = error instanceof Error ? error.message : "模型设置操作失败。";
        const modelRejected = error instanceof CliModelRejectedError;
        if (cliTestKey && modelRejected) {
          surface.rejectedModels ??= new Map();
          surface.rejectedModels.set(cliTestKey, text);
        }
        result(false, text, modelRejected || undefined);
      }
    } finally {
      if (surface.testing === test) surface.testing = undefined;
      if (surface.inspecting === inspectionAbort) surface.inspecting = undefined;
      if (!test) this.saving = false;
    }
  }

  dispose() {
    this.panel?.dispose();
    for (const surface of this.surfaces.values()) {
      surface.testing?.cancel();
      surface.discovering?.abort();
      surface.listingModels?.abort();
      surface.inspecting?.abort();
      surface.subscription?.dispose();
    }
    this.surfaces.clear();
  }
}
