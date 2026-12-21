import type { SidebarSummary } from "../sidebarSummary";
import type { Send } from "./sourceControl";
import "./editorSidebar.css";

const destinations = [
  ["architecture", "项目逻辑图", "M2 2h5v5H2z M10 2h4v5h-4z M2 10h5v4H2z M10 10h4v4h-4z"],
  [
    "settings",
    "配置模型或 CLI",
    "M2 4h3m4 0h5M7 2a2 2 0 1 0 0 4a2 2 0 1 0 0-4M2 12h6m4 0h2M10 10a2 2 0 1 0 0 4a2 2 0 1 0 0-4",
  ],
] as const;
const changeLabel = { added: "新增", edited: "修改", deleted: "删除" };
const limit = 6;

export function EditorSidebar({ summary, send }: { summary: SidebarSummary; send: Send }) {
  const { round, revision, live, branch } = summary;
  function diffRow({ file, kind }: NonNullable<SidebarSummary["round"]>["changes"][number]) {
    const index = file.lastIndexOf("/");
    return (
      <button
        type="button"
        className="es-diff"
        key={file}
        title={"对比本轮变化 · " + file}
        aria-label={"对比" + changeLabel[kind] + "的文件 " + file}
        onClick={() =>
          round && revision !== null && send({ type: "diff", revision, against: "round", base: round.base, file })
        }
      >
        <span className="es-change" data-kind={kind}>
          {changeLabel[kind]}
        </span>
        <span className="es-file">
          <span>{file.slice(index + 1)}</span>
          {index >= 0 && <small>{file.slice(0, index)}</small>}
        </span>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
          <path d="M2 1.5h12v13H2z M5 5h6 M8 2.5v5 M5 11h6" />
        </svg>
      </button>
    );
  }
  return (
    <main className="es-root" aria-label="工作台侧栏">
      <header>
        <strong title={summary.title}>{summary.title}</strong>
        <div className="es-meta">
          <span className="es-mode" data-live={live}>
            {live ? "实时" : "回看"}
          </span>
          {branch && (
            <span className="es-branch" title={branch}>
              {branch}
            </span>
          )}
          {revision !== null && <span>R{revision}</span>}
        </div>
      </header>
      <nav aria-label="编辑器导航">
        <h2>编辑器导航</h2>
        {destinations.map(([section, label, path]) => (
          <button
            type="button"
            key={section}
            aria-current={section === summary.section ? "page" : undefined}
            onClick={() => send({ type: "openEditor", tab: section })}
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
              <path d={path} />
            </svg>
            {label}
            {section === "architecture" && summary.businessStatus && <small>{summary.businessStatus}</small>}
          </button>
        ))}
      </nav>
      <section aria-label="本轮变化">
        <h2>本轮变化 {round && <span>{round.changes.length}</span>}</h2>
        {!live ? (
          <div className="es-return">
            <p>正在查看历史修订。</p>
            <button type="button" className="text-button" onClick={() => send({ type: "live" })}>
              返回实时
            </button>
          </div>
        ) : !round || revision === null ? (
          <p>等待首份完整结构</p>
        ) : (
          <>
            <p role="status">
              {new Date(round.startedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 起
              {round.pending ? " · 关系核对中" : round.changes.length ? " · 点击文件查看差异" : " · 暂无文件变化"}
            </p>
            {round.changes.slice(0, limit).map(diffRow)}
            {round.changes.length > limit && (
              <details>
                <summary>其余 {round.changes.length - limit} 个文件</summary>
                {round.changes.slice(limit).map(diffRow)}
              </details>
            )}
          </>
        )}
      </section>
    </main>
  );
}
