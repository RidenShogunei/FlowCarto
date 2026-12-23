import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { scriptBlocks } from "../src/scriptBlocks.ts";

const bundle = await build({
  stdin: {
    contents: ["logicDrill", "reportLogic", "logicMachine", "view/machineLayout", "workbenchThemes"]
      .map((n) => 'export * from "./src/' + n + '";')
      .join("\n"),
    resolveDir: process.cwd(),
  },
  write: false,
  bundle: true,
  format: "cjs",
  platform: "node",
});
const mod = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  mod,
  mod.exports,
  createRequire(import.meta.url),
);
const { ReportLogic, SourceDrill, useScriptBlocks, attachMachine, machineLayout, isTheme, themes } = mod.exports;
useScriptBlocks(scriptBlocks);
const at = (line, endLine = line, file = "main.ts") => ({ line, endLine, file, revision: 4 });
const action = (title, ...evidence) => ({ title, role: "", rule: "说明", input: "", output: "", evidence });
const code = [
  "function open() {",
  "  const panel = create();",
  "  panel.onDidDispose(() => {",
  "    release();",
  "    if (this.panel !== panel) return;",
  "    this.panel = undefined;",
  "  });",
  "  render();",
  "}",
].join("\n");
const revision = {
  id: 4,
  files: { "main.ts": code, "src/view/view.ts": "export const screen = 1", "private.ts": "// excluded" },
};
const data = {
  revision: 4,
  files: Object.keys(revision.files).map((file) => ({ file, language: "TypeScript", symbols: [] })),
  links: [],
  changes: [],
  entries: [],
  auxiliary: [],
  issues: [],
  notes: [],
  documents: [],
};
const selection = {
  scope: "product",
  paths: { include: ["main.ts", "src/view/view.ts"], exclude: ["private.ts"] },
};
const step = action("打开面板", at(1), at(3), at(8));
const model = {
  followScope: selection,
  report: {
    generationId: "gen",
    scope: { ...selection.paths, group: "product", extended: [] },
    modules: [],
    flows: [{ id: "open", title: "面板", steps: [{ ...step, detail: "显示" }] }],
    project: {
      nodes: [{ ...step, role: "entry", id: "activate", scenes: ["open"], detail: "注册" }],
      links: [],
    },
  },
};
const view = (logic, live = true) => logic.view(revision, data, model, undefined, live);
test("Panel disposal reaches the exact guard, even on pinned revisions without a provider", () => {
  for (const live of [true, false]) {
    const logic = new ReportLogic(() => assert.fail("no model callback on a local drill"));
    let state = view(logic, live);
    const next = (path, i) => {
      const node = state.atlas.layers[path].nodes[i],
        child = path + "/" + i;
      logic.command({ action: "expand", revision: 4, path: child, node: node.id ?? node.title, selection });
      state = view(logic, live);
      return state.atlas.layers[child];
    };
    const parent = next("root/0", 0);
    const event = parent.nodes.findIndex((n) => n.evidence[0].line === 3);
    assert.ok(event >= 0);
    const inside = next("root/0/0", event);
    const guard = inside.nodes.findIndex((n) => n.evidence[0].line === 5);
    const leaf = inside.nodes[guard];
    assert.equal(leaf.terminal, true);
    assert.equal(leaf.code[0].lines[0].trim(), "if (this.panel !== panel) return;");
    assert.deepEqual(leaf.code[0].ref, at(5));
    for (let i = 0; i < 10; i++) assert.equal(next("root/0/0/" + event, guard), undefined);
    assert.equal(state.busy, undefined);
    assert.ok(state.atlas.layers.machine);
  }
});
test("renaming a parent or shuffling the same spans cannot generate another level", () => {
  const drill = new SourceDrill(revision);
  const open = (node, ancestors) => drill.open(node, ancestors, {}, data, new Set(["main.ts"]));
  const repeat = open(action("换个动词", at(6), at(3)), [action("原始动作", at(3), at(6))]);
  assert.equal(repeat.patch.terminal, true);
  assert.equal(repeat.patch.returnTo, 0);
  assert.equal(open(action("超出范围", at(1, 1, "private.ts")), []).patch.code.length, 0);
  assert.equal(open(action("旧版本", { ...at(1), revision: 3 }), []).patch.code.length, 0);
  assert.equal(open(action("越界", at(3000)), []).patch.code.length, 0);
});
test("a mutual call becomes a navigable backlink and unrelated neighboring statements never leak in", () => {
  const drill = new SourceDrill({
    id: 4,
    files: { "main.ts": "function a(){ b() }\nfunction b(){ a() }\nconst hidden=1" },
  });
  const links = [
    { kind: "call", source: at(1), target: at(2), label: "b" },
    { kind: "call", source: at(2), target: at(1), label: "a" },
  ];
  const open = (node, ancestors) => drill.open(node, ancestors, {}, { ...data, links }, new Set(["main.ts"]));
  const a = action("开始", at(1)),
    b = open(a, []).child.nodes[0];
  assert.equal(b.target.line, 2);
  const stop = open(b, [a]);
  assert.equal(stop.patch.returnTo, 0);
  assert.equal(stop.patch.terminal, true);
  assert.doesNotMatch(JSON.stringify(stop), /hidden/);
});
test("nested Python conditions stop at the original source lines", () => {
  const file = "source.py",
    drill = new SourceDrill({
      id: 4,
      files: { [file]: "def total(a):\n    if a:\n        return a\n    return 0" },
    });
  const open = (n, a) => drill.open(n, a, {}, data, new Set([file]));
  const n = action("计算", at(1, 4, file));
  const branch = open(n, []).child.nodes[0],
    leaf = open(branch, [n]).child.nodes[0];
  assert.equal(leaf.terminal, true);
  assert.deepEqual(leaf.code[0].ref, at(3, 3, file));
});
test("component connections require resolved scoped links and never imply calls from shared ownership", () => {
  const atlas = { project: true, revision: 4, layers: {}, routes: [] };
  const link = { kind: "call", source: at(2), target: at(1, 1, "src/view/view.ts"), label: "render" };
  const scoped = new Set(selection.paths.include);
  attachMachine(
    atlas,
    model.report,
    {
      ...data,
      links: [
        { ...link, pending: true },
        { ...link, unresolved: true },
        { ...link, target: at(1, 1, "private.ts") },
        { ...link, source: { ...at(2), revision: 3 } },
      ],
    },
    scoped,
  );
  assert.equal(atlas.layers.machine.nodes.length, 2);
  assert.equal(atlas.layers.machine.edges.length, 0);
  attachMachine(atlas, model.report, { ...data, links: [link, { ...link, kind: "import" }] }, scoped);
  assert.equal(atlas.layers.machine.edges.length, 1);
  assert.equal(atlas.layers.machine.edges[0].kind, "call");
  assert.doesNotMatch(JSON.stringify(atlas.layers), /private/);
});
test("only the current generation and host-selected evidence can expand", () => {
  const logic = new ReportLogic(() => {});
  const node = view(logic).atlas.layers["root/0"].nodes[0];
  for (const overrides of [{ revision: 3 }, { generation: "old" }, { node: "fake" }, { path: "root/0/5" }]) {
    logic.command({ action: "expand", revision: 4, path: "root/0/0", node: node.id, selection, ...overrides });
    assert.equal(view(logic).atlas.layers["root/0/0"], undefined);
  }
});
test("compact layout keeps every card inside the drawing, including cycles and odd-sized rows", () => {
  for (const n of [1, 2, 3, 5, 8, 9, 13, 16])
    for (const w of [245, 330, 420, 680, 950, 1450]) {
      const layer = {
        nodes: Array.from({ length: n }, (_, i) => action("项目" + i, at(1))),
        edges: n === 1 ? [] : Array.from({ length: n }, (_, i) => ({ from: i, to: (i + 1) % n })),
      };
      const graph = machineLayout(layer, w, 415);
      assert.equal(graph.nodes.length, n);
      assert.equal(graph.wires.length, layer.edges.length);
      for (const a of graph.nodes) {
        assert.ok(
          a.x >= a.w / 2 &&
            a.y >= a.h / 2 &&
            a.x + a.w / 2 <= graph.width + 0.01 &&
            a.y + a.h / 2 <= graph.height + 0.01,
        );
        assert.ok(graph.nodes.every((b) => b === a || Math.abs(b.x - a.x) >= a.w || Math.abs(b.y - a.y) >= a.h));
      }
      for (const wire of graph.wires) {
        assert.doesNotMatch(wire.path, /NaN|undefined/);
        assert.ok(
          graph.nodes.every((b) => Math.abs(wire.x - b.x) >= b.w / 2 || Math.abs(wire.y - b.y) >= b.h / 2),
        );
      }
    }
});
test("theme IDs are an allowlist, independent of model settings", () => {
  assert.deepEqual(Object.keys(themes).sort(), [
    "amber",
    "aurora",
    "ember",
    "emerald",
    "glacier",
    "nebula",
    "neon",
    "paper",
    "titanium",
  ]);
  assert.equal(themes.paper[0], "纸白靛蓝");
  assert.ok(Object.keys(themes).every(isTheme));
  assert.ok(!isTheme("constructor") && !isTheme("__proto__") && !isTheme("unknown"));
});
