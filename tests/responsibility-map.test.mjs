import assert from "node:assert/strict";
import test from "node:test";
import { responsibilityMap } from "../src/responsibilityMap.ts";
import { scriptStructure } from "../src/scriptStructure.ts";
import { Session } from "../src/session.ts";
import { emptyStructure } from "../src/liveArchitecture.ts";

const paths = (group) => new Set(group.members.map((member) => member.source.file));
const ref = (file) => ({ file, line: 1, endLine: 1, revision: 1 });
const link = (from, to, kind = "call", options = {}) => ({
  source: ref(from),
  target: to && ref(to),
  kind,
  label: kind,
  ...options,
});

function graph(files, entries, links, changed, auxiliary = []) {
  return {
    revision: 1,
    files: files.map((file) => ({ file, language: "TypeScript", symbols: [] })),
    entries: entries.map((file) => ({ source: ref(file), kind: "manifest", title: file })),
    links,
    auxiliary,
    issues: [],
    documents: [],
    notes: [],
    changes: [],
    round: {
      base: 0,
      startedAt: 1,
      changes: changed.map((file) => ({ file, kind: "edited", ranges: [] })),
      relations: { modules: [], files: [] },
    },
  };
}

test("a flat folder splits by feature, with entry, declaration and call locations intact", () => {
  const src = {
    "web/app.js":
      "import { submitOrder } from '../shop/service';\nexport function request(x) { return submitOrder(x); }",
    "shop/service.ts":
      "import { price } from './order-cost';\nexport function submitOrder(x: number) { return price(x); }",
    "shop/order-cost.ts": "export function price(x: number) { return x * 2; }",
    "shop/orderFormat.ts": "export function formatTotal(x: number) { return String(x); }",
    "shop/cache.ts": "export function read(key: string) { return key; }",
    "shop/orbit-codec.ts": "export function encode(x: number) { return x; }",
    "shop/orbit-track.ts": "export function track() { return 1; }",
    "shop/adapter.ts": "export function convert() { return 1; }",
    "other/order-cost.ts": "export function price(x: number) { return x; }",
  };
  const structure = scriptStructure(src, { "web/package.json": JSON.stringify({ main: "./app.js" }) });
  const data = { ...structure, revision: 0, changes: [], documents: [], notes: [] };
  const map = responsibilityMap(data);
  assert.equal(map.byFile.size, Object.keys(src).length);
  const order = map.byFile.get("shop/order-cost.ts");
  assert.equal(order.layer, "core");
  assert.equal(order.scope, "shop");
  assert.deepEqual(paths(order), new Set(["shop/order-cost.ts", "shop/orderFormat.ts", "shop/service.ts"]));
  assert.notEqual(order.id, map.byFile.get("other/order-cost.ts").id);
  assert.equal(map.byFile.get("shop/cache.ts").layer, "support");
  assert.deepEqual(
    paths(map.byFile.get("shop/orbit-codec.ts")),
    new Set(["shop/orbit-codec.ts", "shop/orbit-track.ts"]),
  );
  const service = order.members.find((m) => m.source.file === "shop/service.ts");
  const symbol = service.source.symbols.find((s) => s.name === "submitOrder");
  assert.equal(symbol.source.file, service.source.file);
  assert.equal(symbol.source.line, 2);
  const entrance = map.byFile.get("web/app.js");
  assert.equal(entrance.layer, "entry");
  assert.ok(entrance.entries.some((e) => e.source.file === "web/app.js"));
  const edge = map.links.find((edge) => edge.from === entrance.id && edge.to === order.id);
  assert.ok(
    edge.runtime.some(
      (call) =>
        call.source.file === "web/app.js" &&
        call.source.line === 2 &&
        call.target.file === "shop/service.ts" &&
        call.target.line === 2,
    ),
  );
  assert.ok(edge.dependencies.some((link) => link.kind === "import"));
  assert.ok(
    order.internal.some(
      (link) =>
        link.kind === "call" &&
        link.source.file === "shop/service.ts" &&
        link.target.file === "shop/order-cost.ts",
    ),
  );
  const reversed = responsibilityMap({ ...data, files: data.files.toReversed(), links: data.links.toReversed() });
  for (const [file, group] of map.byFile) assert.equal(reversed.byFile.get(file).id, group.id);
});

test("reverse impact crosses actual call sites inside a group, stops at cycles and excludes unrelated members", () => {
  const web = "web/app.tsx",
    form = "web/form.tsx",
    cli = "command/run.ts",
    other = "audit/start.ts";
  const start = "sale/order-start.ts",
    next = "sale/order-check.ts",
    isolated = "sale/order-audit.ts",
    rules = "rules/policy.ts";
  const data = graph(
    [web, form, cli, other, start, next, isolated, rules],
    [web, cli, other],
    [
      link(web, form, "render"),
      link(form, start, "http"),
      link(cli, start),
      link(start, next),
      link(next, rules),
      link(rules, start),
      link(other, isolated),
    ],
    [rules],
  );
  const map = responsibilityMap(data);
  assert.deepEqual(paths(map.byFile.get(start)), new Set([start, next, isolated]));
  assert.deepEqual(map.impacted, new Set([web, form, cli, start, next]));
  assert.deepEqual(new Set(map.entryImpacts.flatMap((group) => [...paths(group)])), new Set([web, cli]));
  assert.equal(map.byFile.get(start).impacted.length, 2);
  assert.deepEqual(new Set(map.byFile.get(start).impacted), new Set([start, next]));
  assert.equal(map.byFile.get(rules).changed[0].file, rules);
  assert.deepEqual(
    map.impactPath(web).map((l) => l.target.file),
    [form, start, next, rules],
  );
  assert.deepEqual(map.impactPath(other), []);
  const pending = responsibilityMap({ ...data, round: { ...data.round, pending: true } });
  assert.equal(pending.impacted.size, 0);
  assert.equal(pending.entryImpacts.length, 0);
});

test("a deleted dependency keeps previous call evidence and does not promote a bare import", () => {
  const web = "north/index.ts",
    cli = "south/index.ts",
    gone = "lib/repository.ts";
  const data = graph([web, cli], [web, cli], [], [gone]);
  data.round.changes[0].kind = "deleted";
  data.round.relations.files = [web, cli].map((file, i) => ({
    from: file,
    to: gone,
    status: "removed",
    previous: [link(file, gone, i ? "import" : "call", { source: { ...ref(file), revision: 0 } })],
  }));
  const map = responsibilityMap(data);
  assert.notEqual(map.byFile.get(web).title, map.byFile.get(cli).title);
  assert.equal(map.impactPath(web)[0].source.revision, 0);
  assert.deepEqual([...map.impacted], [web]);
});

test("imports, re-exports, types, missing targets and unconfirmed calls do not imply runtime impact", () => {
  const caller = "public/app.ts",
    target = "lib/stream.ts";
  const map = responsibilityMap(
    graph(
      [caller, target],
      [caller],
      [
        link(caller, target, "import"),
        link(caller, target, "type"),
        link(caller, target, "export"),
        link(caller, target, "call", { pending: true }),
        link(caller, target, "http", { unresolved: true }),
        link(caller, undefined),
        link(caller, "absent.ts"),
      ],
      [target],
    ),
  );
  assert.equal(map.links.length, 0);
  assert.equal(map.impacted.size, 0);
  const edge = map.byFile.get(caller).outgoing.find((e) => e.to === map.byFile.get(target).id);
  assert.equal(edge.runtime.length, 0);
  assert.equal(edge.pending.length, 1);
  assert.deepEqual(new Set(edge.dependencies.map((link) => link.kind)), new Set(["import", "type", "export"]));
});

test("an auxiliary entry cannot relay production impacts or absorb production siblings", () => {
  const web = "site/main.ts",
    demo = "sales/order-demo.ts",
    live = "sales/order-create.ts",
    db = "data/storage.ts";
  const data = graph(
    [web, demo, live, db],
    [web, demo],
    [link(web, demo), link(demo, db), link(live, db)],
    [db],
    [demo],
  );
  const map = responsibilityMap(data);
  assert.equal(map.byFile.get(demo).layer, "auxiliary");
  assert.equal(map.byFile.get(live).layer, "core");
  assert.deepEqual(map.impacted, new Set([live]));
  assert.equal(map.entryImpacts.length, 0);
  assert.deepEqual(
    map.links.map((e) => [e.from, e.to]),
    [[map.byFile.get(live).id, map.byFile.get(db).id]],
  );
  const onlyDemo = responsibilityMap({
    ...data,
    round: { ...data.round, changes: [{ file: demo, kind: "edited", ranges: [] }] },
  });
  assert.equal(onlyDemo.impacted.size, 0);
});

test("two entries track a new shared dependency across revisions and clear impact after undo", () => {
  const session = new Session();
  const web = "web/index.js",
    cli = "cli/index.js",
    shared = "core/shared.js",
    rule = "rules/policy.js";
  const manifests = { "web/package.json": '{"main":"./index.js"}', "cli/package.json": '{"main":"./index.js"}' };
  const useShared = "import { shared } from '../core/shared.js';\nexport function run(x) { return shared(x); }";
  const base = { [web]: useShared, [cli]: useShared, [shared]: "export function shared(x) { return x; }" };
  function capture(source) {
    const revision = session.capture({ ...source, ...manifests });
    const { issues, ...structure } = scriptStructure(source, manifests);
    assert.deepEqual(issues, []);
    session.finishIndex(revision, "python", { structure: emptyStructure, issues: [] });
    session.finishIndex(revision, "script", { structure, issues });
    return responsibilityMap(session.architecture());
  }
  const first = capture(base);
  assert.equal(first.layers.entry.length, 2);
  assert.notEqual(first.byFile.get(web).id, first.byFile.get(cli).id);
  const added = { ...base, [rule]: "export function policy(x) { return x + 1; }" };
  assert.equal(capture(added).impacted.size, 0);
  const wired = {
    ...added,
    [shared]: "import { policy } from '../rules/policy.js';\nexport function shared(x) { return policy(x); }",
  };
  const connected = capture(wired);
  assert.deepEqual(connected.impacted, new Set([web, cli]));
  assert.equal(connected.entryImpacts.length, 2);
  const edited = capture({ ...wired, [rule]: "export function policy(x) { return x + 2; }" });
  assert.deepEqual(edited.impacted, new Set([web, cli]));
  assert.equal(edited.byFile.get(shared).changed[0].kind, "edited");
  assert.equal(edited.byFile.get(rule).changed[0].kind, "added");
  const detached = capture({ ...added, [rule]: "export function policy(x) { return x + 2; }" });
  assert.equal(detached.entryImpacts.length, 0);
  assert.equal(detached.byFile.get(shared).changed.length, 0);
  const restored = capture(base);
  assert.equal(restored.impacted.size, 0);
  assert.equal(restored.groups.flatMap((group) => group.changed).length, 0);
  assert.ok(!restored.byFile.has(rule));
});
