import { useEffect, useRef, useState } from "react";
import type { CanvasDestination, CanvasOutline } from "../canvasNavigation";
import type { CanvasSnapshot } from "../canvasProtocol";
import type { LogicAtlas } from "../projectLogic";
import type { Design } from "../designRules";
import { moduleProjection } from "./moduleProjection";
import { mapData } from "./mapData";
import { editor } from "./canvasTransport";
import "./canvasSidebar.css";

export function canvasOutline(
  snapshot: CanvasSnapshot,
  atlas: LogicAtlas | undefined,
  design: Design,
  localBase?: number,
): CanvasOutline {
  const layer = atlas?.layers.project;
  const modules = layer?.architecture ? mapData(moduleProjection(layer, design), []).modules : [];
  return {
    project: snapshot.project,
    revision: snapshot.revision,
    mapRevision: localBase ?? atlas?.revision,
    partial: atlas?.partial,
    modules: modules.map(({ id, title, summary, files }) => ({ id, title, summary, files: files.length })),
    files: snapshot.files.map(({ path, symbols, change }) => ({ path, symbols, change })),
  };
}

export function useCanvasOutline(
  snapshot: CanvasSnapshot,
  atlas: LogicAtlas | undefined,
  design: Design,
  localBase?: number,
) {
  const last = useRef("");
  useEffect(() => {
    if (!editor || document.body.dataset.surface !== "editor") return;
    const outline = canvasOutline(snapshot, atlas, design, localBase);
    const key = JSON.stringify(outline);
    if (last.current === key) return;
    last.current = key;
    editor.postMessage({ type: "canvasOutline", outline });
  }, [snapshot, atlas, design, localBase]);
}

export function CanvasSidebar({
  outline,
  navigate,
  focus,
}: {
  outline?: CanvasOutline;
  navigate: (target: CanvasDestination) => void;
  focus: () => void;
}) {
  const [query, search] = useState("");
  const [limit, more] = useState(80);
  const q = query.trim().toLowerCase();
  const match = (s: string) => s.toLowerCase().includes(q);
  const modules = outline?.modules.filter((m) => match(m.title + " " + m.summary)) ?? [];
  const files =
    outline?.files.flatMap((f) => {
      const hits = q ? f.symbols.filter((s) => match(s.name)) : [];
      return match(f.path) || hits.length ? [{ ...f, hits }] : [];
    }) ?? [];
  return (
    <nav className="fc-sidebar" aria-label="项目导航">
      <div className="fs-header">
        <div>
          <strong>{outline?.project ?? "FlowCarto"}</strong>
          <button onClick={focus}>聚焦画布 ↗</button>
        </div>
        {outline && (
          <>
            <small>
              源码 R{outline.revision}
              {outline.mapRevision !== undefined && " · 业务图 R" + outline.mapRevision}
              {outline.partial && " · 部分覆盖"}
            </small>
            <input
              type="search"
              value={query}
              placeholder="搜索模块、文件或函数"
              aria-label="搜索模块、文件或函数"
              onChange={(e) => {
                search(e.target.value);
                more(80);
              }}
            />
            <div className="fs-shortcuts">
              <button onClick={() => navigate({ kind: "overview" })}>
                {outline.modules.length ? "架构总览" : "AI 业务图"}
              </button>
              <button onClick={() => navigate({ kind: "source" })}>源码图</button>
            </div>
          </>
        )}
      </div>
      {!outline ? (
        <p>等待主画布同步项目索引…</p>
      ) : (
        <div key={q} className="fs-scroll">
          {modules.length > 0 && (
            <details open>
              <summary>业务模块 · {modules.length}</summary>
              {modules.map((m) => (
                <button
                  key={m.id}
                  className="fs-module"
                  title={m.summary}
                  onClick={() => navigate({ kind: "module", id: m.id })}
                >
                  <span>
                    <strong>{m.title}</strong>
                    <small>{m.files} 个文件</small>
                  </span>
                  <small>{m.summary}</small>
                </button>
              ))}
            </details>
          )}
          {!outline.modules.length && !q && <p>暂无架构模块，可先查看源码和调用。</p>}
          {files.length > 0 && (
            <details open>
              <summary>源码文件 · {files.length}</summary>
              {files.slice(0, limit).map((f) => (
                <div key={f.path}>
                  <button className="fs-file" onClick={() => navigate({ kind: "file", file: f.path, line: 1 })}>
                    {f.change && <small>{f.change} · </small>}
                    {f.path}
                  </button>
                  {f.hits.map((s, i) => (
                    <button
                      className="fs-symbol"
                      key={i}
                      onClick={() => navigate({ kind: "file", file: f.path, line: s.line })}
                    >
                      {s.name} · L{s.line}
                    </button>
                  ))}
                </div>
              ))}
              {files.length > limit && (
                <button className="fs-next" onClick={() => more(limit + 80)}>
                  显示更多文件
                </button>
              )}
            </details>
          )}
          {!modules.length && !files.length && <p>{q ? "没有匹配的模块、文件或函数" : "暂无源码文件"}</p>}
        </div>
      )}
    </nav>
  );
}
