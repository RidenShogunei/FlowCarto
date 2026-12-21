import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { workbenchHost } from "./fixtures/workbench-host.mjs";
import { emptyStructure } from "../src/liveArchitecture.ts";

const files = {
  "app.py": "def checkout(order):\n    if order['paid']:\n        return 'shipped'\n    return 'waiting'\n",
};

function lastView(view) {
  return view.webview.posted.findLast((message) => message.type === "state" || message.type === "editorSidebar");
}

test("only a visible, ready editor replaces the full sidebar, independently of focus", async (t) => {
  const app = await workbenchHost({ files });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  assert.equal(lastView(side).type, "state");
  await side.webview.send({ type: "openEditor", tab: "architecture" });
  const [editor] = app.panels;
  assert.equal(lastView(side).type, "state", "the editor is still loading");
  await editor.webview.send({ type: "ready" });
  assert.equal(lastView(side).type, "editorSidebar");
  assert.equal(lastView(editor).type, "state");
  const count = side.webview.states().length;
  await editor.setVisible(true, false);
  assert.equal(lastView(side).type, "editorSidebar", "another split has focus");
  await editor.webview.send({ type: "modelTab", section: "settings", open: true });
  assert.equal(lastView(side).summary.section, "settings");
  await side.webview.send({ type: "openEditor", tab: "architecture" });
  assert.equal(app.panels.length, 1);
  assert.equal(editor.webview.posted.findLast((m) => m.type === "focusTab").tab, "architecture");
  await editor.webview.send({ type: "modelTab", section: "architecture", open: true });
  assert.equal(lastView(side).summary.section, "architecture");
  assert.equal(side.webview.states().length, count, "the graph is only published to the editor");
  await editor.setVisible(false);
  assert.equal(lastView(side).type, "state");
  await editor.setVisible(true);
  assert.equal(lastView(side).type, "editorSidebar");
  editor.dispose();
  assert.equal(lastView(side).type, "state");
  await editor.setVisible(true);
  assert.equal(lastView(side).type, "state", "disposed editor cannot switch the sidebar");
});

test("a late sidebar opens in navigation mode and resyncs after being hidden", async (t) => {
  const app = await workbenchHost({ files });
  t.after(() => app.dispose());
  await app.command("logicWorkbench.open");
  const [editor] = app.panels;
  await editor.webview.send({ type: "ready" });
  await editor.webview.send({ type: "modelTab", section: "settings", open: true });
  const side = await app.sidebar();
  assert.equal(lastView(side).summary.section, "settings");
  assert.equal(side.webview.states().length, 0);
  await side.setVisible(false);
  await editor.setVisible(false);
  await side.setVisible(true);
  assert.equal(lastView(side).type, "state");
  await side.setVisible(false);
  await editor.setVisible(true);
  await side.setVisible(true);
  assert.equal(lastView(side).type, "editorSidebar");
  await side.setVisible(false);
  editor.dispose();
  await side.setVisible(true);
  assert.equal(lastView(side).type, "state");
});

test("paired changes contain only file labels, compare the right revisions and respect history", async (t) => {
  const app = await workbenchHost({ files });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  const { workspace } = app.host;
  const finish = (revision) =>
    workspace.session.finishIndex(revision, "python", { structure: emptyStructure, issues: [] });
  finish(workspace.session.current());
  await app.command("logicWorkbench.open");
  const [editor] = app.panels;
  await editor.webview.send({ type: "ready" });
  finish(workspace.capture({ "lib/queue.py": "def queue(): return 1\n" }));
  await editor.webview.send({ type: "live" });
  const { summary } = lastView(side);
  assert.equal(summary.revision, 1);
  assert.equal(summary.round.base, 0);
  assert.deepEqual(summary.round.changes, [
    { file: "app.py", kind: "deleted" },
    { file: "lib/queue.py", kind: "added" },
  ]);
  for (const field of ["architecture", "modelView", "project", "revisions"]) assert.ok(!(field in summary));
  const opened = [];
  app.commands.set("vscode.diff", (before, after, _title, options) =>
    opened.push([before.path, after.path, options.viewColumn]),
  );
  const request = {
    type: "diff",
    revision: summary.revision,
    base: summary.round.base,
    file: "app.py",
    against: "round",
  };
  await side.webview.send(request);
  assert.deepEqual(opened, [["/app.py", "/app.py", app.host.vscode.ViewColumn.Two]]);
  await editor.webview.send({ type: "history", revision: 0 });
  assert.equal(lastView(side).summary.live, false);
  assert.equal(lastView(side).summary.round, undefined);
  await side.webview.send(request);
  assert.equal(opened.length, 1);
  await side.webview.send({ type: "live" });
  assert.equal(lastView(side).summary.round.changes.length, 2);
});

async function modelService(t) {
  const turns = [];
  let waiting;
  const service = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
    const send = (delta, reason) =>
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + "\n\n");
    const finish = (reason = "stop") => {
      send({}, reason);
      res.end("data: [DONE]\n\n");
    };
    const tools = body.messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.parse(message.content));
    if (body.messages.some((message) => message.content?.includes?.("F1:1 def checkout"))) {
      const turn = {
        closed: false,
        reply: (value) => {
          send({ content: JSON.stringify(value) });
          finish();
        },
      };
      res.on("close", () => {
        turn.closed = true;
      });
      turns.push(turn);
      waiting?.();
      return;
    }
    if (!tools.length) {
      send({
        tool_calls: [
          {
            index: 0,
            id: "entry",
            function: { name: "read_file", arguments: JSON.stringify({ file: "app.py", line: 1, count: 1 }) },
          },
          {
            index: 1,
            id: "outcome",
            function: { name: "read_file", arguments: JSON.stringify({ file: "app.py", line: 3, count: 1 }) },
          },
        ],
      });
      finish("tool_calls");
      return;
    }
    const initial = JSON.parse(body.messages[1].content);
    const turn = {
      evidence: tools[0].evidence,
      outcome: tools[1].evidence,
      path: initial.coverageTargets[0].id,
      closed: false,
      write: (records) => send({ content: records.map((record) => JSON.stringify(record) + "\n").join("") }),
      finish,
    };
    res.on("close", () => {
      turn.closed = true;
    });
    turns.push(turn);
    waiting?.();
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(async () => {
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
  });
  return {
    profile: { endpoint: "http://127.0.0.1:" + service.address().port + "/v1", model: "mock", key: "" },
    turns,
    async next(count) {
      while (turns.length < count)
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error("No model request for turn " + count)), 12000);
          waiting = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      return turns[count - 1];
    },
  };
}

async function waitFor(predicate) {
  for (let i = 0; i < 300; i++) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out waiting for the workbench state");
}

const scene = (evidence) => ({
  type: "scene",
  id: "checkout",
  title: "提交订单",
  trigger: "用户提交订单",
  outcome: "返回发货状态",
  anchor: evidence,
});
const step = (turn) => ({
  type: "step",
  scene: "checkout",
  id: "ship",
  title: "判断支付",
  detail: "已支付时发货。",
  evidence: [turn.evidence, turn.outcome],
});
const finish = (turn) => {
  turn.write([
    { type: "scene_done", scene: "checkout" },
    { type: "review", path: turn.path, scene: "checkout", entry: turn.evidence, outcome: turn.outcome },
    { type: "done" },
  ]);
  turn.finish();
};

async function startRun(view, projectOverview = false) {
  await view.webview.send({ type: "modelTab", open: true });
  const { modelView, activeRevision } = view.webview.lastState();
  return view.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    projectOverview,
  });
}

test("closing the settings editor opened from the sidebar keeps the same business generation running to completion", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  const running = startRun(side, true);
  const turn = await service.next(1);
  turn.reply({
    name: "下单",
    audience: "顾客",
    purpose: "下单后核对付款",
    assign: {},
    nodes: [
      { id: "request", role: "entry", title: "受理下单", detail: "接收用户提交的订单", refs: ["F1:1"] },
      {
        id: "payment",
        role: "responsibility",
        title: "核对付款",
        detail: "按付款状态决定是否发货",
        refs: ["F1:2"],
      },
      { id: "status", role: "outcome", title: "返回发货状态", detail: "告知用户是否发货", refs: ["F1:3"] },
    ],
    edges: [
      { from: "request", to: "payment", title: "传递付款状态", detail: "检查订单付款", refs: ["F1:2"] },
      { from: "payment", to: "status", title: "发货结果", detail: "返回经核对的结果", refs: ["F1:3"] },
    ],
  });
  const rules = await service.next(2);
  const overview = await waitFor(() => {
    const atlas = side.webview.lastState()?.architecture.reading.logic?.atlas;
    return atlas?.project && atlas;
  });
  assert.equal(overview.routes.length, 0);
  assert.equal(overview.projectPending, false);
  assert.equal(overview.origin, "report");
  assert.equal(overview.partial, true);
  assert.deepEqual(
    overview.layers.project.nodes.map((node) => node.title),
    ["受理下单", "核对付款", "返回发货状态"],
  );
  assert.ok(overview.layers.project.nodes[1].pending);
  const started = side.webview.lastState().modelView;
  const task = started.draft.taskId;
  const startedAt = started.activity.progress.startedAt;

  await side.webview.send({ type: "openEditor", tab: "settings" });
  const [editor] = app.panels;
  await editor.webview.send({ type: "ready" });
  await editor.webview.send({ type: "modelTab", open: true, section: "settings" });
  await editor.webview.send({ type: "modelSettingsReady" });
  await waitFor(() =>
    editor.webview.posted.some((message) => message.type === "modelSettingsState" && message.model === "mock"),
  );
  assert.equal(lastView(side).summary.section, "settings");
  assert.equal(lastView(side).summary.businessStatus, "分析中");
  await editor.setVisible(false);
  assert.equal(lastView(side).state.modelView.draft.taskId, task);
  await editor.setVisible(true);
  assert.equal(lastView(side).type, "editorSidebar");
  assert.ok(editor.webview.posted.some((message) => message.type === "focusTab" && message.tab === "settings"));
  rules.reply({
    title: "按支付状态发货",
    nodes: [
      { id: "check", title: "判断支付", detail: "读取支付标志", refs: ["F1:2"] },
      {
        id: "notify",
        title: "返回发货状态",
        detail: "已支付发货，否则等待",
        refs: ["F1:3", "F1:4"],
        inspect: ["F1:4"],
      },
    ],
    edges: [
      { from: "check", to: "notify", title: "发货结果", detail: "支付核对完成后返回状态。", refs: ["F1:3"] },
    ],
  });
  const last = await service.next(3);
  await waitFor(() => editor.webview.lastState()?.modelView.draft?.report.flows[0]?.steps.length === 2);
  await waitFor(() => {
    const graph = editor.webview.lastState()?.architecture.reading.logic.atlas;
    return (
      graph?.partial &&
      graph.layers[graph.routes[0].path].nodes[0].title === "判断支付" &&
      graph.layers[graph.routes[0].path].edges[0]?.label === "发货结果"
    );
  });

  editor.dispose();
  await delay(20);
  const back = side.webview.lastState().modelView;
  assert.equal(last.closed, false);
  assert.equal(back.running, started.revision);
  assert.equal(back.draft.taskId, task);
  assert.equal(back.draft.status, "running");
  assert.equal(back.draft.report.flows[0].steps.length, 2);
  assert.ok(back.draft.sequence > started.draft.sequence);

  last.reply({ leaf: "发货和等待已经是最终状态。" });
  await running;
  const final = side.webview.lastState();
  assert.equal(final.architecture.reading.logic.atlas.projectPending, false);
  assert.equal(final.architecture.reading.logic.atlas.layers.project.edges.length, 2);
  const done = final.modelView;
  assert.equal(done.running, null);
  assert.equal(done.report.flows[0].id, "overview/payment");
  assert.equal(done.activity.progress.phase, "done");
  assert.equal(done.activity.progress.startedAt, startedAt);
});

test("switching between business and settings tabs keeps progress accumulating and the same task cancellable", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  await app.command("logicWorkbench.open");
  const [editor] = app.panels;
  await editor.webview.send({ type: "ready" });
  const running = startRun(editor);
  const turn = await service.next(1);
  turn.write([scene(turn.evidence), step(turn)]);
  const started = await waitFor(
    () =>
      editor.webview.lastState().modelView.draft?.report.flows.length === 1 &&
      editor.webview.lastState().modelView,
  );
  let sequence = started.draft.sequence;
  for (let round = 0; round < 2; round++) {
    await editor.webview.send({ type: "modelTab", open: true });
    await editor.webview.send({ type: "modelSettingsReady" });
    turn.write([{ ...step(turn), id: "ship-" + round }]);
    const view = await waitFor(
      () =>
        editor.webview.lastState().modelView.draft?.report.flows[0].steps.length === round + 2 &&
        editor.webview.lastState().modelView,
    );
    await editor.webview.send({ type: "modelTab", open: true });
    assert.equal(view.draft.taskId, started.draft.taskId);
    assert.equal(view.running, started.revision);
    assert.ok(view.draft.sequence > sequence);
    assert.equal(view.activity.progress.startedAt, started.activity.progress.startedAt);
    sequence = view.draft.sequence;
  }
  assert.equal(turn.closed, false);
  await editor.webview.send({ type: "modelCancel" });
  await running;
  const cancelled = editor.webview.lastState().modelView;
  assert.equal(cancelled.draft.taskId, started.draft.taskId);
  assert.equal(cancelled.draft.status, "cancelled");
  assert.equal(cancelled.draft.report.flows[0].steps.length, 3);
  assert.equal(cancelled.activity.progress.phase, "cancelled");
  await waitFor(() => turn.closed);
});

test("closing the only workbench surface stops the generation and keeps a cancelled draft for later", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  await app.command("logicWorkbench.open");
  const [first] = app.panels;
  await first.webview.send({ type: "ready" });
  const running = startRun(first);
  const turn = await service.next(1);
  turn.write([scene(turn.evidence), step(turn)]);
  const started = await waitFor(
    () =>
      first.webview.lastState().modelView.draft?.report.flows.length === 1 && first.webview.lastState().modelView,
  );
  first.dispose();
  await running;
  await waitFor(() => turn.closed);
  await app.command("logicWorkbench.open");
  const reopened = app.panels[1];
  await reopened.webview.send({ type: "ready" });
  await reopened.webview.send({ type: "modelTab", open: true });
  const view = reopened.webview.lastState().modelView;
  assert.equal(view.running, null);
  assert.equal(view.draft.taskId, started.draft.taskId);
  assert.equal(view.draft.status, "cancelled");
  assert.equal(view.draft.resumable, true);
});

test("saving an unchanged model configuration keeps the generation, while a changed model saves its draft", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  await app.command("logicWorkbench.open");
  const [editor] = app.panels;
  await editor.webview.send({ type: "ready" });
  const running = startRun(editor);
  const turn = await service.next(1);
  const draft = { address: service.profile.endpoint, model: "mock", key: "", removeKey: false };
  await editor.webview.send({ type: "modelSettingsApply", action: "save", request: 1, draft });
  await waitFor(() =>
    editor.webview.posted.some((message) => message.type === "modelSettingsResult" && message.request === 1),
  );
  await delay(20);
  const settingsMessages = editor.webview.posted.filter(
    (message) => message.type === "modelSettingsState" || message.type === "modelSettingsResult",
  );
  assert.equal(settingsMessages.at(-1).type, "modelSettingsResult");
  assert.equal(turn.closed, false);
  assert.notEqual(editor.webview.lastState().modelView.running, null);

  await editor.webview.send({
    type: "modelSettingsApply",
    action: "save",
    request: 2,
    draft: { ...draft, model: "another" },
  });
  await running;
  await waitFor(() => turn.closed);
  const view = editor.webview.lastState().modelView;
  assert.equal(view.running, null);
  assert.equal(view.model, "another");
  assert.equal(view.draft.status, "cancelled");
  assert.equal(view.draft.resumable, true);
});

test("a missing manually selected CLI does not replace the working model backend", async (t) => {
  const profile = { endpoint: "http://127.0.0.1:12345/v1", model: "existing-api", key: "" };
  const app = await workbenchHost({ files, profile });
  t.after(() => app.dispose());
  const temp = await mkdtemp(join(tmpdir(), "workbench-cli-missing-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, process.platform === "win32" ? "codex.exe" : "codex");
  await app.command("logicWorkbench.open");
  const [editor] = app.panels;
  await editor.webview.send({ type: "ready" });
  await editor.webview.send({
    type: "cliSettingsApply",
    action: "save",
    request: 1,
    draft: { provider: "codex", path, model: "" },
  });
  const result = await waitFor(() =>
    editor.webview.posted.find((message) => message.type === "modelSettingsResult" && message.request === 1),
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /找不到 Codex CLI/);
  assert.equal(editor.webview.lastState().modelView.model, profile.model);
  assert.equal(await app.host.secrets.get("logicWorkbench.analysisBackend.v1"), undefined);
});
