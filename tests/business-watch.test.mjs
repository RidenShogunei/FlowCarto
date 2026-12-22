import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: [
      "modelAnalysis",
      "businessChanges",
      "businessJudgment",
      "businessAtlas",
      "session",
      "workspaceCache",
      "agentSources",
      "changeTopics",
    ]
      .map((id) => 'export * from "./src/' + id + '"')
      .join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  ModelAnalysis,
  BusinessBaseline,
  businessAtlas,
  Session,
  WorkspaceCache,
  topicsFor,
  checkedJudgments,
  reviewChoices,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const file = "order.py",
  other = "requests.py";
const source = "def ship(n):\n    if n < 1: return 'invalid'\n    return deliver(n)\n";
const files = {
  [file]: source,
  [other]: "def buy():\n    return ship(7)\ndef lookup():\n    return status()\n",
  "tests/test_order.py": "def test_buy(): pass\n",
};
const ref = (line, endLine = line, f = file) => ({ file: f, line, endLine, revision: 1 });
const owner = (name, start, end, f = file) => ({ name, kind: "function", source: ref(start, end, f) });
const structure = {
  files: [
    { file, symbols: [owner("ship", 1, 3)] },
    {
      file: other,
      symbols: [owner("buy", 1, 2, other), owner("lookup", 3, 4, other)],
      requests: [
        { title: "POST /orders", line: 1, endLine: 2 },
        { title: "GET /status", line: 3, endLine: 4 },
      ],
    },
  ],
  links: [{ kind: "call", source: ref(2, 2, other), target: ref(1) }],
  entries: [],
};
const base = {
  id: 1,
  status: "ready",
  createdAt: 1,
  files,
  changes: [],
  indexes: { python: { revision: 1, structure, issues: [] } },
};
const node = (id, title, r) => ({ id, title, role: "responsibility", detail: title, evidence: [r], inspect: [] });
const link = (from, to, title, r) => ({ id: from + to, from, to, title, detail: title, evidence: [r] });
const head = {
  layer: {
    nodes: [
      node("order", "下单", ref(1, 1, other)),
      node("status", "查状态", ref(3, 3, other)),
      node("ship", "检查订单", ref(1)),
    ],
    links: [link("order", "ship", "订单", ref(2, 2, other))],
  },
  overview: {
    assignments: [
      { label: "POST /orders", source: ref(1, 1, other), node: "order" },
      { label: "GET /status", source: ref(3, 3, other), node: "status" },
    ],
  },
};
const rules = {
  layer: {
    title: "检查订单",
    nodes: [node("quantity", "检查数量", ref(2)), node("deliver", "发货", ref(3))],
    links: [link("quantity", "deliver", "数量有效", ref(2))],
  },
};
const report = {
  generationId: "original",
  flows: [],
  modules: [],
  scope: { group: "product", include: [], exclude: [], extended: [], files: 2, projectFiles: 3 },
  business: { version: 1, tasks: { overview: head, "overview/ship": rules }, gaps: {}, read: [], omitted: 0 },
};
const saved = { profile: "source-backed-analysis-v1", report };
const rev = (id, amount = 2, extra = {}) => ({
  ...base,
  id,
  indexes: undefined,
  files: { ...files, [file]: source.replace("n < 1", "n < " + amount), ...extra },
});
const start = (t, profile, delay = 12) => {
  const m = new ModelAnalysis(profile, () => {}, undefined, delay);
  m.restore(base, saved);
  m.latestChanged(base);
  m.show(true);
  t.after(() => m.stop());
  return m;
};
const state = (m, r) => m.view(r, true).liveChanges;

function pythonFixture() {
  const session = new Session();
  function capture(text) {
    const sources = { "shop.py": text };
    const { pythonStructure, issues } = JSON.parse(
      execFileSync(process.platform === "win32" ? "python" : "python3", ["-B", "analyzer/analyze.py"], {
        input: JSON.stringify({ files: sources, architectureOnly: true }),
        encoding: "utf8",
      }),
    );
    const r = session.capture(sources);
    session.finishIndex(r, "python", { structure: pythonStructure, issues: issues ?? [] });
    session.finishIndex(r, "script", { structure: { files: [], entries: [], links: [] }, issues: [] });
    return r;
  }
  const baseline = (source, refs) => {
    const r = capture(source);
    const overview = {
      layer: {
        nodes: refs.map(([id, title, line]) => node(id, title, { ...ref(line, line, "shop.py"), revision: r.id })),
        links: [],
      },
      overview: { assignments: [] },
    };
    const b = new BusinessBaseline(r, { ...report, business: { ...report.business, tasks: { overview } } });
    return (text) => b.compare(capture(text), (id) => session.get(id)).state;
  };
  return { capture, baseline };
}

test("known inputs exclude calls individually and the other entrances stay visible", () => {
  const code =
    "def price(n):\n    if n >= 10: return 4\n    return 9\n\ndef fixed():\n    return price(20)\n\ndef checkout():\n    return price(11)\n\ndef dynamic(x):\n    return price(x)\n";
  const run = pythonFixture().baseline(code, [
    ["rule", "折扣", 2],
    ["fixed", "固定套餐", 6],
    ["order", "下单", 9],
    ["cart", "购物车", 12],
  ]);
  const changed = run(code.replace(">= 10", ">= 12"));
  const [item] = changed.items;
  assert.deepEqual(
    item.skipped.map((s) => [s.title, s.site.line]),
    [["固定套餐", 6]],
  );
  assert.match(item.skipped[0].why, /20.*不变/);
  assert.deepEqual(item.possible.map((t) => t.title).sort(), ["下单", "购物车"].sort());
  assert.match(item.possible.find((t) => t.title === "下单").outcome, /11.*返回 4 → 返回 9/);
  assert.equal(changed.impact.mode, "local");
  const mixed = run(code.replace(">= 10", ">= 12").replace("price(20)", "price(5)"));
  assert.ok(!mixed.items.some((i) => i.skipped));
  assert.equal(mixed.impact.mode, "overview");
});

test("compound counts use the right lexical scope, preserve save boundaries and clear after undo", () => {
  const code =
    "def verify(items,enabled):\n    if enabled and len(items) > 1:\n        raise ValueError('size')\n    return 0\n";
  const run = pythonFixture().baseline(code, [["check", "核对件数", 2]]);
  const first = run(code.replace("> 1", "> 2"));
  assert.match(topicsFor(first.items)[0].title, /核对件数 · 至少 2 项 → 至少 3 项/);
  assert.match(first.items[0].fact.effect, /enabled 为真.*数量为 2.*不再进入.*异常/);
  const next = run(code.replace("> 1", "> 3"));
  assert.match(next.items[0].fact.summary, /1 → 3/);
  assert.match(next.items[0].recent.fact.summary, /2 → 3/);
  assert.equal(run(code).items.length, 0);
  const mixed = run(code.replace("enabled and len(items) > 1", "not enabled and len(items) > 3"));
  assert.equal(mixed.items[0].fact, undefined);
  const invalid = run(code.replace("> 1:", "> :"));
  assert.ok(!invalid.items[0].fact);
  assert.equal(invalid.impact.mode, "wait");
});

test("removing an exception and adding a record stay separate facts on a single topic", () => {
  const former = "    if enabled and order.owner != actor.id:\n        raise ValueError('订单归属不一致')\n";
  const added = '    if actor and order.owner != actor.id:\n        log["owner_changed"] = True\n';
  const original =
    "def place(order, actor, enabled):\n" +
    former +
    "    return order\n\ndef audit(order, actor, log):\n    return log\n";
  const run = pythonFixture().baseline(original, [
    ["check", "校验归属", 2],
    ["log", "写入记录", 6],
  ]);
  const state = run(original.replace(former, "").replace("    return log", added + "    return log"));
  const topics = topicsFor(state.items);
  assert.equal(topics.length, 1);
  assert.deepEqual(
    state.items.map((i) => i.fact.label),
    ["移除拦截", "新增记录"],
  );
  assert.match(state.items[0].fact.effect, /此处不再抛出异常.*其他分支/);
  assert.match(state.items[1].fact.effect, /记录 owner_changed/);
  assert.equal(state.impact.mode, "local");
});

test("a saved Python fee threshold reaches cart and checkout, but not the catalog in the same file", () => {
  // Seed only the accepted business labels. Use the real analyzer and revision indexes.
  const shop = `from fastapi import FastAPI
app=FastAPI()

def fee(amount):
    if amount >= 99:
        return 0
    return 8

@app.get("/cart")
def cart(amount):
    return fee(amount) == 0

@app.post("/checkout")
def checkout(amount):
    return amount+fee(amount)

@app.get("/catalog")
def catalog():
    return 109
`;
  const { capture } = pythonFixture();
  const before = capture(shop);
  const at = (line) => ({ file: "shop.py", line, endLine: line, revision: before.id });
  const overview = {
    layer: {
      nodes: [
        node("cart", "购物车提示", at(11)),
        node("checkout", "结算", at(15)),
        node("catalog", "商品目录", at(19)),
        node("fee", "计算运费", at(5)),
      ],
      links: [link("cart", "fee", "提示", at(11)), link("checkout", "fee", "运费", at(15))],
    },
    overview: {
      assignments: [
        ["cart", 10],
        ["checkout", 14],
        ["catalog", 18],
      ].map(([id, line]) => ({ node: id, label: id, source: at(line) })),
    },
  };
  const baseline = new BusinessBaseline(before, {
    ...report,
    scope: { ...report.scope, files: 1, projectFiles: 1 },
    business: { ...report.business, tasks: { overview } },
  });
  const changed = baseline.compare(capture(shop.replace(">= 99", ">= 129"))).state;
  assert.equal(changed.items.length, 1);
  const [edit] = changed.items;
  assert.deepEqual(
    edit.direct.map((n) => n.id),
    ["overview/fee"],
  );
  assert.deepEqual(edit.possible.map((n) => n.id).sort(), ["overview/cart", "overview/checkout"]);
  assert.match(edit.oldText, />= 99/);
  assert.match(edit.newText, />= 129/);
  assert.equal(changed.impact.mode, "local");
  assert.equal(edit.fact.summary, "amount >= 99 → 129");
  assert.match(edit.fact.effect, /99 ≤ amount < 129.*返回 0 → 返回 8/);
  assert.ok(edit.possible.every((t) => t.site?.revision === before.id));
  assert.deepEqual(baseline.compare(capture(shop)).state.items, []);
});

test("paired facts select the common business parent, not a sibling or the most recent file", () => {
  const target = (id) => ({ id: "overview/order/" + id, title: id, candidate: true, gap: 1 });
  const shared = { ...target("plan"), candidate: false, site: ref(5) };
  const change = {
    topic: "plan",
    direct: [],
    touched: 4,
    headline: "",
    fact: { predicate: "x != y", summary: "比较" },
  };
  const group = [
    { ...change, possible: [target("plan/a"), shared] },
    { ...change, possible: [target("plan/b"), target("plan")] },
  ];
  assert.equal(topicsFor(group)[0].anchor.id, shared.id);
  group[0].touched = 3;
  assert.equal(topicsFor(group, true)[0].items.length, 1);
});

test("one shared rule reaching two verified entries merits a new overview, an unrelated entry does not", () => {
  const shared = structuredClone(base);
  shared.indexes.python.structure.links.push({ kind: "call", source: ref(4, 4, other), target: ref(1) });
  for (const [original, mode] of [
    [base, "local"],
    [shared, "overview"],
  ]) {
    const b = new BusinessBaseline(original, report);
    const update = { ...rev(2), indexes: original.indexes };
    const impact = b.compare(update).state.impact;
    assert.equal(impact.mode, mode, impact.reason);
    const insert = (text) =>
      b.compare({ ...update, id: 5, files: { ...files, [file]: source.replace("    if", text + "\n    if") } })
        .state;
    assert.equal(insert("    if n > 100: return 'denied'").impact.mode, mode);
    assert.equal(insert("    # new note").impact.mode, "local");
    assert.equal(b.compare({ ...update, id: 3, files }).state.impact.mode, "local");
  }
});

test("many exact relocations cost no overview, but widespread edits and a deleted entry do", () => {
  const before = { ...base, files: { ...files } };
  const moved = { ...base, id: 2, files: { ...files } };
  const rewrite = { ...base, id: 3, files: { ...files } };
  for (let i = 0; i < 100; i++) {
    const name = "a/" + i + ".py",
      body = "def f" + i + "(): return " + i + "\n";
    before.files[name] = body;
    moved.files["b/" + i + ".py"] = body;
    rewrite.files[name] = body.replace("return ", "return 2 * ");
  }
  const map = new BusinessBaseline(before, report);
  assert.equal(map.compare(moved).state.impact.mode, "local");
  assert.equal(map.compare(rewrite).state.impact.mode, "overview");
  const fewer = structuredClone(before);
  fewer.id = 4;
  fewer.indexes.python.structure.files[1].requests.pop();
  fewer.files[other] = fewer.files[other].split("def lookup")[0];
  assert.equal(map.compare(fewer).state.impact.mode, "overview");
  fewer.inventory = { unavailable: [file] };
  assert.equal(map.compare(fewer).state.impact.mode, "wait");
});
async function until(fn) {
  for (let i = 0; i < 300; i++) {
    if (fn()) return;
    await wait(12);
  }
  assert.fail("no local review state received");
}
async function server(t, mode = "ok") {
  const requests = [],
    answers = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    const input = JSON.parse(body.messages.at(-1).content);
    function reply() {
      if (mode === "invalid") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
        return;
      }
      const items = input.map((q) => ({
        id: q.id,
        what: q.after.join(" "),
        risk: "边界订单或受影响",
        parent: mode === "suggest" ? "overview/ship" : "overview/fake",
        added: mode === "suggest",
        judgments:
          mode === "classify"
            ? [
                ...(q.review ?? [])
                  .filter((x) => x.role === "effect")
                  .map((x) => ({
                    id: x.id,
                    status: "conditional",
                    line: 1,
                    when: "订单数量为一",
                    reason: "下单时提前返回无效订单",
                  })),
                { id: "overview/fake", status: "conditional", line: 1, when: "不应采纳", reason: "没有证据" },
              ]
            : undefined,
        title: "新增订单校验",
      }));
      if (mode === "partial" && requests.length === 1) items.splice(1, 2);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: JSON.stringify({ items }) }, finish_reason: "stop" }],
        }),
      );
    }
    if (mode === "hold") answers.push(reply);
    else reply();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    requests,
    answers,
    profile: { model: "test", key: "", endpoint: "http://127.0.0.1:" + server.address().port + "/v1" },
  };
}

test("edits pin the original graph, precise rule, caller, branch and old/new coordinates, independently of the model", (t) => {
  const m = start(t, undefined);
  const r = rev(2, 3, { [file]: "# shift\n" + source.replace("< 1", "< 3") });
  m.latestChanged(r);
  const view = m.view(r, true),
    live = view.liveChanges;
  assert.equal(view.running, null);
  assert.equal(view.report, undefined);
  assert.equal(view.fallback.report.generationId, "original");
  assert.equal(businessAtlas(view.fallback.report, 1, false).layers["project/2"].nodes[0].title, "检查数量");
  const h = live.items.find((x) => x.direct.length);
  assert.deepEqual(
    h.direct.map((t) => t.id),
    ["overview/ship/quantity"],
  );
  assert.equal(h.before.line, 2);
  assert.equal(h.before.revision, 1);
  assert.equal(h.after.line, 3);
  assert.equal(h.after.revision, 2);
  assert.deepEqual(new Set(h.possible.map((t) => t.title)), new Set(["下单", "发货"]));
  assert.match(h.possible.find((t) => t.title === "下单").why, /POST/);
  assert.equal(m.view(r, false).liveChanges, undefined);
  const back = rev(3, 1);
  m.latestChanged(back);
  assert.equal(state(m, back).items.length, 0);
  assert.equal(head.layer.nodes[0].evidence[0].revision, 1);
});

test("adding a module, deleting a rule and an unreadable file cannot invent a code or graph match", () => {
  const graph = new BusinessBaseline(base, report);
  const added = graph.compare(rev(2, 1, { "other.py": "def other(): return 10" }));
  assert.equal(added.state.items[0].kind, "added");
  assert.equal(added.state.items[0].direct.length, 0);
  assert.equal(added.questions.length, 1);
  assert.equal(added.state.items[0].possible.length, 0);
  const gone = rev(3);
  delete gone.files[file];
  const deletion = graph.compare(gone);
  assert.equal(deletion.state.items[0].kind, "removed");
  assert.equal(deletion.state.items[0].after, undefined);
  const gap = graph.compare({ ...gone, inventory: { unavailable: [file] } });
  assert.equal(gap.state.items[0].kind, "unavailable");
  assert.equal(gap.questions.length, 0);
});

test("excluded files, default test sources and sensitive lines never enter automatic review", () => {
  const graph = new BusinessBaseline(base, report);
  const testEdit = rev(3, 1, { "tests/test_order.py": "def test_buy(): fail()" });
  assert.equal(graph.compare(testEdit).state.files, 0);
  const filtered = new BusinessBaseline(base, { ...report, scope: { ...report.scope, exclude: [file] } });
  assert.equal(filtered.compare(rev(2)).state.items.length, 0);
  const secret = graph.compare(rev(4, 1, { [file]: source.replace("n < 1", "api_key == 'test-secret'") }));
  assert.equal(secret.questions.length, 0);
  assert.doesNotMatch(JSON.stringify(secret.state), /test-secret/);
});

test("suggested parents stay tentative and the model cannot create a node or point outside the offered list", async (t) => {
  for (const mode of ["suggest", "ok"]) {
    const { profile, requests } = await server(t, mode);
    const m = start(t, profile);
    m.follow(true, m.view(base).target, "business");
    const r = rev(2, 1, { "new.py": "def check_extra(): return 4" });
    m.latestChanged(r);
    await until(() => state(m, r).status === "done");
    assert.equal(requests.length, 1);
    const [topic] = topicsFor(state(m, r).items);
    assert.equal(topic.direct.length, 0);
    assert.equal(topic.anchor?.id, mode === "suggest" ? "overview/ship" : undefined);
    assert.equal(head.layer.nodes.length, 3);
    assert.equal(topic.status, "新增规则 · 待确认");
  }
});

test("saved activity follows line moves, compares the last edit with its actual parent and restores from history", () => {
  const s = new Session(),
    inventory = { unavailable: [], gitFiltered: false, excluded: 0, byteLimitReached: false };
  const first = s.capture(files, inventory, undefined, { id: 1, createdAt: 1 });
  first.indexes = base.indexes;
  const graph = new BusinessBaseline(first, report);
  const r2 = s.capture(rev(2, 3).files, inventory);
  const r3 = s.capture(rev(3, 7).files, inventory);
  const history = (id) => s.get(id);
  const old = graph.compare(r3, history).state.items[0];
  assert.equal(old.recent.base, r2.id);
  assert.match(old.recent.oldText, /n < 3/);
  assert.match(old.oldText, /n < 1/);
  const r4 = s.capture({ ...r3.files, [file]: "# shift\n" + r3.files[file] }, inventory);
  const next = graph.compare(r4, history).state.items;
  assert.equal(next.find((x) => x.key === old.key).touched, 3);
  assert.match(old.reviewVersion, /^[a-f0-9]{20}$/);
  assert.equal(next.find((x) => x.key === old.key).reviewVersion, old.reviewVersion);
  assert.notEqual(graph.compare(r2, history).state.items[0].reviewVersion, old.reviewVersion);
  assert.equal(topicsFor(next, true).length, 1);
  assert.equal(topicsFor(next, true)[0].items[0].after.line, 1);
  assert.equal(topicsFor(next).length, 2);
  const back = s.capture(files, inventory);
  assert.equal(topicsFor(graph.compare(back, history).state.items).length, 0);
});

test("constants, function assignment and referenced schema changes can lead to separate substantiated candidates", () => {
  const source = [
    "PROMPT = (",
    '    "包装重量使用克"',
    ")",
    "def render():",
    "    return PROMPT",
    "def by_weight():",
    '    return "包装重量使用克"',
    "def dispatch():",
    "    kind, run = 1, by_weight",
    "    return run()",
    'PATH = "fields.json"',
    "def validate(field):",
    '    return field.get("unit")',
  ].join("\n");
  const json = JSON.stringify({ weight: { label: "包装重量", unit: "g", internal: "excluded-value" } }, null, 2);
  const data = { [file]: source, "fields.json": json, "other.json": json };
  const index = {
    files: [
      {
        file,
        symbols: [
          owner("render", 4, 5),
          owner("by_weight", 6, 7),
          owner("dispatch", 8, 10),
          owner("validate", 12, 13),
        ],
      },
    ],
    links: [],
    entries: [],
  };
  const original = { ...base, files: data, indexes: { python: { revision: 1, structure: index, issues: [] } } };
  const spec = {
    ...report,
    business: {
      ...report.business,
      tasks: {
        overview: {
          layer: {
            links: [],
            nodes: [
              node("prompt", "解释包装单位", ref(4)),
              node("choose", "选择计费方式", ref(8)),
              node("quantity", "校验重量", ref(12)),
            ],
          },
        },
      },
    },
  };
  const graph = new BusinessBaseline(original, spec);
  const update = {
    ...original,
    id: 2,
    files: {
      [file]: source.replaceAll("使用克", "使用千克"),
      "fields.json": json.replace('"g"', '"kg"'),
      "other.json": json.replace('"g"', '"kg"'),
    },
  };
  const { state, questions } = graph.compare(update);
  assert.equal(questions.length, 2);
  assert.doesNotMatch(JSON.stringify({ state, questions }), /excluded-value|other\.json/);
  assert.equal(state.items.length, 3);
  const groups = topicsFor(state.items);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].title, "包装重量单位改为千克");
  assert.equal(groups[0].direct.length, 0);
  assert.deepEqual(
    new Set(groups[0].possible.map((t) => t.id)),
    new Set(["overview/prompt", "overview/choose", "overview/quantity"]),
  );
  const edits = state.items.filter((i) => i.file === file);
  assert.match(edits[0].possible[0].why, /PROMPT/);
  assert.match(edits[1].possible[0].why, /run\(\)/);
  const scoped = new BusinessBaseline(original, { ...spec, scope: { ...spec.scope, exclude: [file] } });
  assert.equal(scoped.compare(update).state.items.length, 0);
});

test("grouping uses shared field or call evidence and leaves simultaneous unrelated edits separate", () => {
  const extra = {
    "orders.py": 'if order.output_mode == "members":\n    show("类型：去重客户名单（按客户号）")',
    "api.py": 'output_mode: Literal["members", "total"]',
    "time.py": "def period_bounds():\n    # 并列日期共享时间段；其他日期不变\n    return 2",
    "policy.py": "periods = period_bounds()",
  };
  const items = new BusinessBaseline(base, report).compare(rev(2, 1, extra)).state.items;
  const groups = topicsFor(items);
  assert.equal(groups.length, 2);
  assert.equal(groups.find((t) => t.title === "去重客户名单").items.length, 2);
  assert.equal(groups.find((t) => t.title === "并列日期共享时间段").items.length, 2);
});

test("a local reply classifies a real caller, rejects invented effects and restores without another request", async (t) => {
  const { profile, requests } = await server(t, "classify");
  const m = start(t, profile);
  const next = rev(2);
  m.follow(true, m.view(base).target, "business");
  m.latestChanged(next);
  await until(() => state(m, next).status === "done");
  const item = state(m, next).items[0];
  assert.equal(requests.length, 1);
  assert.deepEqual(
    item.explanation.judgments.map((t) => t.id),
    ["overview/order"],
  );
  assert.equal(item.explanation.judgments[0].when, "订单数量为一");
  assert.equal(item.direct[0].id, "overview/ship/quantity");
  const snapshot = JSON.parse(JSON.stringify(m.snapshot(next)));
  const restored = new ModelAnalysis(undefined, () => {});
  t.after(() => restored.stop());
  restored.restore(next, snapshot, base);
  restored.latestChanged(next);
  assert.deepEqual(state(restored, next).items[0].explanation.judgments, item.explanation.judgments);
});

test("a file and a guessed neighbour cannot support effects, and model evidence has to exist in this diff", () => {
  const item = {
    direct: [],
    possible: [
      { id: "o/root", title: "模块", why: "所属模块，具体规则待核对", candidate: true },
      { id: "o/root/step", title: "计价", why: "同一函数内的邻近规则", candidate: true, gap: 4 },
      { id: "o/peer", title: "结算", why: "上游调用", site: ref(12) },
      { id: "o/next", title: "发货", why: "下游分支" },
    ],
  };
  const input = { review: reviewChoices(item), before: ["old"], after: ["new", "  "] };
  assert.deepEqual(
    input.review.map((x) => x.id),
    ["o/root/step", "o/peer"],
  );
  const a = { id: "o/root/step", status: "step", line: 1, reason: "调整计价门槛" };
  const b = { id: "o/peer", status: "conditional", line: 1, when: "金额达到门槛", reason: "改变实际折扣" };
  assert.equal(checkedJudgments(input, [a, b]).length, 2);
  assert.equal(checkedJudgments(input, [a, a, { ...b, when: "" }]), undefined);
  assert.equal(
    checkedJudgments(input, [
      { ...a, line: 2 },
      { ...b, line: 3 },
    ]),
    undefined,
  );
  assert.equal(
    checkedJudgments(input, [
      { ...a, status: "conditional", when: "任意条件" },
      { ...b, status: "step" },
    ]),
    undefined,
  );
  assert.equal(checkedJudgments(input, [{ ...b, status: "excluded" }])[0].title, "结算");
  assert.equal(checkedJudgments({ ...input, review: [] }, [a, b]), undefined);
});

test("automatic saves debounce and request only the local diff, never a global generation", async (t) => {
  const { profile, requests } = await server(t);
  const m = start(t, profile, 35);
  const a = rev(2),
    b = rev(3, 9);
  m.latestChanged(a);
  await wait(55);
  assert.equal(requests.length, 0);
  m.follow(true, m.view(a).target, "business");
  m.latestChanged(b);
  await until(() => state(m, b).status === "done");
  assert.equal(requests.length, 1);
  const message = requests[0].messages.at(-1).content;
  assert.match(message, /n < 9/);
  assert.doesNotMatch(message, /n < 2|def lookup|GET \/status|"entries"|test_buy/);
  assert.equal(m.view(b, true).running, null);
  assert.equal(m.view(b, true).draft, undefined);
  const data = JSON.parse(JSON.stringify(m.snapshot(b)));
  assert(data.baseline && !data.report && !data.agent);
  const m2 = new ModelAnalysis(undefined, () => {});
  m2.restore(b, data, base);
  m2.latestChanged(b);
  assert.match(state(m2, b).items[0].explanation.what, /n < 9/);
  m2.stop();
  const c = rev(4, 9, { "tests/test_order.py": "def test_buy(): return 3" });
  m.latestChanged(c);
  await wait(85);
  assert.equal(requests.length, 1);
});

test("an out-of-date answer cannot land on another revision and unrelated saves do not starve a live request", async (t) => {
  const { profile, requests, answers } = await server(t, "hold");
  const m = start(t, profile);
  m.follow(true, m.view(base).target, "business");
  const a = rev(2),
    b = rev(3, 6);
  m.latestChanged(a);
  await until(() => answers.length === 1);
  m.latestChanged(b);
  await wait(45);
  assert.equal(requests.length, 1);
  assert.equal(state(m, b).progress.superseded, 1);
  assert.equal(state(m, b).progress.queued, 1);
  answers[0]();
  await until(() => answers.length === 2);
  const c = rev(4, 6, { "tests/test_order.py": "def test_buy(): return 0" });
  m.latestChanged(c);
  await wait(55);
  assert.equal(requests.length, 2);
  assert.equal(state(m, c).items[0].explanation, undefined);
  answers[1]();
  await until(() => state(m, c).status === "done");
  assert.match(state(m, c).items[0].explanation.what, /n < 6/);
  assert.equal(state(m, c).revision, 4);
});

test("a hot file coalesces behind earlier queued work, including when the whole active batch is stale", async (t) => {
  const { profile, requests, answers } = await server(t, "hold");
  const m = start(t, profile, 5);
  m.follow(true, 0, "business");
  m.latestChanged(rev(2));
  await until(() => answers.length === 1);
  const extra = {};
  let current;
  for (let i = 0; i < 9; i++) {
    extra["fees" + i + ".py"] = "def price(): return " + i;
    current = rev(i + 3, i + 3, extra);
    m.latestChanged(current);
  }
  await wait(35);
  assert.equal(requests.length, 1);
  assert.equal(state(m, current).progress.queued, 10);
  answers[0]();
  await until(() => answers.length === 2);
  const rows = (i) => JSON.parse(requests[i].messages.at(-1).content);
  assert.deepEqual(
    rows(1).map((q) => q.file),
    Array.from({ length: 6 }, (_, i) => "fees" + i + ".py"),
  );
  assert.equal(state(m, current).progress.active.length, 6);
  assert.equal(state(m, current).progress.queued, 4);
  assert.ok(state(m, current).progress.lastBatch);
  answers[1]();
  await until(() => answers.length === 3);
  assert.equal(rows(2).length, 4);
  assert.match(
    rows(2)
      .find((q) => q.file === file)
      .after.join(" "),
    /n < 11/,
  );
  answers[2]();
  await until(() => state(m, current).status === "done");
  assert.equal(state(m, current).progress.done, 10);
  assert.equal(state(m, current).progress.queued, 0);
  assert.match(state(m, current).items.find((i) => i.file === file).explanation.what, /n < 11/);
});

test("a wholly stale request cannot hold the queue until the provider deadline", async (t) => {
  const { profile, answers, requests } = await server(t, "hold");
  const m = start(t, profile, 5);
  m.follow(true, 0, "business");
  m.latestChanged(rev(2));
  await until(() => answers.length === 1);
  for (let i = 3; i <= 9; i++) m.latestChanged(rev(i, i));
  const last = rev(10, 10);
  m.latestChanged(last);
  assert.equal(state(m, last).progress.queued, 1);
  await until(() => answers.length === 2);
  assert.match(requests[1].messages.at(-1).content, /n < 10/);
  answers[1]();
  await until(() => state(m, last).status === "done");
  answers[0]();
  await wait(40);
  assert.equal(requests.length, 2);
  assert.match(state(m, last).items[0].explanation.what, /n < 10/);
});

test("undo removes queued work and a manual round boundary discards any late reply", async (t) => {
  const { profile, requests, answers } = await server(t, "hold");
  const m = start(t, profile, 5);
  m.follow(true, 0, "business");
  m.latestChanged(rev(2));
  await until(() => answers.length === 1);
  m.latestChanged(rev(3, 2, { [other]: files[other].replace("ship(7)", "ship(4)") }));
  const latest = rev(4);
  m.latestChanged(latest);
  assert.equal(state(m, latest).progress.queued, 0);
  m.startChangeRound(latest);
  answers[0]();
  await wait(45);
  assert.equal(requests.length, 1);
  assert.equal(state(m, latest).round.items.length, 0);
  assert.equal(state(m, latest).items[0].explanation, undefined);
});

test("provider failures retain local changes, disabling review makes no further requests", async (t) => {
  const { profile, requests } = await server(t, "invalid");
  const m = start(t, profile);
  m.follow(true, 0, "business");
  const a = rev(2);
  m.latestChanged(a);
  await until(() => state(m, a).status === "failed");
  assert.match(state(m, a).items[0].newText, /n < 2/);
  assert.equal(m.view(a, true).fallback.revision, 1);
  m.follow(false, 0, "business");
  const b = rev(3, 7);
  m.latestChanged(b);
  await wait(55);
  assert.equal(requests.length, 1);
  assert.equal(state(m, b).status, undefined);
});

test("closed-editor edits only restore the old business graph as a reference, never as a fresh report", async (t) => {
  const fs = await import("node:fs/promises"),
    os = await import("node:os"),
    path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "workbench-watch-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new WorkspaceCache(path.join(dir, "cache"), () => 16 * 1024 * 1024, { record() {} });
  const inventory = { unavailable: [], gitFiltered: false, excluded: 0, byteLimitReached: false };
  const git = { kind: "none" };
  const session = new Session();
  const r = session.capture(files, inventory, git, { id: 1, createdAt: 1 });
  session.finishIndex(r, "python", { structure, issues: [] });
  session.finishIndex(r, "script", { structure: { files: [], links: [], entries: [] }, issues: [] });
  session.finish(r.id, { issues: [], files: 3 });
  store.remember(r, report, () => saved, session.historySnapshot());
  await store.flush();
  const next = rev(2);
  const loaded = await store.restore(next.files, inventory, git, true);
  assert.equal(loaded?.model?.baseline?.revision, 1);
  assert.equal(loaded.model.report, undefined);
  assert.equal(loaded.model.agent, undefined);
});

test("a manual boundary survives restore, further saves and a revert relative to the original report", (t) => {
  const session = new Session(),
    at = (id) => session.get(id);
  const original = session.capture(files, undefined, undefined, { id: 1, createdAt: 1 });
  original.indexes = base.indexes;
  const model = () => new ModelAnalysis(undefined, () => {}, undefined, 12, at);
  const m = model(),
    restored = model();
  t.after(() => {
    m.stop();
    restored.stop();
  });
  m.restore(original, saved);
  m.latestChanged(original);
  const two = session.capture(rev(2, 3).files);
  m.latestChanged(two);
  const three = session.capture({ ...two.files, [other]: files[other].replace("ship(7)", "ship(4)") });
  m.latestChanged(three);
  assert.equal(state(m, three).files, 2);
  assert.equal(state(m, three).round, undefined);
  m.startChangeRound(three);
  assert.equal(state(m, three).round.files, 0);
  assert.equal(state(m, three).files, 2);
  const four = session.capture({ ...three.files, [file]: source });
  m.latestChanged(four);
  const data = JSON.parse(JSON.stringify(m.snapshot(four)));
  assert.equal(data.baseline.round, three.id);
  restored.restore(four, data, original);
  restored.latestChanged(four);
  const view = state(restored, four);
  assert.equal(view.base, 1);
  assert.equal(view.items[0].file, other);
  assert.equal(view.round.base, three.id);
  assert.equal(view.round.files, 1);
  assert.match(view.round.items[0].oldText, /n < 3/);
  assert.match(view.round.items[0].newText, /n < 1/);
  const five = session.capture(files);
  restored.latestChanged(five);
  assert.equal(state(restored, five).files, 0);
  assert.equal(state(restored, five).round.files, 2);
});

test("an auxiliary evaluation entry respects product scope and can be reviewed separately from product code", () => {
  const file = "evals/quality_benchmark.py";
  const content =
    "from order import ship\ncases = load_cases()\nif __name__ == '__main__':\n    compare(ship(5), cases)\n" +
    "# case\n".repeat(120);
  const r = rev(2, 1, { [file]: content });
  const result = new BusinessBaseline(base, report).compare(r);
  assert.equal(result.questions.length, report.scope.group === "all" ? 1 : 0);
  const questions = new BusinessBaseline(base, report).compare(r, undefined, base, true).questions;
  assert.equal(questions.length, 1);
  assert.equal(JSON.parse(questions[0].input).auxiliary, "evaluation");
  assert.equal(questions[0].graph, undefined);
  const all = new BusinessBaseline(base, { ...report, scope: { ...report.scope, group: "all" } }).compare(r);
  assert.equal(JSON.parse(all.questions[0].input).auxiliary, "evaluation");
  const [item] = result.state.items;
  assert.equal(item.attachment.type, "evaluation");
  assert(item.attachment.external);
  assert(item.attachment.consumes.includes("ship"));
  assert.match(topicsFor([item])[0].title, /独立评测脚本/);
  assert.equal(
    new BusinessBaseline(base, { ...report, scope: { ...report.scope, exclude: [file] } }).compare(r).state.files,
    0,
  );
  const weak = new BusinessBaseline(base, report).compare(rev(3, 1, { [file]: "def create(): return 1\n" }));
  assert(!weak.state.items[0]?.attachment);
});

test("a long ordinary source diff uses bounded identifiers without string literals", () => {
  const content = "def refresh():\n    return calculate('do not copy this literal')\n" + "# comment\n".repeat(50);
  const result = new BusinessBaseline(base, report).compare(rev(2, 1, { "refresh.py": content }));
  assert.equal(result.questions.length, 1);
  const q = JSON.parse(result.questions[0].input);
  assert(q.outline);
  assert.deepEqual(q.after, ["def refresh", "call calculate"]);
  assert.deepEqual(q.context, []);
  assert.doesNotMatch(result.questions[0].input, /literal|comment/);
});

test("index completion on the same revision refreshes additions and removals without a new save", (t) => {
  const m = start(t, undefined);
  const r = rev(2, 1, { [other]: files[other].replace("ship(7)", "lookup()") });
  m.latestChanged(r);
  assert.equal(state(m, r).index, "building");
  assert.deepEqual(state(m, r).items[0].connections, []);
  const updated = structure.files.map((f) => ({
    ...f,
    symbols: f.symbols.map((s) => ({ ...s, source: { ...s.source, revision: 2 } })),
  }));
  r.indexes = {
    python: {
      revision: 2,
      structure: {
        ...structure,
        files: updated,
        links: [
          {
            kind: "call",
            source: { ...ref(2, 2, other), revision: 2 },
            target: { ...ref(3, 3, other), revision: 2 },
          },
        ],
      },
      issues: [],
    },
    http: { revision: 2, structure: { files: [], entries: [], links: [] }, issues: [] },
  };
  m.indexed(r);
  const live = state(m, r);
  assert.equal(live.index, "ready");
  assert.deepEqual(
    live.items[0].connections.map((c) => [c.action, c.callee]),
    [
      ["removed", "ship"],
      ["added", "lookup"],
    ],
  );
});

test("a second file saved in flight preserves the first result and only queues the remaining change", async (t) => {
  const { profile, requests, answers } = await server(t, "hold");
  const m = start(t, profile);
  m.follow(true, m.view(base).target, "business");
  const a = rev(2, 5);
  m.latestChanged(a);
  await until(() => answers.length === 1);
  const b = rev(3, 5, { [other]: files[other].replace("ship(7)", "ship(4)") });
  m.latestChanged(b);
  await wait(45);
  assert.equal(requests.length, 1);
  assert.equal(state(m, b).progress.active.length, 1);
  answers[0]();
  await until(() => answers.length === 2);
  const batch = JSON.parse(requests[1].messages.at(-1).content);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].file, other);
  answers[1]();
  await until(() => state(m, b).status === "done");
  assert.equal(state(m, b).progress.done, 2);
  assert(state(m, b).items.every((i) => i.explanation));
});

const manyEdits = (n) =>
  rev(
    2,
    1,
    Object.fromEntries(
      Array.from({ length: n }, (_, i) => ["shipping/" + i + ".py", "def quote_" + i + "(): return " + i + "\n"]),
    ),
  );
const inputs = (requests) => requests.map((r) => JSON.parse(r.messages.at(-1).content).map((q) => q.id));

test("review automatically drains more than 180 changes and never evicts active notes above 360", async (t) => {
  const { profile, requests } = await server(t);
  const m = start(t, profile, 1),
    r = manyEdits(367);
  m.follow(true, 0, "business");
  m.latestChanged(r);
  await until(() => state(m, r).progress.done === 367 || requests.length > 62);
  const batches = inputs(requests);
  assert.deepEqual(
    batches.map((a) => a.length),
    [...Array(61).fill(6), 1],
  );
  assert.equal(new Set(batches.flat()).size, 367);
  assert.equal(state(m, r).status, "done");
  assert.equal(state(m, r).progress.total, 367);
  assert.ok(state(m, r).items.every((item) => item.explanation));
});

test("partial replies do not block later batches and only missing rows are retried", async (t) => {
  const { profile, requests } = await server(t, "partial");
  const m = start(t, profile),
    r = manyEdits(25);
  m.follow(true, 0, "business");
  m.latestChanged(r);
  await until(() => state(m, r).status === "done");
  const batches = inputs(requests);
  assert.deepEqual(
    batches.map((a) => a.length),
    [6, 6, 6, 6, 1, 2],
  );
  assert.equal(new Set(batches.slice(0, -1).flat()).size, 25);
  assert.deepEqual(batches.at(-1), batches[0].slice(1, 3));
  assert.equal(state(m, r).progress.done, 25);
});

test("ordinary token variables and authorization tests are analysed; credential handling is per review", () => {
  const graph = new BusinessBaseline(base, report);
  const sample =
    "def authorize(key, token):\n    return lookup(key=key, token=token)\n# https://docs.example.com\napi_key = 'fixture-secret'\n";
  const edit = rev(7, 1, { "new_rules.py": sample });
  const ordinary = graph.compare(edit);
  const input = JSON.stringify(ordinary.questions);
  assert.match(input, /lookup/);
  assert.doesNotMatch(input, /fixture-secret/);
  assert.match(JSON.stringify(graph.compare(edit, undefined, base, true).questions), /fixture-secret/);
  assert.doesNotMatch(JSON.stringify(graph.compare(edit).questions), /fixture-secret/);
});
