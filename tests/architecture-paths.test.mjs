import test from "node:test";
import assert from "node:assert/strict";
import { responsibilityMap, readableSummary } from "../src/responsibilityMap.ts";
import { architecturePaths, changeText, changedCalls } from "../src/architecturePaths.ts";
import { scriptStructure } from "../src/scriptStructure.ts";
import { Session } from "../src/session.ts";
import { emptyStructure } from "../src/liveArchitecture.ts";

test("a ternary threshold records both outcomes and rejects a simultaneous outcome edit", () => {
  const get = (limit, fee) =>
    scriptStructure(
      {
        "shipping.js": "export function shippingFee(amount) { return amount >= " + limit + " ? 0 : " + fee + "; }",
      },
      {},
    ).files[0].procedures[0].facts;
  const first = get(99, 8),
    next = get(129, 8);
  assert.equal(first.rule.kind, "guard");
  assert.equal(first.rule.effect, "返回 0");
  assert.equal(first.rule.otherwise, "返回 8");
  assert.equal(next.rule.value, "129");
  assert.equal(first.mask, next.mask);
  assert.notEqual(next.mask, get(129, 9).mask);
});

const server = "app/server.py",
  task = "shop/order.py",
  cache = "lib/cache.py";
const ref = (file, line, endLine = line) => ({ file, line, endLine, revision: 1 });
const proc = (name, line, endLine, output) => ({ name, line, endLine, output });
const call = (a, x, b, y) => ({ kind: "call", label: "call", source: ref(a, x), target: ref(b, y) });
const f = (file, procedures) => ({ file, language: "Python", procedures, symbols: [] });
const edit = (file, line) => ({
  file,
  kind: "edited",
  ranges: [{ oldStart: line, oldLength: 1, newStart: line, newLength: 2 }],
});
function snapshot() {
  const handler = f(server, [proc("do_POST", 2, 16), proc("reply", 17, 19, "JSON 响应")]);
  handler.requests = [
    { title: "POST /create", line: 3, endLine: 6, handler: 2 },
    { title: "POST /api/create", line: 3, endLine: 6, handler: 2 },
    { title: "POST /cancel", line: 7, endLine: 10, handler: 2 },
  ];
  return {
    revision: 1,
    files: [handler, f(task, [proc("create", 1, 5), proc("cancel", 6, 9)]), f(cache, [proc("put", 2, 5)])],
    entries: [],
    links: [
      call(server, 4, task, 1),
      call(server, 5, server, 17),
      call(server, 8, task, 6),
      call(server, 9, server, 17),
      call(task, 3, cache, 2),
      call(cache, 4, task, 1),
    ],
    issues: [],
    documents: [],
    changes: [],
    round: { base: 0, changes: [edit(cache, 3)], relations: { files: [], modules: [] } },
  };
}
const graph = (data) => architecturePaths(data, responsibilityMap(data));

test("handler ranges follow real calls, not other methods of the same file, including cycles and aliases", () => {
  const data = snapshot();
  const { routes } = graph(data);
  assert.equal(routes.length, 2);
  const create = routes.find((r) => r.title === "POST /api/create");
  assert.deepEqual(create.aliases, ["POST /create"]);
  assert.equal(create.output, "JSON 响应");
  assert.deepEqual(
    create.stops.map((s) => s.name),
    ["do_POST", "create", "put"],
  );
  assert.deepEqual(
    create.links.map((l) => l.source.line),
    [4, 3],
  );
  assert.equal(create.impact, true);
  assert.equal(routes.find((r) => r.title === "POST /cancel").impact, false);
  assert.equal(
    graph({ ...data, partial: true }).routes.some((r) => r.impact),
    false,
  );
  assert.equal(
    graph({ ...data, round: { ...data.round, changes: [] } }).routes.some((r) => r.impact),
    false,
  );
  assert.deepEqual(changeText(data.round.changes[0], data.files[2]), {
    names: ["put"],
    plus: 2,
    minus: 1,
    label: "put",
  });
});

test("pending, missing and imported targets cannot create a second leg of an entry path", () => {
  for (const mask of [{ pending: true }, { unresolved: true }, { target: undefined }, { kind: "import" }]) {
    const data = snapshot();
    Object.assign(data.links[4], mask);
    assert.ok(graph(data).routes.every((r) => !r.impact && r.stops.length <= 2));
  }
});

test("package markers do not become features and placeholder docstrings stay out of labels", () => {
  const data = snapshot();
  data.files.push({ ...f("shop/__init__.py", []), summary: "v2 ??????????" });
  const map = responsibilityMap(data);
  assert.equal(map.byFile.get("shop/__init__.py"), map.byFile.get(task));
  assert.ok(
    map.groups.every((g) => !g.title.includes("__init__") && g.members.every((m) => !m.role.includes("???"))),
  );
  assert.equal(readableSummary("��� SQL"), undefined);
  assert.equal(readableSummary("Ready?"), "Ready?");
});

test("call deltas survive line shifts and show a removed call against the old location", () => {
  const before = snapshot(),
    after = snapshot();
  after.links[4].source.line++;
  assert.deepEqual(changedCalls(before, after, [edit(task, 2)]), []);
  after.links.splice(4, 1);
  const changes = changedCalls(before, after, [edit(task, 3)]);
  assert.deepEqual(
    changes.map((c) => [c.kind, c.label, c.source.line]),
    [["removed", "create → put", 3]],
  );
});

test("TypeScript changes reach shared callers, maintain a real call diff and clear after undo", () => {
  const session = new Session();
  const use = "import { quote } from '../logic/price';\nexport function submit(x:number) { return quote(x); }";
  const base = {
    "web/app.ts": use,
    "cli/run.ts": use,
    "logic/price.ts": "export function quote(x:number){ return x; }",
  };
  const manifests = { "web/package.json": '{"main":"./app.ts"}', "cli/package.json": '{"main":"./run.ts"}' };
  function save(files) {
    const r = session.capture({ ...files, ...manifests });
    const { issues, ...structure } = scriptStructure(files, manifests);
    session.finishIndex(r, "python", { structure: emptyStructure, issues: [] });
    session.finishIndex(r, "script", { structure, issues });
    const data = session.architecture();
    return { routes: graph(data).routes, calls: data.round.calls };
  }
  assert.equal(save(base).routes.length, 2);
  const updated = save({
    ...base,
    "logic/price.ts": "import { tax } from './tax';\nexport function quote(x:number){ return tax(x); }",
    "logic/tax.ts": "export function tax(x:number){ return x+3; }",
  });
  assert.deepEqual(
    updated.calls.map((c) => [c.kind, c.label]),
    [["added", "quote → tax"]],
  );
  assert.equal(updated.routes.filter((r) => r.impact).length, 2);
  const undo = save(base);
  assert.deepEqual(undo.calls, []);
  assert.ok(undo.routes.every((r) => !r.impact));
});
