import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
  stdin: {
    contents:
      'export { BusinessCanvas } from "./src/view/canvasBusinessView"; export { GrowthBar,GrowthPanel } from "./src/view/growthPanel"; export { WorkspacePanel } from "./src/view/workspace"; export { fromReport } from "./src/projectLogic"; export { liveLogicLayout,projectLayout,logicLayout } from "./src/view/logicLayout"; export {changeFlags,layerChanges,LayerNotice,ChangeList,ChangeDetail} from "./src/view/liveChanges";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  loader: { ".css": "empty" },
  packages: "external",
});
const instance = { exports: {} };
const require = createRequire(import.meta.url);
// External packages can also import stylesheets, which Node cannot load.
new Function("module", "exports", "require", bundle.outputFiles[0].text)(instance, instance.exports, (id) =>
  id.endsWith(".css") ? {} : require(id),
);
const { WorkspacePanel, fromReport, liveLogicLayout, projectLayout, logicLayout } = instance.exports;
const noop = () => {};
const { changeFlags, layerChanges, LayerNotice, GrowthBar, GrowthPanel } = instance.exports;

test("an AI branch marks its business, its exact child and the possible outcome, with links to both revisions", () => {
  const source = (line, revision = 2) => ({ file: "orders.py", line, endLine: line, revision });
  const anchor = {
    id: "overview/price/fee",
    root: "overview/price",
    business: "计算金额",
    title: "计算价格",
    ref: source(3, 1),
    basis: "同一函数内的原图依据",
  };
  const impacts = [
    { id: "overview/reply", title: "报价", reason: "可能改为等待报价", via: "金额", ref: source(5, 1) },
  ];
  const title = "大单单独报价",
    item = { direct: [], possible: [], explanation: { title, patch: { anchor: anchor.id, impacts } } };
  const flags = changeFlags([{ items: [item] }]);
  assert.equal(flags.get(anchor.root).badge, "分支接入");
  assert.equal(flags.get(anchor.id).badge, "分支接入");
  assert.equal(flags.get(impacts[0].id).caption, impacts[0].reason);
  assert.equal(changeFlags([{ items: [item] }], false, false, false).size, 0);
  const flow = {
    id: "new",
    title,
    file: "orders.py",
    entry: source(4),
    links: [],
    branch: { anchor, impacts, when: "遇到大单" },
    steps: [
      { title: "判定规模", detail: "检查订单规模", refs: [source(4)] },
      { title: "请求报价", detail: "转入人工报价", refs: [source(5)] },
    ],
  };
  const bar = renderToStaticMarkup(createElement(GrowthBar, { flow, choices: [flow] }));
  for (const label of ["AI 新增分支", title, "遇到大单", "可能影响 报价", "展开 2 步", "接入与影响"])
    assert.ok(bar.includes(label), label);
  const panel = renderToStaticMarkup(
    createElement(GrowthPanel, { flow, base: 1, step: 1, send: noop, close: noop, jump: noop }),
  );
  for (const label of [
    "计算金额 › 计算价格",
    "转入人工报价",
    "原图 R1",
    "新增 R2",
    "orders.py · L5",
    "源码差异",
    impacts[0].reason,
  ])
    assert.ok(panel.includes(label), label);
});

test("a parent handoff and separate child topics retain distinct direct and candidate evidence", () => {
  const topic = (id, line, candidate = false) => {
    const at = { id, title: id, candidate };
    return {
      key: "t" + line,
      title: "修改 " + line,
      anchor: at,
      items: [
        {
          key: "d" + line,
          file: "rules.py",
          after: { file: "rules.py", line, endLine: line },
          direct: candidate ? [] : [at],
          possible: candidate ? [at] : [],
        },
      ],
    };
  };
  const parent = "overview/check",
    ids = ["validate", "guard", "result"].map((id) => parent + "/" + id);
  const upper = topic(parent, 10),
    leaf = topic(ids[1], 24),
    maybe = topic(ids[2], 40, true);
  for (const topics of [
    [upper, leaf, maybe],
    [leaf, maybe, upper],
  ]) {
    const flags = changeFlags(topics);
    assert.equal(flags.get(parent).kind, "direct");
    assert.equal(flags.get(ids[1]).kind, "direct");
    assert.equal(flags.get(ids[2]).kind, "candidate");
    assert.ok(!flags.has(ids[0]));
    const summary = layerChanges(flags, parent, ids);
    assert.equal(summary.direct, 1);
    assert.equal(summary.related, 1);
    assert.equal(summary.upper.after.line, 10);
    const html = renderToStaticMarkup(createElement(LayerNotice, { summary, live: { items: [] }, send: noop }));
    assert.match(html, /1 个步骤有改动/);
    assert.match(html, /1 个步骤有关联/);
    assert.match(html, /rules.py · L10/);
    assert.doesNotMatch(html, /暂无证据/);
  }
  const summary = layerChanges(changeFlags([upper]), parent, ids);
  const filtered = renderToStaticMarkup(
    createElement(LayerNotice, { summary, live: { items: [] }, filtered: upper.title, send: noop }),
  );
  assert.match(filtered, /暂无证据指向具体子步骤/);
  assert.match(filtered, /显示全部改动/);
  assert.equal(layerChanges(changeFlags([]), parent, ids), undefined);
});

test("a nested match propagates only up its own branch and survives repeated drill-down", () => {
  const target = { id: "overview/input/guard/limit", title: "限额" };
  const flags = changeFlags([{ items: [{ direct: [target], possible: [] }] }]);
  for (const parent of ["overview/input", "overview/input/guard"]) {
    const child = parent + "/" + "guard/limit".split("/")[parent.split("/").length - 2];
    const summary = layerChanges(flags, parent, [child, parent + "/sibling"]);
    assert.equal(summary.direct, 1);
    assert.equal(summary.related, 0);
    assert.equal(summary.upper, undefined);
    assert.equal(flags.has(parent + "/sibling"), false);
  }
});
test("the original map shows the fact and its verified callers even before expanding details", () => {
  const direct = { id: "overview/fee/check", title: "运费判断", business: "运费" };
  const caller = { id: "overview/cart", title: "购物车提示", site: { file: "test.py", line: 3 } };
  const after = { file: "test.py", line: 8, revision: 3 };
  const item = {
    key: "1",
    file: "test.py",
    direct: [direct],
    possible: [caller, { id: "overview/other", title: "下游" }],
    touched: 3,
    after,
    oldText: "99",
    newText: "129",
    fact: { label: "阈值变化", summary: "99 → 129", effect: "运费变为 8" },
    recent: { after, fact: { label: "阈值变化", summary: "119 → 129", effect: "最近一轮" } },
    skipped: [{ title: "固定套餐", why: "这次调用的判断结果不变", site: after }],
  };
  const topic = {
    title: "计算运费",
    key: "1",
    anchor: direct,
    items: [item],
    direct: item.direct,
    possible: item.possible,
    structure: [],
  };
  const live = { items: [item], base: 1, revision: 3 };
  const flags = changeFlags([topic]);
  assert.equal(flags.get("overview/fee").caption, "运费判断 · 99 → 129");
  assert.equal(flags.get("overview/cart").kind, "possible");
  assert.equal(flags.has("overview/other"), false);
  assert.equal(changeFlags([topic], false, true).get(direct.id).caption, "119 → 129");
  const list = renderToStaticMarkup(
    createElement(instance.exports.ChangeList, { live, full: live, topics: [topic], filter: "round" }),
  );
  assert.match(list, /99 → 129.*运费变为 8.*涉及 运费.*需复核 购物车提示/);
  const detail = (recent) =>
    renderToStaticMarkup(createElement(instance.exports.ChangeDetail, { live, item, topic, path: [], recent }));
  assert.match(detail(false), /调用位置.*固定套餐.*这次调用的判断结果不变/);
  assert.doesNotMatch(detail(true), /99 → 129|固定套餐/);
});

const web = "server/main.ts",
  cli = "cli/start.ts",
  domain = "logic/order.ts",
  storage = "data/cache.ts",
  demo = "fixtures/stress.ts";
const ref = (file) => ({ file, line: 1, endLine: 1, revision: 2 });
const call = (from, to) => ({ kind: "call", label: "invoke", source: ref(from), target: ref(to) });
function fixture() {
  const symbols = {
    [web]: "serveRequest",
    [cli]: "runTask",
    [domain]: "quoteTotal",
    [storage]: "readRecord",
    [demo]: "runSyntheticLoad",
  };
  return {
    revision: 2,
    documents: [],
    notes: [],
    issues: [],
    changes: [],
    auxiliary: [demo],
    files: Object.entries(symbols).map(([file, name]) => ({
      file,
      language: "TypeScript",
      symbols: [{ name, kind: "function", source: ref(file) }],
    })),
    entries: [web, cli, demo].map((file) => ({ source: ref(file), kind: "manifest", title: file })),
    links: [call(web, domain), call(cli, domain), call(domain, storage), call(demo, domain)],
    round: {
      base: 0,
      startedAt: 123456,
      changes: [{ file: storage, kind: "edited", ranges: [] }],
      relations: { modules: [], files: [] },
    },
  };
}
function workspace(data, sidebar = false, modelView) {
  const state = {
    title: "Order tools",
    modelView,
    pinned: null,
    latest: 2,
    activeRevision: 2,
    graphRevision: null,
    architecture: data,
    fileCount: data.files.length,
    revisions: [{ id: 2, parent: 1, createdAt: 123457, status: "ready", changes: data.changes }],
  };
  return renderToStaticMarkup(createElement(WorkspacePanel, { state, sidebar, send: noop, sendSettings: noop }));
}

test("the workspace opens on model setup, with no static graph or analysis tab", () => {
  for (const sidebar of [false, true]) {
    const html = workspace(fixture(), sidebar);
    assert.match(html, /配置模型或 CLI|配置 API 或选择本机 CLI/);
    assert.match(html, /Order tools · FlowCarto/);
    if (!sidebar) {
      assert.match(html, /先看本地模块/);
      assert.match(html, /新项目默认关闭智能更新.*发送源码片段.*可能产生费用/);
    }
    assert.doesNotMatch(html, /class="pl-lines"|分析管理|文件依赖图|启动应用/);
  }
});

test("overview exposes verified entry points, keeps example routes folded and rejects old revision evidence", () => {
  const data = fixture();
  const report = {
    overview: {
      name: "Delivery",
      kind: "HTTP 服务",
      purpose: "检查履约状态",
      audience: "运营人员",
      evidence: [ref(web)],
      entries: [{ title: "查看进度", source: ref(web), scene: "live" }],
    },
    flows: ["core", "example"].map((category, i) => ({
      id: i ? "sample" : "live",
      title: i ? "演示配送" : "查看进度",
      category,
      steps: [{ title: "检查订单", detail: "核对状态", evidence: [ref(web)] }],
    })),
    modules: [],
  };
  const atlas = fromReport(report, 2, true);
  data.reading = { logic: { enabled: true, atlas } };
  const html = workspace(data, false, { model: "configured", available: true, revision: 2, running: 2 });
  for (const label of [
    "项目总览",
    "Delivery",
    "面向运营人员",
    "检查履约状态",
    "主入口",
    "已核对 1/1 个入口",
    "核心流程",
    "演示与样例",
  ])
    assert.ok(html.includes(label), label);
  assert.match(html, /<details data-category="example"><summary>演示与样例[\s\S]*演示配送/);
  assert.equal(fromReport({ ...report, flows: [] }, 2, true).overview.entries[0].scene, undefined);
  report.overview.entries[0].source.revision = 1;
  assert.equal(fromReport(report, 2, false).overview, undefined);
});

test("the first screen renders architecture before the details of any settled or streaming flow", () => {
  const data = fixture();
  const steps = [
    { id: "receive", title: "接收下单请求", detail: "接收商品和数量", evidence: [ref(web)] },
    { id: "stock", title: "核对可用库存", detail: "校验可售数量", evidence: [ref(domain)] },
  ];
  const report = {
    flows: [
      {
        id: "checkout",
        title: "处理客户订单",
        outcome: "受理结果",
        steps,
        transitions: [{ from: 1, to: 2, title: "购买数量", detail: "提交商品数量", evidence: [ref(web)] }],
      },
    ],
    modules: [],
    project: {
      nodes: [
        {
          id: "request",
          title: "接收用户请求",
          detail: "读取用户输入和筛选条件",
          role: "entry",
          evidence: [ref(web)],
          scenes: ["checkout"],
        },
        {
          id: "business",
          title: "执行业务处理",
          detail: "校验输入并完成领域操作",
          role: "responsibility",
          evidence: [ref(domain)],
          scenes: ["checkout"],
        },
        {
          id: "result",
          title: "返回处理结果",
          detail: "生成面向用户的响应",
          role: "outcome",
          evidence: [ref(web)],
          scenes: ["checkout"],
        },
      ],
      links: [
        {
          id: "enter-business",
          from: "request",
          to: "business",
          title: "传递下单信息",
          detail: "携带用户输入调用领域处理",
          evidence: [ref(web), ref(domain)],
        },
        {
          id: "business-result",
          from: "business",
          to: "result",
          title: "返回受理结果",
          detail: "将处理结果转换为响应",
          evidence: [ref(domain), ref(web)],
        },
      ],
    },
  };

  const atlas = fromReport(report, 2, true);
  data.reading = { logic: { enabled: true, atlas } };
  const model = {
    model: "configured",
    available: true,
    running: 2,
    revision: 2,
    draft: { revision: 2, status: "running", text: "核对订单结果", report },
  };
  const html = workspace(data, false, model);
  for (const term of [
    "项目架构",
    "入口",
    "核心职责",
    "结果",
    "接收用户请求",
    "执行业务处理",
    "返回处理结果",
    "传递下单信息",
    "处理客户订单",
    "生成中",
  ])
    assert.ok(html.includes(term), term);
  assert.doesNotMatch(html, /核对订单结果|查看输出|模型正在抽取/);
  assert.doesNotMatch(html, /接收下单请求|核对可用库存|购买数量/);
  assert.deepEqual(
    atlas.layers.project.nodes.map((node) => node.projectRole),
    ["entry", "responsibility", "outcome"],
  );
  assert.equal(atlas.layers.project.edges.length, 2);
  assert.equal(atlas.routes[0].path, "root/0");
  assert.equal(atlas.layers["root/0"].nodes[1].title, "核对可用库存");
  assert.doesNotMatch(html, /分析管理|文件依赖图|显示代码位置|class="pl-anchor"/);
});

test("a configured workspace offers one analysis entry and resumes a saved draft in place", () => {
  const data = fixture();
  const paths = { include: [], exclude: [] };
  const model = {
    model: "configured",
    available: true,
    followScope: { scope: "product", paths },
    running: null,
    revision: 2,
  };
  const initial = workspace(data, false, model);
  assert.match(initial, /本地识别 · R2/);
  assert.match(initial, /5 个源码文件 · 分析范围内 4 个/);
  assert.match(initial, /quoteTotal/);
  const building = workspace({ ...data, pending: true }, false, {
    ...model,
    automatic: { enabled: true, pending: true, reason: "首次建图" },
  });
  assert.match(building, /首次建图.*自动调用/);
  assert.doesNotMatch(building, /quoteTotal/, "do not show a declaration from the prior revision");
  assert.match(initial, />开始分析</);
  assert.doesNotMatch(initial, /class="pl-lines"|分析管理|AI 解读项目/);
  const draft = {
    revision: 2,
    resumable: true,
    scope: "product",
    paths,
    status: "partial",
    report: { flows: [], modules: [] },
  };
  const paused = workspace(data, false, { ...model, draft });
  assert.match(paused, />继续分析</);
  assert.doesNotMatch(paused, /class="pl-lines"|后台引擎/);
});

test("a restored business draft separates unfinished tasks from validation details", () => {
  const data = fixture(),
    paths = { include: [], exclude: [] };
  const analysis = {
    verifiedPaths: 43,
    paths: 48,
    remainingTasks: 5,
    gaps: ["输入", "处理", "交接"].map((module) => ({ module, reason: "待核实" })),
  };
  const draft = {
    revision: 2,
    resumable: true,
    scope: "product",
    paths,
    status: "partial",
    pauseReason: "reloaded",
    report: {
      flows: [],
      modules: [],
      business: { version: 1, tasks: {} },
      coverage: { analysis, read: 9, scopeFiles: 9 },
    },
  };
  const model = {
    model: "configured",
    available: true,
    automatic: { enabled: true, paused: true },
    running: null,
    revision: 2,
    draft,
  };
  const html = workspace(data, false, model);
  assert.match(html, /已恢复上次草稿。已保留 43 项，继续分析只补未完成的 5 项/);
  assert.match(html, /智能更新业务图（暂缓）/);
  assert.match(html, /<details class="pl-gaps"><summary>3 项需要核对/);
  assert.match(html, />继续分析</);
  analysis.remainingTasks = 0;
  assert.doesNotMatch(workspace(data, false, model), />继续分析</);
});

test("streamed steps keep their positions when new links arrive or report order changes", () => {
  const first = { id: "input", title: "接收订单" },
    next = { id: "check", title: "核对库存" },
    last = { id: "result", title: "返回结果" };
  for (const width of [350, 1050]) {
    const slots = new Map();
    const initial = liveLogicLayout({ nodes: [first, next], edges: [] }, width, slots);
    const updated = liveLogicLayout(
      {
        nodes: [next, first, last],
        edges: [
          { from: 1, to: 0, label: "提交订单" },
          { from: 0, to: 2, label: "受理" },
        ],
      },
      width,
      slots,
    );
    for (const [old, index] of [
      [0, 1],
      [1, 0],
    ]) {
      assert.equal(updated.nodes[index].x, initial.nodes[old].x);
      assert.equal(updated.nodes[index].y, initial.nodes[old].y);
    }
    assert.equal(updated.wires.length, 2);
  }
});

function separatePaths(count) {
  const nodes = ["entry", "responsibility", "outcome"].flatMap((projectRole, index) =>
    Array.from({ length: count }, (_, i) => ({ projectRole, id: projectRole + i, title: "node" + index + i })),
  );
  const edges = Array.from({ length: count }, (_, i) => [
    { from: i, to: 2 * count - 1 - i, label: "submit" },
    { from: 2 * count - 1 - i, to: 2 * count + i, label: "deliver" },
  ]).flat();
  return { nodes, edges };
}

test("a rebuilt diagram forgets all 24 old slots and aligns five verified paths by their actual edges", () => {
  const slots = new Map();
  const draft = {
    nodes: Array.from({ length: 24 }, (_, i) => ({
      id: "old" + i,
      projectRole: i < 5 ? "entry" : "responsibility",
    })),
    edges: [],
  };
  projectLayout(draft, 882, slots, 448, false);
  assert.equal(slots.size, 24);
  const final = separatePaths(5);
  const rebuilt = projectLayout(final, 882, slots, 448);
  assert.deepEqual(rebuilt, projectLayout(final, 882, new Map(), 448));
  assert.ok(![...slots.keys()].some((key) => key.includes("old")));
  assert.equal(rebuilt.rows, 5);
  assert.equal(rebuilt.wires.length, 10);
  assert.ok(rebuilt.height <= 448);
  assert.equal(new Set(rebuilt.nodes.map((node) => node.y)).size, 5);
  for (const { from, to } of final.edges) {
    const a = rebuilt.nodes[from],
      b = rebuilt.nodes[to];
    assert.equal(a.y, b.y);
    assert.ok(b.x - b.w / 2 > a.x + a.w / 2);
  }
  const stacked = projectLayout(final, 360, slots, 440);
  assert.ok(!stacked.headings);
  assert.equal(stacked.width, 360);
  for (const { from, to } of final.edges) {
    const a = stacked.nodes[from],
      b = stacked.nodes[to];
    assert.equal(a.x, b.x);
    assert.ok(a.y + a.h / 2 < b.y - b.h / 2);
  }
});

test("four paths fit at 100 percent between the two VS Code sidebars", () => {
  for (const width of [530, 605, 690]) {
    const graph = separatePaths(4);
    const layout = projectLayout(graph, width, new Map(), 330);
    assert.equal(layout.headings.length, 3);
    assert.ok(layout.height <= 330);
    for (const node of layout.nodes) {
      assert.ok(node.x - node.w / 2 >= 0 && node.x + node.w / 2 <= width);
      assert.ok(node.w >= 140);
    }
    for (const { from, to } of graph.edges) assert.equal(layout.nodes[from].y, layout.nodes[to].y);
  }
});

test("shared or incomplete maps preserve all links and discard slots for removed nodes", () => {
  const graph = separatePaths(3);
  graph.edges[2].to = graph.edges[0].to;
  const slots = new Map();
  const first = projectLayout(graph, 900, slots);
  assert.equal(first.rows, undefined);
  assert.equal(first.wires.length, graph.edges.length);
  assert.equal(first.nodes.length, graph.nodes.length);
  const subset = { nodes: [graph.nodes[2], graph.nodes[4]], edges: [{ from: 0, to: 1 }] };
  const next = projectLayout(subset, 900, slots, 440, false);
  assert.deepEqual(next, projectLayout(subset, 900, new Map(), 440, false));
  const narrowSlots = new Map();
  liveLogicLayout(graph, 350, narrowSlots);
  assert.deepEqual(liveLogicLayout(subset, 350, narrowSlots), liveLogicLayout(subset, 350, new Map()));
});

test("the project architecture includes source-backed entry, core and outcome handoffs", () => {
  const atlas = fromReport(
    {
      flows: [],
      project: {
        nodes: [
          {
            id: "api",
            title: "提供 API",
            detail: "接收请求",
            role: "entry",
            evidence: [ref(web)],
            scenes: ["checkout"],
          },
          {
            id: "cli",
            title: "批量导入",
            detail: "读取命令行交付的订单",
            role: "entry",
            evidence: [ref(cli)],
            scenes: ["import-orders"],
          },
          {
            id: "orders",
            title: "处理订单",
            detail: "计算价格并保存记录",
            role: "responsibility",
            evidence: [ref(domain)],
            scenes: ["checkout", "import-orders"],
          },
          {
            id: "response",
            title: "返回订单",
            detail: "发送订单编号",
            role: "outcome",
            evidence: [ref(web)],
            scenes: ["checkout"],
          },
        ],
        links: [
          {
            id: "api-orders",
            from: "api",
            to: "orders",
            title: "分派订单",
            detail: "传递已校验的请求",
            evidence: [ref(web), ref(domain)],
          },
          {
            id: "cli-orders",
            from: "cli",
            to: "orders",
            title: "导入待处理订单",
            detail: "提交成批订单",
            evidence: [ref(cli), ref(domain)],
          },
          {
            id: "wrong-reference",
            from: "cli",
            to: "response",
            title: "错误的交接",
            detail: "证据没有覆盖节点",
            evidence: [ref(web)],
          },
          {
            id: "orders-response",
            from: "orders",
            to: "response",
            title: "返回结果",
            detail: "序列化订单编号",
            evidence: [ref(domain), ref(web)],
          },
        ],
      },
    },
    2,
    true,
  );
  assert.ok(atlas.project);
  assert.equal(atlas.projectPending, false);
  assert.deepEqual(
    atlas.layers.project.nodes.map((node) => node.projectRole),
    ["entry", "entry", "responsibility", "outcome"],
  );
  assert.deepEqual(
    atlas.layers.project.edges.map(({ from, to }) => [from, to]),
    [
      [0, 2],
      [1, 2],
      [2, 3],
    ],
  );
  assert.equal(atlas.routes.length, 0);
});

test("a saved single-flow result leaves the architecture view available without showing its steps as a project map", () => {
  const data = fixture();
  const report = {
    flows: [
      {
        id: "health",
        title: "检查数据库连接",
        steps: [{ id: "connect", title: "连接数据库", detail: "检查是否可达", evidence: [ref(web)] }],
      },
    ],
    modules: [],
  };
  data.reading = { logic: { enabled: true, atlas: fromReport(report, 2, false) } };
  const html = workspace(data, false, { model: "configured", available: true, revision: 2, report });
  assert.match(html, /项目架构/);
  assert.match(html, /检查数据库连接/);
  assert.doesNotMatch(html, /class="pl-lines"|连接数据库/);
});

test("parallel entry points and outcomes align and skipped levels route around cards in both orientations", () => {
  const nodes = Array.from({ length: 8 }, (_, i) => ({
    title: "阶段" + i,
    projectRole: i < 2 ? "entry" : i < 5 ? "responsibility" : "outcome",
  }));
  const edges = [
    [0, 2],
    [2, 3],
    [2, 4],
    [2, 7],
    [1, 3],
    [3, 5],
    [3, 7],
    [4, 6],
    [4, 7],
  ].map(([from, to]) => ({ from, to, label: "提交查询条件" }));
  const layer = { nodes, edges, business: true };
  for (const [width, height, key] of [
    [890, 780, "y"],
    [1160, 530, "x"],
  ]) {
    const drawing = logicLayout(layer, width, true, height);
    assert.equal(drawing.nodes.length, nodes.length);
    const axis = drawing.nodes.map((n) => n[key]);
    assert.equal(axis[0], axis[1]);
    assert.equal(axis[5], axis[7]);
    assert.equal(axis[6], axis[7]);
    for (const { from, to } of edges) assert(axis[from] < axis[to]);
    for (const a of drawing.nodes)
      for (const b of drawing.nodes)
        if (a !== b) assert(Math.abs(a.x - b.x) >= (a.w + b.w) / 2 || Math.abs(a.y - b.y) >= (a.h + b.h) / 2);
    for (const wire of drawing.wires) {
      assert(!/NaN/.test(wire.path));
      assert(wire.x - wire.w / 2 >= 0 && wire.x + wire.w / 2 <= drawing.width);
      for (const n of drawing.nodes)
        assert(Math.abs(wire.y - n.y) > n.h / 2 + 8 || Math.abs(wire.x - n.x) > (n.w + wire.w) / 2);
    }
  }
});

test("the canvas keeps task progress and the stop cause outside collapsed details", () => {
  const render = (extra = {}, snapshot = {}) =>
    renderToStaticMarkup(
      createElement(instance.exports.BusinessCanvas, {
        active: true,
        api: noop,
        jump: noop,
        snapshot: { revision: 4, files: [], project: "Orders", ...snapshot },
        view: { rounds: 0, verified: 3, tasks: 12, enabled: true, files: 74, total: 74, ...extra },
      }),
    ).split("<details")[0];
  const saved = render({ restored: true, deferred: 8, gaps: ["入口覆盖 · 还有 1 个入口未分配"] });
  for (const text of [
    "分析进度与停止原因",
    "建图已停止",
    "3/12",
    "已恢复本地图",
    "8 个分支待手动展开",
    "1 个入口未分配",
    "重新扫描并重试",
  ])
    assert.ok(saved.includes(text), text);
  assert.doesNotMatch(saved, /建图完成|生成中/);
  const empty = render({ sourceIssue: "此次未读取到源码", retryBuild: true, error: "没有可分析的源码。" });
  assert.match(empty, /等待读取源码.*此次未读取到源码.*重新扫描源码/);
  assert.doesNotMatch(empty, /建图中断|74\/74|3\/12|建图请求|恢复 AI 并重试/);
  assert.match(
    render({ enabled: false, retryBuild: true, error: "缺少依据", gaps: ["库存 · 缺少依据"] }),
    /库存 · 缺少依据.*恢复 AI 并重试/,
  );
  assert.match(render({ verified: 12, deferred: 2 }), /本轮建图已结束.*12\/12.*2 个分支/);
  assert.match(render({ busy: "正在核对订单", rounds: 2 }), /建图中.*3\/12.*正在核对订单.*建图请求 2 次/);
  assert.match(render({ enabled: false, paused: true, verified: 0, tasks: 0 }), /已手动暂停 AI/);
  assert.match(render({ enabled: false, previousModel: true }), /模型配置已变更/);
  assert.match(render({ error: "连接超时", retryBuild: true }), /建图中断.*3\/12.*连接超时/);
  assert.match(render({ atlas: { revision: 4, layers: {} }, verified: 12 }), /建图完成.*12\/12/);
  assert.match(render({ atlas: { revision: 3, layers: {} }, verified: 12 }), /沿用已有图/);
  assert.match(render({}, { indexing: true }), /索引中/);
  const queued = render({
    busy: "等待同一批保存完成",
    rounds: 8,
    architectureRefresh: { revision: 55, phase: "queued", reason: "识别到 2 个新入口" },
  });
  assert.match(queued, /架构核对排队.*R55.*识别到 2 个新入口/);
  assert.doesNotMatch(queued, /3\/12|建图请求 8 次/);
  assert.match(
    render({
      busy: "正在核对调用关系",
      architectureRefresh: { revision: 55, phase: "building", reason: "模块间依赖变化" },
    }),
    /正在核对架构.*3\/12.*R55.*模块间依赖变化.*正在核对调用关系/,
  );
  assert.match(
    render({ architectureRefresh: { revision: 55, phase: "waiting", reason: "Python 索引不可用" } }),
    /架构核对等待.*R55.*Python 索引不可用/,
  );
  assert.match(
    render({
      deferred: 1,
      changes: {
        items: [],
        revision: 4,
        status: "reading",
        progress: { done: 2, total: 7, active: [], failed: [], phase: "wait" },
      },
    }),
    /建图已停止.*等待首条回复.*2\/7/,
  );
});

test("the editor keeps counts and specific pause, cancellation and failure reasons", () => {
  const report = {
    business: { tasks: {} },
    coverage: {
      analysis: { paths: 5, verifiedPaths: 2, gaps: [], remainingTasks: 3 },
      scopeFiles: 9,
      scopeRead: 9,
    },
  };
  const render = (extra) =>
    workspace(fixture(), false, {
      model: "configured",
      available: true,
      running: null,
      revision: 2,
      draft: { report, status: "partial", revision: 2, ...extra },
    });
  for (const [pauseReason, reason] of [
    ["service-stalled", "模型等待超时"],
    ["round-budget", "本轮模型请求上限"],
    ["service-interrupted", "服务多次未返回有效内容"],
    ["no-progress", "暂未找到更多能核对的路径"],
  ]) {
    const html = render({ pauseReason });
    assert.match(html, /分析进度与停止原因.*已暂停.*2\/5/);
    assert.ok(html.includes(reason), reason);
  }
  assert.match(render({ status: "cancelled" }), /已取消.*2\/5.*本轮分析已取消/);
  assert.match(render({ status: "failed" }), /分析失败.*2\/5.*未能完成/);
});

test("a quiet shared overview keeps controls discoverable without expanded counts or empty change queues", () => {
  const modules = [
    {
      id: "orders",
      title: "处理订单",
      rule: "核对库存后下单",
      evidence: [],
      capability: { key: "orders", files: ["order.ts"] },
    },
  ];
  const layer = {
    title: "订单",
    nodes: modules,
    edges: [],
    business: true,
    architecture: { unassigned: [], paths: [] },
  };
  const atlas = { revision: 2, project: true, generation: "stable", layers: { project: layer } };
  const html = renderToStaticMarkup(
    createElement(instance.exports.BusinessCanvas, {
      active: true,
      api: noop,
      jump: noop,
      snapshot: { revision: 2, files: [], project: "Orders" },
      view: { enabled: true, rounds: 1, tasks: 1, verified: 1, atlas },
    }),
  );
  assert.match(html, /业务架构/);
  assert.match(html, /处理订单/);
  assert.match(html, /暂停 AI/);
  assert.match(html, /分析详情与操作/);
  assert.doesNotMatch(
    html,
    /建图请求|原样发送改动|开始新一轮|变化概览|审阅 AI 分支|审阅待定位改动|已读 0|建图完成/,
  );
});

test("the shared canvas shows the current review phase and round failure instead of a sending indicator", () => {
  const layer = {
    title: "订单",
    nodes: [],
    edges: [],
    business: true,
    architecture: { unassigned: [], paths: [] },
  };
  const atlas = { revision: 0, project: true, generation: "stable", layers: { project: layer } };
  const progress = { done: 6, total: 8, active: ["a", "b"], failed: [], phase: "wait" };
  const round = { base: 1, revision: 2, items: [], files: 0, incomplete: false, status: "reading", progress };
  const render = (current) =>
    renderToStaticMarkup(
      createElement(instance.exports.BusinessCanvas, {
        active: true,
        api: noop,
        jump: noop,
        snapshot: { revision: 2, files: [], project: "Orders" },
        view: {
          enabled: true,
          rounds: 0,
          tasks: 1,
          verified: 1,
          atlas,
          fullSource: true,
          changes: {
            base: 0,
            revision: 2,
            items: [],
            files: 0,
            incomplete: false,
            round: current,
          },
        },
      }),
    );
  const waiting = render(round);
  assert.match(waiting, /等待首条回复/);
  assert.match(waiting, /6\/8/);
  assert.match(waiting, /原样发送已开启/);
  assert.doesNotMatch(waiting, /原样发送中/);
  const failed = render({
    ...round,
    status: "failed",
    progress: { ...progress, active: [], failed: ["a", "b"], error: "OpenCode 没有正常返回版本信息。" },
  });
  assert.match(failed, /OpenCode 没有正常返回版本信息/);
  assert.match(failed, /重试未完成项/);
  assert.doesNotMatch(failed, /等待首条回复/);
});
