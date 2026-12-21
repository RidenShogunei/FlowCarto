import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { build } from "esbuild";
import { Session } from "../src/session.ts";
import { emptyStructure } from "../src/liveArchitecture.ts";
import { scriptStructure } from "../src/scriptStructure.ts";
import { architecturePaths } from "../src/architecturePaths.ts";
import { projectNotes } from "../src/architectureNotes.ts";
import { responsibilityMap } from "../src/responsibilityMap.ts";

const bundle = await build({
  stdin: {
    contents: 'export * from "./src/architectureReader"; export * from "./src/modelApi";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { ArchitectureReader, readActions } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

const query = "logic/query.ts";
const base =
  "export function resolveDays(days?: number) {\n  return days ?? 30;\n}\nexport function health(){ return true; }";
const manifest = { "package.json": '{"dependencies":{"next":"*"}}' };
const calls = { recent: "resolveDays()", fixed: "resolveDays(90)", status: "health()" };
function files(code, entries = calls) {
  return {
    [query]: code,
    ...Object.fromEntries(
      Object.entries(entries).map(([name, call]) => [
        "app/" + name + "/page.tsx",
        'import { resolveDays, health } from "../../logic/query";\nexport default function Page(){return ' +
          call +
          ";}",
      ]),
    ),
  };
}
function save(session, code, entries) {
  const source = files(code, entries);
  const rev = session.capture({ ...source, ...manifest });
  const { issues, ...structure } = scriptStructure(source, manifest);
  assert.deepEqual(issues, []);
  session.finishIndex(rev, "script", { structure, issues });
  session.finishIndex(rev, "python", { structure: emptyStructure, issues: [] });
  return session.architecture();
}
const graph = (data) => architecturePaths(data, responsibilityMap(data));
const impacts = (data) => Object.fromEntries(graph(data).routes.map((r) => [r.title.split("/").at(-1), r.impact]));
test("a body-only default edit distinguishes omitted, explicit, dynamic and unrelated calls; comments and undo clear impact", () => {
  const session = new Session();
  const entries = { ...calls, dynamic: "resolveDays(value)" };
  save(session, base, entries);
  const current = save(session, base.replace("30", "7"), entries);
  assert.deepEqual(current.round.calls, []);
  assert.deepEqual(impacts(current), { recent: true, fixed: false, status: false, dynamic: true });
  const [row] = current.round.rules;
  assert.equal(row.kind, "rule");
  assert.deepEqual(
    [row.previous.revision, row.source.revision, row.before.value, row.after.value, row.after.line],
    [0, 1, "30", "7", 2],
  );
  const checks = graph(current).checks;
  assert.equal(checks.find((x) => x.title.endsWith("/fixed")).status, "bypassed");
  assert.equal(checks.find((x) => x.title.endsWith("/dynamic")).status, "candidate");
  assert.equal(
    checks.some((x) => x.title.endsWith("/status")),
    false,
  );
  const comment = save(session, base.replace("30;", "30; // explanation"), entries);
  assert.equal(comment.round.rules[0].kind, "unchanged");
  assert.ok(!graph(comment).routes.some((r) => r.impact));
  const undo = save(session, base, entries);
  assert.deepEqual(undo.round.rules, []);
  assert.deepEqual(graph(undo).checks, []);
});

test("two calls from one entrance keep both arguments and illuminate the call that actually uses the default", () => {
  const session = new Session();
  const entries = { ...calls, both: "[resolveDays(90),resolveDays()]" };
  save(session, base, entries);
  const data = save(session, base.replace("30", "7"), entries);
  assert.deepEqual(
    graph(data)
      .checks.filter((x) => x.title.endsWith("/both"))
      .map((c) => c.status),
    ["bypassed", "candidate"],
  );
  assert.equal(impacts(data).both, true);
  const mixed = save(session, base.replace("30;", "7;").replace("return", "log(); return"), entries);
  assert.equal(mixed.round.rules[0].kind, "syntax");
  assert.equal(impacts(mixed).fixed, true);
  assert.ok(graph(mixed).checks.every((x) => x.status === "unknown"));
});
test("threshold comparisons track changes to a rejected input, preserve other literal calls and handle arrow defaults", () => {
  const session = new Session();
  const entries = { a: "resolveDays(15)", b: "resolveDays(30)", c: "resolveDays(param)" };
  const source = "export function resolveDays(age:number){ if(age<12)return false; return true; }";
  save(session, source, entries);
  const moved = save(session, source.replace("12", "18"), entries);
  assert.equal(moved.round.rules[0].after.effect, "返回 false");
  assert.deepEqual(impacts(moved), { a: true, b: false, c: true });
  assert.match(graph(moved).checks.find((c) => c.title.endsWith("/a")).reason, /不成立变为成立/);
  const second = new Session();
  const arrow = "export const resolveDays=(n=5)=>n;";
  save(second, arrow, entries);
  const changed = save(second, arrow.replace("5", "6"), entries);
  assert.deepEqual(impacts(changed), { a: false, b: false, c: true });
  assert.equal(changed.round.rules[0].after.kind, "default");
});

test("Python HTTP paths distinguish shared policy changes from other requests in the same handler", () => {
  const session = new Session();
  function capture(lim) {
    const source = {
      "policy.py": "def accept(score):\n    if score < " + lim + ":\n        return False\n    return True\n",
      "server.py": `from http.server import BaseHTTPRequestHandler
from policy import accept
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/first":
            return accept(15)
        if self.path == "/second":
            return accept(int(self.headers["value"]))
        if self.path == "/unrelated":
            return True
`,
    };
    const rev = session.capture(source);
    const { issues, pythonStructure } = JSON.parse(
      execFileSync("python", ["-B", "analyzer/analyze.py"], {
        input: JSON.stringify({ files: source, architectureOnly: true }),
      }),
    );
    assert.deepEqual(issues, []);
    session.finishIndex(rev, "python", { structure: pythonStructure, issues });
    session.finishIndex(rev, "script", { structure: emptyStructure, issues: [] });
    return session.architecture();
  }
  capture(12);
  const data = capture(18);
  assert.deepEqual(impacts(data), { first: true, second: true, unrelated: false });
  assert.equal(graph(data).checks.length, 2);
  assert.match(graph(data).checks.find((c) => c.title === "GET /first").reason, /返回 False/);
  assert.equal(data.round.rules[0].after.line, 2);
});

test("model evidence is projected on exactly one declaration at its own revision; old results and mixed evidence never relabel a node", () => {
  const session = new Session();
  const data = save(session, base);
  const anchor = { file: query, line: 2, endLine: 2, revision: 0 };
  const step = { title: "确定查询范围", detail: "缺省时取 30 天", evidence: [anchor] };
  const report = { flows: [{ title: "查询", steps: [step] }], modules: [] };
  const projected = projectNotes(data, { revision: 0, draft: { revision: 0, report } });
  assert.equal(projected[0].origin, "draft");
  assert.equal(projected[0].source.line, 1);
  const current = save(session, base.replace("30", "7"));
  assert.deepEqual(projectNotes(current, { revision: 1, report, draft: { revision: 0, report } }), []);
  step.evidence = [{ ...anchor, endLine: 4 }];
  assert.deepEqual(projectNotes(data, { revision: 0, report }), []);
  assert.deepEqual(projectNotes({ ...data, pending: true }, { revision: 0, report }), []);
});

test("a guard boundary alone can flip a denial, including a second save and a new baseline", () => {
  const session = new Session();
  const entries = { boundary: "resolveDays(18)", other: "resolveDays(20)" };
  const old = "export function resolveDays(age:number){if(age<18)throw Error();return true;}";
  save(session, old, entries);
  const data = save(session, old.replace("<18", "<=18"), entries);
  assert.equal(data.round.rules[0].kind, "rule");
  assert.deepEqual(impacts(data), { boundary: true, other: false });
  assert.ok(session.startArchitectureRound());
  const next = save(session, old.replace("<18", "<21"), entries);
  assert.equal(next.round.base, 1);
  assert.deepEqual(impacts(next), { boundary: false, other: true });
});

test("continuous saves retain the round comparison when a new guard is connected, edited, and removed", () => {
  const session = new Session();
  const guard = "export function check(age:number){return age>10;}";
  const entries = { first: "resolveDays(10)", other: "health()" };
  save(session, base, entries);
  const isolated = save(session, base + "\n" + guard, entries);
  assert.deepEqual(impacts(isolated), { first: false, other: false });
  const connected = base.replace("return days ?? 30;", "return check(days ?? 30);") + "\n" + guard;
  const edited = save(session, connected, entries);
  assert.deepEqual(impacts(edited), { first: true, other: false });
  assert.equal(edited.round.calls[0].label, "resolveDays → check");
  const returns = save(session, connected.replace("age>10", "false"), entries);
  assert.deepEqual(impacts(returns), { first: true, other: false });
  assert.equal(returns.round.base, 0);
  const undo = save(session, base, entries);
  assert.deepEqual(undo.round.changes, []);
  assert.ok(!graph(undo).routes.some((r) => r.impact));
});

const selection = { scope: "product", paths: { include: ["logic"], exclude: [] } };
const text = { title: "确定查询天数", input: "days", output: "天数", detail: "未指定时采用默认值" };
const action = (id = "E1") => ({ id, ...text });
const model = (revision, followScope = selection) => ({ target: 1, model: "fixture", revision, followScope });
test("architecture responses must cite one of this request's IDs, at most once", () => {
  const context = { excerpts: [{ id: "E1" }, { id: "E2" }] };
  const parse = (actions) => readActions(JSON.stringify({ actions }), context);
  assert.deepEqual(parse([action()]).get("E1"), text);
  assert.throws(() => parse([action("E3")]));
  assert.throws(() => parse([action(), action()]));
});

test("live reading is opt-in, scope-bound, debounced, ignores late requests and reuses identical nodes after undo", async (t) => {
  const session = new Session(),
    calls = [];
  const reader = new ArchitectureReader(
    () => {},
    async (_, context, signal) => new Promise((resolve) => calls.push({ context, resolve, signal })),
    5,
  );
  t.after(() => reader.stop());
  const view = (data) => reader.view(session.current(), data, model(data.revision), {}, true);
  const data = save(session, base);
  assert.equal(view(data).busy, false);
  reader.command({ action: "start", selection: { ...selection, paths: { include: [], exclude: [] } } }, selection);
  assert.equal(view(data).enabled, false);
  reader.command({ action: "start", selection }, selection);
  assert.ok(view(data).busy);
  await wait(20);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].context.excerpts.every((e) => e.file === query));
  const changed = save(session, base.replace("30", "7"));
  reader.changed(session.current());
  assert.equal(calls[0].signal.aborted, true);
  view(changed);
  const later = save(session, base.replace("30", "8"));
  reader.changed(session.current());
  view(later);
  await wait(20);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].context.revision, 2);
  const resolve = (i, title) =>
    calls[i].resolve(new Map(calls[i].context.excerpts.map((e) => [e.id, { ...text, title }])));
  resolve(1, "新规则");
  await wait(5);
  resolve(0, "过期");
  await wait(5);
  assert.ok(view(later).notes.every((n) => n.title === "新规则" && n.source.revision === 2));
  const undo = save(session, base);
  reader.changed(session.current());
  view(undo);
  await wait(20);
  assert.equal(calls[2].context.excerpts.length, 1);
  resolve(2, "原始");
  await wait(5);
  const again = save(session, base.replace("30", "8"));
  reader.changed(session.current());
  const cached = view(again);
  assert.equal(cached.busy, false);
  assert.ok(cached.notes.some((n) => n.title === "新规则" && n.evidence[0].revision === 4));
  const restricted = reader.view(
    session.current(),
    again,
    model(4, { scope: "product", paths: { include: ["other"], exclude: [] } }),
    {},
    true,
  );
  assert.equal(restricted.enabled, false);
  assert.deepEqual(restricted.notes, []);
});

test("model failure leaves static data available, retry only requests the missing items", async (t) => {
  const session = new Session();
  const data = save(session, base);
  let count = 0;
  const reader = new ArchitectureReader(
    () => {},
    async (_, context) => {
      count++;
      if (count === 1) throw new Error("offline");
      return new Map(context.excerpts.map((e) => [e.id, text]));
    },
    1,
  );
  t.after(() => reader.stop());
  const view = () => reader.view(session.current(), data, model(0), {}, true);
  reader.command({ action: "start", selection }, selection);
  view();
  await wait(20);
  assert.match(view().error, /offline/);
  assert.ok(graph(data).routes.length);
  reader.command({ action: "retry", selection }, selection);
  view();
  await wait(20);
  assert.ok(view().notes.length);
  assert.equal(count, 2);
});

test("a complete reading survives comment-only edits and retains the opening explanation as historical evidence", async (t) => {
  const session = new Session(),
    requests = [];
  const reader = new ArchitectureReader(
    () => {},
    async (_, ctx) => {
      requests.push(ctx);
      return new Map(ctx.excerpts.map((e) => [e.id, { ...text, title: "说明 R" + ctx.revision }]));
    },
    1,
  );
  t.after(() => reader.stop());
  const view = (data) => reader.view(session.current(), data, model(data.revision), {}, true);
  reader.command({ action: "start", selection }, selection);
  const first = save(session, base);
  view(first);
  await wait(20);
  assert.ok(view(first).notes.length);
  const comment = save(session, base.replace("30;", "30; // just a comment"));
  reader.changed(session.current());
  assert.equal(view(comment).busy, false);
  assert.equal(requests.length, 1);
  const changed = save(session, base.replace("30", "7"));
  reader.changed(session.current());
  view(changed);
  await wait(20);
  const reading = view(changed);
  assert.equal(requests[1].excerpts.length, 1);
  assert.ok(reading.notes.some((note) => note.title === "说明 R2" && note.source.line === 1));
  assert.ok(reading.baseline.some((note) => note.title === "说明 R0" && note.source.revision === 0));
});

test("expanding another node queues a local explanation without aborting the in-flight main path", async (t) => {
  const session = new Session(),
    requests = [];
  const reader = new ArchitectureReader(
    () => {},
    async (_, context, signal) => new Promise((resolve) => requests.push({ context, signal, resolve })),
    5,
  );
  t.after(() => reader.stop());
  const data = save(session, base + "\nexport function audit(){return 3;}");
  const view = () => reader.view(session.current(), data, model(0), {}, true);
  reader.command({ action: "start", selection }, selection);
  assert.equal(reader.active, true);
  view();
  await wait(30);
  assert.equal(requests.length, 1);
  const first = requests[0];
  assert.ok(first.context.excerpts.every((item) => !item.text.includes("function audit")));
  reader.command({ action: "focus", selection, revision: 0, focus: { file: query, line: 5 } }, selection);
  view();
  assert.equal(first.signal.aborted, false);
  first.resolve(new Map(first.context.excerpts.map((e) => [e.id, text])));
  await wait(10);
  view();
  await wait(30);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].context.excerpts.length, 1);
  const extra = requests[1].context.excerpts[0];
  assert.match(extra.text, /function audit/);
  requests[1].resolve(new Map([[extra.id, { ...text, title: "核对结果" }]]));
  await wait(10);
  const result = view();
  assert.ok(result.notes.some((n) => n.title === "核对结果" && n.source.line === 5));
  assert.ok(result.notes.some((n) => n.title === text.title));
  reader.command({ action: "stop" }, selection);
  assert.equal(reader.active, false);
  const restored = view();
  assert.equal(restored.busy, false);
  assert.ok(restored.notes.some((n) => n.source.line === 5));
});
