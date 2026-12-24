// Runs the extension entry point against an in-memory VS Code host and a fixed workspace snapshot.
import { build } from "esbuild";
import { posix } from "node:path";

let loaded = 0;
const bundle = build({
  entryPoints:["src/extension.ts"], bundle:true, platform:"node", format:"esm", write:false,
  plugins:[{
    name:"workbench-host",
    setup(host) {
      host.onResolve({filter:/^vscode$/},()=>({path:"vscode",namespace:"workbench-host"}));
      host.onResolve({filter:/\/workspaceAnalysis$/},args=>({path:"workspace",namespace:"workbench-host",pluginData:args.resolveDir}));
      host.onLoad({filter:/^vscode$/,namespace:"workbench-host"},()=>({contents:"module.exports=globalThis.__workbenchHost.vscode;",loader:"js"}));
      host.onLoad({filter:/^workspace$/,namespace:"workbench-host"},args=>({resolveDir:args.pluginData,loader:"ts",contents:`
        import { Session } from "./session";
        export function errorText(error: unknown) { return error instanceof Error ? error.message : String(error); }
        export class WorkspaceAnalysis {
          readonly session = new Session();
          liveGit() { return this.session.current()?.git; }
          async workspaceForDiff() { return this.session.current(); }
          notice?: string;
          constructor(_context: unknown, _folder: unknown, private readonly onCapture: (revision: any) => void,
            private readonly onChange: () => void) { (globalThis as any).__workbenchHost.workspace = this; }
          start() { this.capture((globalThis as any).__workbenchHost.files, (globalThis as any).__workbenchHost.inventory); }
          capture(files: Record<string,string>, inventory?: any) {
            const revision = this.session.capture(files, inventory);
            if (!revision) return;
            if (revision.id === 0) this.session.retain(0);
            this.session.finish(revision.id, {files:0, issues:[]});
            this.onCapture(revision);
            this.onChange();
            return revision;
          }
          selectRevision(revision: number | null) { this.session.select(revision); this.onChange(); }
          async rescan() {}
          dispose() {}
        }`}));
    },
  }],
});

class Emitter {
  listeners = new Set();
  event = listener=>{
    this.listeners.add(listener);
    return {dispose:()=>this.listeners.delete(listener)};
  };
  fire(value) { return Promise.all([...this.listeners].map(listener=>listener(value))); }
}

class Uri {
  constructor(scheme,path,query="") { this.scheme=scheme; this.path=path; this.query=query; }
  static file(path) { return new Uri("file",path.replaceAll("\\","/")); }
  static from({scheme,path,query}) { return new Uri(scheme,path,query); }
  static joinPath(base,...parts) { return new Uri(base.scheme,posix.join(base.path,...parts),base.query); }
  get fsPath() { return this.path; }
  toString() { return this.scheme+"://"+this.path+(this.query?"?"+this.query:""); }
}

function webview() {
  const received = new Emitter();
  return {
    options:{}, html:"", cspSource:"host", posted:[],
    postMessage(message) { this.posted.push(message); return Promise.resolve(true); },
    asWebviewUri:uri=>uri,
    onDidReceiveMessage:received.event,
    send:message=>received.fire(message),
    states() { return this.posted.filter(message=>message.type==="state").map(message=>message.state); },
    lastState() { return this.states().at(-1); },
  };
}

function panel(viewColumn) {
  const disposed = new Emitter(), changed = new Emitter();
  let open = true;
  return {
    webview:webview(), viewColumn, visible:true,
    reveal() { return this.setVisible(true); },
    onDidChangeViewState:changed.event,
    setVisible(value, active=value) {
      this.visible=value;
      this.active=active;
      return changed.fire({webviewPanel:this});
    },
    onDidDispose:disposed.event,
    dispose() { if (open) { open=false; void disposed.fire(); } },
  };
}

export async function workbenchHost({files,inventory,profile,root="/workspace/demo",extensionPath="/extension",globalState=new Map()}) {
  const secretChanged = new Emitter();
  const stored = new Map(profile ? [["logicWorkbench.modelProfile.v1",JSON.stringify(profile)]] : []);
  const commands = new Map();
  const panels = [];
  const providers = new Map();
  const host = {files,inventory,panels,workspace:undefined};
  const folder = {uri:Uri.file(root),name:posix.basename(root),index:0};
  host.secrets = {
    get:async key=>stored.get(key),
    store:async (key,value)=>{ stored.set(key,value); await secretChanged.fire({key}); },
    delete:async key=>{ stored.delete(key); await secretChanged.fire({key}); },
    onDidChange:secretChanged.event,
  };
  const disposable = {dispose(){}};
  host.vscode = {
    Uri,
    ViewColumn:{Active:-1,Beside:-2,One:1,Two:2},
    ConfigurationTarget:{Global:1},
    Position:class { constructor(line,character) { this.line=line; this.character=character; } },
    Range:class { constructor(start,end) { this.start=start; this.end=end; } },
    window:{
      createOutputChannel:()=>({appendLine(){},dispose(){}}),
      activeTextEditor:undefined,
      createWebviewPanel(viewType,title,column) {
        const created = Object.assign(panel(column), {viewType,title});
        panels.push(created);
        return created;
      },
      registerWebviewViewProvider(id,provider) { providers.set(id,provider); return disposable; },
      showQuickPick:async items=>items[0],
      showInformationMessage() {}, showErrorMessage(message) { throw new Error(message); }, setStatusBarMessage() {},
      showTextDocument:async()=>undefined,
    },
    commands:{
      registerCommand(id,handler) { commands.set(id,handler); return disposable; },
      executeCommand:(id,...args)=>commands.get(id)?.(...args),
    },
    workspace:{
      workspaceFolders:[folder],
      fs:{readFile:async()=>Buffer.from("<body data-surface=\"__SURFACE__\"></body>")},
      getConfiguration:()=>({get:()=>undefined,update:async()=>{}}),
      getWorkspaceFolder:()=>folder,
      registerTextDocumentContentProvider:()=>disposable,
      onDidChangeWorkspaceFolders:new Emitter().event,
      onDidGrantWorkspaceTrust:new Emitter().event,
      isTrusted:true,
      openTextDocument:async()=>({getText:()=>"",lineCount:1,lineAt:()=>({range:{end:0}})}),
    },
  };
  globalThis.__workbenchHost = host;
  const {outputFiles:[output]} = await bundle;
  const code = Buffer.from(output.contents).toString("utf8")+"\n//"+(++loaded);
  const extension = await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
  const context = {
    subscriptions:[], secrets:host.secrets, extensionUri:Uri.file(extensionPath), extensionPath,
    globalState:{get:key=>globalState.get(key),update:async (key,value)=>{globalState.set(key,value);}},
  };
  await extension.activate(context);

  async function sidebar() {
    const visibility = new Emitter(), disposed = new Emitter();
    const view = {webview:webview(),visible:true,onDidChangeVisibility:visibility.event,onDidDispose:disposed.event,
      setVisible(value) { this.visible=value; return visibility.fire(); },
    };
    await providers.get("logicWorkbench.project").resolveWebviewView(view);
    await view.webview.send({type:"ready"});
    return view;
  }

  return {
    host, commands, panels, sidebar,
    command:(id,...args)=>commands.get(id)(...args),
    dispose() { for (const item of context.subscriptions) item.dispose(); },
  };
}
