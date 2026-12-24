import { canvasFetch } from "./canvasTransport";
import { createContext, useContext, useEffect, useState } from "react";
import { emptyDesign, parseDesign, type Capability, type Design } from "../designRules";
import type { DesignSnapshot } from "../designStore";
import type { ViewMessage } from "../model";
import type { LogicLayer } from "../projectLogic";
import { capabilities } from "./moduleProjection";
import { DesignEditor } from "./designEditor";

type Command = Extract<ViewMessage, { type: "architectureDesign" }>;
type Operation = Omit<Command, "type" | "request">;
type Transport = (operation: Operation) => Promise<unknown>;
export const DesignChannel = createContext<Transport | undefined>(undefined);

export function editorChannel(send: (m: ViewMessage) => void): Transport {
  return (op) =>
    new Promise((resolve, reject) => {
      const request = crypto.randomUUID();
      function clear() {
        window.removeEventListener("message", receive);
        clearTimeout(timer);
      }
      function receive(e: MessageEvent) {
        if (e.data?.type !== "architectureDesignResult" || e.data.request !== request) return;
        clear();
        if (e.data.error) reject(Error(e.data.error));
        else resolve(e.data.value);
      }
      const timer = setTimeout(() => {
        clear();
        reject(Error("编辑器未响应，请重新打开架构设置。"));
      }, 120000);
      window.addEventListener("message", receive);
      send({ ...op, type: "architectureDesign", request });
    });
}

export function canvasChannel(token: string): Transport {
  return async (op) => {
    if (op.action === "export") {
      const a = document.createElement("a");
      a.download = "flowcarto.design.json";
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(parseDesign(op.design), null, 2)], { type: "application/json" }),
      );
      a.href = url;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return;
    }
    if (op.action === "import") {
      const file = await new Promise<File | undefined>((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json";
        input.onchange = () => resolve(input.files?.[0]);
        input.oncancel = () => resolve(undefined);
        input.click();
      });
      if (!file) return;
      if (file.size > 524288) throw Error("定义文件不能超过 512 KiB。");
      return parseDesign(JSON.parse(await file.text()));
    }
    const writing = op.action === "save" || !!op.patch;
    const response = await canvasFetch(op.action === "reviews" ? "/reviews" : "/design", {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      cache: "no-store",
      method: writing ? "POST" : "GET",
      body: writing ? JSON.stringify(op) : undefined,
    });
    if (!response.ok) throw Error("无法访问本机架构定义，请核对服务版本。");
    const value = await response.json();
    if (value.error) throw Error(value.error);
    return value;
  };
}

export function useDesign(layer?: LogicLayer) {
  const channel = useContext(DesignChannel);
  const [state, setState] = useState<DesignSnapshot>();
  const [error, setError] = useState("");
  const [editing, edit] = useState<Capability[]>();
  useEffect(() => {
    if (!channel || editing) return;
    let active = true,
      loading = false;
    async function sync() {
      if (!active || loading || document.hidden) return;
      loading = true;
      try {
        const next = (await channel!({ action: "read" })) as DesignSnapshot;
        if (active) {
          setState((old) => (old?.revision === next.revision ? old : next));
          setError("");
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "读取架构定义失败");
      } finally {
        loading = false;
      }
    }
    void sync();
    const timer = setInterval(sync, 8000);
    window.addEventListener("focus", sync);
    return () => {
      active = false;
      window.removeEventListener("focus", sync);
      clearInterval(timer);
    };
  }, [channel, editing]);
  const design = state?.design ?? emptyDesign();
  const control = channel && (
    <>
      <button
        type="button"
        className="control fc-stop"
        title={error || "调整模块、归属和约束，导入或导出架构定义"}
        disabled={!state}
        onClick={() => edit(capabilities(layer))}
      >
        {layer?.architecture ? "编辑架构" : "架构偏好"}
      </button>
      {error && <span role="alert">{error}</span>}
      {state && editing && (
        <DesignEditor
          design={design}
          modules={editing}
          onClose={() => edit(undefined)}
          onSave={async (next) => {
            const saved = (await channel({
              action: "save",
              revision: state.revision,
              design: next,
            })) as DesignSnapshot;
            setState(saved);
            setError("");
          }}
          onImport={async () => (await channel({ action: "import" })) as Design | undefined}
          onExport={async (next) => {
            await channel({ action: "export", design: next });
          }}
        />
      )}
    </>
  );
  return { design, control };
}
