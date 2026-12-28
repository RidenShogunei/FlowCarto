import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bundle = await build({
  stdin: {
    contents: [
      "businessRun",
      "businessModel",
      "businessEvidence",
      "businessAtlas",
      "modelAnalysis",
      "canvasBusiness",
      "canvasCache",
      "canvasRules",
      "reviewRetry",
      "modelDeadline",
      "codexCli",
    ]
      .map((n) => 'export * from "./src/' + n + '"')
      .join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  BusinessEvidence,
  BusinessRun,
  messagesFor,
  parseBusiness,
  businessAtlas,
  ModelAnalysis,
  CanvasBusiness,
  CanvasCache,
  sourceHash,
  ruleEdits,
  projectRules,
  reviewRetry,
  ModelDeadlineError,
  EmptyCliReply,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const source = [
  "export function order(n: number) {",
  "  if (!eligible(n)) throw Error('库存不够');",
  "  return ship(n);",
  "}",
  "export function eligible(n: number) {",
  "  if (n < 1) return false;",
  "  return n <= stock;",
  "}",
  "const apiKey = 'hidden-test-value';",
].join("\n");
const revision = { id: 3, files: { "order.ts": source }, createdAt: 1, status: "ready", changes: [] };
const node = (id, title, line, role = "responsibility", inspect = []) => ({
  id,
  title,
  detail: title + "的适用条件",
  role,
  refs: ["F1:" + line],
  inspect,
});
const edge = (from, to, line) => ({ from, to, title: "满足条件", detail: "库存充足", refs: ["F1:" + line] });
const overview = {
  name: "下单",
  purpose: "检查库存并发货",
  audience: "顾客",
  assign: {},
  nodes: [
    node("request", "提交订单", 1, "entry"),
    node("guard", "核对库存", 2, "responsibility", ["F1:5"]),
    node("ship", "安排发货", 3, "outcome"),
  ],
  edges: [edge("request", "guard", 2), edge("guard", "ship", 3)],
};
const rules = {
  title: "接受哪些订单",
  nodes: [node("positive", "数量必须为正", 6), node("limit", "不可超过库存", 7)],
  edges: [edge("positive", "limit", 7)],
};
const packet = new BusinessEvidence(revision, ["order.ts"]).packet();
const parse = (obj, focus) => parseBusiness(JSON.stringify(obj), packet, focus);

test("business evidence follows scope, filters sensitive lines and includes every HTTP entry, not only the first four", () => {
  const files = { "order.ts": source, "other.ts": "export function outOfScope() {}" };
  const requests = [1, 2, 3, 5, 6, 7].map((i) => ({ line: i, endLine: i, title: "request " + i }));
  const indexes = {
    script: {
      revision: 3,
      structure: { files: [{ file: "order.ts", symbols: [], requests }], entries: [], links: [] },
    },
  };
  const result = new BusinessEvidence({ ...revision, files, indexes }, ["order.ts"]).packet();
  assert.equal(result.entries.length, 6);
  assert.equal(result.omitted, 0);
  assert.throws(() => parseBusiness(JSON.stringify(overview), result), /assign/);
  const mapped = { ...overview, assign: Object.fromEntries(result.entries.map((e) => [e.id, "request"])) };
  assert.equal(parseBusiness(JSON.stringify(mapped), result).overview.assignments.length, 6);
  assert.doesNotMatch(result.text, /hidden-test-value|outOfScope/);
  assert.throws(
    () => parse({ ...overview, nodes: [{ ...overview.nodes[0], refs: ["F2:1"] }, ...overview.nodes.slice(1)] }),
    /无有效/,
  );
  assert.throws(
    () => parse({ ...overview, edges: [edge("request", "guard", 900), edge("guard", "ship", 3)] }),
    /无有效/,
  );
});

test("rejects the launcher-only regression and disconnected business outcomes", () => {
  assert.throws(
    () => parse({ ...overview, nodes: [node("request", "检查启动条件", 1, "entry"), ...overview.nodes.slice(1)] }),
    /启动/,
  );
  assert.throws(
    () => parse({ ...overview, edges: [edge("request", "guard", 2)] }),
    /核对库存.*未连到结果.*安排发货.*缺少来源/,
  );
});

const chatLines = [
  "def checkout(session_id, reply):",
  "    state = load_session(session_id)",
  "    draft = state.pending_order",
  "    if draft:",
  "        message = draft.message + reply",
  "    if not complete(message):",
  "        state.pending_order = Draft(message=message)",
  "        save_session(session_id, state)",
  "        return '请补充邮编'",
  "    return submit(message)",
];
const snapshot = { id: 7, files: { "checkout.py": chatLines.join("\n") } };
const chatPacket = new BusinessEvidence(snapshot, ["checkout.py"]).packet();
const waiting = {
  ...overview,
  nodes: [
    { ...node("input", "提交配送要求", 1, "entry"), detail: "依据会话读取配送资料" },
    node("check", "校验配送地址", 6),
    node("ok", "完成发货", 10, "outcome"),
    { ...node("wait", "请求补充邮编", 9, "outcome"), detail: "用户在同一会话补充后可继续下单。" },
  ],
  edges: [edge("input", "check", 2), edge("check", "wait", 9), edge("check", "ok", 10)],
};
const later = {
  from: "wait",
  to: "input",
  resume: true,
  title: "补充邮编后继续",
  detail: "用户补充后，恢复会话中的地址再核对。",
  refs: ["F1:7", "F1:5"],
};
const parseChat = (graph) => parseBusiness(JSON.stringify(graph), chatPacket);
function chatAtlas(answer, source) {
  return businessAtlas({ business: { version: 1, tasks: { overview: answer }, gaps: {} } }, 7, false, source)
    .layers.project;
}
test("a next-turn reply is evidence-backed, unique and does not make a user action a normal handoff", () => {
  assert.match(messagesFor(chatPacket)[0].content, /resume:true/);
  const answer = parseChat({ ...waiting, edges: [later, ...waiting.edges, later] });
  assert.equal(answer.layer.links.filter((e) => e.resume).length, 1);
  const graph = chatAtlas(answer, snapshot);
  assert.equal(graph.nodes[3].awaitingInput, true);
  assert.equal(graph.nodes[2].awaitingInput, false);
  const loops = graph.edges.filter((e) => e.resume);
  assert.equal(loops.length, 1);
  assert.deepEqual([loops[0].from, loops[0].to, loops[0].kind], [3, 0, "event"]);
  assert.deepEqual(
    loops[0].evidence.slice(0, 2).map((e) => e.line),
    [7, 5],
  );
  for (const invalid of [{ from: "ok" }, { refs: ["F1:7", "F1:7"] }, { title: "自动重试" }, { resume: false }]) {
    const result = parseChat({ ...waiting, edges: [...waiting.edges, { ...later, ...invalid }] });
    assert.equal(result.layer.links.length, 3);
  }
  const unrelated = {
    ...waiting,
    nodes: [...waiting.nodes, node("app", "应用下单", 2, "entry"), node("ship", "确认数量", 6)],
    edges: [...waiting.edges, edge("app", "ship", 2), edge("ship", "ok", 10), { ...later, to: "app" }],
  };
  assert.equal(
    parseChat(unrelated).layer.links.some((e) => e.resume),
    false,
  );
  assert.throws(
    () => parseChat({ ...waiting, edges: [...waiting.edges.filter((e) => e.to !== "wait"), later] }),
    /业务路径未连通/,
  );
});

test("recover one legacy reply path only with a matching saved field, session, original revision and unique input", () => {
  const answer = parseChat(waiting);
  assert.equal(chatAtlas(answer).edges.length, 3);
  assert.equal(chatAtlas(answer, snapshot).edges.length, 4);
  assert.equal(answer.layer.links.length, 3);
  assert.equal(chatAtlas(answer, { ...snapshot, id: 8 }).edges.length, 3);
  for (const [old, value] of [
    ["save_session(session_id", "save_session(other_id"],
    ["Draft(message=message)", "Draft(message=other)"],
    ["state.pending_order =", "state.pending_other ="],
    ["draft.message + reply", "reply"],
    ["save_session(", "# save_session("],
  ]) {
    const edited = { ...snapshot, files: { "checkout.py": snapshot.files["checkout.py"].replace(old, value) } };
    assert.equal(chatAtlas(answer, edited).edges.length, 3, old);
  }
  const ambiguous = parseChat({
    ...waiting,
    nodes: [...waiting.nodes, { ...waiting.nodes[0], id: "second", title: "继续另一笔订单" }],
    edges: [...waiting.edges, edge("second", "check", 2)],
  });
  assert.equal(
    chatAtlas(ambiguous, snapshot).edges.some((e) => e.resume),
    false,
  );
});

test("a short cross-file guard before a delegated operation is presented with its verified call site", () => {
  const files = {
    "checkout.py": "def checkout(cart):\n    cart = check(cart)\n    return fulfill(cart)",
    "fulfill.py": "def fulfill(cart):\n    return dispatch(cart)",
    "rules.py":
      "def check(cart):\n    if not cart:\n        raise EmptyCart()\n    if expired(cart):\n        raise Expired()\n    return cart",
  };
  const at = (file, line, endLine = line) => ({ file, line, endLine, revision: 3 });
  const symbols = Object.entries(files).map(([file, s]) => ({
    file,
    symbols: [{ name: s.match(/^def (\w+)/)[1], kind: "function", source: at(file, 1, s.split("\n").length) }],
  }));
  const structure = {
    files: symbols,
    entries: [],
    links: [
      { kind: "call", source: at("checkout.py", 2), target: at("rules.py", 1, 6) },
      { kind: "call", source: at("checkout.py", 3), target: at("fulfill.py", 1, 2) },
    ],
  };
  const rev = { ...revision, files, indexes: { python: { revision: 3, structure } } };
  const focused = (scope) => new BusinessEvidence(rev, scope).packet([at("fulfill.py", 1)]);
  const packet = focused(Object.keys(files));
  assert.deepEqual(packet.decisions, [{ call: "F1:2", definition: "F3:1" }]);
  assert.match(packet.text, /raise Expired/);
  const scoped = focused(["checkout.py", "fulfill.py"]);
  assert.equal(scoped.decisions, undefined);
  assert.doesNotMatch(scoped.text, /raise Expired/);
  structure.links[0].unresolved = true;
  assert.equal(focused(Object.keys(files)).decisions, undefined);
});

test("a CLI-only project can have a business result without a web service or launcher diagram", () => {
  const files = {
    "app.py":
      "def main(q):\n    if not q: raise ValueError()\n    return find(q)\nif __name__ == '__main__':\n    main(input())",
  };
  const src = { file: "app.py", line: 4, endLine: 5, revision: 3 };
  const structure = {
    files: [{ file: "app.py", symbols: [] }],
    links: [],
    entries: [{ kind: "script", title: "run", source: src }],
  };
  const packet = new BusinessEvidence({ ...revision, files, indexes: { python: { revision: 3, structure } } }, [
    "app.py",
  ]).packet();
  const example = {
    ...overview,
    name: "查询工具",
    purpose: "检查并查询",
    assign: { "F1:4": "ask" },
    nodes: [
      node("ask", "接收查询条件", 1, "entry"),
      node("check", "拒绝空条件", 2),
      node("answer", "返回匹配项", 3, "outcome"),
    ],
    edges: [edge("ask", "check", 2), edge("check", "answer", 3)],
  };
  const accepted = parseBusiness(JSON.stringify(example), packet);
  assert.equal(accepted.overview.assignments[0].node, "ask");
  assert.equal(accepted.layer.nodes[2].evidence[0].line, 3);
});

test("stop a repeated explanation at evidence, forbid a single child, do not enqueue ancestor anchors", () => {
  const focus = { node: parse(overview).layer.nodes[1], ancestors: [] };
  assert.throws(() => parse({ ...rules, nodes: [rules.nodes[0]] }, focus), /leaf/);
  assert.throws(() => parse({ ...rules, nodes: [node("a", "核对库存", 6), rules.nodes[1]] }, focus), /祖先/);
  assert.ok(parse({ ...rules, nodes: [node("a", "数量合理", 2), node("b", "剩余充足", 2)] }, focus).leaf);
  const again = focus.node.inspect.map((r) => "F1:" + r.line);
  const answer = parse({ ...rules, nodes: [{ ...rules.nodes[0], inspect: again }, rules.nodes[1]] }, focus);
  assert.deepEqual(answer.layer.nodes[0].inspect, []);
  assert.equal(parse({ missing: "看不到余量" }, focus).missing, "看不到余量");
});

async function provider(t, answers) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const answer = answers[requests.length - 1];
    if (answer instanceof Error) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: answer.message } }));
      return;
    }
    const content = JSON.stringify(
      (await (typeof answer === "function" ? answer(body) : answer)) ?? { missing: "无新证据" },
    );
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    requests,
    profile: { endpoint: "http://127.0.0.1:" + server.address().port + "/v1", model: "test", key: "" },
  };
}

const start = (analysis, resume = false) =>
  analysis.run(
    revision,
    analysis.view(revision).target,
    undefined,
    "product",
    resume,
    { include: [], exclude: [] },
    "business",
  );

const ready = (id, files, entries = []) => {
  const index = { revision: id, issues: [], structure: { files: [], links: [], entries: [] } };
  return {
    ...revision,
    id,
    files,
    indexes: { python: index, http: index, script: { ...index, structure: { ...index.structure, entries } } },
  };
};
async function until(test) {
  for (let i = 0; i < 250; i++) {
    if (test()) return;
    await wait(12);
  }
  assert.fail("expected automatic business analysis to settle");
}

test("live docs → code coalesces to one first map, shows prepared files before response and reuses an unchanged branch", async (t) => {
  const renamed = (s) => JSON.parse(JSON.stringify(s).replaceAll("F1:", "F2:"));
  const { profile, requests } = await provider(t, [
    overview,
    rules,
    { ...renamed(overview), assign: { "F1:1": "request" } },
  ]);
  const seen = [];
  let latest;
  const m = new ModelAnalysis(
    profile,
    () => {
      if (latest) seen.push(m.view(latest, true).draft?.report.coverage);
    },
    undefined,
    25,
  );
  t.after(() => m.stop());
  m.setAuto(true);
  const capture = (r) => {
    latest = r;
    m.latestChanged(r);
    m.syncLive(true);
  };
  capture(
    ready(0, {
      "README.md": "hello",
      "tests/test_a.py": "def test_a(): pass",
      "pkg/__init__.py": '"""package"""',
    }),
  );
  await wait(50);
  assert.equal(requests.length, 0);
  capture(ready(1, { "order.ts": "export const tmp = 'stale';" }));
  capture(ready(2, revision.files));
  await until(() => m.view(latest).report);
  assert.equal(requests.length, 2);
  assert.ok(seen.some((c) => c?.prepared === 1 && c.read === 0));
  assert.doesNotMatch(JSON.stringify(requests), /stale/);
  capture(ready(3, { "order.ts": source.replace("n < 1", "n < 2") }));
  assert.equal(m.view(latest, true).liveChanges.impact.mode, "local");
  await wait(75);
  assert.equal(requests.length, 2);
  const files = { ...revision.files, "addon.ts": "export function receive() { return 2; }" };
  capture(
    ready(4, files, [
      { kind: "script", title: "receive", source: { file: "addon.ts", line: 1, endLine: 1, revision: 4 } },
    ]),
  );
  assert.equal(m.view(latest, true).liveChanges.impact.mode, "overview");
  await until(() => m.view(latest).report);
  assert.equal(requests.length, 3, "only the root needs another response");
  assert.equal(m.view(latest).diagnostics.reusedTasks, 1);
  const reused = m.view(latest).report.business.tasks["overview/guard"].layer;
  assert.equal(reused.nodes[0].evidence[0].revision, 4);
  assert.equal(reused.nodes[0].evidence[0].file, "order.ts");
  m.syncLive(true);
  await wait(65);
  assert.equal(requests.length, 3);
});

test("a saved provider alone never starts analysis for a new project", async (t) => {
  const { profile, requests } = await provider(t, [overview, rules]);
  const m = new ModelAnalysis(profile, () => {}, undefined, 10);
  t.after(() => m.stop());
  const r = ready(1, revision.files);
  m.latestChanged(r);
  m.syncLive(true);
  await wait(50);
  assert.equal(m.view(r, true).automatic.enabled, false);
  assert.equal(m.view(r, true).automatic.pending, false);
  assert.equal(requests.length, 0);
  m.setAuto(true);
  m.syncLive(true);
  await until(() => requests.length === 2);
});

test("no automatic send during indexing, history, opt-out, excluded-only edits or a paused draft", async (t) => {
  const { profile, requests } = await provider(t, [overview, rules]);
  const m = new ModelAnalysis(profile, () => {}, undefined, 15);
  m.setAuto(true);
  t.after(() => m.stop());
  m.latestChanged(revision);
  m.syncLive(true);
  await wait(35);
  const r = ready(4, revision.files);
  m.latestChanged(r);
  m.syncLive(true);
  m.syncLive(false);
  await wait(35);
  m.setAuto(false);
  m.syncLive(true);
  await wait(35);
  m.setAuto(true, { scope: "product", paths: { exclude: ["order.ts"], include: [] } });
  m.syncLive(true);
  await wait(35);
  assert.equal(requests.length, 0);
  m.setAuto(true, { scope: "product", paths: { exclude: [], include: [] } });
  m.roundBudget = () => 1;
  m.syncLive(true);
  await until(() => m.view(r).draft?.status === "partial");
  m.syncLive(true);
  await wait(45);
  assert.equal(requests.length, 1);
  const saved = m.snapshot(r);
  const restored = new ModelAnalysis(profile, () => {}, undefined, 15);
  restored.setAuto(true);
  t.after(() => restored.stop());
  restored.restore(r, saved);
  restored.latestChanged(r);
  restored.syncLive(true);
  await wait(40);
  assert.equal(requests.length, 1);
});

test("checkout during analysis saves the active checkpoint and keeps one request per task", async (t) => {
  const gate = Promise.withResolvers();
  const { profile, requests } = await provider(t, [overview, gate.promise]);
  const m = new ModelAnalysis(profile, () => {}, undefined, 10);
  m.setAuto(true);
  t.after(() => {
    gate.resolve(rules);
    m.stop();
  });
  const first = ready(108, revision.files),
    next = ready(109, revision.files);
  m.latestChanged(first);
  m.syncLive(true);
  await until(() => requests.length === 2);
  m.latestChanged(next);
  m.syncLive(true);
  assert.equal(m.view(next, true).running, 108);
  assert.equal(m.view(next, true).automatic.sameSource, true);
  const saved = JSON.parse(JSON.stringify(m.snapshot(next)));
  assert.ok(saved.agent.business.tasks.overview);
  const reload = new ModelAnalysis(profile, () => {}, undefined, 10);
  reload.setAuto(true);
  t.after(() => reload.stop());
  reload.restore(next, saved);
  reload.latestChanged(next);
  reload.syncLive(true);
  assert.equal(reload.view(next, true).draft.report.project.nodes[0].evidence[0].revision, 109);
  assert.equal(reload.view(next, true).automatic.paused, true);
  gate.resolve(rules);
  await until(() => m.view(first).report);
  m.syncLive(true);
  await wait(60);
  assert.equal(requests.length, 2);
  assert.equal(m.view(next, true).liveChanges.impact.mode, "local");
});

test("a paused draft is checked after a metadata-only revision finishes indexing", async (t) => {
  const { profile, requests } = await provider(t, [overview, rules]);
  const m = new ModelAnalysis(profile, () => {}, undefined, 10);
  m.setAuto(true);
  t.after(() => m.stop());
  const a = ready(8, revision.files),
    b = ready(9, revision.files),
    indexes = b.indexes;
  m.latestChanged(a);
  m.roundBudget = () => 1;
  m.syncLive(true);
  await until(() => m.view(a).draft?.status === "partial");
  b.indexes = undefined;
  m.latestChanged(b);
  assert.ok(m.snapshot(b).agent.business.tasks.overview);
  b.indexes = indexes;
  m.indexed(b);
  m.syncLive(true);
  assert.equal(m.view(b, true).draft.report.coverage.analysis.verifiedPaths, 1);
  assert.equal(m.view(b, true).draft.pauseReason, "round-budget");
  await wait(40);
  assert.equal(requests.length, 1);
  m.setAuto(true);
  m.syncLive(true);
  await until(() => m.view(b).report);
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /核对库存/);
});

test("resume a project after reload with a different model, browse stored layers, reuse only matching inputs", async (t) => {
  const { profile, requests } = await provider(t, [overview, rules]);
  const first = new ModelAnalysis(profile, () => {});
  first.show(true);
  first.latestChanged(revision);
  first.roundBudget = () => 1;
  await start(first);
  const paused = first.snapshot(revision);
  assert.equal(requests.length, 1);
  assert.ok(paused?.agent?.business?.tasks.overview);
  const second = new ModelAnalysis({ ...profile, model: "second" }, () => {});
  second.restore(revision, JSON.parse(JSON.stringify(paused)));
  second.latestChanged(revision);
  second.show(true);
  await start(second, true);
  const report = second.snapshot(revision)?.report;
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /核对库存/);
  assert.equal(report?.coverage.complete, true);
  for (let i = 0; i < 5; i++) {
    const graph = businessAtlas(report, revision.id, false);
    assert.deepEqual(Object.keys(graph.layers), ["project", "project/1"]);
    assert.equal(graph.layers["project/1"].nodes[1].terminal, true);
    assert.equal(graph.layers["project/1"].nodes[1].evidence[0].line, 7);
  }
  const next = { ...revision, id: 4 };
  const replay = new BusinessRun(next, ["order.ts"], "replay", report.scope, report.business);
  const result = await replay.run(
    profile,
    new AbortController().signal,
    () => {},
    () => {},
    undefined,
    1,
  );
  assert.equal(result.report.coverage.complete, true);
  assert.equal(result.report.business.tasks.overview.layer.nodes[0].evidence[0].revision, 4);
  assert.equal(requests.length, 2);
  const changed = new BusinessRun(
    { ...next, files: { "order.ts": source.replace("n < 1", "n < 10") } },
    ["order.ts"],
    "new",
    report.scope,
  );
  assert.throws(() => changed.restore(report.business), /证据已变化/);
});

test("a missing rule gets bounded retries and a visible recoverable gap, never an invented code layer", async (t) => {
  const { profile, requests } = await provider(t, [overview, { missing: "余量缺失" }, { missing: "余量仍缺失" }]);
  const run = new BusinessRun(revision, ["order.ts"], "gap", { projectFiles: 1, files: 1 });
  const result = await run.run(
    profile,
    new AbortController().signal,
    () => {},
    () => {},
    undefined,
    0,
  );
  assert.equal(result.partial, true);
  assert.equal(requests.length, 3);
  assert.equal(result.pauseReason, "no-progress");
  const atlas = businessAtlas(result.report, 3, true);
  assert.match(atlas.layers.project.nodes[1].pending, /余量仍缺失/);
  assert.deepEqual(Object.keys(atlas.layers), ["project"]);
});

test("repair exact scalar refs and named edge endpoints locally, reject invented or ambiguous evidence", () => {
  const focus = { node: parse(overview).layer.nodes[1], ancestors: [] };
  const reply = {
    ...rules,
    nodes: rules.nodes.map((n, i) => ({ ...n, id: i, refs: n.refs[0] })),
    edges: [{ ...edge("数量必须为正", 1, 7), refs: "F1:7" }],
  };
  const accepted = parse(reply, focus).layer;
  assert.equal(accepted.links[0].from, "0");
  assert.equal(accepted.links[0].to, "1");
  assert.equal(accepted.links[0].evidence[0].line, 7);
  assert.throws(() => parse({ ...reply, edges: [edge(0, 0, 7)] }, focus), /第 1 条交接连接了节点自身/);
  assert.throws(() => parse({ ...reply, edges: [edge(0, "parent", 7)] }, focus), /本层以外/);
  assert.throws(
    () =>
      parse(
        { ...reply, nodes: [reply.nodes[0], { ...reply.nodes[1], title: "0" }], edges: [edge("0", 1, 7)] },
        focus,
      ),
    /本层以外/,
  );
  assert.throws(() => parse({ ...reply, edges: [{ ...edge(0, 1, 7), refs: "F1:9" }] }, focus), /无有效/);
  assert.throws(
    () => parse({ ...reply, nodes: [reply.nodes[0], { ...reply.nodes[1], id: 0 }] }, focus),
    /第 2 个节点的编号/,
  );
});

function wideRevision(lines = 120) {
  const rev = ready(3, {
    "order.ts": Array.from({ length: lines }, (_, i) => "if (n < " + i + ") return 'discount';").join("\n"),
  });
  rev.indexes.script.structure.files = [
    {
      file: "order.ts",
      symbols: [
        { name: "discount", kind: "function", source: { file: "order.ts", line: 1, endLine: lines, revision: 3 } },
      ],
    },
  ];
  return rev;
}

test("retry a rejected child with a smaller packet, then stop on persistent invalid links", async (t) => {
  const invalid = { ...rules, edges: [edge("positive", "positive", 7)] };
  const { profile, requests } = await provider(t, [overview, invalid, invalid, invalid, rules]);
  const revision = wideRevision(800);
  const run = new BusinessRun(revision, ["order.ts"], "small", { projectFiles: 1, files: 1 });
  const call = () =>
    run.run(
      profile,
      new AbortController().signal,
      () => {},
      () => {},
      undefined,
      0,
    );
  const answer = await call();
  assert.equal(answer.partial, true);
  assert.equal(requests.length, 4);
  const content = (i) => requests[i].messages.at(-1).content;
  assert.match(content(2), /第 1 条交接连接了节点自身/);
  assert.ok(content(3).length < content(2).length / 2);
  const lines = new Set(content(2).split("\n").slice(1));
  for (const line of content(3).split("\n").slice(1)) assert.ok(lines.has(line));
  assert.equal(answer.report.coverage.analysis.verifiedPaths, 1);
  assert.equal(answer.report.coverage.analysis.remainingTasks, 1);
  assert.ok((await call()).report.coverage.complete);
  assert.equal(requests.length, 5);
});

test("43 of 48 restored tasks: only five requests to resume, then newly evidenced tasks remain browsable above 48", async (t) => {
  const layer = (n, start) => ({
    nodes: Array.from({ length: n }, (_, i) =>
      node("s" + i, "订单分支" + (start + i), start + i, "responsibility", ["F1:" + (start + i)]),
    ),
    edges: [],
  });
  const six = Array.from({ length: 6 }, (_, i) => layer(6, 30 + 6 * i));
  const links = { ...rules, edges: [edge("positive", "unknown", 6)] };
  const missing = { ...rules, edges: [{ ...rules.edges[0], refs: null }] };
  const duplicate = { ...rules, nodes: [node("a", "核对库存", 6), rules.nodes[1]] };
  const replies = [
    overview,
    layer(7, 12),
    ...six,
    layer(3, 66),
    ...Array(34).fill(rules),
    missing,
    duplicate,
    links,
    layer(2, 75),
    ...Array(6).fill(rules),
  ];
  const { profile, requests } = await provider(t, replies);
  const rev = wideRevision(),
    first = new ModelAnalysis(profile, () => {});
  t.after(() => first.stop());
  first.latestChanged(rev);
  first.roundBudget = () => 46;
  await first.run(rev, 0, undefined, "product", false, { include: [], exclude: [] }, "business");
  const draft = first.view(rev).draft;
  const a = draft.report.coverage.analysis;
  assert.deepEqual([a.verifiedPaths, a.paths, a.gaps.length, a.remainingTasks], [43, 48, 3, 5]);
  const saved = JSON.parse(JSON.stringify(first.snapshot(rev)));
  const second = new ModelAnalysis(profile, () => {}, undefined, 12);
  second.setAuto(true);
  t.after(() => second.stop());
  second.restore(rev, saved);
  second.latestChanged(rev);
  second.syncLive(true);
  await wait(40);
  assert.equal(requests.length, 46);
  assert.equal(second.view(rev, true).automatic.paused, true);
  second.setAuto(true, { scope: "product", paths: { include: [], exclude: [] } });
  second.syncLive(true);
  await until(() => second.view(rev).report);
  const report = second.view(rev).report;
  assert.equal(requests.length, 46 + 5 + 2);
  assert.equal(report.coverage.analysis.verifiedPaths, 50);
  assert.equal(Object.keys(businessAtlas(report, 3, false).layers).length, 50);
  for (const [id, task] of Object.entries(saved.agent.business.tasks))
    assert.deepEqual(JSON.parse(JSON.stringify(report.business.tasks[id])), task);
  for (const req of requests.slice(46, 49)) assert.match(req.messages.at(-1).content, /previousValidation/);
  const restored = new BusinessRun(rev, ["order.ts"], "large", report.scope);
  restored.restore(report.business);
  assert.equal(restored.coverage().analysis.verifiedPaths, 50);
});

test("validated draft tasks survive a save as reusable inputs, never as a finished report on a different revision", async (t) => {
  const { profile, requests } = await provider(t, [overview, rules]);
  const first = new ModelAnalysis(profile, () => {});
  t.after(() => first.stop());
  first.latestChanged(revision);
  first.roundBudget = () => 1;
  await start(first);
  const next = ready(4, { ...revision.files, "tests/test_order.py": "def test_price(): pass" });
  first.latestChanged(next);
  const saved = JSON.parse(JSON.stringify(first.snapshot(next)));
  assert.ok(saved.priorTasks.business.tasks.overview);
  assert.ok(!saved.report && !saved.agent);
  const second = new ModelAnalysis(profile, () => {}, undefined, 10);
  t.after(() => second.stop());
  second.restore(next, saved);
  second.latestChanged(next);
  assert.equal(second.view(next).report, undefined);
  second.setAuto(true);
  second.syncLive(true);
  await until(() => second.view(next).report);
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages.at(-1).content, /核对库存/);
  assert.equal(second.view(next).report.business.tasks.overview.layer.nodes[0].evidence[0].revision, 4);
});

test("a stalled draft filters out small edits and checks new entries without starting a fresh first scan", async (t) => {
  const renamed = JSON.parse(JSON.stringify(overview).replaceAll("F1:", "F2:"));
  const { profile, requests } = await provider(t, [
    overview,
    { missing: "缺少依据" },
    { missing: "无新依据" },
    { ...renamed, assign: { "F1:1": "request" } },
    JSON.parse(JSON.stringify(rules).replaceAll("F1:", "F2:")),
  ]);
  const m = new ModelAnalysis(profile, () => {}, undefined, 10);
  m.setAuto(true);
  t.after(() => m.stop());
  const first = ready(1, revision.files);
  m.latestChanged(first);
  m.syncLive(true);
  await until(() => m.view(first).draft?.pauseReason === "no-progress");
  assert.equal(requests.length, 3);
  const edit = ready(2, { "order.ts": source.replace("n < 1", "n < 2") });
  m.latestChanged(edit);
  m.syncLive(true);
  await wait(65);
  assert.equal(requests.length, 3);
  assert.equal(m.view(edit, true).fallback.revision, 1);
  assert.equal(m.view(edit).report, undefined);
  const large = ready(3, { ...edit.files, "add.ts": "export function receive() { return 2; }" }, [
    { kind: "script", title: "receive", source: { file: "add.ts", line: 1, endLine: 1, revision: 3 } },
  ]);
  m.latestChanged(large);
  m.syncLive(true);
  assert.match(m.view(large, true).automatic.reason, /新入口/);
  await until(() => m.view(large).report);
  assert.equal(requests.length, 5);
});

test("a newer save keeps the advancing checked tasks without promoting an older draft", async (t) => {
  const gate = Promise.withResolvers();
  const { profile, requests } = await provider(t, [overview, gate.promise]);
  const m = new ModelAnalysis(profile, () => {}, undefined, 12);
  m.setAuto(true);
  t.after(() => {
    gate.resolve(rules);
    m.stop();
  });
  const first = ready(8, revision.files),
    next = ready(9, { "order.ts": source.replace("n < 1", "n < 2") });
  m.latestChanged(first);
  m.syncLive(true);
  await until(() => requests.length === 2);
  m.latestChanged(next);
  m.syncLive(true);
  assert.equal(m.view(next, true).automatic.sameSource, false);
  await until(() => m.snapshot(next)?.priorTasks?.business.tasks.overview);
  const saved = m.snapshot(next);
  assert.ok(!saved.report && !saved.agent);
  const reload = new ModelAnalysis(profile, () => {}, undefined, 500);
  reload.setAuto(true);
  t.after(() => reload.stop());
  reload.restore(next, saved);
  reload.latestChanged(next);
  reload.syncLive(true);
  assert.match(reload.view(next, true).automatic.reason, /已有业务图/);
  assert.equal(reload.view(next, true).draft, undefined);
});

test("do not repeat a stalled request after unrelated edits, but allow explicit continuation", async (t) => {
  const { profile, requests } = await provider(t, [
    overview,
    { missing: "缺少依据" },
    { missing: "仍缺少依据" },
    rules,
  ]);
  const first = new BusinessRun(revision, ["order.ts"], "base", { projectFiles: 1, files: 1 });
  const run = (r) =>
    r.run(
      profile,
      new AbortController().signal,
      () => {},
      () => {},
      undefined,
      0,
    );
  const original = await run(first);
  assert.equal(requests.length, 3);
  const next = new BusinessRun(
    { ...revision, id: 4 },
    ["order.ts"],
    "next",
    original.report.scope,
    original.report.business,
  );
  const draft = await run(next);
  assert.equal(requests.length, 3);
  assert.equal(draft.partial, true);
  assert.equal(draft.report.coverage.analysis.remainingTasks, 1);
  assert.equal((await run(next)).partial, false);
  assert.equal(requests.length, 4);
  const different = ready(5, { "order.ts": source.replace("n < 1", "n < 2") });
  const changed = new BusinessRun(
    different,
    ["order.ts"],
    "changed",
    original.report.scope,
    original.report.business,
  );
  // The changed overview and child both need fresh verification.
  const fresh = await provider(t, [overview, rules]);
  const answer = await changed.run(
    fresh.profile,
    new AbortController().signal,
    () => {},
    () => {},
    undefined,
    0,
  );
  assert.equal(answer.partial, false);
  assert.equal(fresh.requests.length, 2);
});

test("Codex canvas binds an AI child to its evidence, follows a save, and restores the original on undo", async (t) => {
  const { profile, requests } = await provider(t, [overview, rules, { items: [] }, overview, rules]);
  const seen = [];
  const canvas = new CanvasBusiness(
    (view, files) => {
      if (files) seen.push([view.atlas.revision, files["order.ts"]]);
    },
    () => profile,
    30,
  );
  t.after(() => canvas.pause());
  canvas.update(ready(0, revision.files));
  assert.equal(canvas.view.enabled, false);
  assert.equal(requests.length, 0);
  canvas.enable();
  await until(() => !canvas.view.busy && canvas.view.atlas);
  assert.equal(canvas.view.atlas.layers["project/1"].nodes[0].evidence[0].line, 6);
  assert.equal(requests.length, 2);
  const update = source.replace("n < 1", "n < 3");
  canvas.update(ready(1, { "order.ts": update }));
  assert.equal(canvas.view.changes.items[0].direct[0].title, "数量必须为正");
  assert.equal(canvas.view.atlas.revision, 1);
  assert.equal(canvas.view.localBase, 0);
  assert.equal(canvas.view.rounds, 0);
  assert.match(canvas.view.atlas.layers["project/1"].nodes[0].rule, /n < 3/);
  await until(() => canvas.view.atlas.revision === 1 && !canvas.view.busy);
  assert.equal(canvas.view.atlas.layers["project/1"].nodes[0].evidence[0].revision, 1);
  assert.equal(canvas.view.changes.base, 0);
  assert.equal(canvas.view.changes.items[0].after.line, 6);
  canvas.update(ready(2, revision.files));
  assert.equal(canvas.view.changes.items.length, 0);
  assert.deepEqual(seen, [
    [0, source],
    [1, update],
    [2, source],
  ]);
  assert.equal(canvas.view.atlas.revision, 2);
  assert.equal(canvas.view.atlas.layers["project/1"].nodes[0].evidence[0].revision, 2);
  assert.equal(canvas.view.atlas.layers["project/1"].nodes[0].title, "数量必须为正");
  assert.equal(canvas.view.verified, 2);
  assert.equal(canvas.view.rounds, 0);
  assert.equal(canvas.view.localBase, undefined);
  canvas.pause();
  const count = requests.length;
  canvas.update(ready(3, { "order.ts": update }));
  await wait(100);
  assert.equal(canvas.view.changes.items.length, 1);
  assert.equal(requests.length, count);
});

test("a project migrates only its bound legacy map and never inherits another model's consent or resurrects cleared work", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowcarto-project-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const make = (c) => new CanvasCache(c.repeat(64), () => {}, dir);
  const original = make("a");
  const overviewAnswer = parse(overview);
  original.write({
    baseline: revision,
    last: { id: revision.id, hash: sourceHash(revision.files) },
    report: {
      scope: { group: "all" },
      coverage: { complete: false, analysis: {} },
      business: { version: 1, tasks: { overview: overviewAnswer }, gaps: {} },
    },
    notes: [],
    depth: 2,
    follow: true,
  });
  await original.flush();
  const project = make("b");
  assert.equal(await project.forService("c".repeat(64)), undefined);
  const alternate = await make("d").forService("c".repeat(64), ["a".repeat(64)]);
  assert.equal(alternate.map.serviceKey, "a".repeat(64));
  assert.equal(alternate.map.follow, false);
  assert.equal(alternate.map.depth, 2);
  assert.equal((await make("d").forService("a".repeat(64))).map.follow, false);
  const manual = await make("e").forService("a".repeat(64), [], true);
  assert.equal(manual.map.follow, false);
  const migrated = await project.forService("a".repeat(64));
  assert.equal(migrated.map.follow, true);
  const switched = await make("b").forService("c".repeat(64));
  assert.equal(switched.map.follow, false);
  assert.equal(switched.map.depth, 2);
  assert.equal(switched.map.report.business.tasks.overview.overview.name, overview.name);
  await project.clear();
  assert.equal(await make("b").forService("a".repeat(64)), undefined);
});

test("switching a Codex model mid-run keeps the verified overview and sends only the missing child to the new model", async (t) => {
  const gate = Promise.withResolvers();
  const first = await provider(t, [overview, gate.promise]);
  const second = await provider(t, [rules]);
  let current = first.profile;
  const canvas = new CanvasBusiness(
    () => {},
    () => current,
    5,
  );
  t.after(() => {
    gate.resolve(rules);
    canvas.pause();
  });
  canvas.update(ready(0, revision.files));
  canvas.enable("all");
  await until(() => first.requests.length === 2);
  assert.equal(canvas.view.verified, 1);
  assert.equal(canvas.view.tasks, 2);
  canvas.modelChanged();
  current = second.profile;
  gate.resolve({ leaf: "旧模型的迟到回复" });
  await wait(40);
  assert.equal(second.requests.length, 0);
  assert.equal(canvas.view.enabled, false);
  assert.equal(canvas.view.depth, 7);
  assert.equal(canvas.view.verified, 1);
  assert.equal(canvas.view.atlas.overview.name, overview.name);
  canvas.enable();
  await until(() => !canvas.view.busy && canvas.view.atlas.layers["project/1"]);
  assert.equal(second.requests.length, 1);
  assert.equal(JSON.parse(second.requests[0].messages.at(-1).content.split("\n")[0]).goal, "核对库存");
  assert.equal(canvas.view.verified, 2);
  assert.equal(canvas.view.tasks, 2);
  canvas.modelChanged();
  canvas.enable();
  await wait(45);
  assert.equal(second.requests.length, 1);
});

test("Codex canvas cancellation keeps verified steps and never submits a stale child as current", async (t) => {
  let finish;
  const delayed = new Promise((resolve) => {
    finish = resolve;
  });
  const { profile, requests } = await provider(t, [overview, delayed, rules]);
  const canvas = new CanvasBusiness(
    () => {},
    () => profile,
    10,
  );
  t.after(() => canvas.pause());
  canvas.update(ready(0, revision.files));
  canvas.enable();
  await until(() => requests.length === 2);
  assert.equal(canvas.view.atlas.partial, true);
  canvas.pause();
  assert.equal(canvas.view.paused, true);
  assert.equal(canvas.view.busy, undefined);
  finish(rules);
  await wait(60);
  assert.equal(canvas.view.atlas.layers["project/1"], undefined);
  canvas.enable();
  assert.equal(canvas.view.paused, false);
  await until(() => !canvas.view.busy && canvas.view.atlas.layers["project/1"]);
  assert.equal(requests.length, 3);
  assert.equal(canvas.view.atlas.partial, false);
});

function explainWith(what) {
  return (req) => ({
    items: JSON.parse(req.messages[1].content).map((q) => ({
      id: q.id,
      what,
      risk: "核对边界",
      title: "接受条件调整",
    })),
  });
}
test("rapid guards change immediately and only the current note enriches the mapped condition", async (t) => {
  const gate = Promise.withResolvers();
  const { profile, requests } = await provider(t, [
    overview,
    rules,
    (req) => gate.promise.then(() => explainWith("旧回复")(req)),
    explainWith("新回复"),
  ]);
  const c = new CanvasBusiness(
    () => {},
    () => profile,
    8,
  );
  t.after(() => {
    gate.resolve();
    c.pause();
  });
  c.update(ready(0, revision.files));
  c.enable();
  await until(() => !c.view.busy && c.view.atlas);
  const edit = (n) => ({ "order.ts": source.replace("n < 1", "n < " + n) });
  const preview = c.preview(edit(4), 1);
  assert.equal(preview.atlas.revision, 1);
  assert.equal(preview.changes.index, "building");
  assert.equal(c.view.atlas.revision, 0);
  c.update(ready(1, edit(4)));
  await until(() => requests.length === 3);
  c.update(ready(2, edit(5)));
  gate.resolve();
  await until(() => c.view.changes.status === "done");
  const n = c.view.atlas.layers["project/1"].nodes[0];
  assert.match(n.rule, /n < 5.*新回复/);
  assert.equal(n.evidence[0].revision, 2);
  assert.equal(c.view.rounds, 0);
  assert.equal(requests.length, 4);
  assert.equal(c.preview({ "order.ts": source.replace("ship(n)", "other(n)") }, 3), undefined);
});
test("canvas tracks a saved guard before the first child has replied and keeps subsequent evidence current", async (t) => {
  const gate = Promise.withResolvers();
  const { profile, requests } = await provider(t, [
    overview,
    gate.promise,
    explainWith("调整限制"),
    explainWith("调整限制"),
  ]);
  const c = new CanvasBusiness(
    () => {},
    () => profile,
    10,
  );
  t.after(() => {
    gate.resolve(rules);
    c.pause();
  });
  c.update(ready(0, revision.files));
  c.enable();
  await until(() => requests.length === 2);
  c.update(ready(1, { "order.ts": source.replace("n < 1", "n < 8") }));
  assert.equal(c.view.changes.items.length, 1);
  assert.equal(c.view.atlas.revision, 1);
  assert.ok(c.view.atlas.layers.project.nodes.some((n) => n.rule.includes("n < 8")));
  gate.resolve(rules);
  await until(() => !c.view.busy && c.view.changes.status === "done");
  assert.equal(c.view.atlas.revision, 1);
  assert.equal(c.view.atlas.layers.project.nodes.length, 3);
  assert.match(c.view.atlas.layers["project/1"].nodes[0].rule, /n < 8/);
  assert.equal(c.view.changes.items[0].direct[0].title, "数量必须为正");
});
test("saves before the first overview are visible and reverting them needs no extra build", async (t) => {
  const gate = Promise.withResolvers();
  const { profile, requests } = await provider(t, [gate.promise, rules]);
  const c = new CanvasBusiness(
    () => {},
    () => profile,
    8,
  );
  t.after(() => {
    gate.resolve(overview);
    c.pause();
  });
  c.update(ready(0, revision.files));
  c.enable();
  await until(() => requests.length === 1);
  c.update(ready(1, { "order.ts": source.replace("n < 1", "n < 5") }));
  assert.match(c.view.changes.items[0].headline, /n < 5/);
  c.update(ready(2, revision.files));
  gate.resolve(overview);
  await until(() => !c.view.busy && c.view.atlas);
  assert.equal(c.view.atlas.revision, 2);
  assert.equal(requests.length, 2);
  assert.equal(c.view.changes.items.length, 0);
});
test("interactive business evidence separates fixture routes from a real product but preserves standalone demos", () => {
  const files = {
    "src/order.ts": source,
    "examples/demo.ts": source,
    "tests/fixtures/api.py": "def pay(): return True",
    "tests/run.test.ts": source,
  };
  const build = (input, interactive = true) =>
    new BusinessEvidence({ ...revision, files: input }, Object.keys(input), interactive);
  const product = build(files);
  assert.deepEqual(product.files, ["src/order.ts"]);
  assert.doesNotMatch(product.packet().text, /examples\/|tests\//);
  assert.equal(build(files, false).files.length, 4);
  assert.deepEqual(build({ "examples/demo.ts": source }).files, ["examples/demo.ts"]);
});
test("guard fast path requires unchanged shape, valid numeric context and no sensitive data", () => {
  const check = (a, b) => ruleEdits({ files: { "list.ts": a } }, { "list.ts": b }, 1);
  const a = "const maxRows = 4096;\nif (!Array.isArray(rows) || rows.length > maxRows) return;";
  const b = a.replace(" > maxRows", " > 32");
  const [e] = check(a, b);
  assert.match(e.previous, /4096/);
  assert.match(e.condition, /rows.length > 32/);
  for (const bad of [
    b + "\n",
    b.replace("return;", "stop();"),
    b.replace("32", "other"),
    b.replace("32", "secret"),
    b.replace("32", "32 && enabled"),
  ])
    assert.equal(check(a, bad), undefined);
  assert.equal(check("return True", "return False")[0].condition, "return False");
  assert.equal(check("const fee = 5;", "const fee = 9;")[0].condition, "const fee = 9");
  assert.equal(check("return 1", "return total()"), undefined);
  assert.equal(check("if (n < 1) return secret;", "if (n < 3) return secret;"), undefined);
});
test("CLI retries are bounded, cancellation and permission failures never restart work", async () => {
  const ctl = new AbortController();
  let count = 0;
  const run = () =>
    reviewRetry(
      ctl.signal,
      async () => {
        count++;
        if (count === 1) throw new ModelDeadlineError("idle", "stall");
        if (count === 2) throw new EmptyCliReply("empty");
        return 42;
      },
      undefined,
      1,
    );
  assert.equal(await run(), 42);
  assert.equal(count, 3);
  count = 0;
  await assert.rejects(
    reviewRetry(
      ctl.signal,
      async () => {
        count++;
        throw Error("login");
      },
      undefined,
      1,
    ),
    /login/,
  );
  assert.equal(count, 1);
  count = 0;
  await assert.rejects(
    reviewRetry(
      ctl.signal,
      async () => {
        count++;
        throw new EmptyCliReply("empty");
      },
      undefined,
      1,
    ),
    /empty/,
  );
  assert.equal(count, 3);
  count = 0;
  ctl.abort();
  await assert.rejects(run());
  assert.equal(count, 0);
});
test("deeper analysis is explicit and reuses the accepted parent", async (t) => {
  const child = structuredClone(rules);
  child.nodes[0].inspect = ["F1:7"];
  const { profile, requests } = await provider(t, [overview, child, { leaf: "单条条件" }]);
  const c = new CanvasBusiness(
    () => {},
    () => profile,
    10,
  );
  t.after(() => c.pause());
  c.update(ready(0, revision.files));
  c.enable();
  await until(() => !c.view.busy && c.view.atlas);
  assert.equal(c.view.deferred, 1);
  assert.equal(c.view.gaps.length, 0);
  c.update(ready(1, { "order.ts": source.replace("n < 1", "n < 4") }));
  c.update(ready(2, revision.files));
  c.enable("next");
  await until(() => !c.view.busy && c.view.deferred === 0);
  assert.equal(c.view.verified, 3);
  assert.equal(requests.length, 3);
  assert.equal(c.view.atlas.revision, 2);
  c.update(ready(3, { "order.ts": source.replace("n < 1", "n < 8") }));
  assert.equal(c.view.deferred, 0);
  assert.equal(c.view.verified, 3);
  assert.equal(c.view.rounds, 0);
  assert.equal(c.view.retries, 0);
});

test("reopening a deep map retains depth and only rechecks a changed child and its local note", async (t) => {
  const reply = (req) => (req.messages.at(-1).content.startsWith("[") ? explainWith("库存上限调整")(req) : rules);
  const { profile, requests } = await provider(t, [overview, rules, reply, reply]);
  let saved;
  const before = new CanvasBusiness(
    () => {},
    () => profile,
    10,
    (data) => {
      saved = JSON.parse(JSON.stringify(data));
    },
  );
  const base = ready(0, revision.files);
  before.update(base);
  before.enable("all");
  await until(() => !before.view.busy && before.view.atlas);
  before.pause(false);
  assert.equal(saved.depth, 7);
  const after = new CanvasBusiness(
    () => {},
    () => profile,
    20,
  );
  t.after(() => after.pause());
  const edited = ready(1, { "order.ts": source.replace("return n <= stock;", "return n <= stock - 1;") });
  after.restored(saved, base, edited, Date.now());
  assert.equal(after.view.depth, 7);
  assert.ok(after.view.atlas.layers["project/1"]);
  await until(() => !after.view.busy && after.view.changes?.status === "done");
  assert.equal(after.view.atlas.revision, 1);
  assert.equal(after.view.rounds, 1);
  assert.equal(requests.length, 4);
  const input = requests.slice(2).map((r) => JSON.parse(r.messages.at(-1).content.split("\n")[0]));
  assert.ok(input.some((x) => x.goal) && input.some(Array.isArray));
});

test("different transitions sharing a reference retain labels, conditions and endpoints through an AI note", () => {
  const line = "    if(depth>7)return false;";
  const [edit] = ruleEdits({ files: { "map.ts": line } }, { "map.ts": line.replace("7", "6") }, 2);
  const edge = (from, to, label, when) => ({
    from,
    to,
    label,
    when,
    kind: "condition",
    evidence: [{ file: "map.ts", revision: 1, line: 1, endLine: 1 }],
  });
  const edges = [
    edge(0, 1, "证据有效", "有依据才装配"),
    edge(0, 2, "子层未展开", "检查能否继续拆解"),
    edge(1, 2, "登记位置", "保留目标"),
  ];
  const source = {
    revision: 1,
    layers: { project: { edges, nodes: [{ id: "start", rule: "原规则", evidence: edges[0].evidence }] } },
  };
  const note = { items: [{ after: edit.ref, explanation: { title: "深度调整", what: "收紧一层" } }] };
  for (const changes of [undefined, note]) {
    const layer = projectRules(source, 2, [edit], changes).layers.project;
    assert.match(layer.nodes[0].rule, /depth > 6/);
    assert.deepEqual(
      layer.edges,
      edges.map((row) => ({ ...row, evidence: [edit.ref] })),
    );
    assert.equal(edges[0].evidence[0].revision, 1);
  }
});

test("Codex saves each accepted batch, respects pause and resumes only outstanding notes on reopen", async (t) => {
  const reply = explainWith("新增计费项");
  const gate = Promise.withResolvers();
  const { profile, requests } = await provider(t, [
    overview,
    rules,
    reply,
    (req) => gate.promise.then(() => reply(req)),
    reply,
    reply,
  ]);
  const base = ready(0, revision.files);
  let saved;
  const store = (data) => {
    saved = structuredClone(data);
  };
  const create = () =>
    new CanvasBusiness(
      () => {},
      () => profile,
      5,
      store,
    );
  const first = create();
  first.update(base);
  first.enable();
  await until(() => !!first.view.atlas && !first.view.busy);
  first.pause(false);
  const edited = ready(1, {
    ...revision.files,
    ...Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [
        "fees/" + i + ".ts",
        "export function fee" + i + "(){return " + i + ";}",
      ]),
    ),
  });
  const live = create(),
    paused = create(),
    resume = create(),
    again = create();
  t.after(() => {
    gate.resolve();
    for (const c of [live, paused, resume, again]) c.pause();
  });
  const last = { id: 1, hash: "same" };
  live.restored({ ...saved, last }, base, edited, Date.now());
  await until(() => requests.length >= 4);
  assert.equal(saved.notes.length, 6);
  assert.equal(live.view.changes.progress.active.length, 6);
  live.pause();
  const checkpoint = saved;
  gate.resolve();
  paused.restored(checkpoint, base, edited, Date.now());
  await wait(35);
  assert.equal(requests.length, 4);
  assert.equal(paused.view.changes.progress.done, 6);
  resume.restored({ ...checkpoint, follow: true }, base, edited, Date.now());
  await until(() => resume.view.changes.status === "done");
  assert.equal(saved.notes.length, 14);
  assert.equal(resume.view.rounds, 0);
  const groups = [2, 4, 5].map((i) => JSON.parse(requests[i].messages.at(-1).content));
  assert.deepEqual(
    groups.map((g) => g.length),
    [6, 6, 2],
  );
  assert.equal(new Set(groups.flat().map((q) => q.id)).size, 14);
  again.restored(saved, base, edited, Date.now());
  await wait(35);
  assert.equal(again.view.changes.progress.done, 14);
  assert.equal(requests.length, 6);
});

test("an unanswered batch is bounded and retry in Codex never rebuilds or resends accepted notes", async (t) => {
  const reply = explainWith("更新运费");
  const { profile, requests } = await provider(t, [overview, rules, { items: [] }, reply, { items: [] }, reply]);
  let saved;
  const base = ready(0, revision.files),
    first = new CanvasBusiness(
      () => {},
      () => profile,
      5,
      (data) => {
        saved = data;
      },
    );
  first.update(base);
  first.enable();
  await until(() => !!first.view.atlas && !first.view.busy);
  first.pause(false);
  const edited = ready(1, {
    ...revision.files,
    ...Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        "shipping/" + i + ".ts",
        "export function cost" + i + "(){return " + i + ";}",
      ]),
    ),
  });
  const c = new CanvasBusiness(
    () => {},
    () => profile,
    5,
  );
  t.after(() => c.pause());
  c.restored({ ...saved, last: { id: 1, hash: "same" } }, base, edited, Date.now());
  await until(() => c.view.changes.status === "failed");
  assert.equal(c.view.changes.progress.done, 2);
  assert.equal(c.view.changes.progress.failed.length, 6);
  assert.equal(requests.length, 5);
  c.retryNotes();
  await until(() => c.view.changes.status === "done");
  assert.equal(c.view.changes.progress.done, 8);
  assert.equal(c.view.rounds, 0);
  const ids = requests.slice(2).map((req) => JSON.parse(req.messages[1].content).map((x) => x.id));
  assert.deepEqual(
    ids.map((group) => group.length),
    [6, 2, 6, 6],
  );
  assert.deepEqual(ids[0], ids[2]);
  assert.deepEqual(ids[0], ids[3]);
});

test("retry resumes a failed current round while retaining accepted changes", async (t) => {
  const reply = explainWith("更新运费");
  const { profile, requests } = await provider(t, [
    overview,
    rules,
    reply,
    new Error("fixture unavailable"),
    reply,
  ]);
  let saved;
  const first = new CanvasBusiness(
    () => {},
    () => profile,
    5,
    (data) => {
      saved = data;
    },
  );
  const base = ready(0, revision.files);
  first.update(base);
  first.enable();
  await until(() => !!first.view.atlas && !first.view.busy);
  first.pause(false);
  const round = ready(1, revision.files);
  const edited = ready(2, {
    ...revision.files,
    ...Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        "shipping/" + i + ".ts",
        "export function cost" + i + "(){return " + (i + 10) + ";}",
      ]),
    ),
  });
  const c = new CanvasBusiness(
    () => {},
    () => profile,
    5,
  );
  t.after(() => {
    first.pause();
    c.pause();
  });
  c.restored({ ...saved, round, last: { id: 2, hash: "same" } }, base, edited, Date.now(), undefined, round);
  assert.equal(c.view.changes.round.base, 1);
  const review = () => c.view.changes.round;
  await until(() => review().status === "failed");
  assert.equal(c.view.changes.status, undefined);
  assert.equal(review().progress.done, 6);
  assert.match(review().progress.error, /503/);
  assert.equal(requests.length, 4);
  c.retryNotes();
  await until(() => review().status === "done");
  assert.equal(review().progress.done, 8);
  assert.equal(review().progress.failed.length, 0);
  assert.equal(review().progress.error, undefined);
  assert.equal(c.view.atlas.revision, 0);
  assert.equal(c.view.rounds, 0);
  const batches = requests.slice(2).map((req) => JSON.parse(req.messages.at(-1).content).map((x) => x.id));
  assert.deepEqual(
    batches.map((rows) => rows.length),
    [6, 2, 2],
  );
  assert.deepEqual(batches[1], batches[2]);
});

test("a source outage neither opens a provider nor pauses an enabled map, and recovery keeps its checkpoint", async (t) => {
  const { profile, requests } = await provider(t, [overview, rules]);
  let connects = 0,
    saved;
  const make = () =>
    new CanvasBusiness(
      () => {},
      () => {
        connects++;
        return profile;
      },
      5,
      (data) => (saved = structuredClone(data)),
    );
  const c = make();
  t.after(() => c.pause());
  c.update(ready(0, {}));
  c.enable();
  assert.equal(connects, 0);
  assert.match(c.view.sourceIssue, /未找到/);
  assert.equal(c.view.error, undefined);
  c.update(ready(1, revision.files));
  c.enable();
  await until(() => !!c.view.atlas && !c.view.busy);
  assert.equal(requests.length, 2);
  const base = ready(1, revision.files);
  const old = { ...saved, retryBuild: "没有可分析的源码。" };
  c.update(ready(2, { "README.md": "empty" }));
  c.enable("review");
  assert.ok(c.view.enabled && c.view.atlas && c.view.sourceIssue);
  assert.equal(c.view.retryBuild, false);
  assert.equal(connects, 1);
  c.update(ready(3, revision.files));
  assert.equal(c.view.sourceIssue, undefined);
  const restored = make();
  t.after(() => restored.pause());
  restored.restored(old, base, base, Date.now());
  assert.equal(restored.view.retryBuild, false);
  assert.equal(restored.view.error, undefined);
  await wait(50);
  assert.equal(requests.length, 2);
});

test("a missing implementation gets one wider scoped packet, checked against its own lines and reusable", async (t) => {
  const { profile, requests } = await provider(t, [overview, { missing: "还需要库存扣减实现" }, rules]);
  const files = {
    "order.ts": source + "\n".repeat(25) + "export function reserve() {\n  return stock - 1;\n}",
    "other.ts": "export function unrelated() {}",
  };
  const rev = ready(1, files);
  const make = (prev) => new BusinessRun(rev, ["order.ts"], "one", { projectFiles: 2, files: 1 }, prev, 1);
  const run = (r) =>
    r.run(
      profile,
      new AbortController().signal,
      () => {},
      () => {},
      undefined,
      0,
    );
  const first = await run(make());
  assert.equal(requests.length, 3);
  assert.doesNotMatch(requests[1].messages[1].content, /reserve/);
  assert.match(requests[2].messages[1].content, /reserve/);
  assert.doesNotMatch(requests[2].messages[1].content, /hidden-test-value|unrelated/);
  assert.equal(first.report.coverage.analysis.remainingTasks, 0);
  make().restore(first.report.business);
  await run(make(first.report.business));
  assert.equal(requests.length, 3);
});

test("retrying a disconnected Codex overview requests a fresh repair and resumes a single verified child", async (t) => {
  const broken = { ...overview, edges: [edge("request", "guard", 2)] };
  const { profile, requests } = await provider(t, [broken, broken, broken, overview, rules]);
  const c = new CanvasBusiness(
    () => {},
    () => profile,
    5,
  );
  t.after(() => c.pause());
  c.update(ready(0, revision.files));
  c.enable();
  await until(() => !!c.view.error);
  assert.equal(c.view.retryBuild, true);
  assert.match(c.view.error, /核对库存.*未连到结果/);
  assert.equal(requests.length, 3);
  assert.match(requests[1].messages[1].content, /安排发货.*缺少来源/);
  c.enable();
  await until(() => !!c.view.atlas && !c.view.busy);
  assert.equal(c.view.enabled, true);
  assert.equal(c.view.verified, 2);
  assert.equal(requests.length, 5);
});

test("a completed refresh and an app restart retain changes until an explicit round boundary", async (t) => {
  const reply = (req) => (req.messages.at(-1).content.startsWith("[") ? explainWith("库存调整")(req) : rules);
  const { profile } = await provider(t, [overview, rules, reply, reply, reply]);
  let saved;
  const make = () =>
    new CanvasBusiness(
      () => {},
      () => profile,
      12,
      (data) => {
        saved = structuredClone(data);
      },
    );
  const c = make(),
    original = ready(0, revision.files),
    edited = ready(1, { "order.ts": source.replace("return n <= stock;", "return n <= stock - 1;") });
  t.after(() => c.pause());
  c.update(original);
  c.enable("all");
  await until(() => !!c.view.atlas && !c.view.busy);
  c.update(edited);
  await until(() => c.view.atlas.revision === 1 && !c.view.busy && c.view.changes.status === "done");
  c.pause();
  assert.equal(saved.review.baseline.id, 0);
  const reopened = make();
  t.after(() => reopened.pause());
  reopened.restored(saved, edited, edited, Date.now(), original);
  assert.equal(reopened.view.changes.items.length, 1);
  reopened.startRound(0);
  assert.equal(reopened.view.changes.round, undefined);
  reopened.startRound(1);
  assert.equal(reopened.view.changes.round.items.length, 0);
  assert.equal(reopened.view.changes.items.length, 1);
  assert.equal(saved.round.id, 1);
  const newer = ready(2, { ...edited.files, "helper.ts": "export function calc(){return 4;}" });
  const after = make();
  t.after(() => after.pause());
  after.restored(saved, edited, newer, Date.now(), original, edited);
  assert.deepEqual(
    after.view.changes.round.items.map((i) => i.file),
    ["helper.ts"],
  );
  assert.equal(after.view.changes.items.length, 2);
});

test("an editor report and its older diff baseline survive analysis, reload and a manual new round", async (t) => {
  const { profile } = await provider(t, [overview, rules, overview, rules]);
  const first = ready(0, revision.files),
    second = ready(1, { "order.ts": source.replace("n < 1", "n < 3") });
  const make = () =>
    new ModelAnalysis(
      profile,
      () => {},
      undefined,
      10,
      (id) => (id === 0 ? first : second),
    );
  const m = make();
  t.after(() => m.stop());
  for (const r of [first, second]) {
    m.latestChanged(r);
    await m.run(r, m.view(r).target, undefined, "product", false, { include: [], exclude: [] }, "business");
  }
  assert.ok(m.view(second).report?.business);
  assert.equal(m.view(second, true).liveChanges.items.length, 1);
  const saved = m.snapshot(second);
  assert.equal(saved.baseline.revision, 0);
  const restored = make();
  t.after(() => restored.stop());
  restored.restore(second, saved, first);
  restored.latestChanged(second);
  assert.equal(restored.view(second, true).liveChanges.items.length, 1);
  restored.startChangeRound(second);
  assert.equal(restored.view(second, true).liveChanges.round.items.length, 0);
  assert.equal(restored.view(second, true).liveChanges.items.length, 1);
});
test("restored architectures wait for a ready index, rebuild verified structural changes once, and ignore local saves", async (t) => {
  const files = { "entry.ts": "export function query() { return 1; }", "result.ts": "export const result = 1;" };
  const updated = {
    ...files,
    "entry.ts": 'import { guard } from "./guard";\nexport function query() { return guard(); }',
    "guard.ts": "export function guard() { return true; }",
  };
  const architecture = (to) => ({
    kind: "architecture",
    name: "查询",
    audience: "查询人员",
    purpose: "核对输入并返回查询结果",
    nodes: [
      { ...node("query", "接收查询", to ? 2 : 1, "module"), files: ["F1"] },
      { ...node("result", to ? "校验计划" : "返回结果", 1, "module"), refs: ["F2:1"], files: ["F2"] },
    ],
    edges: to
      ? [
          {
            from: "query",
            to: "result",
            relation: "calls",
            title: "执行前校验",
            detail: "发起查询时先校验",
            refs: ["F1:2", "F2:1"],
          },
        ]
      : [],
    paths: [],
    assign: {},
  });
  const answer = (request) =>
    request.messages[0].content.includes("architecture")
      ? architecture(true)
      : request.messages.at(-1).content.startsWith("[")
        ? []
        : { leaf: "当前职责已是最小规则" };
  const { profile, requests } = await provider(
    t,
    Array.from({ length: 10 }, () => answer),
  );
  const base = ready(44, files);
  const report = {
    scope: { group: "all", include: [], exclude: [] },
    coverage: { complete: true, analysis: { gaps: [], verifiedPaths: 1, paths: 1 } },
    business: {
      version: 1,
      tasks: {
        overview: parseBusiness(
          JSON.stringify(architecture(false)),
          new BusinessEvidence(base, Object.keys(files)).packet(),
        ),
      },
      gaps: {},
    },
  };
  const current = ready(55, updated);
  current.indexes.script.structure.links.push({
    kind: "call",
    source: { file: "entry.ts", line: 2, endLine: 2, revision: 55 },
    target: { file: "guard.ts", line: 1, endLine: 1, revision: 55 },
    label: "query → guard",
  });
  const incomplete = {
    ...current,
    indexes: {
      ...current.indexes,
      http: { ...current.indexes.http },
      script: { ...current.indexes.script, failed: true },
    },
  };
  const canvas = new CanvasBusiness(
    () => {},
    () => profile,
    8,
  );
  t.after(() => canvas.pause());
  canvas.restored(
    {
      baseline: base,
      last: { id: 55, hash: sourceHash(updated) },
      report,
      notes: [],
      depth: 1,
      follow: true,
    },
    base,
    incomplete,
    Date.now(),
  );
  assert.equal(canvas.view.atlas.revision, 44);
  assert.equal(canvas.view.architectureRefresh.phase, "waiting");
  canvas.update(current);
  assert.equal(canvas.view.architectureRefresh.phase, "queued", canvas.view.architectureRefresh.reason);
  assert.equal(canvas.view.architectureRefresh.revision, 55);
  await until(() => canvas.view.atlas.revision === 55 && !canvas.view.busy);
  assert.equal(canvas.view.atlas.layers.project.nodes[1].title, "校验计划");
  const calls = () => requests.filter((request) => request.messages[0].content.includes("architecture")).length;
  assert.equal(calls(), 1);
  const stable = ready(56, { ...updated, "result.ts": "export const result = 2;" });
  stable.indexes.script.structure.links = current.indexes.script.structure.links.map((edge) => ({
    ...edge,
    source: { ...edge.source, revision: 56 },
    target: { ...edge.target, revision: 56 },
  }));
  canvas.update(stable);
  await wait(850);
  assert.equal(calls(), 1);
  assert.equal(canvas.view.atlas.revision, 55);
  assert.equal(canvas.view.architectureRefresh.phase, "retained");
  canvas.pause(false);
  canvas.resumeFollowing();
  assert.equal(canvas.view.enabled, true);
  canvas.pause();
  canvas.resumeFollowing();
  assert.equal(canvas.view.enabled, false);
});

test("a Python constant updates locally without adding a module or rewriting the module description", () => {
  const files = { "checkout.py": "MAX_ORDERS = 3\n" };
  const change = (text) => ruleEdits({ files }, { "checkout.py": text + "\n" }, 2);
  const [edit] = change("MAX_ORDERS = 2");
  assert.equal(edit.previous, "MAX_ORDERS = 3");
  assert.equal(edit.condition, "MAX_ORDERS = 2");
  assert.equal(change("OTHER = 2"), undefined);
  assert.equal(change("MAX_ORDERS = read_limit()"), undefined);
  const node = {
    id: "entry",
    capability: { key: "entry", files: ["checkout.py"] },
    rule: "限制下单次数",
    evidence: [{ ...edit.ref, revision: 1 }],
  };
  const base = { revision: 1, layers: { project: { architecture: {}, nodes: [node], edges: [] } } };
  const graph = projectRules(base, 2, [edit]);
  assert.equal(graph.layers.project.nodes.length, 1);
  assert.equal(graph.layers.project.nodes[0].rule, node.rule);
  assert.equal(graph.layers.project.nodes[0].evidence[0].revision, 2);
  assert.equal(node.evidence[0].revision, 1);
});

test("a model can find a helper, inspect another file and cite only delivered rows, including after a pause", async (t) => {
  const helper = [
    "export function reserve(n:number) {",
    "  if (n > stock) return false;",
    "  return writeStock(stock-n);",
    "}",
    "const apiKey = 'never-send-this';",
    "internalAdjustment();",
  ].join("\n");
  const files = { "order.ts": source, "warehouse.ts": helper, "excluded.ts": "const excludedMarker = true;" };
  const answer = {
    ...rules,
    nodes: [
      { ...rules.nodes[0], refs: ["F2:2"] },
      { ...rules.nodes[1], refs: ["F2:3"] },
    ],
  };
  const { profile, requests } = await provider(t, [
    overview,
    { lookup: [{ files: "warehouse" }, { find: "function reserve", context: 1 }] },
    {
      lookup: [{ file: "F2", start: 1, end: 5 }, { file: "../excluded.ts", start: 1 }, { find: "excludedMarker" }],
    },
    answer,
  ]);
  const make = (input, prev) =>
    new BusinessRun(ready(3, input), ["order.ts", "warehouse.ts"], "test", { projectFiles: 3, files: 2 }, prev, 1);
  const run = (agent, budget = 0) =>
    agent.run(
      profile,
      new AbortController().signal,
      () => {},
      () => {},
      undefined,
      budget,
    );
  const paused = await run(make(files), 2);
  assert.equal(paused.pauseReason, "round-budget");
  const agent = make(files);
  agent.restore(paused.report.business);
  const { report, diagnostics } = await run(agent);
  assert.equal(report.coverage.analysis.remainingTasks, 0);
  assert.equal(diagnostics.retryCount, 0);
  assert.equal(diagnostics.toolCalls, 3);
  assert.equal(requests.length, 4);
  assert.match(requests[1].messages[0].content, /lookup/);
  assert.doesNotMatch(requests[1].messages[1].content, /reserve/);
  assert.match(requests[2].messages[1].content, /F2:2 .*stock/);
  assert.doesNotMatch(requests[2].messages[1].content, /writeStock/);
  assert.match(requests[3].messages[1].content, /F2:3 .*writeStock/);
  assert.doesNotMatch(JSON.stringify(requests), /never-send-this|hidden-test-value|const excludedMarker/);
  const task = report.business.tasks["overview/guard"];
  assert.equal(task.lookup.batches.length, 2);
  assert.deepEqual(task.sent.rows["warehouse.ts"], [1, 2, 3, 4]);
  assert.equal(task.layer.nodes[1].evidence[0].file, "warehouse.ts");
  make(files).restore(report.business);
  await run(make(files, report.business));
  assert.equal(requests.length, 4);
  assert.throws(
    () => make({ ...files, "warehouse.ts": helper.replace("stock-n", "stock-n-1") }).restore(report.business),
    /依据已变化|证据已变化/,
  );
});

test("source requests are bounded, exclude unselected code and cannot manufacture refs", async (t) => {
  const lookup = {
    lookup: [
      { file: "outside.ts", start: 1, end: 3 },
      { find: "hidden-test-value" },
      { file: "F1", start: 9, end: 9 },
    ],
  };
  const { profile, requests } = await provider(t, [
    overview,
    lookup,
    { ...rules, nodes: [{ ...rules.nodes[0], refs: ["F1:9"] }, rules.nodes[1]] },
    lookup,
    lookup,
  ]);
  const agent = new BusinessRun(
    ready(1, { "order.ts": source, "outside.ts": "export function forbidden() {}" }),
    ["order.ts"],
    "test",
    { projectFiles: 2, files: 1 },
    undefined,
    1,
  );
  const result = await agent.run(
    profile,
    new AbortController().signal,
    () => {},
    () => {},
    undefined,
    0,
  );
  assert.equal(result.report.coverage.analysis.remainingTasks, 1);
  assert.ok(requests.length <= 5);
  assert.doesNotMatch(JSON.stringify(requests), /forbidden|const apiKey/);
  assert.equal(result.report.business.tasks["overview/guard"], undefined);
});

test("the fifth batch is refused, and changes to previously unseen search results invalidate cached answers", async (t) => {
  const ask = (find) => ({ lookup: [{ find }] });
  const { profile, requests } = await provider(t, [
    overview,
    ask("outOfStock"),
    ask("function eligible"),
    ask("return ship"),
    ask("function order"),
    ask("oneTooMany"),
    rules,
  ]);
  const run = new BusinessRun(
    ready(1, { "order.ts": source }),
    ["order.ts"],
    "test",
    { projectFiles: 1, files: 1 },
    undefined,
    1,
  );
  const { report, diagnostics } = await run.run(
    profile,
    new AbortController().signal,
    () => {},
    () => {},
    undefined,
    0,
  );
  assert.equal(diagnostics.toolCalls, 4);
  assert.match(requests[5].messages[0].content, /补读次数已用完/);
  assert.equal(report.business.tasks["overview/guard"].lookup.batches.length, 4);
  const hidden = source + "\n".repeat(50) + "outOfStock();";
  const changed = new BusinessRun(
    ready(2, { "order.ts": hidden }),
    ["order.ts"],
    "test",
    { projectFiles: 1, files: 1 },
    undefined,
    1,
  );
  assert.throws(() => changed.restore(report.business), /证据已变化/);
});
