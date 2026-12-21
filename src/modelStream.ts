import type { ModelProgressListener } from "./modelProgress";

const contentLimit = 1024 * 1024;

async function* responseChunks(response: Response, limit: number, signal?: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("模型服务没有返回内容。");
  const abort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  let total = 0;
  let complete = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        complete = true;
        return;
      }
      total += value.byteLength;
      if (total > limit) throw new Error("模型返回的内容过大。");
      yield { value, total };
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    // Finishing the SSE choice can precede transport shutdown. A pending
    // cancel (e.g. a second reader) must not hold the answer or a retry open.
    if (!complete) void reader.cancel(signal?.reason).catch(() => {});
    reader.releaseLock();
  }
}

export async function boundedText(
  response: Response,
  update?: ModelProgressListener,
  signal?: AbortSignal,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  update?.({ phase: "receiving", bytes: 0 });
  for await (const { value, total } of responseChunks(response, contentLimit, signal)) {
    chunks.push(value);
    update?.({ phase: "receiving", bytes: total });
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function boundedJson(
  response: Response,
  update?: ModelProgressListener,
  signal?: AbortSignal,
): Promise<unknown> {
  const body = await boundedText(response, update, signal);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("服务返回了无效的 Chat Completions 响应，请核对 API 地址。");
  }
}

async function* serverEvents(response: Response, signal?: AbortSignal) {
  const decoder = new TextDecoder();
  let tail = "";
  let data: string[] = [];
  let dataLength = 0;
  for await (const { value } of responseChunks(response, 16 * contentLimit, signal)) {
    // Keep a trailing CR until we can tell whether the next chunk starts with LF.
    const lines = (tail + decoder.decode(value, { stream: true })).split(/\r\n|\n|\r(?!$)/);
    tail = lines.pop()!;
    if (tail.length > contentLimit) throw new Error("模型返回的内容过大。");
    for (const line of lines) {
      if (!line && data.length) {
        yield data.join("\n");
        data = [];
        dataLength = 0;
      } else if (line.startsWith("data:")) {
        dataLength += line.length;
        if (dataLength > contentLimit) throw new Error("模型返回的内容过大。");
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
  if (tail + decoder.decode() === "\r" && data.length) yield data.join("\n");
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface Completion {
  content: string;
  tools: ToolCall[];
  usage?: { input: number; output: number };
}

/** Only errors for which another read-only analysis request may help. */
export class ModelResponseError extends Error {
  constructor(
    readonly kind: "empty" | "interrupted" | "unavailable",
    message: string,
  ) {
    super(message);
  }
}

export function checkProviderStatus(data: unknown) {
  const status = (data as { base_resp?: { status_code?: unknown } } | null)?.base_resp?.status_code;
  if (typeof status === "number" && status !== 0)
    throw new Error("模型服务返回错误码 " + status + "，请检查服务状态和用量。");
}

export function tokenUsage(input: unknown, output: unknown): Completion["usage"] {
  if (
    typeof input === "number" &&
    typeof output === "number" &&
    Number.isSafeInteger(input) &&
    Number.isSafeInteger(output) &&
    input >= 0 &&
    output >= 0
  )
    return { input, output };
}

export function chatTokenUsage(value: unknown) {
  const usage = value as { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
  return tokenUsage(usage?.prompt_tokens, usage?.completion_tokens);
}

type ToolFragment = {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
};

// Some compatible services put a reasoning block at the start of content.
export function visibleCompletion() {
  let state: "prefix" | "reasoning" | "visible" = "prefix";
  let pending = "";
  return (chunk: string): { text: string; activity: boolean } => {
    if (state === "visible") return { text: chunk, activity: false };
    pending += chunk;
    if (state === "prefix") {
      const start = pending.trimStart();
      if ("<think>".startsWith(start.toLowerCase()) && start.length < 7) return { text: "", activity: false };
      if (!start.toLowerCase().startsWith("<think>")) {
        state = "visible";
        return { text: pending, activity: false };
      }
      state = "reasoning";
      pending = start.slice(7);
    }
    const end = pending.toLowerCase().indexOf("</think>");
    if (end === -1) {
      pending = pending.slice(-7);
      return { text: "", activity: true };
    }
    state = "visible";
    return { text: pending.slice(end + 8), activity: true };
  };
}

interface CompletionChoice {
  index?: number;
  delta?: { content?: unknown; tool_calls?: ToolFragment[]; reasoning_content?: unknown };
  finish_reason?: string | null;
}

export async function streamedCompletion(
  response: Response,
  update: ModelProgressListener,
  delta?: (content: string) => void,
  activity?: (kind: "tool" | "provider" | "body") => void,
  signal?: AbortSignal,
  waitForUsage = false,
): Promise<Completion> {
  const chunks: string[] = [];
  const tools = new Map<number, ToolCall>();
  const visible = visibleCompletion();
  let bytes = 0,
    characters = 0,
    complete = false;
  let usage: Completion["usage"];
  const tail = waitForUsage ? new AbortController() : undefined;
  const streamSignal = tail && signal ? AbortSignal.any([signal, tail.signal]) : (tail?.signal ?? signal);
  let tailTimer: ReturnType<typeof setTimeout> | undefined;
  update({ phase: "streaming", characters });
  try {
    for await (const event of serverEvents(response, streamSignal)) {
      if (event.trim() === "[DONE]") {
        complete = true;
        break;
      }
      let data: { choices?: CompletionChoice[]; error?: unknown; usage?: unknown } | null;
      try {
        data = JSON.parse(event);
      } catch {
        throw new Error("模型返回了无效的流式响应。");
      }
      checkProviderStatus(data);
      if (data?.error) throw new Error("模型服务中断了流式生成，请重试。");
      usage = chatTokenUsage(data?.usage) ?? usage;
      if (complete) {
        if (usage) break;
        continue;
      }
      const choice = Array.isArray(data?.choices)
        ? data.choices.find((candidate) => candidate && (candidate.index ?? 0) === 0)
        : undefined;
      if (choice?.finish_reason === "content_filter") throw new Error("模型服务拒绝生成此内容。");
      const content = choice?.delta?.content;
      if (typeof content === "string" && content.length) {
        bytes += Buffer.byteLength(content);
        if (bytes > contentLimit) throw new Error("模型返回的内容过大。");
        const clean = visible(content);
        if (clean.activity) activity?.("provider");
        if (clean.text) {
          if (clean.text.trim()) activity?.("body");
          chunks.push(clean.text);
          characters += [...clean.text].length;
          update({ phase: "streaming", characters });
          delta?.(clean.text);
        }
      }
      if (typeof choice?.delta?.reasoning_content === "string" && choice.delta.reasoning_content.trim()) {
        activity?.("provider");
      }
      for (const chunk of Array.isArray(choice?.delta?.tool_calls) ? choice.delta.tool_calls : []) {
        if (!chunk || typeof chunk !== "object") continue;
        const index = chunk.index ?? 0;
        if (!Number.isInteger(index) || index < 0 || index >= 16) throw new Error("模型工具调用超出范围。");
        const id = typeof chunk.id === "string" ? chunk.id : "";
        const name = typeof chunk.function?.name === "string" ? chunk.function.name : "";
        const args = typeof chunk.function?.arguments === "string" ? chunk.function.arguments : "";
        if (!(id || name || args)) continue;
        const tool = tools.get(index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
        if (id && id !== tool.id) tool.id += id;
        tool.function.name += name;
        tool.function.arguments += args;
        bytes += Buffer.byteLength(id + name + args);
        if (bytes > contentLimit) throw new Error("模型返回的内容过大。");
        tools.set(index, tool);
        activity?.("tool");
      }
      if (choice?.finish_reason === "length") throw new Error("模型输出被截断，请重试。");
      if (choice?.finish_reason) {
        complete = true;
        if (usage || !tail) break;
        // Compatible servers sometimes finish the choice without sending the
        // optional usage event or closing the stream.
        tailTimer = setTimeout(() => tail.abort(), 750);
      }
    }
  } catch (error) {
    if (!complete || !tail?.signal.aborted || signal?.aborted) throw error;
  } finally {
    clearTimeout(tailTimer);
  }
  if (!complete) throw new ModelResponseError("interrupted", "连接在生成完成前中断，请重试。");
  if (!chunks.some((text) => text.trim()) && !tools.size)
    throw new ModelResponseError("empty", "流式响应缺少生成内容，请核对接口协议。");
  return {
    content: chunks.join(""),
    tools: [...tools.entries()].sort(([a], [b]) => a - b).map(([, tool]) => tool),
    ...(usage && { usage }),
  };
}
