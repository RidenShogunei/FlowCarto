import { CanvasDialog } from "./canvasDialog";
import { canvasFetch, editor } from "./canvasTransport";
import { DesignChannel, canvasChannel } from "./designBridge";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { diffLines } from "diff";
import type { CanvasCall, CanvasFile, CanvasSnapshot, CanvasUpdate, FileText } from "../canvasProtocol";
import { canvasLayer } from "../canvasLayer";
import "./tokens.css";
import "./styles.css";
import "./projectLogic.css";
import { LogicPlot, wireKey, type Camera } from "./instrumentPlot";
import { applyTheme, Icon, ThemePicker } from "./instruments";
import { CanvasSettings } from "./canvasSettings";
import { CanvasSidebar } from "./canvasSidebar";
import type { CanvasOutline, CanvasDestination } from "../canvasNavigation";
import { BusinessCanvas, OpenSource } from "./canvasBusinessView";
import "./codexCanvas.css";

const token = editor ? null : location.hash.slice(1) || sessionStorage.getItem("canvas");
if (token) {
  sessionStorage.setItem("canvas", token);
  history.replaceState(null, "", location.pathname);
}
applyTheme(editor ? document.documentElement.dataset.workbenchTheme : localStorage.getItem("theme"));
const api = (url: string, method = "GET") =>
  canvasFetch(url, { method, headers: { Authorization: "Bearer " + token }, cache: "no-store" });
type Focus = { file: string; line?: number; symbol?: string };
type Panel = { kind: "file"; focus: Focus } | { kind: "wire"; from: string; to: string } | { kind: "changes" };

function CallList({ calls, open }: { calls: CanvasCall[]; open: (f: Focus) => void }) {
  return (
    <div className="fc-calls">
      {calls.map(({ source, target, label }, i) => (
        <div key={i}>
          <b>{label}</b>
          <button onClick={() => open({ file: source.file, line: source.line })}>
            {source.file} · L{source.line}
          </button>
          <span> → </span>
          <button onClick={() => open({ file: target.file, line: target.line })}>
            {target.file} · L{target.line}
          </button>
        </div>
      ))}
    </div>
  );
}

function Source({
  file,
  snapshot,
  focus,
  open,
}: {
  file: CanvasFile;
  snapshot: CanvasSnapshot;
  focus: Focus;
  open: (f: Focus) => void;
}) {
  const [loaded, setLoaded] = useState<{ revision: number; data: FileText }>();
  const [problem, failed] = useState(false);
  const [diff, toggle] = useState(!!file.change && !focus.line && !focus.symbol);
  const code = useRef<HTMLPreElement>(null);
  const symbol =
    file.symbols.find((s) => s.name === focus.symbol && s.line === focus.line) ??
    file.symbols.find((s) => s.name === focus.symbol);
  const line = symbol?.line ?? focus.line ?? 1;
  useEffect(() => {
    let live = true;
    failed(false);
    api("/file?" + new URLSearchParams({ file: file.path, revision: String(snapshot.revision) }))
      .then(async (r) => {
        if (!r.ok) throw Error();
        const data = await r.json();
        if (live) setLoaded({ revision: snapshot.revision, data });
      })
      .catch(() => {
        if (live) failed(true);
      });
    return () => {
      live = false;
    };
  }, [snapshot.revision, file.path]);
  const data = loaded?.revision === snapshot.revision ? loaded.data : undefined;
  const changes = useMemo(
    () =>
      data && file.change && diff
        ? diffLines(data.original ?? "", data.current ?? "", { maxEditLength: 2000 })
        : undefined,
    [data, diff, file.change],
  );
  const lines = (data?.current ?? data?.original ?? "").split(/\r?\n/);
  const [offset, move] = useState(Math.max(0, line - 12));
  useEffect(() => move(Math.max(0, line - 12)), [line]);
  useEffect(() => {
    if (!code.current) return;
    const changed = code.current.querySelector<HTMLElement>(".added,.removed");
    code.current.scrollTop = changed ? Math.max(0, changed.offsetTop - 60) : Math.max(0, (line - offset - 4) * 21);
  }, [line, offset, diff, data]);
  const calls = snapshot.calls.filter((c) => c.source.file === file.path || c.target.file === file.path);
  return (
    <>
      <div className="fc-title">{file.path}</div>
      {data?.current !== undefined && <OpenSource file={file.path} revision={snapshot.revision} line={line} />}
      <div className="fc-tags">
        {file.symbols.map((s, i) => (
          <button
            key={i}
            aria-pressed={symbol === s}
            onClick={() => {
              open({ file: file.path, symbol: s.name, line: s.line });
              toggle(false);
              move(Math.max(0, s.line - 12));
            }}
          >
            {s.name} · L{s.line}
          </button>
        ))}
      </div>
      {file.change && (
        <div className="fc-tabs">
          <button aria-pressed={diff} onClick={() => toggle(true)}>
            对比打开时
          </button>
          <button aria-pressed={!diff} onClick={() => toggle(false)}>
            {data?.current === undefined ? "删除前源码" : "当前源码"}
          </button>
        </div>
      )}
      {!data ? (
        <p>{problem ? "暂时无法读取此修订" : "正在读取源码…"}</p>
      ) : diff && file.change ? (
        changes ? (
          <pre ref={code}>
            {changes.map((c, i) => (
              <span key={i} className={c.added ? "added" : c.removed ? "removed" : ""}>
                {c.value.replace(/^(.+)$/gm, c.added ? "+ $1" : c.removed ? "− $1" : "  $1")}
              </span>
            ))}
          </pre>
        ) : (
          <p>差异过大，请切换到源码。</p>
        )
      ) : (
        <>
          {offset > 0 && <button onClick={() => move(Math.max(0, offset - 160))}>上一段</button>}
          <pre ref={code}>
            {lines.slice(offset, offset + 180).map((text, i) => (
              <span key={offset + i} className={line === offset + i + 1 ? "line" : ""}>
                <i>{offset + i + 1}</i>
                {text}
              </span>
            ))}
          </pre>
          {offset + 180 < lines.length && <button onClick={() => move(offset + 160)}>下一段</button>}
        </>
      )}
      <h3>关联调用 · {calls.length}</h3>
      <CallList calls={calls} open={open} />
    </>
  );
}

function App({ visible }: { visible: boolean }) {
  const [state, set] = useState<CanvasUpdate>({ serial: -1 });
  const [status, report] = useState("正在连接");
  const [stopped, stop] = useState(false);
  const [monitor, inspectMonitor] = useState(false);
  const [settings, configure] = useState(document.body.dataset.settings === "true");
  useEffect(() => {
    if (!editor) return;
    const receive = (event: MessageEvent) => {
      if (event.data?.type === "canvasSettings") configure(true);
      if (event.data?.type === "workbenchTheme") applyTheme(event.data.theme);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  const [mode, switchMode] = useState<"business" | "source">();
  const business = mode
    ? mode === "business"
    : !!(state.business?.enabled || state.business?.atlas || state.business?.error || state.business?.cacheError);
  const businessHome = useRef<((moduleId?: string) => void) | null>(null);
  const [folder, dir] = useState("");
  const [query, search] = useState("");
  const [page, turn] = useState(0);
  const [panel, show] = useState<Panel>();
  const [fromBusiness, returnToBusiness] = useState(false);
  const [stack, push] = useState<Panel[]>([]);
  const cameras = useRef(new Map<string, Camera>());
  const back = () => {
    if (fromBusiness && !stack.length) {
      returnToBusiness(false);
      switchMode("business");
    } else if (panel) {
      show(stack.at(-1));
      push(stack.slice(0, -1));
    } else if (query) {
      search("");
      turn(0);
    } else {
      dir(folder.replace(/[^/]+\/$/, ""));
      turn(0);
    }
  };
  useEffect(() => {
    if (!visible || business || settings || monitor) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) back();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  });
  useEffect(() => {
    let live = true,
      serial = -1;
    if (stopped || !visible) return;
    async function poll() {
      while (live) {
        try {
          const r = await api("/updates?since=" + serial);
          if (r.status === 403) {
            report("链接无效");
            return;
          }
          if (!r.ok) throw Error();
          const result: CanvasUpdate = await r.json();
          if (!live) return;
          if (result.serial !== serial) {
            set(result);
            serial = result.serial;
          }
          report("实时跟随");
        } catch {
          report("连接中断，正在重试");
          await new Promise((r) => setTimeout(r, 1800));
        }
      }
    }
    void poll();
    return () => {
      live = false;
    };
  }, [stopped, visible]);
  const data = state.snapshot;
  function jump(file: string, line = 1, viaBusiness = true) {
    switchMode("source");
    navigate(file.slice(0, file.lastIndexOf("/") + 1));
    returnToBusiness(viaBusiness);
    show({ kind: "file", focus: { file, line } });
  }
  useEffect(() => {
    if (!editor || document.body.dataset.surface !== "editor" || !data || stopped) return;
    const receive = ({ data: message }: MessageEvent<{ type: string; target: CanvasDestination }>) => {
      if (message?.type !== "canvasNavigate") return;
      const target = message.target;
      if (target.kind === "file") {
        if (data.files.some((f) => f.path === target.file)) jump(target.file, target.line, false);
      } else if (target.kind === "source") {
        switchMode("source");
        navigate("");
      } else {
        switchMode("business");
        businessHome.current?.(target.kind === "module" ? target.id : undefined);
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [data, stopped]);
  const graph = useMemo(() => data && canvasLayer(data, folder, query, page), [data, folder, query, page]);
  if (stopped) return <div className="fc-wait">已停止监听。请关闭当前页面后重新打开 FlowCarto。</div>;
  if (!graph || !data)
    return (
      <div className="fc-wait">
        FlowCarto · {state.error ?? (status === "实时跟随" ? "正在建立本地索引…" : status)}
      </div>
    );
  const { layer, marks, evidence, pages, total } = graph;
  const open = (focus: Focus) => {
    if (panel) push([...stack.slice(-15), panel]);
    show({ kind: "file", focus });
  };
  const close = () => {
    show(undefined);
    push([]);
  };
  const focus = panel?.kind === "file" ? panel.focus : undefined;
  const selected = data.files.find((f) => f.path === focus?.file);
  const edge =
    panel?.kind === "wire"
      ? layer.edges.find((e) => layer.nodes[e.from].id === panel.from && layer.nodes[e.to].id === panel.to)
      : undefined;
  const changed = data.files.filter((f) => f.change);
  const current = Math.min(page, pages - 1);
  const key = JSON.stringify([folder, query, current]);
  if (!cameras.current.has(key)) {
    if (cameras.current.size > 100) cameras.current.clear();
    cameras.current.set(key, { x: 0, y: 0, zoom: 1 });
  }
  function navigate(path: string) {
    returnToBusiness(false);
    dir(path);
    turn(0);
    search("");
    close();
  }
  return (
    <main className="fc pl-root">
      <header>
        <img src={document.body.dataset.icon || "/icon.png"} alt="" />
        <strong>FlowCarto</strong>
        <span className="fc-project" title={data.project}>
          {data.project}
        </span>
        <button
          className="fc-status"
          aria-haspopup="dialog"
          title="项目监听与索引详情"
          onClick={() => inspectMonitor(true)}
          data-on={status === "实时跟随" && !state.error}
        >
          {state.error ? "更新暂停" : state.polling && status === "实时跟随" ? "定时同步 · 约 2 秒" : status} · R
          {data.revision}
          <Icon name="down" size={12} />
        </button>
        <div className="fc-switch">
          <button aria-pressed={business} onClick={() => switchMode("business")}>
            {state.business?.busy && !business ? "AI 业务图 · 运行中" : "AI 业务图"}
          </button>
          <button aria-pressed={!business} onClick={() => switchMode("source")}>
            源码图
          </button>
        </div>
        <button
          className="fc-stop fc-model"
          title={"模型设置 · " + state.modelLabel}
          aria-label="模型设置"
          onClick={() => configure(true)}
        >
          <Icon name="config" />
          <span>模型设置</span>
        </button>
        {editor && document.body.dataset.surface === "sidebar" && (
          <button className="fc-stop" onClick={() => editor?.postMessage({ type: "openCanvas" })}>
            在主区打开
          </button>
        )}
        <ThemePicker
          send={(m) => {
            if (m.type !== "workbenchTheme") return;
            if (editor) editor.postMessage(m);
            else localStorage.setItem("theme", m.theme);
          }}
        />
      </header>
      {visible && monitor && (
        <CanvasDialog title="项目监听" close={() => inspectMonitor(false)}>
          <section>
            <strong>
              {data.project} · R{data.revision}
            </strong>
            <p>
              {status} · {data.files.filter((f) => f.change !== "删除").length} 个文件 ·{" "}
              {data.indexing ? "正在更新调用关系" : data.calls.length + " 处静态调用"}
            </p>

            {data.index && (
              <p>
                解析 {data.index.parsed.length} 个文件 · 复用 {data.index.reused} 个
              </p>
            )}
            {data.index?.scriptTiming && (
              <p>
                脚本解析 {data.index.scriptTiming.parseMs} ms · 建立类型关系 {data.index.scriptTiming.programMs} ms
                · 遍历 {data.index.scriptTiming.walkMs} ms
              </p>
            )}
            <p>更新于 {new Date(data.time).toLocaleTimeString("zh-CN", { hour12: false })}</p>
          </section>
          <section>
            <strong>停止项目监听</strong>
            <p>这会断开所有连接到本项目的画布。</p>
            <div>
              <button onClick={() => inspectMonitor(false)}>取消</button>
              <button
                className="fc-stop"
                onClick={async () => {
                  try {
                    if ((await api("/stop", "POST")).ok) {
                      editor?.postMessage({ type: "canvasOutline" });
                      inspectMonitor(false);
                      stop(true);
                    }
                  } catch {
                    report("连接已断开");
                    inspectMonitor(false);
                  }
                }}
              >
                确认停止项目监听
              </button>
            </div>
          </section>
        </CanvasDialog>
      )}
      {state.indexError && <div role="alert">{state.indexError}</div>}
      {visible && settings && (
        <CanvasSettings token={token} project={data.project} close={() => configure(false)} />
      )}
      {state.business && (
        <section className="fc-pane" hidden={!business}>
          <BusinessCanvas
            rescan={state.rescan}
            view={state.error ? { ...state.business, sourceIssue: state.error } : state.business}
            snapshot={data}
            api={api}
            active={visible && business && !settings && !monitor}
            modelLabel={state.modelLabel}
            home={businessHome}
            jump={jump}
          />
        </section>
      )}
      {!business && (
        <>
          <nav>
            {fromBusiness && (
              <button
                className="fc-up"
                onClick={() => {
                  returnToBusiness(false);
                  switchMode("business");
                }}
              >
                ← 返回业务逻辑
              </button>
            )}
            <button onClick={() => navigate("")}>
              <Icon name="brand" />
              {data.project}
            </button>
            {folder
              .split("/")
              .filter(Boolean)
              .map((part, i, all) => (
                <button key={i} onClick={() => navigate(all.slice(0, i + 1).join("/") + "/")}>
                  {" "}
                  / {part}
                </button>
              ))}
            <input
              aria-label="搜索文件或函数"
              placeholder="搜索文件或函数"
              value={query}
              onChange={(e) => {
                search(e.target.value);
                turn(0);
                close();
              }}
            />
            <button
              className="fc-count"
              data-hot={!!changed.length}
              onClick={() => {
                push([]);
                show({ kind: "changes" });
              }}
            >
              本轮改动 · {changed.length}
            </button>
          </nav>
          <div className="fc-info">
            <span>
              {data.files.filter((f) => f.change !== "删除").length} 个文件 ·{" "}
              {data.indexing ? "正在更新调用关系" : data.calls.length + " 处静态调用"}
            </span>
            {pages > 1 && (
              <span>
                <button disabled={!current} onClick={() => turn(current - 1)}>
                  上一页
                </button>{" "}
                {current + 1}/{pages} · {total} 项{" "}
                <button disabled={current + 1 >= pages} onClick={() => turn(current + 1)}>
                  下一页
                </button>
              </span>
            )}
          </div>
          {(state.error || data.warnings.length > 0) && (
            <div role="alert">{state.error ?? data.warnings.join(" · ")}</div>
          )}
          <div className="fc-body">
            {layer.nodes.length ? (
              <LogicPlot
                key={key}
                camera={cameras.current.get(key)!}
                partial={false}
                path="live"
                layer={layer}
                selected={edge ? wireKey(layer, edge) : focus?.file}
                childrenAt={(i) => !layer.nodes[i].terminal}
                onContext={() => {}}
                hasChange={(n) => "id" in n && !!n.id && marks.has(n.id)}
                affected={() => false}
                changeLabel={(n) => marks.get(n.id!)}
                onNode={(i) => {
                  const id = layer.nodes[i].id!;
                  if (id.endsWith("/")) navigate(id);
                  else {
                    push([]);
                    show({ kind: "file", focus: { file: id } });
                  }
                }}
                onWire={(i) => {
                  const e = layer.edges[i];
                  push([]);
                  show({ kind: "wire", from: layer.nodes[e.from].id!, to: layer.nodes[e.to].id! });
                }}
              />
            ) : (
              <div className="fc-wait">
                {query ? "未找到匹配的文件或函数" : "当前目录没有可显示的源码"}{" "}
                <button onClick={() => navigate("")}>返回项目</button>
              </div>
            )}
            {panel && (
              <aside>
                <div className="fc-head">
                  <button onClick={back}>← 返回</button>
                  <strong>
                    {panel.kind === "file" ? "源码依据" : panel.kind === "changes" ? "自打开以来" : "调用依据"}
                  </strong>
                  <button onClick={close} aria-label="关闭详情">
                    关闭详情
                  </button>
                </div>
                <div className="fc-details" key={JSON.stringify(panel)}>
                  {panel.kind === "changes" ? (
                    changed.length ? (
                      changed.map((f) => (
                        <button className="fc-change" key={f.path} onClick={() => open({ file: f.path })}>
                          <b>{f.change}</b> {f.path}
                        </button>
                      ))
                    ) : (
                      <p>尚无改动。保存代码后会自动更新。</p>
                    )
                  ) : panel.kind === "wire" ? (
                    edge ? (
                      <CallList calls={evidence.get(edge)!} open={open} />
                    ) : (
                      <p>这条连线已不在当前图中。</p>
                    )
                  ) : selected && focus ? (
                    <Source file={selected} snapshot={data} focus={focus} open={open} />
                  ) : (
                    <p>文件已移除或暂不可用。</p>
                  )}
                </div>
              </aside>
            )}
          </div>
          <footer>点击目录或文件下钻 · 连线查看调用依据 · 拖动平移 · Esc 返回</footer>
        </>
      )}
    </main>
  );
}

function CanvasSurface() {
  const [mainVisible, setVisible] = useState(false);
  const [outline, setOutline] = useState<CanvasOutline>();
  const sidebar = editor && document.body.dataset.surface === "sidebar" ? editor : undefined;
  useEffect(() => {
    if (!sidebar) return;
    const receive = (event: MessageEvent) => {
      if (event.data?.type === "mainCanvasVisible") {
        setVisible(event.data.visible === true);
        setOutline(event.data.outline);
      }
    };
    window.addEventListener("message", receive);
    sidebar.postMessage({ type: "sidebarReady" });
    return () => window.removeEventListener("message", receive);
  }, [sidebar]);
  return (
    <>
      {mainVisible && sidebar && (
        <CanvasSidebar
          outline={outline}
          focus={() => sidebar.postMessage({ type: "openCanvas" })}
          navigate={(target) => sidebar.postMessage({ type: "canvasNavigate", target })}
        />
      )}
      <div hidden={mainVisible}>
        <App visible={!mainVisible} />
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <DesignChannel.Provider value={canvasChannel(token ?? "")}>
    <CanvasSurface />
  </DesignChannel.Provider>,
);
