import { build } from "esbuild";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { workbenchHost } from "./fixtures/workbench-host.mjs";

const bundle = await build({
  stdin: {
    contents: 'export * from "./src/projectRuntime"; export * from "./src/sharedCanvasHost";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["vscode"],
});
const require = createRequire(import.meta.url),
  out = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(out, out.exports, (id) =>
  id === "vscode" ? {} : require(id),
);
const { connectRuntime, instanceId, endpoint, CanvasBridge } = out.exports;

async function serve(t, { version, retire, interrupts = 0 } = {}) {
  const token = "a".repeat(64);
  const requests = [];
  const server = createServer(async (req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization });
    if (req.url === "/instance") {
      if (interrupts > 0) {
        interrupts--;
        res.destroy();
        return;
      }
      if (version) res.setHeader("x-flowcarto-version", version);
      res.end(instanceId(token));
      return;
    }
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.url === "/file?file=order.ts&revision=7") {
      res.end(JSON.stringify({ current: "// example\nexport const order = 1;" }));
      return;
    }
    if (retire && req.method === "POST" && req.url === "/stop") {
      await retire();
      res.once("finish", () => {
        server.close();
        server.closeAllConnections();
      });
      res.end(JSON.stringify({ stopped: true }));
      return;
    }
    res.end(JSON.stringify({ serial: 42, business: { verified: 3, tasks: 12 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: "http://127.0.0.1:" + server.address().port + "/#" + token, requests };
}

test(
  "simultaneous editor and CLI opens reuse the project service and recover a stale address",
  { timeout: 120000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "fc-shared-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { url, requests } = await serve(t);
    let launches = 0;
    const launch = async () => {
      launches++;
      return url;
    };
    const record = join(dir, "private");
    const open = () => connectRuntime(dir, launch, record);
    assert.deepEqual(await Promise.all([open(), open(), open()]), [url, url, url]);
    assert.equal(launches, 1);
    assert.ok(requests.every((r) => r.path === "/instance" && !r.auth));
    const other = join(dir, "other");
    await connectRuntime(dir, async () => url.replace(/a{64}$/, "b".repeat(64)), other);
    assert.equal(await connectRuntime(dir, launch, other), url);
    assert.equal(launches, 2);
    assert.throws(() => endpoint("http://example.org:80/#" + "a".repeat(64)));
  },
);

test("an upgrade retires the authenticated old service after saving and shares the new service with older clients", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "fc-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let saves = 0;
  const old = await serve(t, {
    interrupts: 1,
    retire: async () => {
      saves++;
    },
  });
  const next = await serve(t, { version: "4.5.4" });
  const record = join(dir, "private");
  await connectRuntime(dir, async () => old.url, record);
  let launches = 0;
  const launch = async () => {
    assert.equal(saves, 1);
    launches++;
    return next.url;
  };
  const open = () => connectRuntime(dir, launch, record, "4.5.4");
  assert.deepEqual(await Promise.all([open(), open()]), [next.url, next.url]);
  assert.equal(launches, 1);
  assert.equal(await connectRuntime(dir, launch, record, "4.5.2"), next.url);
  assert.equal(launches, 1);
  assert.equal(old.requests.filter((r) => r.path === "/stop" && r.auth).length, 1);
  assert.ok(old.requests.filter((r) => r.path === "/instance").every((r) => !r.auth));
});

test("the trusted editor relay streams the same project state without giving its token to the webview", async (t) => {
  const { url, requests } = await serve(t);
  const replies = [];
  let trusted = true;
  const bridge = new CanvasBridge(
    {
      onDidReceiveMessage: () => ({ dispose() {} }),
      postMessage: async (msg) => {
        replies.push(msg);
        return true;
      },
    },
    endpoint(url),
    () => trusted,
    () => {},
  );
  t.after(() => bridge.dispose());
  const read = { id: 1, type: "canvasRequest", path: "/updates?since=-1", method: "GET" };
  await bridge.receive(read);
  assert.equal(JSON.parse(replies.map((x) => x.chunk ?? "").join("")).business.verified, 3);
  assert.equal(replies.at(-1).end, true);
  assert.ok(!JSON.stringify(replies).includes("a".repeat(64)));
  for (const path of ["//example.org/", "/../settings", "/unknown", "/file/../../"])
    await bridge.receive({ ...read, path });
  trusted = false;
  await bridge.receive(read);
  assert.equal(requests.length, 1);
  assert.equal(replies.filter((x) => x.error).length, 5);
});
test("the sidebar opens the same shared viewer in the main editor group and keeps the theme in sync", async (t) => {
  const extensionPath = await mkdtemp(join(tmpdir(), "fc-editor-"));
  t.after(() => rm(extensionPath, { recursive: true, force: true }));
  const { url } = await serve(t);
  const canvas = join(extensionPath, "dist", "canvas");
  await mkdir(canvas, { recursive: true });
  await writeFile(join(canvas, "canvas.cjs"), "console.log(" + JSON.stringify(url) + ");");
  const root = join(extensionPath, "demo");
  await mkdir(root);
  await writeFile(join(root, "order.ts"), "// example\nexport const order = 1;");
  const editor = await workbenchHost({
    root: root.replaceAll("\\", "/"),
    files: { "order.ts": "export const order = 1;" },
    extensionPath,
  });
  t.after(() => editor.dispose());
  const sidebar = await editor.sidebar();
  const sharedAssets = /dist\/canvas\/viewer\.js/;
  assert.match(sidebar.webview.html, sharedAssets);
  assert.match(sidebar.webview.html, /data-surface="sidebar"/);
  await sidebar.webview.send({ type: "sidebarReady" });
  assert.deepEqual(sidebar.webview.posted.at(-1), { type: "mainCanvasVisible", visible: false });
  await sidebar.webview.send({ type: "openCanvas" });
  const [main] = editor.panels;
  assert.deepEqual(sidebar.webview.posted.at(-1), { type: "mainCanvasVisible", visible: true });
  await main.setVisible(false);
  assert.deepEqual(sidebar.webview.posted.at(-1), { type: "mainCanvasVisible", visible: false });
  await main.setVisible(true, false);
  assert.deepEqual(sidebar.webview.posted.at(-1), { type: "mainCanvasVisible", visible: true });
  assert.match(main.webview.html, sharedAssets);
  assert.match(main.webview.html, /data-surface="editor"/);
  assert.match(main.webview.html, /data-workbench-theme="paper"/);
  assert.equal(main.title, "FlowCarto · 项目画布 · demo");
  assert.equal(main.viewColumn, editor.host.vscode.ViewColumn.Active);
  const opened = [];
  const vscode = editor.host.vscode;
  vscode.workspace.openTextDocument = async (uri) => ({
    uri,
    lineCount: 2,
    getText: () => "// example\r\nexport const order = 1;",
  });
  vscode.window.showTextDocument = async (doc, options) => opened.push({ doc, options });
  const source = { type: "canvasSource", file: "order.ts", revision: 7, line: 2 };
  await main.webview.send(source);
  assert.equal(opened[0].options.viewColumn, vscode.ViewColumn.Beside);
  assert.equal(opened[0].options.selection.start.line, 1);
  await main.webview.send({ ...source, file: "../no.ts" });
  await main.webview.send({ ...source, line: 0 });
  await assert.rejects(main.webview.send({ ...source, revision: 8 }), /修订已变化/);
  vscode.workspace.openTextDocument = async () => ({ lineCount: 2, getText: () => "edited locally" });
  await assert.rejects(main.webview.send(source), /编辑器内容与当前画布不同/);
  assert.equal(opened.length, 1);
  const outline = {
    project: "demo",
    revision: 1,
    modules: [{ id: "order", title: "下单" }],
    files: [{ path: "order.ts", symbols: [{ name: "check", line: 8 }] }],
  };
  await main.webview.send({ type: "canvasOutline", outline });
  const paired = { type: "mainCanvasVisible", visible: true, outline };
  assert.deepEqual(sidebar.webview.posted.at(-1), paired);
  await sidebar.webview.send({ type: "sidebarReady" });
  assert.deepEqual(sidebar.webview.posted.at(-1), paired);
  const send = (target) => sidebar.webview.send({ type: "canvasNavigate", target });
  for (const target of [
    { kind: "overview" },
    { kind: "module", id: "order" },
    { kind: "file", file: "order.ts", line: 8 },
  ]) {
    await send(target);
    assert.deepEqual(main.webview.posted.at(-1), { type: "canvasNavigate", target });
  }
  const count = main.webview.posted.length;
  await send({ kind: "file", file: "../outside.ts", line: 1 });
  await send({ kind: "file", file: "order.ts", line: 99 });
  await send({ kind: "module", id: "not-in-this-project" });
  await main.setVisible(false);
  await send({ kind: "overview" });
  assert.equal(main.webview.posted.length, count);
  await main.setVisible(true);
  assert.deepEqual(sidebar.webview.posted.at(-1), paired);
  await editor.command("logicWorkbench.open");
  assert.equal(editor.panels.length, 1);
  await sidebar.webview.send({ type: "workbenchTheme", theme: "emerald" });
  assert.deepEqual(main.webview.posted.at(-1), { type: "workbenchTheme", theme: "emerald" });
  await main.webview.send({ type: "workbenchTheme", theme: "paper" });
  assert.deepEqual(sidebar.webview.posted.at(-1), { type: "workbenchTheme", theme: "paper" });
  await main.webview.send({ type: "workbenchTheme", theme: "titanium" });
  main.dispose();
  assert.deepEqual(sidebar.webview.posted.at(-1), { type: "mainCanvasVisible", visible: false });
  await editor.command("logicWorkbench.open");
  assert.match(editor.panels.at(-1).webview.html, /data-workbench-theme="titanium"/);
  await editor.command("logicWorkbench.editorTools");
  assert.equal(editor.panels.at(-1).title, "FlowCarto · 编辑器工具");
});
