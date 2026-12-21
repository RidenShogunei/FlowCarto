import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CliModelCatalog } from "../codexCli";
import type {
  AnalysisBackend,
  CliCandidate,
  CliSettingsDraft,
  ModelSettingsDraft,
  ModelSettingsMessage,
  ModelSettingsReply,
} from "../modelSettingsProtocol";
import type { ModelProgress } from "../modelProgress";
import { cliProvider, cliProviders, type CliProvider } from "../cliProviders";
import { RequestProgress } from "./requestProgress";

const cliStatus: Record<CliCandidate["status"], string> = {
  ready: "已登录",
  detected: "待测试",
  login: "需登录",
  incompatible: "暂不可用",
  missing: "未找到",
  failed: "无法启动",
  untrusted: "受限模式",
};

const cliOrder: CliCandidate["status"][] = [
  "ready",
  "detected",
  "login",
  "incompatible",
  "failed",
  "missing",
  "untrusted",
];
const supportedOrDetected = (candidate?: CliCandidate) =>
  candidate?.status === "ready" || candidate?.status === "detected";

export function ModelSettings({
  send,
  onProgress,
  subscribe,
}: {
  subscribe?: (receive: (reply: ModelSettingsReply) => void) => () => void;
  send: (message: ModelSettingsMessage) => void;
  onProgress?: (progress: ModelProgress | undefined) => void;
}) {
  const [draft, setDraft] = useState<ModelSettingsDraft>({ address: "", model: "", key: "", removeKey: false });
  const [cli, setCli] = useState<CliSettingsDraft>({ path: "", model: "" });
  const [backend, setBackend] = useState<AnalysisBackend>("api");
  const [savedBackend, setSavedBackend] = useState<AnalysisBackend>();
  const [savedCli, setSavedCli] = useState<CliSettingsDraft>();
  const [trusted, setTrusted] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [keyStorage, storage] = useState<"windows" | "session">();
  const [warning, warn] = useState<string>();
  const [savedModel, setSavedModel] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [action, setAction] = useState<"save" | "test">();
  const [status, setStatus] =
    useState<
      Pick<Extract<ModelSettingsReply, { type: "modelSettingsResult" }>, "ok" | "message" | "cliModelRejected">
    >();
  const [progress, setProgress] = useState<ModelProgress>();
  const [candidates, setCandidates] = useState<CliCandidate[]>();
  const [discovering, setDiscovering] = useState(false);
  const [catalog, setCatalog] = useState<CliModelCatalog>();
  const [listingModels, setListingModels] = useState(false);
  const request = useRef(0);
  const discoverRequest = useRef(0);
  const catalogRequest = useRef(0);
  const browseRequest = useRef(0);
  const pythonRequest = useRef(0);
  const advanced = useRef<HTMLDetailsElement>(null);
  const [python, setPython] = useState("python");
  const [pythonSaving, setPythonSaving] = useState(false);
  const [pythonStatus, setPythonStatus] = useState<{ ok: boolean; message: string }>();
  const provider = cli.provider ?? "codex";
  const selected = candidates?.find(
    (candidate) => candidate.provider === provider && candidate.path === cli.path.trim(),
  );
  const canUseCli = trusted && supportedOrDetected(selected);
  useEffect(() => onProgress?.(progress), [progress, onProgress]);

  useEffect(() => {
    function handle(message: ModelSettingsReply) {
      if (message?.type === "modelSettingsState") {
        setDraft({ address: message.address, model: message.model, key: "", removeKey: false });
        const saved: CliSettingsDraft | undefined = message.cliPath
          ? { provider: message.cliProvider ?? "codex", path: message.cliPath, model: message.cliModel }
          : undefined;
        setCli(saved ?? { path: "", model: "" });
        setSavedCli(saved);
        setBackend(message.backend);
        setSavedBackend(message.backend === "cli" || message.model ? message.backend : undefined);
        setTrusted(message.trusted);
        setHasKey(message.hasKey);
        setSavedModel(message.model);
        storage(message.keyStorage);
        warn(message.warning);
        setLoaded(true);
        setPython(message.pythonPath);
        setAction(undefined);
        setStatus(undefined);
        setProgress(undefined);
      } else if (message?.type === "cliSettingsCandidates" && message.request === discoverRequest.current) {
        setDiscovering(false);
        setTrusted(message.trusted);
        setCandidates(message.candidates);
        const ready =
          message.candidates.find((candidate) => candidate.status === "ready") ??
          message.candidates.find((candidate) => candidate.status === "detected");
        setCli((current) =>
          current.provider || current.path || !ready
            ? current
            : { provider: ready.provider, path: ready.path, model: "" },
        );
      } else if (
        message?.type === "cliSettingsBrowsed" &&
        message.request === browseRequest.current &&
        message.path
      ) {
        const path = message.path;
        setCli((current) => ({
          ...current,
          path,
          provider: message.provider ?? current.provider,
          model: current.path === path && current.provider === message.provider ? current.model : "",
        }));
        setStatus(undefined);
        setDiscovering(true);
        send({
          type: "cliSettingsDiscover",
          request: ++discoverRequest.current,
          path,
          provider: message.provider,
        });
      } else if (message?.type === "cliSettingsModels" && message.request === catalogRequest.current) {
        setCatalog(message);
        setListingModels(false);
      } else if (message?.type === "pythonSettingsResult" && message.request === pythonRequest.current) {
        setPythonSaving(false);
        if (message.path) setPython(message.path);
        setPythonStatus({ ok: message.ok, message: message.message });
      } else if (message?.type === "modelSettingsProgress" && message.request === request.current) {
        setProgress(message.progress);
      } else if (message?.type === "modelSettingsResult" && message.request === request.current) {
        setStatus(message);
        setProgress(message.progress);
        setAction(undefined);
      }
    }
    const receive = (event: MessageEvent<ModelSettingsReply>) => handle(event.data);
    const detach = subscribe?.(handle);
    if (!subscribe) window.addEventListener("message", receive);
    send({ type: "modelSettingsReady" });
    return () => {
      detach?.();
      window.removeEventListener("message", receive);
    };
  }, [send, subscribe]);

  useEffect(() => {
    if (loaded && backend === "cli" && trusted && candidates === undefined && !discovering)
      discover(cli.path || undefined);
  }, [loaded, backend, trusted]);

  useEffect(() => {
    setCatalog(undefined);
    setListingModels(false);
    if (backend === "cli" && canUseCli) {
      setListingModels(true);
      send({ type: "cliSettingsListModels", request: ++catalogRequest.current, path: cli.path.trim(), provider });
    }
    return () => {
      catalogRequest.current++;
    };
  }, [backend, canUseCli, provider, cli.path, selected, send]);

  function discover(path?: string) {
    setDiscovering(true);
    send({
      type: "cliSettingsDiscover",
      request: ++discoverRequest.current,
      ...(path ? { path, provider: cli.provider } : {}),
    });
  }

  function cancelTest() {
    request.current++;
    send({ type: "modelSettingsCancel" });
    setAction(undefined);
    setProgress(undefined);
    setStatus({ ok: true, message: "已取消测试。" });
  }

  function reset() {
    if (action === "test") cancelTest();
    setStatus(undefined);
    setProgress(undefined);
  }

  function update(patch: Partial<ModelSettingsDraft>) {
    reset();
    setDraft((current) => ({ ...current, ...patch }));
  }

  function updateCli(patch: Partial<CliSettingsDraft>) {
    reset();
    setCli((current) => ({ ...current, ...patch }));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const kind = submitter instanceof HTMLButtonElement && submitter.value === "test" ? "test" : "save";
    if (action || (backend === "cli" && (!canUseCli || (kind === "save" && status?.cliModelRejected)))) return;
    setStatus(undefined);
    setAction(kind);
    setProgress(kind === "test" ? { phase: "preparing", startedAt: Date.now() } : undefined);
    if (backend === "cli")
      send({ type: "cliSettingsApply", action: kind, request: ++request.current, draft: cli });
    else send({ type: "modelSettingsApply", action: kind, request: ++request.current, draft });
  }

  const models = catalog?.models ?? [];
  const omittedModel = cli.model && !models.some((model) => model.id === cli.model);
  const inlineModel = canUseCli && !listingModels && !!catalog && !models.length;
  const manualModel = (
    <>
      <label htmlFor="cli-model-id">手动指定模型 ID</label>
      <input
        id="cli-model-id"
        maxLength={100}
        placeholder="留空使用 CLI 默认模型"
        spellCheck={false}
        autoComplete="off"
        value={cli.model}
        disabled={!canUseCli}
        onChange={(event) => updateCli({ model: event.target.value.trim() })}
      />
    </>
  );
  const preferred = new Map<CliProvider, CliCandidate>();
  for (const candidate of candidates ?? []) {
    const previous = preferred.get(candidate.provider);
    if (!previous || cliOrder.indexOf(candidate.status) < cliOrder.indexOf(previous.status))
      preferred.set(candidate.provider, candidate);
  }
  const problems = [...preferred.values()].filter(
    (candidate) => candidate.detected && !supportedOrDetected(candidate) && candidate !== selected,
  );
  const providers = (Object.keys(cliProviders) as CliProvider[]).filter(
    (id) => cliProviders[id].supported || preferred.has(id) || cli.provider === id,
  );
  const feedback = (
    <div className="model-settings-feedback">
      {action === "save" && <p role="status">正在保存配置…</p>}
      {action === "test" && progress && (
        <RequestProgress progress={progress} label="测试连接" onCancel={cancelTest} />
      )}
      {status && (
        <p
          className={status.ok ? "model-settings-success" : "model-settings-error"}
          role={status.ok ? "status" : "alert"}
        >
          {status.message}
        </p>
      )}
    </div>
  );
  const savedName = savedBackend === "cli" ? cliProviders[savedCli?.provider ?? "codex"].name : "模型 API";
  return (
    <section className="model-settings" aria-label="分析模型设置">
      <h1>分析模型设置</h1>
      <p>
        {loaded
          ? savedBackend
            ? "当前配置 · " +
              savedName +
              (savedBackend === "cli" ? " · " + (savedCli?.model || "自动") : " · " + savedModel)
            : "尚未配置分析模型"
          : "正在读取设置…"}
      </p>
      {warning && (
        <p role="alert" className="model-settings-error">
          {warning}
        </p>
      )}
      <div className="model-backend" role="radiogroup" aria-label="分析后端">
        {(["api", "cli"] as const).map((value) => (
          <label key={value}>
            <input
              type="radio"
              name="backend"
              value={value}
              checked={backend === value}
              disabled={!loaded || !!action}
              onChange={() => {
                reset();
                setBackend(value);
              }}
            />
            {value === "api" ? "模型 API" : "本机 CLI"}
          </label>
        ))}
      </div>
      <form onSubmit={submit}>
        {backend === "api" ? (
          <fieldset disabled={!loaded || action === "save"}>
            <label htmlFor="model-address">
              服务地址 <small>必填</small>
            </label>
            <input
              id="model-address"
              name="address"
              type="url"
              required
              spellCheck={false}
              autoComplete="off"
              value={draft.address}
              onChange={(event) => update({ address: event.target.value, key: "", removeKey: false })}
              placeholder="https://api.openai.com/v1"
              aria-describedby="model-address-help"
            />
            <p id="model-address-help">
              使用 OpenAI 兼容的 Chat Completions 接口。填写 Base URL，例如 <code>https://api.openai.com/v1</code>
              ，也可填写以 <code>/chat/completions</code> 结尾的完整地址。远端使用 HTTPS，本机示例{" "}
              <code>http://127.0.0.1:11434/v1</code>。
            </p>
            <label htmlFor="model-id">
              模型 ID <small>必填</small>
            </label>
            <input
              id="model-id"
              name="model"
              required
              maxLength={200}
              spellCheck={false}
              autoComplete="off"
              value={draft.model}
              onChange={(event) => update({ model: event.target.value })}
              placeholder="填写服务商提供的模型 ID"
            />
            <label htmlFor="model-key">
              API Key <small>免鉴权服务可留空</small>
            </label>
            <input
              id="model-key"
              name="key"
              type="password"
              autoComplete="new-password"
              disabled={draft.removeKey}
              value={draft.key}
              onChange={(event) => update({ key: event.target.value })}
              aria-describedby="model-key-help"
            />
            <p id="model-key-help">
              {hasKey
                ? "已保存密钥。服务地址相同时，留空可沿用。更换服务地址后，请重新填写该服务的密钥。"
                : "若服务需要鉴权，请填写对应的 API Key。"}
            </p>
            {keyStorage && (
              <p>
                {keyStorage === "windows"
                  ? "密钥由当前 Windows 用户加密保存，按项目隔离。"
                  : "密钥仅在本次画布服务中保留，重启后需要重新填写。"}
              </p>
            )}
            {(hasKey || (warning && keyStorage === "session")) && (
              <label className="model-remove-key">
                <input
                  type="checkbox"
                  checked={draft.removeKey}
                  onChange={(event) => update({ removeKey: event.target.checked, key: "" })}
                />
                移除已保存的密钥
              </label>
            )}
            <div className="model-settings-actions">
              <button className="control primary" type="submit" value="save" disabled={!!action}>
                保存配置
              </button>
              <button className="control" type="submit" value="test" disabled={!!action}>
                测试连接
              </button>
            </div>
            <p className="model-test-help">测试连接使用内置样例。</p>
            {feedback}
          </fieldset>
        ) : (
          <fieldset className="cli-setup" disabled={!loaded || action === "save"}>
            <div className="cli-label-row">
              <label htmlFor="cli-provider">CLI 工具</label>
              <button
                className="control cli-secondary"
                type="button"
                disabled={!trusted || discovering || !!action}
                onClick={() => discover(cli.path || undefined)}
              >
                {discovering ? "正在检测…" : "重新检测"}
              </button>
            </div>
            <select
              id="cli-provider"
              value={cli.provider ?? ""}
              aria-describedby="cli-status"
              disabled={!trusted || (discovering && candidates === undefined)}
              onChange={(event) => {
                const next = cliProvider(event.target.value);
                if (!next) return;
                const path = next === savedCli?.provider ? savedCli.path : (preferred.get(next)?.path ?? "");
                updateCli({ provider: next, path, model: next === savedCli?.provider ? savedCli.model : "" });
                if (!path && advanced.current) advanced.current.open = true;
              }}
            >
              <option value="" disabled>
                选择本机 CLI
              </option>
              {providers.map((id) => {
                const candidate = preferred.get(id);
                const version = candidate?.version ? " " + candidate.version : "";
                const note = candidate
                  ? supportedOrDetected(candidate)
                    ? ""
                    : " · " + cliStatus[candidate.status]
                  : candidates
                    ? " · 手动指定路径"
                    : "";
                return (
                  <option key={id} value={id} disabled={!cliProviders[id].supported}>
                    {cliProviders[id].name + version + note}
                  </option>
                );
              })}
            </select>
            <p
              id="cli-status"
              role="status"
              className={!trusted || (selected && !canUseCli) ? "model-settings-error" : undefined}
            >
              {!trusted
                ? "信任此工作区后可使用本机 CLI，也可选择模型 API。"
                : (selected?.message ??
                  (discovering
                    ? "正在检查本机安装的工具…"
                    : cli.provider
                      ? "在高级设置中指定并检查安装路径。"
                      : "选择检测到的工具，或指定安装路径。"))}
            </p>
            {canUseCli && (
              <>
                <label htmlFor="cli-model">模型</label>
                <select
                  id="cli-model"
                  value={cli.model}
                  onChange={(event) => updateCli({ model: event.target.value })}
                  aria-describedby="cli-model-status"
                >
                  <option value="">自动（使用 CLI 默认模型）</option>
                  {models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label}
                    </option>
                  ))}
                  {omittedModel && <option value={cli.model}>{cli.model}（当前选择）</option>}
                </select>
                <p id="cli-model-status" role="status">
                  {listingModels
                    ? "正在读取模型列表…"
                    : (catalog?.message ??
                      (models.length
                        ? "已读取 " + models.length + " 个候选模型。测试连接可确认账号是否可用。"
                        : "用内置样例测试当前模型。"))}
                </p>
                {inlineModel && manualModel}
              </>
            )}
            <div className="model-settings-actions cli-actions">
              <button className="control" type="submit" value="test" disabled={!!action || !canUseCli}>
                测试连接
              </button>
              <button
                className="control primary"
                type="submit"
                value="save"
                disabled={!!action || !canUseCli || status?.cliModelRejected}
              >
                保存配置
              </button>
            </div>
            {feedback}
            {!!problems.length && trusted && (
              <details className="cli-details">
                <summary>其他 CLI 的检测结果（{problems.length}）</summary>
                <dl>
                  {problems.map((candidate) => (
                    <div key={candidate.provider}>
                      <dt>
                        {candidate.name}
                        {candidate.version ? " " + candidate.version : ""}
                      </dt>
                      <dd>{candidate.message}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            )}
            <details className="cli-details" ref={advanced}>
              <summary>高级设置</summary>
              <label htmlFor="cli-path">安装路径</label>
              <div className="cli-path-row">
                <input
                  id="cli-path"
                  name="cliPath"
                  spellCheck={false}
                  autoComplete="off"
                  value={cli.path}
                  disabled={!trusted || !cliProviders[provider].supported}
                  onChange={(event) => updateCli({ provider, path: event.target.value, model: "" })}
                  placeholder={cliProviders[provider].command + " 的绝对路径"}
                />
                {!subscribe && (
                  <button
                    className="control"
                    type="button"
                    disabled={!trusted || discovering || !cliProviders[provider].supported}
                    onClick={() => send({ type: "cliSettingsBrowse", request: ++browseRequest.current, provider })}
                  >
                    浏览…
                  </button>
                )}
                <button
                  className="control"
                  type="button"
                  disabled={!trusted || discovering || !cli.path.trim() || !cliProviders[provider].supported}
                  onClick={() => discover(cli.path.trim())}
                >
                  检查路径
                </button>
              </div>
              {!inlineModel && manualModel}
            </details>
          </fieldset>
        )}
      </form>
      {!subscribe && (
        <form
          className="settings-python"
          onSubmit={(event) => {
            event.preventDefault();
            setPythonSaving(true);
            setPythonStatus(undefined);
            send({ type: "pythonSettingsSave", request: ++pythonRequest.current, path: python });
          }}
        >
          <h2>本地 Python</h2>
          <label htmlFor="python-path">Python 命令或可执行文件路径</label>
          <div className="settings-python-row">
            <input
              id="python-path"
              name="pythonPath"
              autoComplete="off"
              value={python}
              placeholder="python"
              spellCheck={false}
              disabled={!loaded || pythonSaving}
              onChange={(event) => setPython(event.target.value)}
              aria-describedby="python-path-help"
            />
            <button className="control" type="submit" disabled={!loaded || pythonSaving}>
              保存路径
            </button>
          </div>
          <p id="python-path-help">
            分析 Python 项目需要 Python 3.11 或更新版本。这个路径适用于当前编辑器实例中的项目。
          </p>
          {pythonStatus && (
            <p
              role={pythonStatus.ok ? "status" : "alert"}
              className={pythonStatus.ok ? "model-settings-success" : "model-settings-error"}
            >
              {pythonStatus.message}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
