import { useEffect, useRef, useState } from "react";
import type { ProjectLocation, ViewState } from "../model";
import type { ModelSettingsMessage } from "../modelSettingsProtocol";
import { Icon, ThemePicker } from "./instruments";
import { ProjectLogic } from "./projectLogic";
import { ModelSettings } from "./modelSettings";
import { liveRevisionMenuLabel, revisionMenuLabel } from "../revisionIdentity";
import type { Send } from "./sourceControl";

export function WorkspacePanel({
  state,
  send,
  sendSettings,
  sidebar,
  requestedTab,
}: {
  state: ViewState;
  send: Send;
  sendSettings: (message: ModelSettingsMessage) => void;
  sidebar: boolean;
  requestedTab?: ProjectLocation;
}) {
  const [settings, setSettings] = useState(false);
  const model = state.modelView;
  const ready = !!model?.model;
  const wasReady = useRef(ready);
  const [local, setLocal] = useState(false);
  const configure = settings || (!ready && !local);
  const section = sidebar ? undefined : configure ? "settings" : "architecture";
  const data = state.architecture;
  const live = state.pinned === null;
  const current = state.revisions.find((revision) => revision.id === state.activeRevision);
  const latest = state.revisions.find((revision) => revision.id === state.latest) ?? current;

  useEffect(() => {
    if (requestedTab) setSettings(requestedTab.tab === "settings");
  }, [requestedTab]);
  useEffect(() => {
    if (ready && !wasReady.current) setSettings(false);
    wasReady.current = ready;
  }, [ready]);
  useEffect(() => () => send({ type: "modelTab", open: false }), [send]);
  useEffect(() => {
    send({ type: "modelTab", open: true, section });
  }, [send, section]);

  function openSettings() {
    if (sidebar) send({ type: "openEditor", tab: "settings" });
    else setSettings(true);
  }

  return (
    <main
      className={sidebar ? "workspace-shell sidebar-workbench" : "workspace-shell editor-workbench"}
      aria-label={state.title + " · FlowCarto"}
    >
      <div className="workspace-top">
        <header className="workspace-header">
          <div className="workspace-project" title={state.title}>
            <Icon name="brand" size={21} />
            <strong>{state.title}</strong>
          </div>
          {ready && (
            <div className="workspace-revisions">
              <button className="control" type="button" aria-pressed={live} onClick={() => send({ type: "live" })}>
                <span className="workspace-live-dot" aria-hidden="true" />
                跟随实时
              </button>
              <select
                aria-label="查看源码修订"
                value={live ? "live" : String(state.pinned)}
                onChange={(event) =>
                  event.currentTarget.value === "live"
                    ? send({ type: "live" })
                    : send({ type: "history", revision: Number(event.currentTarget.value) })
                }
              >
                <option value="live">{liveRevisionMenuLabel(latest, state.latest)}</option>
                {state.revisions.map((revision) =>
                  revision.id === state.latest && live ? null : (
                    <option key={revision.id} value={revision.id}>
                      {revisionMenuLabel(revision, state.latest)}
                    </option>
                  ),
                )}
              </select>
            </div>
          )}
          <ThemePicker send={send} />
          {sidebar && (
            <button
              className="control sidebar-open"
              type="button"
              onClick={() => send({ type: "openEditor", tab: ready ? "architecture" : "settings" })}
            >
              {ready ? "在编辑器中打开" : "配置模型或 CLI"}
            </button>
          )}
        </header>
      </div>
      <div className="workspace-content">
        {configure && !sidebar && (
          <section className="pl-setup" aria-label="配置分析模型">
            {!ready && (
              <div className="pl-intro-local">
                <h2>配置 API 或选择本机 CLI</h2>
                <p>
                  只看文件和调用关系，无需配置模型。业务图需要模型分析。新项目默认关闭智能更新。开始分析或开启智能更新后，会向所选模型发送源码片段，可能产生费用。
                </p>
                <button
                  className="control"
                  type="button"
                  onClick={() => {
                    setLocal(true);
                    setSettings(false);
                  }}
                >
                  先看本地模块
                </button>
              </div>
            )}
            {ready && (
              <button className="text-button" type="button" onClick={() => setSettings(false)}>
                ← 返回项目逻辑图
              </button>
            )}
            <ModelSettings send={sendSettings} />
          </section>
        )}
        <div
          className="workspace-panel workspace-architecture"
          hidden={configure && !sidebar}
          aria-hidden={configure && !sidebar}
          inert={configure && !sidebar}
        >
          {data ? (
            <ProjectLogic data={data} model={model} live={live} send={send} configure={openSettings} />
          ) : (
            <p className="pl-start" role="status">
              {state.notice ?? "正在读取项目源码…"}
            </p>
          )}
        </div>
      </div>
    </main>
  );
}
