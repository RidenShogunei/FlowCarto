import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const require = createRequire(import.meta.url);
const code = await build({
  stdin: {
    contents: [
      "reviewClock",
      "layoutDiagnostics",
      "view/logicLayout",
      "view/reviewTiming",
      "view/businessLayout",
      "view/businessRoutes",
      "view/reviewTargets",
      "view/instrumentPlot",
      "canvasIndex",
      "scriptSyntax",
      "scriptStructure",
    ]
      .map((x) => 'export * from "./src/' + x + '"')
      .join("\n"),
    resolveDir: process.cwd(),
  },
  platform: "node",
  format: "cjs",
  external: ["typescript", "react", "react-dom"],
  bundle: true,
  write: false,
  loader: { ".css": "empty" },
});
function load(compiler) {
  const mod = { exports: {} };
  new Function("module", "exports", "require", "__dirname", "__filename", code.outputFiles[0].text)(
    mod,
    mod.exports,
    (id) => (id === "typescript" && compiler ? compiler : require(id)),
    process.cwd(),
    import.meta.filename,
  );
  return mod.exports;
}
const {
  ReviewClock,
  AnalysisProgress,
  businessRoutes,
  isolateRoute,
  reviewTargets,
  LogicPlot,
  ReviewDetails,
  edgeTextWidth,
  logicLayout,
  businessLayout,
  readLayoutReport,
  scriptStructure,
} = load();

test("analysis meters expose verified counts and keep the initial scan indeterminate", () => {
  const meter = (total) =>
    renderToStaticMarkup(createElement(AnalysisProgress, { label: "业务建图", done: 2, total }));
  assert.match(meter(5), /<progress[^>]+aria-label="业务建图"/);
  assert.match(meter(5), /value="2"/);
  assert.match(meter(5), /max="5"/);
  assert.doesNotMatch(meter(undefined), /value=|max=|NaN/);
});

test("a review measures the first completed message, retries and cleanup without double counting", () => {
  let now = 0;
  const phases = [];
  const clock = new ReviewClock(
    "cli",
    3000,
    (stage) => phases.push(stage),
    () => now,
  );
  const send = (t, phase, extra = {}) => {
    now = t;
    clock.progress({ phase, ...extra });
  };
  clock.attempt();
  send(10, "waiting");
  send(25, "connected");
  send(40, "working", { kind: "provider" });
  now = 65;
  clock.backoff();
  now = 165;
  clock.attempt();
  send(200, "waiting");
  send(230, "connected");
  send(350, "receiving", { bytes: 0 });
  send(510, "receiving", { bytes: 50 });
  send(540, "receiving", { bytes: 70 });
  send(550, "validating");
  now = 610;
  clock.validate();
  now = 630;
  const time = clock.finish();
  assert.deepEqual(time, {
    backend: "cli",
    queueMs: 3000,
    attempts: 2,
    requests: 2,
    elapsedMs: 3630,
    prepare: 45,
    connect: 45,
    wait: 320,
    receive: 40,
    cleanup: 60,
    validate: 20,
    backoff: 100,
  });
  assert.deepEqual(phases, [
    "connect",
    "wait",
    "backoff",
    "prepare",
    "connect",
    "wait",
    "receive",
    "cleanup",
    "validate",
  ]);
  const html = renderToStaticMarkup(createElement(ReviewDetails, { time }));
  for (const word of ["最近一批", "3.63 秒", "等待首条消息", "320 ms", "合并保存", "清理 CLI 进程", "重试等待"])
    assert.ok(html.includes(word));
});

test("a waiting outcome gets an outer return lane without changing the forward ranks or the interactive wire IDs", () => {
  const layer = {
    business: true,
    nodes: ["entry", "responsibility", "outcome", "outcome"].map((projectRole, i) => ({
      id: String(i),
      title: "节点" + i,
      projectRole,
    })),
    edges: [
      [0, 1],
      [1, 2],
      [1, 3],
    ].map(([from, to]) => ({ from, to, kind: "condition", label: "条件" })),
  };
  const resume = { from: 2, to: 0, kind: "event", label: "用户确认后继续", resume: true };
  const graph = { ...layer, edges: [layer.edges[0], resume, ...layer.edges.slice(1)] };
  for (const [w, h] of [
    [1290, 550],
    [420, 760],
  ]) {
    const original = businessLayout(layer, w, h);
    const out = logicLayout(graph, w, true, h, () => assert.fail("must not trigger fallback"));
    assert.deepEqual(out.nodes, original.nodes);
    assert.equal(out.wires.length, 4);
    assert.deepEqual(
      out.wires.map((x) => x.id),
      [0, 1, 2, 3],
    );
    assert.equal(out.wires[2].path, original.wires[1].path);
    const back = out.wires[1];
    assert.ok(back.y > original.height && back.y + 12 < out.height);
    assert.ok(back.x - back.w / 2 >= 0 && back.x + back.w / 2 <= out.width);
    assert.doesNotMatch(back.path, /NaN|Infinity/);
    assert.ok(out.nodes.every((n) => n.y + n.h / 2 < back.y - 12));
  }
});

test("graph diagnostics distinguish fallback conditions, constrain inputs and size mixed labels", () => {
  const graph = (n) => ({
    business: true,
    nodes: Array.from({ length: n }, (_, i) => ({
      id: String(i),
      title: "节点 " + i,
      projectRole: "responsibility",
    })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({ from: i, to: i + 1, label: "go 继续", kind: "call" })),
  });
  const fallback = (g) => {
    let reason;
    assert.equal(
      businessLayout(g, 1200, 900, (r) => (reason = r)),
      undefined,
    );
    return reason;
  };
  assert.equal(fallback(graph(25)), "large");
  assert.equal(fallback(graph(10)), "depth");
  const wide = graph(12);
  wide.edges.forEach((e) => (e.from = 0));
  assert.equal(fallback(wide), "width");
  const cycle = graph(3);
  cycle.edges.push({ from: 2, to: 0, label: "重试", kind: "call" });
  let reason;
  assert.equal(logicLayout(cycle, 1000, true, 750, (r) => (reason = r)).nodes.length, 3);
  assert.equal(reason, "cycle");
  const record = { reason, nodes: 3, edges: 3, collapsed: 1, elapsedMs: 12 };
  assert.deepEqual(readLayoutReport({ ...record, filename: "orders.py", label: "source" }), record);
  for (const invalid of [
    { reason: "orders.py" },
    { nodes: NaN },
    { collapsed: 4 },
    { elapsedMs: -1 },
    { edges: 1.2 },
    { reason: "__proto__" },
  ])
    assert.equal(readLayoutReport({ ...record, ...invalid }), undefined);
  assert.equal(edgeTextWidth("ABC权"), 33);
  assert.equal(edgeTextWidth("𠀀"), 12);
});

test("syntax cache fails closed when compiler internals disappear, while imports still resolve", () => {
  const ts = require("typescript");
  const files = { "a.ts": 'import {sum} from "./b"; sum(5)', "b.ts": "export function sum(n:number){return n+1}" };
  const timings = [];
  const cold = scriptStructure(files, {}, undefined, undefined, (t) => timings.push(t));
  assert.equal(timings.length, 1);
  for (const key of ["parseMs", "programMs", "walkMs"]) assert.ok(timings[0][key] >= 0);
  assert.ok(cold.links.some((e) => e.kind === "call" && e.target?.file === "b.ts"));
  for (const unavailable of [
    undefined,
    {},
    {
      getNodeConstructor() {
        throw Error("unsupported");
      },
    },
  ]) {
    let reads = 0;
    const compiler = new Proxy(ts, {
      get(target, property, receiver) {
        if (property === "objectAllocator") {
          reads++;
          return unavailable;
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const compat = load(compiler);
    assert.equal(reads, 0);
    const index = new compat.CanvasIndex("c".repeat(64), () => {
      throw Error("unexpected disk write");
    });
    const parsed = [];
    const snapshot = { files, inventory: {}, unavailable: [] };
    const result = index.analyze(snapshot, parsed);
    assert.equal(compat.syntaxCacheReady(), false);
    assert.equal(reads, 1);
    assert.deepEqual(parsed.sort(), Object.keys(files));
    assert.ok(result.resolved.some((e) => e.source.file === "a.ts" && e.target.file === "b.ts"));
    assert.throws(() => compat.packSyntax({}), /语法缓存不可用/);
    assert.throws(() => compat.unpackSyntax({}), /语法缓存不可用/);
    assert.equal(reads, 1);
  }
});

test("multi-entry overviews group real routes without folding a return into another entry or losing new branches", () => {
  const node = (id, projectRole) => ({ id, title: id, rule: id + " detail", projectRole, evidence: [] });
  const nodes = [
    node("submit", "entry"),
    node("validate", "responsibility"),
    node("receipt", "outcome"),
    node("ask", "entry"),
    node("lookup", "responsibility"),
    node("answer", "outcome"),
    node("check", "entry"),
    node("evaluate", "responsibility"),
    node("result", "outcome"),
    { ...node("audit"), addition: "branch" },
  ];
  const edges = [
    [0, 1],
    [1, 2],
    [3, 4],
    [4, 5],
    [6, 7],
    [7, 8],
    [5, 3],
    [1, 4],
  ].map(([from, to], i) => ({ from, to, resume: i === 6, kind: "condition", label: String(i), evidence: [] }));
  const layer = { business: true, nodes, edges };
  const rows = businessRoutes(layer);
  assert.deepEqual(
    rows.map((r) => r.entry),
    [0, 3, 6, -1],
  );
  assert.equal(new Set(rows.flatMap((r) => r.ids)).size, nodes.length);
  assert.ok(!rows[0].ids.includes(3));
  const branch = isolateRoute(layer, rows[1].ids);
  assert.deepEqual(branch.wireIds, [2, 3, 6]);
  assert.deepEqual(
    branch.layer.edges.map((e) => [e.from, e.to]),
    [
      [0, 1],
      [1, 2],
      [2, 0],
    ],
  );
  const html = renderToStaticMarkup(
    createElement(LogicPlot, {
      camera: { x: 0, y: 0, zoom: 1 },
      layer,
      path: "project",
      hasChange: (n) => n.id === "validate",
      affected: () => false,
      onNode: () => {},
      changeSummary: () => "数量改为按件计算",
    }),
  );
  assert.match(html, /全局业务/);
  assert.match(html, /<small>validate detail<\/small>/);
  assert.match(html, /本轮改动 · 数量改为按件计算/);
  assert.match(html, /其他接入与新增/);
  assert.match(html, /全部连线/);
  assert.equal(businessRoutes({ ...layer, nodes: nodes.slice(0, 5) }).length, 0);
});

test("a newer map retains the comparison while refusing a recycled node id", () => {
  const target = { id: "overview/a", title: "确认订单", why: "依据" };
  const after = { file: "orders.ts", line: 9, endLine: 10, revision: 7 };
  const changes = { base: 1, revision: 7, items: [{ direct: [target], possible: [], after }] };
  const atlas = {
    revision: 7,
    layers: {
      project: {
        nodes: [
          { id: "overview/a", title: "历史查询", evidence: [] },
          { id: "overview/b", title: "确认订单", evidence: [] },
          { id: "overview/c", title: "发货", evidence: [after] },
        ],
      },
    },
  };
  const mapped = reviewTargets(atlas, changes);
  assert.deepEqual(
    mapped.items[0].direct.map((t) => t.id),
    ["overview/b", "overview/c"],
  );
  assert.equal(changes.items[0].direct[0].id, "overview/a");
});
