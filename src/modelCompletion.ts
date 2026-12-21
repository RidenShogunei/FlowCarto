import { cliConnection, type CliProfile } from "./codexCli";
import { ModelDeadlineError, modelDeadline, type ModelDeadlineMode } from "./modelDeadline";
import type { ModelProgressEvent, ModelProgressListener } from "./modelProgress";
import {
  boundedJson,
  boundedText,
  chatTokenUsage,
  checkProviderStatus,
  ModelResponseError,
  streamedCompletion,
  visibleCompletion,
  type Completion,
  type ToolCall,
} from "./modelStream";
export type { CliProfile } from "./codexCli";

export interface ApiProfile {
  backend?: "api";
  endpoint: string;
  model: string;
  key: string;
}

export type ModelProfile = ApiProfile | CliProfile;

export function endpointFor(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("请输入完整的 API 地址。");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("远端服务请使用 HTTPS。localhost、127.0.0.1、[::1] 可以使用 HTTP。API Key 请填在密钥字段。");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/chat/completions") ? path : path + "/chat/completions";
  return url.href;
}

export type ModelMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

interface CompletionOptions {
  messages: ModelMessage[];
  formats?: object[];
  tools?: readonly object[];
  delta?: (content: string) => void;
  reasoningEffortNone?: boolean;
}

function statusError(status: number) {
  if ([408, 502, 503, 504].includes(status))
    return new ModelResponseError("unavailable", "模型服务暂时不可用（HTTP " + status + "）。");
  const hints: Record<number, string> = {
    400: "请检查模型是否支持 Chat Completions。",
    401: "请重新配置 API Key。",
    403: "请检查模型访问权限。",
    404: "请核对地址与模型 ID。",
    429: "已达到限额或速率限制，请稍后重试。",
  };
  return new Error("模型服务返回 HTTP " + status + "。" + (hints[status] ?? "请稍后重试。"));
}

function unpackToolCalls(input: unknown): ToolCall[] {
  if (!Array.isArray(input)) return [];
  if (input.length > 16) throw new Error("模型工具调用超出范围。");
  return input.map((tool) => {
    if (
      typeof tool?.id !== "string" ||
      typeof tool?.function?.name !== "string" ||
      typeof tool?.function?.arguments !== "string"
    )
      throw new Error("模型返回了无效的工具调用。");
    return {
      id: tool.id,
      type: "function",
      function: { name: tool.function.name, arguments: tool.function.arguments },
    };
  });
}

export function modelConnection(
  profile: ModelProfile,
  cancel: AbortSignal,
  progress?: ModelProgressListener,
  mode: ModelDeadlineMode = "request",
  stream = true,
) {
  if (profile.backend === "cli") return cliConnection(profile, cancel, progress, mode);
  return apiConnection({ ...profile, endpoint: endpointFor(profile.endpoint) }, cancel, progress, mode, stream);
}

function apiConnection(
  profile: ApiProfile,
  cancel: AbortSignal,
  progress: ModelProgressListener | undefined,
  mode: ModelDeadlineMode,
  stream: boolean,
) {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(profile.endpoint).hostname);
  // Flash defaults to max effort. A single evidence review may then spend the entire
  // first-output window on reasoning. Only opt in on the provider's own chat API.
  let shortReview =
    mode === "analysis" &&
    /^MiniMax-M3\.1-Flash$/i.test(profile.model) &&
    ["api.minimax.cn", "api.minimaxi.com", "api.minimax.io"].includes(new URL(profile.endpoint).hostname);
  const deadline = modelDeadline(cancel, local, mode);
  const { signal } = deadline;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (profile.key) headers.Authorization = "Bearer " + profile.key;
  let streamRequested = stream && !!progress;
  let requestUsage = mode === "analysis";
  let native = true;
  let firstContentAt: number | undefined;
  let lastActivityAt: number | undefined;
  let requestAt: number | undefined;
  let responseAt: number | undefined;
  let toolAt: number | undefined;
  let streamMode: boolean | undefined;
  let previous: ModelProgressEvent | undefined;
  let notifiedAt = 0;

  function notify(event: ModelProgressEvent) {
    const first =
      (previous?.phase === "streaming" &&
        previous.characters === 0 &&
        event.phase === "streaming" &&
        event.characters > 0) ||
      (previous?.phase === "receiving" && previous.bytes === 0 && event.phase === "receiving" && event.bytes > 0);
    if (event.phase !== previous?.phase || event.phase === "waiting" || first || Date.now() - notifiedAt >= 150) {
      previous = event;
      notifiedAt = Date.now();
      progress?.(event);
    }
  }

  function activity(kind: "body" | "bytes" | "tool" | "provider") {
    if (signal.aborted) return;
    lastActivityAt = Date.now();
    if (kind === "body") firstContentAt ??= lastActivityAt;
    if (kind === "tool") toolAt ??= lastActivityAt;
    if (kind !== "provider" || mode !== "analysis") deadline.receivedContent();
    // Infer activity from provider data without forwarding internal reasoning.
    const showingBody = previous?.phase === "streaming" && previous.characters > 0;
    if (kind === "tool" || (kind === "provider" && !showingBody)) notify({ phase: "working", kind });
  }

  async function complete(options: CompletionOptions): Promise<Completion> {
    signal.throwIfAborted();
    deadline.beginRequest();
    const formats = options.formats ?? [];
    let format = 0;
    let quick = local && options.reasoningEffortNone;
    let responseArrived = false;
    function request(retry: boolean) {
      requestAt = Date.now();
      // Compatibility retries share this request’s waiting window.
      notify({ phase: "waiting", stream: streamRequested, retry });
      return fetch(profile.endpoint, {
        method: "POST",
        headers,
        redirect: "error",
        signal,
        body: JSON.stringify({
          model: profile.model,
          stream: streamRequested,
          ...(streamRequested && requestUsage ? { stream_options: { include_usage: true } } : {}),
          ...(formats[format] ? { response_format: formats[format] } : {}),
          ...(quick ? { reasoning_effort: "none" } : {}),
          ...(shortReview ? { reasoning_effort: "low" } : {}),
          ...(native && options.tools ? { tools: options.tools } : {}),
          messages: options.messages,
        }),
      });
    }
    try {
      let response = await request(false);
      while (response.status === 400 || response.status === 422) {
        const note = await boundedText(response, undefined, signal).catch(() => "");
        signal.throwIfAborted();
        if (quick && /reasoning_effort|reasoning effort|thinking/i.test(note)) quick = false;
        else if (shortReview && /reasoning_effort|reasoning effort|thinking/i.test(note)) shortReview = false;
        else if (streamRequested && requestUsage && /stream.options|include.usage/i.test(note))
          requestUsage = false;
        else if (streamRequested && /\bstream(?:ing)?\b/i.test(note)) streamRequested = false;
        else if (native && options.tools && /tool|function.call/i.test(note)) {
          native = false;
          // The caller must remove native-protocol messages and select its JSON action fallback.
          return { content: "", tools: [] };
        } else if (format < formats.length && /response_format|json_object|json_schema/i.test(note)) format++;
        else break;
        response = await request(true);
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw statusError(response.status);
      }
      responseAt = Date.now();
      responseArrived = true;
      const streamed = /^\s*text\/event-stream\b/i.test(response.headers.get("content-type") ?? "");
      streamMode = streamed;
      notify({ phase: "connected", stream: streamed });
      const update: ModelProgressListener = (event) => {
        if (event.phase === "receiving" && event.bytes > 0) activity("bytes");
        notify(event);
      };
      if (streamed)
        return await streamedCompletion(response, update, options.delta, activity, signal, requestUsage);

      const payload = (await boundedJson(response, update, signal)) as {
        choices?: { message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: string }[];
        usage?: unknown;
      };
      signal.throwIfAborted();
      checkProviderStatus(payload);
      if (payload && typeof payload === "object" && "error" in payload && payload.error)
        throw new Error("模型服务返回错误，请核对接口和用量。");
      const choice = payload?.choices?.[0];
      if (choice?.finish_reason === "content_filter") throw new Error("模型服务拒绝生成此内容。");
      if (choice?.finish_reason === "length") throw new Error("模型输出被截断，请重试。");
      const content =
        typeof choice?.message?.content === "string" ? visibleCompletion()(choice.message.content).text : "";
      const tools = unpackToolCalls(choice?.message?.tool_calls);
      if (!content.trim() && !tools.length)
        throw new ModelResponseError("empty", "响应缺少生成内容，请核对接口协议。");
      if (content) activity("body");
      if (tools.length) activity("tool");
      const usage = chatTokenUsage(payload?.usage);
      return { content, tools, ...(usage && { usage }) };
    } catch (error) {
      const failure = deadline.failure();
      if (failure) {
        if (!responseArrived && failure instanceof ModelDeadlineError && failure.kind === "first-output") {
          throw new ModelDeadlineError(failure.kind, failure.message + " 未收到服务响应。");
        }
        throw failure;
      }
      if (error instanceof TypeError)
        throw new ModelResponseError(
          "interrupted",
          responseArrived ? "接收模型响应时连接中断，请重试。" : "无法连接模型服务，请核对地址、网络及代理。",
        );
      throw error;
    } finally {
      if (mode === "analysis") deadline.finishedReceiving();
    }
  }

  return {
    signal,
    complete,
    get native() {
      return native;
    },
    diagnostics: () => ({ requestAt, responseAt, firstContentAt, toolAt, lastActivityAt, stream: streamMode }),
    dispose: deadline.dispose,
  };
}
