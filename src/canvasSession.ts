import { checkCanvasTrust, cliPrompt } from "./codexCli";
import { openCodexThread, type CodexThread } from "./codexThread";
import { modelConnection, type ModelProfile, type ModelMessage } from "./modelCompletion";
import type { ModelProgressListener } from "./modelProgress";
import type { Completion } from "./modelStream";

type Request = { messages: ModelMessage[]; formats: object[]; reasoningEffortNone: true };
type Mode = "build" | "review";
type Channel = Pick<CodexThread, "ready" | "turn" | "close">;
type Open = (...args: Parameters<typeof openCodexThread>) => Promise<Channel | undefined>;

// Diff inputs always refer to the watcher's comparison base. Reuse scope only
// when the anchor IDs, nearby evidence, line masking and candidate set all match.
export class CanvasSession {
  private thread?: Channel;
  private controller = new AbortController();
  private identity = "";
  private rejected = false;
  private running = false;
  private scopes = new Map<string, string>();
  private instructions = "";
  private retiring = new Set<Promise<void>>();
  private count = 0;
  private short = false;

  constructor(private open: Open = openCodexThread) {}
  get status() {
    return this.rejected
      ? ("single" as const)
      : this.thread?.ready
        ? this.short
          ? ("delta" as const)
          : ("ready" as const)
        : undefined;
  }
  private drop() {
    const stopping = this.thread?.close();
    if (stopping) {
      this.retiring.add(stopping);
      void stopping.finally(() => this.retiring.delete(stopping));
    }
    this.thread = undefined;
    this.scopes.clear();
    this.count = 0;
    this.short = false;
    this.instructions = "";
  }
  reset() {
    this.controller.abort();
    this.controller = new AbortController();
    this.drop();
    this.identity = "";
    this.rejected = false;
  }
  async settled() {
    await Promise.allSettled([...this.retiring]);
  }
  private prompt(request: Request, mode: Mode) {
    this.short = false;
    if (mode === "build") {
      this.scopes.clear();
      this.instructions = "";
      return cliPrompt(request);
    }
    const rules = String(request.messages[0].content);
    const rows: Record<string, unknown>[] = JSON.parse(String(request.messages[1].content));
    const same = this.instructions === rules;
    if (!same) this.scopes.clear();
    this.instructions = rules;
    const changes = rows.map(({ id, before, after, ...scope }) => {
      const key = String(id);
      const data = JSON.stringify(scope);
      if (this.scopes.get(key) === data) {
        this.short = true;
        return { id, before, after };
      }
      this.scopes.set(key, data);
      return { id, ...scope, before, after };
    });
    if (same) return JSON.stringify(changes);
    return cliPrompt({
      ...request,
      messages: [
        {
          role: "system",
          content:
            rules +
            "\n后续 JSON 数组沿用本次核对要求。只回答当前数组内的 id。仅提供 id、before、after 时，沿用该 id 最近一次完整的文件、邻近行和原图依据。每次是相对对比基线的独立差异，不累加旧补丁。区分总轮数与额外重试数，说明限制条件。",
        },
        { role: "user", content: JSON.stringify(changes) },
      ],
    });
  }
  async answer(
    profile: ModelProfile,
    cancel: AbortSignal,
    progress: ModelProgressListener,
    request: Request,
    mode: Mode,
  ) {
    if (profile.backend !== "cli" || profile.cli !== "codex" || !profile.cliModel || this.running) return;
    checkCanvasTrust();
    const key = JSON.stringify([profile.path, profile.cliModel]);
    if (this.identity !== key) this.reset();
    this.identity = key;
    if (this.rejected) return;
    this.running = true;
    const signal = AbortSignal.any([cancel, this.controller.signal]);
    try {
      signal.throwIfAborted();
      if (!this.thread?.ready || this.count >= 32) {
        this.drop();
        // A failed capability check can fall back only before sending a turn.
        const channel = await this.open(profile, signal).catch(() => undefined);
        if (signal.aborted) {
          void channel?.close();
          signal.throwIfAborted();
        }
        if (!channel?.ready) {
          void channel?.close();
          this.rejected = true;
          return;
        }
        this.thread = channel;
      }
      const thread = this.thread;
      const result = await thread.turn(this.prompt(request, mode), signal, progress);
      signal.throwIfAborted();
      this.count++;
      if (!thread.ready) this.drop();
      return result;
    } catch (error) {
      this.drop();
      throw error;
    } finally {
      this.running = false;
    }
  }
}

export async function canvasAnswer(
  profile: ModelProfile,
  signal: AbortSignal,
  progress: ModelProgressListener,
  session: CanvasSession | undefined,
  mode: Mode,
  request: Request,
): Promise<Completion> {
  const result = await session?.answer(profile, signal, progress, request, mode);
  if (result) return result;
  signal.throwIfAborted();
  // The API review transport remains non-streaming.
  const connection = modelConnection(profile, signal, progress, "analysis", mode !== "review");
  try {
    return await connection.complete(request);
  } finally {
    connection.dispose();
  }
}
