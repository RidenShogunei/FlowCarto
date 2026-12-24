import { canvasFetch } from "./canvasTransport";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelSettingsMessage, ModelSettingsReply } from "../modelSettingsProtocol";
import { ModelSettings } from "./modelSettings";

type Receive = (reply: ModelSettingsReply) => void;
function channel(token: string | null, fail: (message: string) => void) {
  let receive: Receive | undefined;
  const active = new Map<string, AbortController>();
  async function send(message: ModelSettingsMessage) {
    const type = message.type;
    if (type === "modelSettingsCancel") {
      active.get("apply")?.abort();
      return;
    }
    const key = type.endsWith("Apply") ? "apply" : type;
    active.get(key)?.abort();
    const op = new AbortController();
    active.set(key, op);
    fail("");
    try {
      const response = await canvasFetch("/settings", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify(message),
        signal: op.signal,
        cache: "no-store",
      });
      if (!response.ok || !response.body) throw Error();
      const input = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "",
        done = false;
      while (true) {
        const chunk = await input.read();
        if (chunk.done) break;
        const parts = (pending + chunk.value).split("\n");
        pending = parts.pop()!;
        for (const line of parts) {
          const reply: ModelSettingsReply = JSON.parse(line);
          if (op.signal.aborted) return;
          if (reply.type !== "modelSettingsProgress") done = true;
          receive?.(reply);
        }
      }
      if (!done) throw Error();
    } catch {
      if (op.signal.aborted) return;
      const text = "请求失败，请检查本地画布服务、输入内容和 CLI 路径。";
      if (type === "cliSettingsDiscover") {
        receive?.({ type: "cliSettingsCandidates", trusted: true, candidates: [], request: message.request });
        fail(text);
      } else if (type === "cliSettingsListModels") {
        receive?.({ type: "cliSettingsModels", models: [], message: text, request: message.request });
      } else if (type === "modelSettingsApply" || type === "cliSettingsApply") {
        receive?.({ type: "modelSettingsResult", ok: false, message: text, request: message.request });
      } else fail(text);
    } finally {
      if (active.get(key) === op) active.delete(key);
    }
  }
  return {
    send,
    subscribe: (handler: Receive) => {
      receive = handler;
      return () => {
        receive = undefined;
        for (const op of active.values()) op.abort();
      };
    },
  };
}

export function CanvasSettings({
  token,
  project,
  close,
}: {
  token: string | null;
  project: string;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [problem, fail] = useState("");
  const bridge = useMemo(() => channel(token, fail), [token]);
  useEffect(() => {
    const box = dialog.current!;
    box.showModal();
    return () => box.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="fc-settings"
      aria-label="模型设置"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="fc-settings-head">
        <span>FlowCarto　/　{project}</span>
        <button className="control" onClick={close}>
          返回画布
        </button>
      </div>
      {problem && <p role="alert">{problem}</p>}
      <ModelSettings {...bridge} />
      <div className="fc-settings-help">
        配置仅用于此项目的
        FlowCarto。测试会用内置样例请求模型，可能消耗额度。切换配置后智能更新会暂停，请回画布确认所选服务后再启用。
      </div>
    </dialog>
  );
}
