import { isDeepStrictEqual } from "node:util";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  CliModelRejectedError,
  cliProfileFromDraft,
  discoverCodex,
  inspectCliCandidates,
  inspectLocalCli,
  listLocalCliModels,
  setCliWorkspaceTrust,
} from "./codexCli";
import { cliProvider, cliProviders } from "./cliProviders";
import { profileFromDraft, probeCapabilities, probeModel, type ApiProfile, type ModelProfile } from "./modelApi";
import { ModelRequest } from "./modelProgress";
import type { CliSettingsDraft, ModelSettingsMessage, ModelSettingsReply } from "./modelSettingsProtocol";

type Config = { backend: "cli" | "api"; cli?: CliSettingsDraft; api?: ApiProfile; needsKey?: boolean };
type Reply = (reply: ModelSettingsReply) => void;

// Pass only base64 over stdin. Nothing from the form goes into a command line.
// Protect the full profile, including the binding between a key and its URL.
export function protect(input: string, operation: "Protect" | "Unprotect", scope: string) {
  const script = [
    " $ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$scope=[Text.Encoding]::UTF8.GetBytes('" + scope + "')",
    "$result=[Security.Cryptography.ProtectedData]::" + operation + "($bytes,$scope,'CurrentUser')",
    "[Console]::Out.Write([Convert]::ToBase64String($result))",
  ].join(";");
  const exe = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      exe,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 30000, maxBuffer: 160 * 1024 * 1024, encoding: "utf8" },
      (err, out) => {
        if (err || !out.trim()) reject(Error("Windows 用户配置加密或读取失败，未写入明文。"));
        else resolve(out.trim());
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export async function projectKey(root: string) {
  const path = await realpath(root);
  return createHash("sha256")
    .update(process.platform === "win32" ? path.toLowerCase() : path)
    .digest("hex");
}

export class CanvasModels {
  private config: Config = { backend: "cli" };
  private warning?: string;
  private file = "";
  private scope = "";
  private saving = false;
  private rejected = new Map<string, string>();
  private readonly windows = process.platform === "win32";
  constructor(private readonly directory = join(homedir(), ".flowcarto", "codex")) {}
  async load(root: string) {
    setCliWorkspaceTrust(() => true);
    this.scope = await projectKey(root);
    this.file = join(this.directory, this.scope + ".json");
    try {
      const text = await readFile(this.file, "utf8");
      const saved: Config = this.windows
        ? JSON.parse(
            Buffer.from(await protect(JSON.parse(text).protected, "Unprotect", this.scope), "base64").toString(
              "utf8",
            ),
          )
        : JSON.parse(text);
      const cli = saved.cli && cliProfileFromDraft(saved.cli);
      if (cli && !cliProviders[cli.cli].supported) throw Error();
      const api =
        saved.api &&
        profileFromDraft({
          address: saved.api.endpoint,
          model: saved.api.model,
          key: this.windows ? saved.api.key : "",
          removeKey: false,
        });
      if (saved.backend === "api" ? !api : saved.backend !== "cli" || !cli) throw Error();
      this.config = {
        backend: saved.backend,
        api,
        cli: cli && { provider: cli.cli, path: cli.path, model: cli.cliModel },
        needsKey: saved.needsKey,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.warning = "无法读取原配置，请检查并重新保存后再启用 AI。";
    }
  }
  private async store(next: Config) {
    const data = this.windows
      ? { protected: await protect(Buffer.from(JSON.stringify(next)).toString("base64"), "Protect", this.scope) }
      : { ...next, api: next.api && { ...next.api, key: "" }, needsKey: !!next.api?.key || next.needsKey };
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      await rename(temp, this.file);
    } finally {
      await rm(temp, { force: true });
    }
    this.config = next;
    this.warning = undefined;
  }
  get projectKey() {
    return this.scope;
  }
  // Old releases keyed maps by service. Keep the fingerprint only for
  // reading that project's old map and binding automatic-send consent.
  private fingerprint({ backend, api, cli }: Config) {
    const identity =
      backend === "api"
        ? [backend, api?.endpoint, api?.model]
        : [backend, cli?.provider ?? "codex", cli?.path ?? "", cli?.model ?? ""];
    return createHash("sha256")
      .update(JSON.stringify([this.scope, ...identity]))
      .digest("hex");
  }
  get serviceKey() {
    if (!this.warning) return this.fingerprint(this.config);
  }
  get legacyKeys() {
    if (this.warning) return [];
    // A user may already have switched before upgrading. Only use identities
    // we can reconstruct for this project, including the original CLI default.
    const { api, cli } = this.config;
    const keys = new Set<string>();
    if (api) keys.add(this.fingerprint({ backend: "api", api }));
    if (cli) keys.add(this.fingerprint({ backend: "cli", cli }));
    keys.add(this.fingerprint({ backend: "cli" }));
    keys.delete(this.fingerprint(this.config));
    return [...keys];
  }
  get label() {
    if (this.warning) return "请重新配置";
    const { backend, api, cli } = this.config;
    return backend === "api"
      ? "API · " + api!.model
      : cliProviders[cli?.provider ?? "codex"].name + " · " + (cli?.model || "自动");
  }
  get profile(): ModelProfile {
    if (this.warning) throw Error(this.warning);
    const { backend, api, cli, needsKey } = this.config;
    if (backend === "api") {
      if (!api || needsKey) throw Error("请在模型设置中重新填写 API Key。");
      return api;
    }
    const selected = cli ?? { provider: "codex", path: discoverCodex()[0] ?? "", model: "" };
    if (!selected.path) throw Error("未找到 Codex CLI，请在模型设置中选择 CLI 或模型 API。");
    return cliProfileFromDraft(selected);
  }
  state(): ModelSettingsReply {
    const { backend, api, cli, needsKey } = this.config;
    return {
      type: "modelSettingsState",
      trusted: true,
      pythonPath: "",
      backend,
      cliPath: cli?.path ?? discoverCodex()[0] ?? "",
      cliProvider: cli?.provider ?? "codex",
      cliModel: cli?.model ?? "",
      address: api?.endpoint ?? "",
      model: api?.model ?? "",
      hasKey: !!api?.key,
      keyStorage: this.windows ? "windows" : "session",
      warning: this.warning || (needsKey ? "上次的 API Key 仅在当次服务有效，请重新填写。" : undefined),
    };
  }
  async handle(msg: ModelSettingsMessage, signal: AbortSignal, send: Reply, saved: () => void) {
    if (msg?.type === "modelSettingsReady") {
      send(this.state());
      return;
    }
    if (!msg || !("request" in msg) || !Number.isSafeInteger(msg.request)) throw Error("无效设置请求");
    const { request } = msg;
    if (msg.type === "cliSettingsDiscover") {
      const provider = cliProvider(msg.provider) ?? "codex";
      const manual = msg.path ? cliProfileFromDraft({ provider, path: msg.path, model: "" }).path : undefined;
      const candidates = await inspectCliCandidates(provider, manual, signal);
      send({ type: "cliSettingsCandidates", request, trusted: true, candidates });
      return;
    }
    if (msg.type === "cliSettingsListModels") {
      const profile = cliProfileFromDraft({ provider: msg.provider, path: msg.path, model: "" });
      const catalog = await listLocalCliModels(profile.cli, profile.path, { signal });
      send({ type: "cliSettingsModels", request, ...catalog });
      return;
    }
    if (
      (msg.type !== "cliSettingsApply" && msg.type !== "modelSettingsApply") ||
      (msg.action !== "test" && msg.action !== "save")
    )
      throw Error("未知设置操作");
    const result = (ok: boolean, message: string, cliModelRejected = false) =>
      send({ type: "modelSettingsResult", request, ok, message, cliModelRejected });
    const save = msg.action === "save";
    if (save && this.saving) {
      result(false, "正在保存其他配置，请稍后重试。");
      return;
    }
    if (save) this.saving = true;
    const test = new ModelRequest(() => send({ type: "modelSettingsProgress", request, progress: test.progress }));
    let cliKey = "";
    try {
      const old = this.config;
      let next: Config;
      if (msg.type === "cliSettingsApply") {
        const profile = cliProfileFromDraft(msg.draft);
        if (!cliProviders[profile.cli].supported) throw Error("此 CLI 尚不支持隔离分析。");
        cliKey = JSON.stringify([profile.endpoint, profile.cliModel]);
        if (save && this.rejected.has(cliKey)) throw new CliModelRejectedError(this.rejected.get(cliKey)!);
        const inspection = await inspectLocalCli(profile.cli, profile.path, { signal });
        signal.throwIfAborted();
        if (!["ready", "detected"].includes(inspection.status)) throw Error(inspection.message);
        if (!save) {
          await probeModel(profile, signal, test.update);
          this.rejected.delete(cliKey);
          result(true, "测试通过，当前模型已完成内置样例分析。");
          return;
        }
        next = {
          ...old,
          backend: "cli",
          cli: { provider: profile.cli, path: profile.path, model: profile.cliModel },
        };
      } else {
        const api = profileFromDraft(msg.draft, old.api);
        if (old.needsKey && !api.key && !msg.draft.removeKey && api.endpoint === old.api?.endpoint)
          throw Error("请重新填写 API Key 或移除密钥。");
        if (!save) {
          const caps = await probeCapabilities(api, signal, test.update);
          result(
            true,
            "连接成功 · " +
              (caps.stream ? "支持流式" : "整包响应") +
              " · " +
              (caps.tool ? "已验证工具调用" : "可使用兼容模式"),
          );
          return;
        }
        next = { ...old, backend: "api", api, needsKey: false };
      }
      signal.throwIfAborted();
      const changed = this.warning || !isDeepStrictEqual(old, next);
      await this.store(next);
      if (changed) saved();
      send(this.state());
      result(
        true,
        "已保存 · " + this.label + (changed ? "。已保留已有业务图，返回画布后可启用新配置继续分析。" : "。"),
      );
    } catch (error) {
      const rejected = error instanceof CliModelRejectedError;
      const text = error instanceof Error ? error.message : "设置操作失败。";
      if (rejected && cliKey) this.rejected.set(cliKey, text);
      result(false, text, rejected);
    } finally {
      if (save) this.saving = false;
    }
  }
}
