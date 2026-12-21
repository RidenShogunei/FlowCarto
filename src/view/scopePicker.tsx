import { useCallback, useEffect, useState } from "react";
import type {
  AnalysisPathScope,
  AnalysisScopeSummary,
  ModelCoverage,
  ScopeBrowse,
  ScopeBrowseItem,
  ScopePreview,
  ViewMessage,
} from "../model";
import { emptyPathScope, normalizeScopePath, pathScopeEmpty, revokePath } from "../analysisScope";
import type { Send } from "./sourceControl";

let nextRequest = 0;

/** Sends one request to the host and calls back once with its reply; returns a function that stops listening. */
function ask(send: Send, message: ViewMessage & { request: number }, receive: (data: any) => void) {
  function listener(event: MessageEvent) {
    if (event.data?.type !== message.type || event.data.request !== message.request) return;
    window.removeEventListener("message", listener);
    receive(event.data);
  }
  window.addEventListener("message", listener);
  send(message);
  return () => window.removeEventListener("message", listener);
}

function scopeKey(paths: AnalysisPathScope) {
  return [paths.include, paths.exclude, paths.grant ?? []];
}

type PreviewState = { key: string; preview?: ScopePreview; list: string[]; error?: string; loading?: boolean };
export type PreviewResult = PreviewState & {
  query: string;
  setQuery: (query: string) => void;
  loadMore: () => void;
};

/** The files a selection covers, paged so every file can be inspected however large the project is. */
export function useScopePreview(
  send: Send,
  revision: number | null | undefined,
  group: "product" | "all",
  paths: AnalysisPathScope,
) {
  const [query, setQuery] = useState("");
  const key = JSON.stringify([revision, group, ...scopeKey(paths), query.trim()]);
  const [state, setState] = useState<PreviewState>();
  useEffect(() => {
    if (revision == null) return;
    let stop = () => {};
    const timer = setTimeout(() => {
      stop = ask(
        send,
        {
          type: "modelScopePreview",
          request: ++nextRequest,
          revision,
          scope: group,
          paths,
          query: query.trim() || undefined,
        },
        (data) => setState({ key, preview: data.preview, list: data.preview?.list ?? [], error: data.error }),
      );
    }, 150);
    return () => {
      clearTimeout(timer);
      stop();
    };
    // The key captures every input of the request.
  }, [key, send]);
  const current = state?.key === key ? state : undefined;
  const offset = current?.preview?.listNext;
  const loading = current?.loading;
  const loadMore = useCallback(() => {
    if (revision == null || offset == null || loading) return;
    setState((previous) => (previous?.key === key ? { ...previous, loading: true } : previous));
    ask(
      send,
      {
        type: "modelScopePreview",
        request: ++nextRequest,
        revision,
        scope: group,
        paths,
        offset,
        query: query.trim() || undefined,
      },
      (data) =>
        setState((previous) =>
          previous?.key !== key || previous.preview?.listNext !== offset
            ? previous
            : data.preview
              ? { key, preview: data.preview, list: [...previous.list, ...data.preview.list] }
              : { ...previous, loading: false, error: data.error },
        ),
    );
    // The key captures every input of the request.
  }, [key, offset, loading, send]);
  if (revision == null) return undefined;
  return { ...(current ?? { key, list: [] }), query, setQuery, loadMore } as PreviewResult;
}

function shortList(items: string[], limit = 3) {
  return items.length > limit
    ? items.slice(0, limit).join("、") + " 等 " + items.length + " 项"
    : items.join("、");
}

export function scopeText(scope: AnalysisPathScope & { extended?: string[] }) {
  if (pathScopeEmpty(scope) && !scope.extended?.length) return "整个项目";
  const granted = scope.extended ?? scope.grant ?? [];
  return (
    (scope.include.length ? "包含 " + shortList(scope.include) : "整个项目") +
    (scope.exclude.length ? " · 排除 " + shortList(scope.exclude) : "") +
    (granted.length ? " · 扩展 " + shortList(granted) : "")
  );
}

export function ScopeSummary({ scope }: { scope: AnalysisScopeSummary }) {
  const full = [
    ...scope.include.map((path) => "包含 " + path),
    ...scope.exclude.map((path) => "排除 " + path),
    ...scope.extended.map((path) => "扩展 " + path),
  ].join("\n");
  return (
    <span className="biz-scope-summary" title={full || undefined} data-scope-files={scope.files}>
      范围 {scope.group === "all" ? "包含辅助场景" : "正式功能"} · {scopeText(scope)} · {scope.files} 个文件
    </span>
  );
}

function PathChips({
  title,
  items,
  disabled,
  remove,
}: {
  title: string;
  items: string[];
  disabled: boolean;
  remove: (path: string) => void;
}) {
  if (!items.length) return null;
  return (
    <ul className="biz-scope-chips" aria-label={title}>
      <li>
        <strong>{title}</strong>
      </li>
      {items.map((path) => (
        <li key={path}>
          <code>{path}</code>
          <button
            type="button"
            className="text-button"
            disabled={disabled}
            aria-label={"移除" + title + " " + path}
            onClick={() => remove(path)}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Adds rules for several paths at once; a path is never both included and excluded. */
export function addScopeRules(
  paths: AnalysisPathScope,
  kind: "include" | "exclude",
  items: string[],
): AnalysisPathScope {
  const chosen = new Set(items);
  const keep = (list: string[]) => list.filter((path) => !chosen.has(path));
  const add = (list: string[]) => [...new Set([...list, ...items])].sort();
  // Excluding a granted file withdraws the grant, otherwise the grant would keep it selected.
  const grant = kind === "exclude" ? keep(paths.grant ?? []) : (paths.grant ?? []);
  return {
    include: kind === "include" ? add(paths.include) : keep(paths.include),
    exclude: kind === "exclude" ? add(paths.exclude) : keep(paths.exclude),
    ...(grant.length ? { grant } : {}),
  };
}

export function removeScopeRules(paths: AnalysisPathScope, items: string[]): AnalysisPathScope {
  const chosen = new Set(items);
  const keep = (list: string[]) => list.filter((path) => !chosen.has(path));
  const grant = keep(paths.grant ?? []);
  return { include: keep(paths.include), exclude: keep(paths.exclude), ...(grant.length ? { grant } : {}) };
}

function ruleOf(paths: AnalysisPathScope, path: string) {
  return paths.include.includes(path)
    ? "包含"
    : paths.exclude.includes(path)
      ? "排除"
      : paths.grant?.includes(path)
        ? "已授权"
        : undefined;
}

type BrowseState = {
  key: string;
  items: ScopeBrowseItem[];
  listing?: ScopeBrowse;
  error?: string;
  loading?: boolean;
};

/** A lazily loaded project tree for picking several folders and files to include or exclude. */
function ScopeBrowser({
  send,
  revision,
  group,
  paths,
  setPaths,
  disabled,
}: {
  send: Send;
  revision: number;
  group: "product" | "all";
  paths: AnalysisPathScope;
  setPaths: (paths: AnalysisPathScope) => void;
  disabled: boolean;
}) {
  const [directory, setDirectory] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [state, setState] = useState<BrowseState>();
  const key = JSON.stringify([revision, group, ...scopeKey(paths), directory]);
  useEffect(
    () =>
      ask(
        send,
        { type: "modelScopeBrowse", request: ++nextRequest, revision, scope: group, paths, directory },
        (data) => setState({ key, items: data.listing?.items ?? [], listing: data.listing, error: data.error }),
      ),
    // The key captures every input of the request.
    [key, send],
  );
  const current = state?.key === key ? state : undefined;
  const next = current?.listing?.next;
  function loadMore() {
    if (next == null || current?.loading) return;
    setState((previous) => (previous?.key === key ? { ...previous, loading: true } : previous));
    ask(
      send,
      { type: "modelScopeBrowse", request: ++nextRequest, revision, scope: group, paths, directory, offset: next },
      (data) =>
        setState((previous) =>
          previous?.key !== key || previous.listing?.next !== next
            ? previous
            : data.listing
              ? { key, items: [...previous.items, ...data.listing.items], listing: data.listing }
              : { ...previous, loading: false, error: data.error },
        ),
    );
  }
  const toggle = (path: string, on: boolean) =>
    setSelected((items) => (on ? [...new Set([...items, path])] : items.filter((item) => item !== path)));
  const apply = (change: (paths: AnalysisPathScope) => AnalysisPathScope) => {
    setPaths(change(paths));
    setSelected([]);
  };
  const crumbs = directory ? directory.split("/") : [];
  const rows = current?.items ?? [];
  const pageSelected = rows.length > 0 && rows.every((item) => selected.includes(item.path));
  return (
    <section className="biz-scope-browser" aria-label="浏览并选择项目文件">
      <nav className="biz-scope-crumbs" aria-label="当前目录">
        <button
          type="button"
          className="text-button"
          aria-current={directory ? undefined : "location"}
          onClick={() => setDirectory("")}
        >
          项目根目录
        </button>
        {crumbs.map((part, index) => {
          const path = crumbs.slice(0, index + 1).join("/");
          return (
            <span key={path}>
              {" "}
              /{" "}
              <button
                type="button"
                className="text-button"
                aria-current={path === directory ? "location" : undefined}
                onClick={() => setDirectory(path)}
              >
                {part}
              </button>
            </span>
          );
        })}
      </nav>
      {current?.error && (
        <p className="notice" role="alert">
          {current.error}
        </p>
      )}
      {!current && <p role="status">正在读取目录…</p>}
      {current?.listing && (
        <>
          <label className="biz-scope-all">
            <input
              type="checkbox"
              checked={pageSelected}
              disabled={disabled || !rows.length}
              onChange={(event) => {
                const checked = event.target.checked;
                setSelected((items) =>
                  checked
                    ? [...new Set([...items, ...rows.map((item) => item.path)])]
                    : items.filter((item) => !rows.some((row) => row.path === item)),
                );
              }}
            />
            选择本页全部（{rows.length} / {current.listing.total} 项）
          </label>
          <ul className="biz-scope-tree" aria-label={(directory || "项目根目录") + " 的内容"}>
            {rows.map((item) => {
              const name = item.path.slice(directory ? directory.length + 1 : 0);
              const rule = ruleOf(paths, item.path);
              const coverage = item.selected === item.files ? "all" : item.selected ? "some" : "none";
              return (
                <li key={item.path} data-path={item.path} data-coverage={coverage}>
                  <input
                    type="checkbox"
                    aria-label={"选择 " + item.path}
                    checked={selected.includes(item.path)}
                    disabled={disabled}
                    onChange={(event) => toggle(item.path, event.target.checked)}
                  />
                  {item.directory ? (
                    <button
                      type="button"
                      className="text-button"
                      aria-label={"打开目录 " + item.path}
                      onClick={() => setDirectory(item.path)}
                    >
                      {name}/
                    </button>
                  ) : (
                    <code>{name}</code>
                  )}
                  {rule && <span className="biz-scope-rule">{rule}</span>}
                  <span className="biz-scope-count">
                    {item.directory
                      ? item.selected + " / " + item.files + " 个文件在范围内"
                      : item.selected
                        ? "在范围内"
                        : "不在范围内"}
                  </span>
                </li>
              );
            })}
          </ul>
          {next != null && (
            <button type="button" className="text-button" disabled={current.loading} onClick={loadMore}>
              加载更多（已显示 {rows.length} / {current.listing.total}）
            </button>
          )}
        </>
      )}
      <div className="biz-scope-add" role="group" aria-label="对所选项目">
        <span role="status">已选 {selected.length} 项</span>
        <button
          type="button"
          className="control"
          disabled={disabled || !selected.length}
          onClick={() => apply((scope) => addScopeRules(scope, "include", selected))}
        >
          包含所选
        </button>
        <button
          type="button"
          className="control"
          disabled={disabled || !selected.length}
          onClick={() => apply((scope) => addScopeRules(scope, "exclude", selected))}
        >
          排除所选
        </button>
        <button
          type="button"
          className="text-button"
          disabled={disabled || !selected.some((path) => ruleOf(paths, path))}
          onClick={() => apply((scope) => removeScopeRules(scope, selected))}
        >
          移除所选规则
        </button>
        {selected.length > 0 && (
          <button type="button" className="text-button" onClick={() => setSelected([])}>
            清除选择
          </button>
        )}
      </div>
    </section>
  );
}

export function ScopePicker({
  send,
  revision,
  group,
  paths,
  setPaths,
  result,
  disabled,
}: {
  send: Send;
  revision: number;
  group: "product" | "all";
  paths: AnalysisPathScope;
  setPaths: (paths: AnalysisPathScope) => void;
  result?: PreviewResult;
  disabled: boolean;
}) {
  const [text, setText] = useState("");
  const [kind, setKind] = useState<"include" | "exclude">("include");
  const preview = result?.preview;
  const candidate = normalizeScopePath(text);
  function add() {
    if (!candidate || disabled) return;
    setPaths(addScopeRules(paths, kind, [candidate]));
    setText("");
  }
  return (
    <details className="biz-context biz-scope-picker" data-scope-files={preview?.files}>
      <summary>
        <strong>分析范围</strong>
        <span>{scopeText(paths)}</span>
        <span role="status">
          {preview
            ? "本次范围 " + preview.files + " 个文件（项目共 " + preview.projectFiles + " 个）"
            : result?.error
              ? ""
              : "正在计算范围…"}
        </span>
        <span>展开可浏览目录并勾选文件</span>
      </summary>
      <ScopeBrowser
        send={send}
        revision={revision}
        group={group}
        paths={paths}
        setPaths={setPaths}
        disabled={disabled}
      />
      <div className="biz-scope-add" role="group" aria-label="按路径添加">
        <select
          className="control"
          aria-label="路径用途"
          value={kind}
          disabled={disabled}
          onChange={(event) => setKind(event.target.value === "exclude" ? "exclude" : "include")}
        >
          <option value="include">包含</option>
          <option value="exclude">排除</option>
        </select>
        <input
          aria-label="目录或文件"
          placeholder="也可直接输入，例如 src/orders 或 src/main.ts"
          value={text}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className="control" disabled={disabled || !candidate} onClick={add}>
          添加
        </button>
        {!pathScopeEmpty(paths) && (
          <button
            type="button"
            className="text-button"
            disabled={disabled}
            onClick={() => setPaths(emptyPathScope)}
          >
            清空范围
          </button>
        )}
      </div>
      {text.trim() && !candidate && <p className="notice">请填写项目内的相对目录或文件路径。</p>}
      <PathChips
        title="包含"
        items={paths.include}
        disabled={disabled}
        remove={(path) => setPaths(removeScopeRules(paths, [path]))}
      />
      <PathChips
        title="排除"
        items={paths.exclude}
        disabled={disabled}
        remove={(path) => setPaths(removeScopeRules(paths, [path]))}
      />
      <PathChips
        title="已授权"
        items={paths.grant ?? []}
        disabled={disabled}
        remove={(path) => setPaths(revokePath(paths, path))}
      />
      {result?.error && (
        <p className="notice" role="alert">
          {result.error}
        </p>
      )}
      {preview && (
        <>
          <p>
            本次范围 {preview.files} 个文件，项目共 {preview.projectFiles} 个。
            {preview.groupExcluded > 0 &&
              " 另有 " + preview.groupExcluded + " 个测试、样例或开发文件不计入「正式功能」。"}
          </p>
          {preview.unmatched.length > 0 && (
            <p className="notice" role="alert">
              以下路径没有匹配的文件：{preview.unmatched.join("、")}
            </p>
          )}
          {preview.files === 0 && (
            <p className="notice" role="alert">
              所选范围内没有可分析的文件，请调整包含或排除项。
            </p>
          )}
        </>
      )}
      {result && (preview?.files || result.query) ? (
        <details className="biz-scope-files">
          <summary>预览文件列表（共 {preview?.files ?? "…"} 个）</summary>
          <input
            aria-label="筛选预览文件"
            placeholder="按路径筛选"
            value={result.query}
            onChange={(event) => result.setQuery(event.target.value)}
          />
          {preview && (
            <>
              <ul>
                {result.list.map((file) => (
                  <li key={file}>
                    <code>{file}</code>
                  </li>
                ))}
              </ul>
              <p role="status">
                已显示 {result.list.length} / {preview.listTotal} 个{preview.query ? "匹配的" : ""}文件
              </p>
              {preview.listNext != null && (
                <button type="button" className="text-button" disabled={result.loading} onClick={result.loadMore}>
                  加载更多
                </button>
              )}
            </>
          )}
        </details>
      ) : null}
    </details>
  );
}

export type TaskPhase = "准备" | "生成中" | "已暂停" | "已取消" | "失败" | "完成";

/** Files read within the run's scope; unknown until the run reports its scope. */
export function readProgress(coverage?: ModelCoverage) {
  const total = coverage ? (coverage.scopeFiles ?? coverage.files) : undefined;
  if (!coverage || total === undefined) return { state: "unknown" as const, text: "范围确定后开始计数" };
  if (total === 0) return { state: "empty" as const, total, read: 0, text: "本次范围没有可读取的文件" };
  const read = Math.min(total, coverage.scopeRead ?? Math.max(0, total - coverage.pending));
  const percent =
    read === total ? 100 : Math.min(99, Math.max(read > 0 ? 1 : 0, Math.round((read / total) * 100)));
  return {
    state: read === total ? ("complete" as const) : ("partial" as const),
    total,
    read,
    percent,
    text: read + "/" + total + " · 约 " + percent + "% · " + coverage.pending + " 个待检查",
  };
}

export function ReadProgress({ coverage, phase }: { coverage?: ModelCoverage; phase: TaskPhase }) {
  const { state, total, read, percent, text } = readProgress(coverage);
  const known = percent !== undefined;
  return (
    <div
      className="biz-read-progress"
      data-phase={phase}
      data-state={state}
      data-scope-read={read}
      data-scope-files={total}
    >
      <span className="biz-phase">{phase}</span>
      <span>本次文件读取进度</span>
      <span
        className="biz-progress-track"
        role="progressbar"
        aria-label="本次文件读取进度"
        aria-valuemin={0}
        aria-valuemax={known ? total : undefined}
        aria-valuenow={known ? read : undefined}
        aria-valuetext={text}
      >
        <span style={known ? { width: percent + "%" } : undefined} />
      </span>
      <span className="biz-progress-text">{text}</span>
      {coverage && (
        <span>
          本次范围 {total} 个 · 项目共 {coverage.files} 个文件
        </span>
      )}
    </div>
  );
}
