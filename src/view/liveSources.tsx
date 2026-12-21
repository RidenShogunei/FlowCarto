import { useState } from "react";
import type { ArchitectureView } from "../architecture";
import { liveSources } from "../liveSources";
import type { ModelScopeSelection } from "../model";
import type { Send } from "./sourceControl";

export function LiveSources({
  data,
  selection,
  send,
}: {
  data: ArchitectureView;
  selection: ModelScopeSelection;
  send: Send;
}) {
  const [limit, show] = useState(12);
  const { rows, count, added, included } = liveSources(data, selection);
  const open = (file: string, line = 1) =>
    send({ type: "source", revision: data.revision, ref: { file, line, endLine: line } });
  return (
    <section className="pl-sources" aria-label="实时源码">
      <header role="status">
        <strong>本地识别 · R{data.revision}</strong>
        {rows.length ? (
          <span>
            {rows.length} 个源码文件{added > 0 && " · 本轮新增 " + added + " 个"} · 分析范围内 {included} 个
          </span>
        ) : (
          <span>等待 Python、JavaScript 或 TypeScript 源码</span>
        )}
        {data.pending
          ? "正在核对调用…"
          : rows.length > 0 && (
              <span>
                已定位 {count} 处调用{data.partial && " · 部分索引不可用"}
              </span>
            )}
      </header>
      {rows.slice(0, limit).map(({ file, kind, included, symbols, calls, available }) => (
        <div className="pl-source-row" key={file}>
          <button type="button" onClick={() => open(file)} title={file}>
            {kind && <small>{kind === "added" ? "新增" : "修改"}</small>}
            <code>{file}</code>
          </button>
          <div>
            {!included && <span>范围外</span>}
            {!available
              ? data.pending
                ? "索引中"
                : "未能解析"
              : symbols.slice(0, 3).map(({ source, name }, i) => (
                  <button key={i} title={file + " · L" + source.line} onClick={() => open(file, source.line)}>
                    {name}
                  </button>
                ))}
            {symbols.length > 3 && <span>等 {symbols.length} 个声明</span>}
            {calls.length > 0 && (
              <details>
                <summary>{calls.length} 处调用</summary>
                {calls.map(({ label, source, target }, i) => (
                  <div key={i}>
                    <button onClick={() => open(file, source.line)}>
                      L{source.line} {label}
                    </button>{" "}
                    →{" "}
                    <button onClick={() => open(target!.file, target!.line)}>
                      {target!.file} · L{target!.line}
                    </button>
                  </div>
                ))}
              </details>
            )}
          </div>
        </div>
      ))}
      {rows.length > limit && (
        <button type="button" className="text-button" onClick={() => show(limit + 24)}>
          展开更多源码（剩余 {rows.length - limit} 个）
        </button>
      )}
    </section>
  );
}
