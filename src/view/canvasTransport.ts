// The WebView has no network privileges. Only the extension host knows the
// authenticated local URL. Browser clients use the same API over loopback.
declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
export const editor =
  typeof acquireVsCodeApi === "function" && document.body.dataset.shared === "true"
    ? acquireVsCodeApi()
    : undefined;
let next = 0;
const pending = new Map<number, (reply: Reply) => void>();
type Reply = { type: string; id: number; status?: number; chunk?: string; error?: string; end?: boolean };
if (editor)
  window.addEventListener("message", ({ data }: MessageEvent<Reply>) => {
    if (data?.type === "canvasReply") pending.get(data.id)?.(data);
  });

export function canvasFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const host = editor;
  if (!host) return fetch(path, init);
  const id = ++next;
  return new Promise((resolve, reject) => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const signal = init.signal;
    const finish = () => {
      pending.delete(id);
      signal?.removeEventListener("abort", cancel);
    };
    const fail = (error: Error) => {
      finish();
      if (stream) stream.error(error);
      else reject(error);
    };
    const cancel = () => {
      host.postMessage({ type: "canvasAbort", id });
      fail(new DOMException("已取消", "AbortError"));
    };
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    pending.set(id, (reply) => {
      if (reply.error) return fail(Error(reply.error));
      if (reply.status) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
          },
        });
        resolve(new Response(body, { status: reply.status }));
      }
      if (reply.chunk) stream?.enqueue(new TextEncoder().encode(reply.chunk));
      if (reply.end) {
        finish();
        stream?.close();
      }
    });
    host.postMessage({ type: "canvasRequest", id, path, method: init.method ?? "GET", body: init.body });
  });
}
