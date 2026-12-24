import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
const bundle = await build({
  stdin: {
    contents: [
      "businessEvidence",
      "projectClassification",
      "businessModel",
      "businessAtlas",
      "capabilityDiscovery",
      "dependencyProofs",
      "designRules",
      "view/moduleProjection",
      "view/logicLayout",
      "view/instrumentPlot",
    ]
      .map((f) => 'export * from "./src/' + f + '"')
      .join(";"),
    resolveDir: process.cwd(),
  },
  loader: { ".css": "empty" },
  external: ["react", "react-dom", "typescript"],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const lib = { exports: {} },
  require = createRequire(import.meta.url);
new Function("module", "exports", "require", bundle.outputFiles[0].text)(lib, lib.exports, (id) =>
  id.endsWith(".css") ? {} : require(id),
);
const {
  BusinessEvidence,
  parseBusiness,
  businessAtlas,
  messagesFor,
  effectTarget,
  dependencyProofs,
  emptyDesign,
  editDesign,
  capabilities,
  moduleProjection,
  LogicPlot,
} = lib.exports;
const revision = {
  id: 7,
  files: {
    "a.py": "def audit():\n    return search(10)",
    "b.py": "def search(n):\n    return n > 3",
    "c.py": "def training():\n    return 4",
  },
};
const packet = new BusinessEvidence(revision, Object.keys(revision.files), true, "独立评测").packet();
const node = (id, title, f) => ({
  id,
  role: "module",
  title,
  detail: "核对业务定义",
  refs: ["F" + f + ":2"],
  files: ["F" + f],
});
const example = {
  kind: "architecture",
  name: "检索系统",
  audience: "研发团队",
  purpose: "检索与评测",
  nodes: [node("a", "检索评测", 1), node("b", "检索能力", 2), node("c", "训练", 3)],
  edges: [
    {
      from: "a",
      to: "b",
      relation: "evaluates",
      title: "核对准确率",
      detail: "只在评测时执行",
      refs: ["F1:2", "F2:1"],
    },
  ],
  paths: [{ title: "对照评测", nodes: ["a", "b"] }],
  assign: {},
};
function parse(data = example, p = packet) {
  return parseBusiness(JSON.stringify(data), p);
}
function project(answer = parse()) {
  return businessAtlas({ business: { version: 1, tasks: { overview: answer }, gaps: {} } }, 7, true).layers
    .project;
}
test("architecture guidance is data and an independent library needs no fabricated route", () => {
  const messages = messagesFor(packet);
  assert.match(messages[0].content, /architecture/);
  assert.ok(!messages[0].content.includes("独立评测"));
  assert.ok(messages[1].content.includes("独立评测"));
  const single = project(parse({ ...example, nodes: [example.nodes[1]], edges: [] }));
  assert.equal(single.nodes.length, 1);
  assert.deepEqual(single.architecture.unassigned.sort(), ["a.py", "c.py"]);
  assert.equal(single.architecture.paths.length, 0);
  assert.equal(single.nodes[0].projectRole, undefined);
});
test("an architecture can use valid listed evidence even if a model supplies redundant refs", () => {
  const refs = [...Array.from({ length: 24 }, () => "F99:1"), "F1:2", "F1:2"];
  const answer = parse({ ...example, nodes: [{ ...example.nodes[0], refs }, ...example.nodes.slice(1)] });
  assert.deepEqual(
    answer.layer.nodes[0].evidence.map((r) => [r.file, r.line]),
    [["a.py", 2]],
  );
  assert.throws(
    () =>
      parse({
        ...example,
        nodes: [{ ...example.nodes[0], refs: { file: "F1", line: 2 } }, ...example.nodes.slice(1)],
      }),
    /缺少 refs 字符串数组/,
  );
});

test("module identities survive response ids and model names, accepted paths preserve direction", () => {
  const graph = project(),
    again = project(parse({ ...example, nodes: [node("new", "新名称", 1)], edges: [] }));
  assert.equal(graph.nodes[0].capability.key, again.nodes[0].capability.key);
  assert.equal(graph.edges[0].relation, "evaluates");
  const map = moduleProjection(graph, emptyDesign());
  assert.deepEqual(map.paths, [{ title: "对照评测", sequence: [0, 1] }]);
  const e = example.edges[0];
  assert.equal(effectTarget(e, "a"), undefined);
  assert.equal(effectTarget(e, "b"), "a");
  assert.equal(effectTarget({ ...e, relation: "calls" }, "b"), "a");
  assert.equal(effectTarget({ ...e, relation: "delivers" }, "a"), "b");
  assert.equal(effectTarget({ ...e, relation: "shares" }, "a"), undefined);
});
test("a missing endpoint cannot validate a relationship and invalid paths do not connect unrelated modules", () => {
  const graph = project(parse({ ...example, edges: [{ ...example.edges[0], refs: ["F1:2", "F3:1"] }] }));
  assert.equal(graph.edges.length, 0);
  assert.equal(graph.architecture.uncertain, 1);
  assert.equal(graph.architecture.paths.length, 0);
  const local = project(
    parse(
      { ...example, edges: [], paths: [] },
      { ...packet, discovery: { ...packet.discovery, calls: [["F1:2", "F2:1"]] } },
    ),
  );
  assert.equal(local.edges[0].resolved, true);
  assert.equal(local.edges[0].relation, "calls");
  assert.equal(local.architecture.paths.length, 1);
});
test("group boundaries keep evidence and only a resolved call can conflict with a constraint", () => {
  const layer = project(),
    caps = capabilities(layer),
    [a, b, c] = caps;
  const design = editDesign(
    emptyDesign(),
    [
      { op: "group", id: "g", title: "检验", members: [a.id, c.id] },
      { op: "forbid", id: "g", target: b.id },
    ],
    caps,
  );
  const link = { source: { file: "a.py", line: 2 }, target: { file: "b.py", line: 1 } };
  const display = (kind) =>
    moduleProjection(layer, design, { dependencies: dependencyProofs([{ ...link, kind }]), items: [] });
  assert.equal(display("import").mismatches.length, 0);
  const grouped = display("call");
  assert.equal(grouped.layer.nodes.length, 2);
  assert.equal(grouped.mismatches[0].verified, true);
  assert.equal(grouped.layer.edges.length, 1);
  assert.equal(grouped.layer.edges[0].evidence[0].file, "a.py");
  assert.equal(moduleProjection(layer, design, undefined, "g").layer.nodes.length, 2);
  assert.equal(layer.nodes.length, 3);
});
test("an evidence-backed clarification returns to the same task when drilling down", () => {
  const focus = { node: parse().layer.nodes[0], ancestors: [] };
  const request = {
    nodes: [
      { ...node("i", "接收会话输入", 2), role: "entry" },
      { ...node("w", "等待补充信息", 3), role: "outcome" },
    ],
    edges: [
      { ...example.edges[0], from: "i", to: "w" },
      {
        from: "w",
        to: "i",
        resume: true,
        title: "补充后继续",
        detail: "读取上次未完成的问题",
        refs: ["F3:2", "F2:2"],
      },
    ],
  };
  const zoom = (r) => parseBusiness(JSON.stringify(r), packet, focus).layer;
  assert.equal(zoom(request).links.at(-1).resume, true);
  assert.equal(zoom({ ...request, edges: [request.edges[1]] }).links.length, 0);
});
test("demo folders can host a real server but tests and explicit overrides stay excluded", () => {
  const path = "demo/run.py";
  const snapshot = {
    id: 1,
    files: {
      [path]: "def do_POST(self): pass\nhttpd.serve_forever()",
      "demo/test_ui.py": "assert True",
      "examples/demo/run.py": "def do_POST(self): pass\nserver.serve_forever()",
    },
  };
  const classified = lib.exports.classifyProject(snapshot);
  assert.equal(classified.get(path).group, "product");
  assert.notEqual(classified.get("demo/test_ui.py").group, "product");
  assert.equal(classified.get("examples/demo/run.py").group, "example");
  assert.equal(lib.exports.classifyProject(snapshot, { demo: "example" }).get(path).group, "example");
});
test("direct calls supply context for uncovered files without silently accepting their ownership", () => {
  const layer = project(parse({ ...example, nodes: [example.nodes[1]], edges: [] }));
  layer.architecture.dependencies = [{ from: "a.py", to: "b.py", line: 2, target: 1 }];
  const draft = moduleProjection(layer, emptyDesign());
  assert.ok([...draft.hints.get("a.py")][0].includes("检索能力"));
  assert.equal(draft.index.get("unassigned").files.length, 2);
  assert.equal(draft.layer.edges.length, 0);
  assert.deepEqual(
    draft.layer.nodes.map((n) => n.title),
    ["检索能力"],
  );
});
test("a connected eight-module architecture fits a short desktop without miniature text", () => {
  const nodes = Array.from({ length: 8 }, (_, i) => ({ id: String(i), title: "业务模块 " + i, evidence: [] }));
  const edges = [
    [1, 2],
    [3, 2],
    [4, 0],
    [7, 6],
    [3, 1],
    [2, 0],
    [7, 0],
    [7, 5],
  ].map(([from, to]) => ({ from, to, label: "调用 · 按条件读取记录" }));
  const drawing = lib.exports.logicLayout({ business: true, architecture: {}, nodes, edges }, 1216, true, 366);
  assert.equal(drawing.nodes.length, 8);
  assert.ok(Math.min(1216 / drawing.width, 366 / drawing.height) >= 0.88);
  for (const a of drawing.nodes)
    for (const b of drawing.nodes)
      if (a.id !== b.id)
        assert.ok(Math.abs(a.x - b.x) >= (a.w + b.w) / 2 || Math.abs(a.y - b.y) >= (a.h + b.h) / 2);
});
test("both hosts render the same architecture with direct navigation, without mandatory columns", () => {
  const layer = project(),
    noop = () => false;
  for (const camera of [
    { x: 0, y: 0, zoom: 1 },
    { x: 0, y: 0, zoom: 1, projectSlots: new Map() },
  ]) {
    const html = renderToStaticMarkup(
      createElement(LogicPlot, {
        layer,
        camera,
        path: "project",
        design: emptyDesign(),
        hasChange: noop,
        affected: noop,
        childrenAt: noop,
        onNode: noop,
        onWire: noop,
        onContext: noop,
        partial: false,
        changeSummary: () => "调整参数阈值",
      }),
    );
    assert.match(html, /class="pl-meaning" data-fact="false">核对业务定义<\/span>/);
    assert.match(html, /本轮改动 · 调整参数阈值/);
    assert.match(html, /评测关系/);
    assert.match(html, /检索评测/);
    assert.match(html, /对照评测/);
    assert.match(html, /训练/);
    assert.doesNotMatch(html, /class="pl-column"|核心职责/);
  }
});

test("a single visible edge retains every call site and distinct condition", () => {
  const layer = project();
  const ref = (file, line, column) => ({ file, line, endLine: line, column });
  const calls = [2, 7, 7].map((line, i) => ({
    kind: "call",
    source: ref("a.py", line, i),
    target: ref("b.py", 1, 0),
  }));
  const dependencies = dependencyProofs([...calls, calls[1], { ...calls[1], unresolved: true }]);
  assert.equal(dependencies.length, 3);
  layer.edges = ["快速", "离线"].map((when, i) => ({
    from: 0,
    to: 1,
    kind: "call",
    relation: "calls",
    label: "使用",
    when,
    evidence: [calls[i].source],
  }));
  const view = moduleProjection(layer, emptyDesign(), { dependencies, items: [] });
  assert.equal(view.layer.edges.length, 1);
  assert.deepEqual(
    view.alternatives[0].slice(0, 2).map((row) => row.wire.when),
    ["快速", "离线"],
  );
  assert.equal(view.alternatives[0].length, 5);
  assert.equal(view.layer.edges[0].evidence.filter((r) => r.file === "a.py").length, 3);
  assert.equal(layer.edges[0].evidence.length, 1);
});

test("a long module chain folds into a readable desktop and keeps every connection", () => {
  const nodes = Array.from({ length: 12 }, (_, i) => ({ id: String(i), title: "服务 " + i, evidence: [] }));
  const edges = nodes.slice(1).map((_, i) => ({ from: i, to: i + 1, label: "下一项" }));
  edges.push({ from: 0, to: 6, label: "审阅" }, { from: 2, to: 10, label: "校验" });
  const layer = { business: true, architecture: {}, nodes, edges };
  const layout = lib.exports.logicLayout(layer, 1032, true, 448);
  assert.equal(layout.wires.length, edges.length);
  assert.equal(layout.nodes.length, 12);
  assert.ok(layout.width <= 1032 && layout.height <= 448);
  assert.ok(layout.nodes.every((n) => n.w >= 166 && n.h >= 84));
  assert.deepEqual(lib.exports.logicLayout(layer, 1032, true, 448), layout);
  for (const w of layout.wires) {
    assert.ok(w.x >= 0 && w.y >= 0 && w.x <= layout.width && w.y <= layout.height);
    assert.ok(!w.path.includes("NaN"));
    for (const n of layout.nodes) assert.ok(Math.abs(w.x - n.x) >= n.w / 2 || Math.abs(w.y - n.y) >= n.h / 2);
  }
});
