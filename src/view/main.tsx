import { DesignChannel, editorChannel } from "./designBridge";
import { Activity, memo, useEffect, useState } from "react";
import { applyTheme } from "./instruments";
import { createRoot } from "react-dom/client";
import type { ModelProgressUpdate, ProjectLocation, ViewMessage, ViewState } from "../model";
import type { ModelSettingsMessage } from "../modelSettingsProtocol";
import { ModelSettings } from "./modelSettings";
import { WorkspacePanel } from "./workspace";
import { EditorSidebar } from "./editorSidebar";
import type { SidebarSummary } from "../sidebarSummary";

declare function acquireVsCodeApi(): { postMessage(message: ViewMessage | ModelSettingsMessage): void };

applyTheme(document.documentElement.dataset.workbenchTheme);
const vscode = acquireVsCodeApi();
const send = (message: ViewMessage) => vscode.postMessage(message);
const sendSettings = (message: ModelSettingsMessage) => vscode.postMessage(message);
const surface = document.body.dataset.workbenchSurface;
const SidebarWorkspace = memo(WorkspacePanel);

function withProgress(state: ViewState, update: ModelProgressUpdate): ViewState {
  const activity =
    update.activity?.progress.startedAt === state.modelActivity?.progress.startedAt
      ? (update.activity ?? state.modelActivity)
      : state.modelActivity;
  const model = state.modelView;
  return {
    ...state,
    modelActivity: activity,
    modelView: model?.running != null ? { ...model, activity } : model,
  };
}

function App() {
  const [state, setState] = useState<ViewState>();
  const [summary, setSummary] = useState<SidebarSummary>();
  const [folderChoice, setFolderChoice] = useState<boolean>();
  const [requestedTab, setRequestedTab] = useState<ProjectLocation>();

  useEffect(() => {
    function receive(event: MessageEvent) {
      const message = event.data;
      if (message?.type === "workbenchTheme") applyTheme(message.theme);
      if (message?.type === "state") {
        setSummary(undefined);
        setState(message.state);
      }
      if (surface === "sidebar" && message?.type === "editorSidebar") {
        setSummary(message.summary);
        setState((current) => (current?.title === message.summary.title ? current : undefined));
      }
      if (message?.type === "modelProgress")
        setState((current) => current && withProgress(current, message.progress));
      if (message?.type === "selectWorkspace") {
        setSummary(undefined);
        setState(undefined);
        setFolderChoice(message.hasFolders === true);
        setRequestedTab(undefined);
      }
      if (message?.type === "focusTab") {
        const { tab } = message;
        if (tab === "architecture" || tab === "settings") setRequestedTab({ tab });
      }
    }
    window.addEventListener("message", receive);
    send({ type: "ready" });
    return () => window.removeEventListener("message", receive);
  }, []);

  // Freeze the last full sidebar while the editor is visible. React keeps its
  // selection and scope, but suspends effects until a fresh snapshot arrives.
  if (surface === "sidebar" && (state || summary))
    return (
      <>
        {state && (
          <Activity mode={summary ? "hidden" : "visible"}>
            <SidebarWorkspace key={state.title} state={state} send={send} sendSettings={sendSettings} sidebar />
          </Activity>
        )}
        {summary && <EditorSidebar summary={summary} send={send} />}
      </>
    );
  if (surface === "sidebar" && folderChoice !== undefined)
    return (
      <main className="sidebar-welcome">
        <p>{folderChoice ? "选择要跟踪的本地项目。" : "打开本地项目文件夹，工作台会开始跟随保存。"}</p>
        <button className="control" onClick={() => send({ type: "selectWorkspace" })}>
          {folderChoice ? "选择项目文件夹" : "打开文件夹"}
        </button>
        <button className="text-button" onClick={() => send({ type: "modelConfigure" })}>
          配置模型 API
        </button>
      </main>
    );
  if (!state)
    return (
      <p className="startup" role="status">
        正在连接工作区…
      </p>
    );
  return (
    <WorkspacePanel
      key={state.title}
      state={state}
      send={send}
      sendSettings={sendSettings}
      sidebar={false}
      requestedTab={requestedTab}
    />
  );
}

createRoot(document.querySelector("#root")!).render(
  surface === "settings" ? (
    <main className="standalone-settings">
      <ModelSettings send={sendSettings} />
    </main>
  ) : (
    <DesignChannel.Provider value={editorChannel(send)}>
      <App />
    </DesignChannel.Provider>
  ),
);
