import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createServer } from "node:http";
import { once } from "node:events";

const result = await build({
  stdin: {
    contents: [
      "businessChanges",
      "businessAtlas",
      "businessWatch",
      "modelAnalysis",
      "view/growthGraph",
      "view/businessLayout",
    ]
      .map((name) => 'export * from "./src/' + name + '"')
      .join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  BusinessBaseline,
  BusinessWatch,
  businessAtlas,
  withAddition,
  businessLayout,
  moduleAtlas,
  ModelAnalysis,
} = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));

const product = "orders.py",
  extra = "evals/quality_benchmark.py";
const orders =
  "def purchase():\n    return price()\ndef price():\n    return 5\ndef quote():\n    return price()\n";
const evaluation = [
  "def load_cases(): return []",
  "def compare(x): return x",
  "def replay(): return quote()",
  "def run():",
  "    cases = load_cases()",
  "    actual = price()",
  "    score = compare(actual)",
  "    result = replay() if replay_enabled else []",
  "    report.write(score)",
  "if __name__ == '__main__':",
  "    run()",
].join("\n");
const at = (file, line, revision = 1, endLine = line) => ({ file, line, endLine, revision });
function revision(id, enabled = true) {
  const files = { [product]: orders };
  const sym = (file, name, start, end) => ({ name, kind: "function", source: at(file, start, id, end) });
  const structure = {
    files: [
      {
        file: product,
        symbols: [sym(product, "purchase", 1, 2), sym(product, "price", 3, 4), sym(product, "quote", 5, 6)],
      },
    ],
    links: [],
    entries: [{ title: "orders", kind: "script", source: at(product, 1, id) }],
  };
  function call(from, line, to, target, conditions) {
    structure.links.push({
      kind: "call",
      label: "call",
      source: at(from, line, id),
      target: at(to, target, id),
      conditions,
    });
  }
  call(product, 2, product, 3);
  if (enabled) {
    files[extra] = evaluation;
    structure.files.push({
      file: extra,
      symbols: [
        sym(extra, "load_cases", 1, 1),
        sym(extra, "compare", 2, 2),
        sym(extra, "replay", 3, 3),
        sym(extra, "run", 4, 9),
      ],
    });
    structure.entries.push({ title: "run", kind: "script", source: at(extra, 10, id, 11) });
    call(extra, 11, extra, 4);
    call(extra, 5, extra, 1);
    call(extra, 6, product, 3);
    call(extra, 7, extra, 2);
    call(extra, 8, extra, 3, ["replay_enabled"]);
    call(extra, 3, product, 5);
  }
  return {
    id,
    files,
    changes: [],
    indexes: {
      python: { revision: id, issues: [], structure },
      http: { revision: id, issues: [], structure: { files: [], links: [], entries: [] } },
    },
  };
}

const node = (id, title, role, line) => ({
  id,
  title,
  role,
  detail: title,
  inspect: [],
  evidence: [at(product, line)],
});
const root = {
  overview: { assignments: [] },
  layer: {
    nodes: [
      node("submit", "下单", "entry", 1),
      node("price", "计算金额", "responsibility", 3),
      node("reply", "报价", "outcome", 5),
    ],
    links: [
      { from: "submit", to: "price", title: "金额", evidence: [at(product, 2)] },
      { from: "price", to: "reply", title: "报价", evidence: [at(product, 5)] },
    ],
  },
};
const report = {
  scope: { group: "product", include: [], exclude: [], extended: [] },
  business: {
    version: 1,
    tasks: {
      overview: root,
      "overview/price": { layer: { nodes: [node("fee", "计算价格", "responsibility", 4)], links: [] } },
    },
    gaps: {},
  },
};
const base = revision(1, false);
const graph = () => new BusinessBaseline(base, report);
const additions = (r) => graph().compare(r).state.additions ?? [];

function withinPrice(id = 2) {
  const r = revision(id, false);
  r.files[product] = orders.replace("    return 5", "    if bulk:\n        return request_quote()\n    return 5");
  const [_, price, reply] = r.indexes.python.structure.files[0].symbols;
  price.source.endLine += 2;
  reply.source.line += 2;
  reply.source.endLine += 2;
  return r;
}
const proposal = {
  title: "大单单独报价",
  what: "大单转入询价",
  risk: "可能改为等待报价",
  added: true,
  patch: {
    anchor: "overview/price/fee",
    when: "遇到大单",
    steps: [
      { title: "检查订单规模", detail: "区分大单和普通订单", line: 1 },
      { title: "请求报价", detail: "转入人工报价流程", line: 2 },
    ],
    impacts: [
      { id: "overview/reply", reason: "可能返回询价状态" },
      { id: "overview/submit", reason: "逆向猜测" },
    ],
  },
};

test("an AI branch inside an existing function uses the original map, its child layer and current source offsets", async (t) => {
  const r = withinPrice(),
    requests = [];
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(request.stream, false);
    const questions = JSON.parse(request.messages.at(-1).content);
    requests.push(questions);
    const items = questions.map((q) => ({ id: q.id, ...proposal }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify({ items }) }, finish_reason: "stop" }],
      }),
    );
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });
  const profile = { model: "test", key: "", endpoint: "http://127.0.0.1:" + api.address().port + "/v1" };
  const log = [];
  const watch = new BusinessWatch(() => {}, 1, undefined, { record: (event) => log.push(event) });
  watch.adopt(base, report);
  watch.sync(r, graph().selection, profile);
  for (let n = 0; n < 300 && watch.state.status !== "done"; n++)
    await new Promise((resolve) => setTimeout(resolve, 12));
  assert.equal(requests.length, 1);
  assert.deepEqual(
    log.map((e) => e.stage),
    ["business-diff", "business-review"],
  );
  assert.equal(log[1].reviewed, 1);
  assert.equal(log[1].branches, 1);
  assert.equal(log[1].review.backend, "api");
  assert.equal(log[1].review.requests, 1);
  assert.deepEqual(watch.state.progress.lastBatch, log[1].review);
  for (const privateText of [product, proposal.title, "request_quote", "127.0.0.1"])
    assert.ok(!JSON.stringify(log).includes(privateText));
  const [q] = requests[0];
  assert.ok(q.graph.anchors.some((a) => a.id === "overview/price/fee"));
  assert.deepEqual(
    q.graph.downstream.map((t) => t.id),
    ["overview/reply"],
  );
  assert.deepEqual(q.after, ["    if bulk:", "        return request_quote()"]);
  const [branch] = watch.state.additions;
  assert.equal(branch.title, proposal.title);
  assert.deepEqual(
    branch.branch.impacts.map((p) => p.id),
    ["overview/reply"],
  );
  assert.equal(watch.state.impact.mode, "local");
  assert.deepEqual(
    branch.steps.map((s) => s.refs[0].line),
    [4, 5],
  );
  const atlas = businessAtlas(report, 1, false),
    original = JSON.stringify(atlas);
  const view = withAddition(atlas, branch);
  assert.equal(JSON.stringify(atlas), original);
  assert.equal(view.layers.project.nodes.length, 4);
  assert.equal(view.layers["project/1"].nodes.at(-1).id, branch.id);
  assert.deepEqual(
    view.layers.project.edges.filter((e) => e.integration).map((e) => [e.from, e.to, e.integration]),
    [
      [1, 3, "branch"],
      [3, 2, "impact"],
    ],
  );
  assert.deepEqual(
    view.layers["project/3"].nodes.map((n) => n.evidence[0].revision),
    [2, 2],
  );
  const saved = watch.save(r);
  const restored = new BusinessWatch(() => {}, 1);
  restored.adopt(base, report, saved.notes);
  restored.sync(r, graph().selection);
  assert.equal(restored.state.additions[0].id, branch.id);
  const moved = withinPrice(3);
  restored.sync(moved, graph().selection);
  assert.equal(restored.state.additions[0].entry.revision, 3);
  const undo = revision(4, false);
  restored.sync(undo, graph().selection);
  assert.equal(restored.state.additions.length, 0);
  assert.equal(restored.state.items.length, 0);
});

test("untrusted cached patches cannot attach to unrelated steps or cite lines outside the edit", () => {
  const r = withinPrice(),
    [q] = graph().compare(r).questions;
  for (const patch of [
    { anchor: "overview/reply" },
    { when: "" },
    { steps: [] },
    { steps: [{ ...proposal.patch.steps[0], line: 9 }] },
    { steps: [{ ...proposal.patch.steps[0], line: 0 }] },
    { steps: [{ ...proposal.patch.steps[0], line: 1.5 }] },
    { steps: [{ ...proposal.patch.steps[0], detail: "api_key = value" }] },
  ]) {
    const watch = new BusinessWatch(() => {}, 1);
    watch.adopt(base, report, [
      { hash: q.hash, explanation: { ...proposal, patch: { ...proposal.patch, ...patch } } },
    ]);
    watch.sync(r, graph().selection);
    assert.equal(watch.state.additions.length, 0);
    assert.ok(watch.state.items[0].explanation);
  }
});

test("an unused new helper cannot borrow its neighbour's graph identity", () => {
  const r = revision(2, false);
  r.files[product] += "\ndef helper():\n    return 2\n";
  r.indexes.python.structure.files[0].symbols.push({
    name: "helper",
    kind: "function",
    source: at(product, 8, 2, 9),
  });
  const [q] = graph().compare(r).questions;
  assert.equal(q.graph, undefined);
  assert.equal(JSON.parse(q.input).graph, undefined);
});

test("only a resolved call from the old business connects a new helper in the same file", () => {
  const r = revision(2, false),
    index = r.indexes.python.structure;
  r.files[product] = orders.replace("return 5", "return helper()") + "\ndef helper():\n    return 2\n";
  index.files[0].symbols.push({ name: "helper", kind: "function", source: at(product, 8, 2, 9) });
  const call = { kind: "call", label: "call", source: at(product, 4, 2), target: at(product, 8, 2) };
  index.links.push(call);
  function helper() {
    return graph()
      .compare(r)
      .questions.find((q) => JSON.parse(q.input).after.includes("def helper():"));
  }
  const hit = helper().graph.anchors.find((a) => a.id === proposal.patch.anchor);
  assert.deepEqual(hit.call, call.source);
  assert.equal(hit.ref.revision, 1);
  const note = { ...proposal, patch: { ...proposal.patch, steps: [{ ...proposal.patch.steps[0], line: 3 }] } };
  const watch = new BusinessWatch(() => {}, 1);
  watch.adopt(base, report, [{ hash: helper().hash, explanation: note }]);
  watch.sync(r, graph().selection);
  assert.equal(watch.state.additions[0].entry.line, 9);
  call.flow = { uncertain: true };
  assert.equal(helper().graph, undefined);
  call.unresolved = true;
  delete call.flow;
  assert.equal(helper().graph, undefined);
});

test("a small shared change stays local with a validated branch but cannot hide an entry change", () => {
  const original = revision(1, false),
    r = withinPrice();
  const connect = (s, line) =>
    s.indexes.python.structure.links.push({
      kind: "call",
      label: "call",
      source: at(product, line, s.id),
      target: at(product, 3, s.id),
    });
  connect(original, 6);
  connect(r, 8);
  const baseline = new BusinessBaseline(original, report),
    comparison = baseline.compare(r);
  assert.equal(comparison.state.impact.mode, "overview");
  assert.equal(comparison.state.impact.patchable, true);
  const watch = new BusinessWatch(() => {}, 1);
  watch.adopt(original, report, [{ hash: comparison.questions[0].hash, explanation: proposal }]);
  watch.sync(r, baseline.selection);
  assert.equal(watch.state.impact.mode, "local");
  const changed = withinPrice(3);
  connect(changed, 8);
  changed.indexes.python.structure.entries.push({ kind: "script", title: "direct", source: at(product, 7, 3) });
  watch.sync(changed, baseline.selection);
  assert.equal(watch.state.impact.mode, "overview");
});

test("an independently launched evaluation adds a branch, keeps original paths, and has a conditional bypass", () => {
  const { state, questions } = graph().compare(revision(2));
  assert.equal(questions.length, 0);
  const [flow] = state.additions;
  assert(flow.independent && flow.evaluation);
  assert.deepEqual(
    flow.links.map((l) => [l.rootTitle, l.optional]),
    [
      ["计算金额", false],
      ["报价", true],
    ],
  );
  assert.equal(flow.steps.length, 5);
  assert(flow.steps[3].optional);
  assert(flow.steps.flatMap((s) => s.refs).every((r) => r.revision === 2));
  const atlas = businessAtlas(report, 1, false),
    copy = JSON.stringify(atlas);
  const view = withAddition(atlas, flow);
  assert.equal(JSON.stringify(atlas), copy);
  assert.equal(view.layers["project/1"], atlas.layers["project/1"]);
  assert.equal(view.layers.project.nodes.length, 4);
  assert(view.layers["project/3"].edges.some((e) => e.from === 2 && e.to === 4));
  assert(view.layers.project.edges.filter((e) => e.integration).every((e) => e.from === 3));
  assert.equal(withAddition(atlas, undefined), atlas);
  for (const [width, height] of [
    [900, 780],
    [1100, 485],
  ]) {
    const layout = businessLayout(view.layers.project, width, height);
    assert.equal(layout.nodes.length, 4);
    assert(layout.wires.every((w) => w.x > 0 && w.y > 0 && !w.path.includes("NaN")));
  }
});

test("a reference shared by two rules is not a direct call between those rules", () => {
  const dual = structuredClone(report);
  dual.business.tasks.overview.layer.nodes[2].evidence.push(at(product, 3));
  const [flow] = new BusinessBaseline(base, dual).compare(revision(2)).state.additions;
  const shared = flow.links.filter((l) => l.callee === "price");
  assert.equal(shared.length, 2);
  assert(shared.every((l) => l.direction === "shared"));
  const projection = withAddition(businessAtlas(dual, 1, false), flow);
  assert(projection.layers.project.edges.some((e) => e.integration === "shared" && e.kind === "shared"));
});

test("imports, unreachable helpers, incomplete indexes and explicitly excluded scripts do not create integrations", () => {
  for (const mode of ["import", "unresolved", "orphan", "broken", "unavailable"]) {
    const r = revision(2),
      index = r.indexes.python;
    if (mode === "orphan") index.structure.links = index.structure.links.filter((e) => e.source.line !== 11);
    if (mode === "broken") index.issues.push({ file: extra, line: 1, message: "syntax" });
    if (mode === "unavailable") r.inventory = { unavailable: [extra] };
    for (const edge of index.structure.links.filter((e) => e.source.file === extra && e.target.file === product)) {
      if (mode === "import") edge.kind = "import";
      if (mode === "unresolved") edge.unresolved = true;
    }
    assert.deepEqual(additions(r), [], mode);
  }
  const scoped = { ...report, scope: { ...report.scope, exclude: [extra] } };
  assert.deepEqual(new BusinessBaseline(base, scoped).compare(revision(2)).state.additions, []);
});

test("the old graph survives manual rounds, re-indexing and undo without a model call", () => {
  const watch = new BusinessWatch(() => {
    throw Error("unexpected model request");
  }, 5);
  const scope = graph().selection;
  watch.adopt(base, report);
  const current = revision(2);
  watch.sync(current, scope);
  const id = watch.state.additions[0].id;
  watch.startRound(current);
  watch.sync(current, scope);
  assert.equal(watch.state.round.items.length, 0);
  assert.equal(watch.state.additions[0].id, id);
  const edit = revision(3),
    indexes = edit.indexes;
  edit.indexes = undefined;
  watch.sync(edit, scope);
  assert(watch.state.additions[0].pending);
  edit.indexes = indexes;
  indexes.python.structure.links = indexes.python.structure.links.filter(
    (e) => e.source.file !== extra || e.source.line !== 8,
  );
  watch.sync(edit, scope);
  const [flow] = watch.state.additions;
  assert(!flow.pending);
  assert.equal(flow.id, id);
  assert(!flow.links.some((l) => l.callee === "quote"));
  assert.equal(flow.steps.length, 4);
  watch.sync(revision(4, false), scope);
  assert.equal(watch.state.additions.length, 0);
  assert.equal(watch.state.round.files, 1);
  assert.equal(watch.report, report);
  watch.cancel();
});

test("a newly called product helper is downstream of its original caller, not an extra independent entry", () => {
  const r = revision(2, false),
    helper = "discount.py",
    index = r.indexes.python.structure;
  r.files[helper] = "def discount(): return 1\n";
  r.files[product] = orders.replace("return price()", "return discount()");
  index.files.push({ file: helper, symbols: [{ name: "discount", kind: "function", source: at(helper, 1, 2) }] });
  index.links = [{ kind: "call", label: "call", source: at(product, 2, 2), target: at(helper, 1, 2) }];
  const [flow] = additions(r);
  assert(!flow.evaluation && !flow.independent);
  assert.equal(flow.links[0].direction, "invoked");
  const view = withAddition(businessAtlas(report, 1, false), flow);
  assert(view.layers.project.edges.some((e) => e.from === 0 && e.to === 3 && e.integration === "invoked"));
});

function billing() {
  const r = revision(2, false),
    index = r.indexes.python.structure;
  const files = ["__main__", "preview", "prepare", "rules/limit", "rules/records"].map(
    (f) => "billing/" + f + ".py",
  );
  r.files["billing/__init__.py"] = '"Billing tools"';
  index.files.push({ file: "billing/__init__.py", symbols: [] });
  const body = [
    "return prepare()",
    "return prepare()",
    "limit()\n    return limit()",
    "return records()",
    "return 5",
  ];
  const call = (a, line, b) =>
    index.links.push({ kind: "call", label: "call", source: at(files[a], line, 2), target: at(files[b], 1, 2) });
  files.forEach((file, i) => {
    const name = i < 2 ? "main" : file.split("/").at(-1).slice(0, -3);
    r.files[file] = "def " + name + "():\n    " + body[i] + "\n";
    index.files.push({ file, symbols: [{ name, kind: "function", source: at(file, 1, 2, i === 2 ? 3 : 2) }] });
    if (i >= 2) return;
    r.files[file] += "if __name__ == '__main__':\n    main()\n";
    index.entries.push({ title: "run", kind: "script", source: at(file, 3, 2, 4) });
    call(i, 4, i);
  });
  call(0, 2, 2);
  call(1, 2, 2);
  call(2, 2, 3);
  call(2, 3, 3);
  call(3, 2, 4);
  return r;
}

test("two independent entries form one module with no fabricated business or sequential edges", () => {
  const watch = new BusinessWatch(() => {
    throw Error("unexpected request");
  }, 5);
  const r = billing(),
    scope = graph().selection;
  watch.adopt(base, report);
  watch.sync(r, scope);
  const [flow] = watch.state.additions;
  assert.equal(watch.state.additions.length, 1);
  assert.equal(flow.module.files.length, 6);
  assert.equal(flow.module.entries.length, 2);
  assert.equal(flow.module.calls.length, 5);
  assert.equal(flow.links.length, 0);
  const view = withAddition(businessAtlas(report, 1, false), flow);
  assert.equal(view.layers.project.nodes.length, 4);
  assert.equal(view.layers.project.edges.length, 2);
  const child = view.layers["project/3"];
  assert.equal(child.nodes.length, 5);
  assert.deepEqual(
    child.edges.map((e) => [e.from, e.to, e.evidence.length]),
    [
      [0, 2, 2],
      [1, 2, 2],
      [2, 3, 4],
      [3, 4, 2],
    ],
  );
  watch.startRound(r);
  watch.sync(r, scope);
  assert.equal(watch.state.additions[0].id, flow.id);
  watch.sync(revision(3, false), scope);
  assert.deepEqual(watch.state.additions, []);
  watch.cancel();
});

test("bridges to existing business rules require reachability through the module", () => {
  const r = billing(),
    index = r.indexes.python.structure,
    file = "billing/rules/records.py";
  r.files[file] = "def records():\n    return price()\ndef dormant():\n    return quote()";
  index.files
    .find((f) => f.file === file)
    .symbols.push({ name: "dormant", kind: "function", source: at(file, 3, 2, 4) });
  for (const [line, target] of [
    [2, 3],
    [4, 5],
  ])
    index.links.push({ kind: "call", label: "call", source: at(file, line, 2), target: at(product, target, 2) });
  const [flow] = additions(r);
  assert.deepEqual(
    flow.links.map((l) => [l.rootTitle, l.direction, l.step]),
    [["计算金额", "uses", 4]],
  );
});

test("declared packages survive dynamic dispatch without inventing calls or leaking excluded sources", () => {
  const r = billing();
  for (const e of r.indexes.python.structure.links) if (e.source.file !== e.target.file) e.unresolved = true;
  const [flow] = additions(r);
  assert.equal(flow.module.files.length, 6);
  assert.deepEqual(flow.module.calls, []);
  assert.deepEqual(withAddition(businessAtlas(report, 1, false), flow).layers["project/3"].edges, []);
  const scoped = { ...report, scope: { ...report.scope, exclude: ["billing/"] } };
  assert.deepEqual(new BusinessBaseline(base, scoped).compare(r).state.additions, []);
});

test("the current live index works without a model or historical snapshots and never overlays history", () => {
  const r = billing(),
    model = new ModelAnalysis(undefined, () => {});
  model.latestChanged(r);
  const modules = model.view(r, true).localModules;
  assert.equal(modules.length, 1);
  assert.equal(modules[0].module.localOnly, true);
  assert.equal(moduleAtlas(modules, r.id).layers["project/0"].edges.length, 4);
  assert.equal(model.view(r, false).localModules, undefined);
  model.latestChanged(base);
  assert.deepEqual(model.view(base, true).localModules, []);
  model.stop();
});
