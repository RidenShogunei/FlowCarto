import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { Session } from "../src/session.ts";
import { emptyStructure } from "../src/liveArchitecture.ts";
import { scriptStructure } from "../src/scriptStructure.ts";
import { architecturePaths } from "../src/architecturePaths.ts";
import { responsibilityMap } from "../src/responsibilityMap.ts";
import { guardDelta } from "../src/ruleChanges.ts";

const manifest = { "package.json": '{"dependencies":{"next":"*"}}' };
const gate = "policy/limit.ts";
const send = "service/order.ts";
const guard = "export function accept(age:number){ if(age<12) return false; return true; }";
const relay = "export function submit(years:number){return forward(years);}";
const pages = {
  minor: "submit(15)",
  adult: "submit(35)",
  auto: "submit(input)",
  both: "[submit(35),submit(15)]",
  status: "health()",
};
function project(code = guard, order = relay, calls = pages) {
  return {
    [gate]: code + "\nexport function health(){return true;}",
    [send]: 'import {forward} from "../domain/check";\n' + order,
    "domain/check.ts":
      'import {accept} from "../policy/limit";\nexport function forward(score:number){return accept(score);}',
    ...Object.fromEntries(
      Object.entries(calls).map(([key, expr]) => [
        "app/" + key + "/page.tsx",
        'import {submit} from "../../service/order";\nimport {health} from "../../policy/limit";\nexport default function Page(){return ' +
          expr +
          ";}",
      ]),
    ),
  };
}
function save(s, source) {
  const r = s.capture({ ...source, ...manifest });
  const { issues, ...structure } = scriptStructure(source, manifest);
  assert.deepEqual(issues, []);
  s.finishIndex(r, "script", { issues, structure });
  s.finishIndex(r, "python", { structure: emptyStructure, issues: [] });
  s.skip(r);
  return s.architecture();
}
const graph = (d) => architecturePaths(d, responsibilityMap(d));
const compare = (a, b) => {
  const s = new Session();
  save(s, a);
  return graph(save(s, b));
};
const verdicts = (g, page) => g.checks.filter((c) => c.title.endsWith("/" + page)).map((c) => c.status);
test("three calls preserve renamed parameters, numeric interval, both repeated paths and return evidence", () => {
  const g = compare(project(), project(guard.replace("12", "18")));
  assert.deepEqual(verdicts(g, "minor"), ["candidate"]);
  assert.deepEqual(verdicts(g, "adult"), ["bypassed"]);
  assert.deepEqual(verdicts(g, "status"), []);
  assert.deepEqual(verdicts(g, "both"), ["bypassed", "candidate"]);
  assert.match(g.checks.find((c) => c.title.endsWith("/auto")).reason, /12 ≤ age < 18/);
  const check = g.checks.find((c) => c.title.endsWith("/minor"));
  assert.match(check.reason, /age = 15.*返回 true → 返回 false/);
  assert.match(check.result, /逐层返回/);
  assert.deepEqual(
    check.hops.map((h) => h.name),
    ["submit", "forward", "accept"],
  );
  assert.deepEqual(
    check.hops.map((h) => h.inputs[0]),
    ["years ← 15", "score ← years · 15", "age ← score · 15"],
  );
  assert.ok(g.routes.find((r) => r.title.endsWith("/both")).impact);
  assert.equal(g.routes.find((r) => r.title.endsWith("/both")).links[0].details[0], "years ← 15");
  assert.ok(!g.routes.some((r) => r.impact && /adult|status/.test(r.title)));
});

test("gate constraints, mutated parameters, dynamic arguments and consumption of a return stay distinct", () => {
  const run = (body) => compare(project(guard, body), project(guard.replace("12", "18"), body));
  const guarded = run(relay.replace("return", "if(years < 16) return true; return"));
  assert.deepEqual(verdicts(guarded, "minor"), ["bypassed"]);
  assert.match(guarded.checks.find((c) => c.title.endsWith("/minor")).reason, /不会执行/);
  for (const body of [
    relay.replace("return", "years = read(); return"),
    relay.replace("forward(years)", "forward(years + 1)"),
    relay.replace("forward(years)", "forward(...items)"),
    relay.replace("return forward(years);", "{const years=read(); return forward(years);}"),
  ]) {
    const g = run(body);
    assert.deepEqual(verdicts(g, "adult"), ["candidate"]);
    assert.match(g.checks.find((c) => c.title.endsWith("/adult")).reason, /待核对/);
  }
  const use = run(relay.replace("return forward(years);", "forward(years);return 0;"));
  assert.match(use.checks.find((c) => c.title.endsWith("/minor")).result, /service\/order.ts.*需核对/);
});

test("optional and defaulted parameters propagate through a shared adapter, including explicit undefined and null", () => {
  const rule = "export const accept=(days?:number)=>days ?? 30;";
  const calls = { recent: "submit()", fixed: "submit(90)", unset: "submit(undefined)", nil: "submit(null)" };
  const run = (order) => compare(project(rule, order, calls), project(rule.replace("30", "7"), order, calls));
  const optional = run(relay.replace("years:number", "years?:number"));
  assert.deepEqual(verdicts(optional, "recent"), ["candidate"]);
  assert.deepEqual(verdicts(optional, "nil"), ["candidate"]);
  assert.deepEqual(verdicts(optional, "fixed"), ["bypassed"]);
  const init = run(relay.replace("years:number", "years=60"));
  assert.deepEqual(verdicts(init, "unset"), ["bypassed"]);
  assert.deepEqual(verdicts(init, "recent"), ["bypassed"]);
  assert.deepEqual(verdicts(init, "nil"), ["candidate"]);
  assert.deepEqual(verdicts(run(relay.replace("forward(years)", "forward(years ?? 60)")), "nil"), ["bypassed"]);
});

test("impact paths continue beyond the five columns of the overview", () => {
  function deep(n) {
    const files = project(guard.replace("12", String(n)), relay, { minor: "submit(15)", adult: "submit(35)" });
    files["domain/check.ts"] = files["domain/check.ts"].replace("../policy/limit", "../part0/relay");
    for (let i = 0; i < 5; i++)
      files["part" + i + "/relay.ts"] =
        'import {accept as inner} from "../' +
        (i === 4 ? "policy/limit" : "part" + (i + 1) + "/relay") +
        '";\nexport const accept=(n:number)=>inner(n);';
    return files;
  }
  const g = compare(deep(12), deep(18));
  assert.equal(g.checks[0].hops.length, 8);
  assert.deepEqual(verdicts(g, "adult"), ["bypassed"]);
  assert.ok(g.routes.some((r) => r.title.endsWith("/minor") && r.impact && r.links.length === 8));
});

test("Python forwards positional and keyword values, local defaults and an early exit across imports", () => {
  const s = new Session();
  function capture(limit) {
    const files = {
      "policy.py": "def accept(score):\n    if score < " + limit + ":\n        return False\n    return True\n",
      "service.py":
        "from policy import accept\ndef gate(years=35):\n    if years < 14:\n        return None\n    return accept(score=years)\n",
      "server.py": `from http.server import BaseHTTPRequestHandler
from service import gate
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/minor":
            return gate(15)
        if self.path == "/adult":
            return gate()
        if self.path == "/skip":
            return gate(years=13)
        if self.path == "/both":
            return gate(35), gate(15)
        if self.path == "/status":
            return True
`,
    };
    const { issues, pythonStructure } = JSON.parse(
      execFileSync("python", ["-B", "analyzer/analyze.py"], {
        input: JSON.stringify({ files, architectureOnly: true }),
      }),
    );
    assert.deepEqual(issues, []);
    const r = s.capture(files);
    s.finishIndex(r, "python", { issues, structure: pythonStructure });
    s.finishIndex(r, "script", { issues: [], structure: emptyStructure });
    return graph(s.architecture());
  }
  capture(12);
  const g = capture(18);
  assert.deepEqual(verdicts(g, "adult"), ["bypassed"]);
  assert.deepEqual(verdicts(g, "minor"), ["candidate"]);
  assert.match(g.checks.find((c) => c.title === "GET /minor").reason, /返回 True → 返回 False/);
  assert.deepEqual(verdicts(g, "skip"), ["bypassed"]);
  assert.deepEqual(verdicts(g, "both"), ["bypassed", "candidate"]);
  assert.deepEqual(verdicts(g, "status"), []);
});

test("numeric explanations preserve closed, open, reversed and equal threshold boundaries", () => {
  const r = (operator, value) => ({ kind: "guard", parameter: "age", operator, value: String(value) });
  assert.match(guardDelta(r("<=", 12), r("<=", 18)), /12 < age ≤ 18/);
  assert.match(guardDelta(r(">", 18), r(">=", 12)), /12 ≤ age ≤ 18/);
  assert.match(guardDelta(r(">=", 18), r(">", 18)), /age = 18.*成立变为不成立/);
  assert.equal(guardDelta(r("==", 12), r("!=", 13)), undefined);
});

test("compare any two completed revisions without losing the current round, including after a complete undo", () => {
  const s = new Session();
  save(s, project());
  save(s, project(guard.replace("12", "18")));
  assert.ok(s.startArchitectureRound());
  save(s, project(guard.replace("12", "21")));
  const undone = save(s, project());
  assert.equal(undone.round.base, 1);
  assert.deepEqual(
    undone.history.points.map((p) => [p.id, p.checkpoint]),
    [
      [0, true],
      [1, true],
      [2, false],
      [3, false],
    ],
  );
  assert.match(undone.history.points[2].delta.labels[0], /18.*21/);
  assert.ok(s.compareArchitecture(3, 0, 3));
  assert.deepEqual(s.architecture().round.changes, []);
  assert.equal(graph(s.architecture()).checks.length, 0);
  assert.equal(s.architecture().history.points.length, 4);
  assert.ok(s.compareArchitecture(3, 0, 2));
  const older = s.architecture();
  assert.deepEqual([older.round.rules[0].before.value, older.round.rules[0].after.value], ["12", "21"]);
  assert.deepEqual(
    older.round.rules.map((r) => [r.previous.revision, r.source.revision]),
    [[0, 2]],
  );
  assert.equal(s.architectureRoundDiff(2, gate, 0).base.id, 0);
  assert.equal(s.architectureRoundDiff(2, gate, 1), undefined);
  assert.equal(s.architectureRoundDiff(3, gate, 0), undefined);
  assert.equal(s.startArchitectureRound(), false);
  const pinned = save(s, project(guard.replace("12", "24")));
  assert.equal(pinned.revision, 2);
  assert.ok(s.compareArchitecture(2, 1, null));
  assert.equal(s.architecture().round.rules[0].after.value, "24");
  const live = save(s, project(guard.replace("12", "25")));
  assert.equal(live.round.rules[0].before.value, "18");
  assert.equal(live.round.rules[0].after.value, "25");
  for (const [r, a, b] of [
    [5, 2, 1],
    [5, 1, 1],
    [5, -3, 1],
    [5, 1, 999],
    [3, 1, 2],
    [5, null, 3],
  ]) {
    assert.equal(s.compareArchitecture(r, a, b), false);
  }
  assert.ok(s.compareArchitecture(5, null, null));
  assert.equal(s.architecture().round.base, 1);
  assert.equal(s.architecture().history.custom, false);
});

test("timeline retains adding, wiring, returning, deleting and undoing a rule, with old entry paths", () => {
  const s = new Session();
  const initial = project("", "export function submit(){return true;}", { only: "submit()", status: "health()" });
  delete initial["domain/check.ts"];
  initial[send] = "export function submit(){return true;}";
  const added = { ...initial, [gate]: "export function accept(){return false;}\n" + initial[gate] };
  const wired = {
    ...added,
    [send]: 'import {accept} from "../policy/limit";\nexport function submit(){return accept();}',
  };
  const modified = { ...wired, [gate]: wired[gate].replace("false", "true") };
  for (const f of [initial, added, wired, modified]) save(s, f);
  const reverted = save(s, initial);
  assert.deepEqual(reverted.round.changes, []);
  const steps = reverted.history.points.map((p) => p.delta?.labels.join(" "));
  assert.match(steps[1], /新增 accept/);
  assert.match(steps[2], /接入 submit → accept/);
  assert.match(steps[3], /返回 false → 返回 true/);
  assert.match(steps[4], /移除 accept/);
  assert.ok(s.compareArchitecture(4, 3, 4));
  const [old] = s.architecture().round.removed;
  assert.equal(old.name, "accept");
  assert.equal(old.source.revision, 3);
  assert.deepEqual(
    old.paths.map((p) => p.title),
    ["页面 /only"],
  );
  assert.ok(old.paths[0].links.every((l) => l.source.revision === 3));
  assert.ok(s.compareArchitecture(4, 2, 3));
  assert.match(graph(s.architecture()).checks[0].reason, /false → true/);
});

test("incomplete indexes are skipped and history is bounded while active comparisons stay readable", () => {
  const s = new Session();
  save(s, project());
  const broken = s.capture({ ...project("export function ("), ...manifest });
  s.finishIndex(broken, "script", {
    issues: [{ file: gate, line: 1, message: "invalid" }],
    structure: emptyStructure,
  });
  s.skip(broken);
  assert.ok(s.architecture().round.pending);
  const after = save(s, project(guard.replace("12", "17")));
  assert.deepEqual(
    after.history.points.map((p) => p.id),
    [0, 2],
  );
  assert.equal(after.history.points[1].delta.from, 0);
  assert.equal(s.compareArchitecture(2, 0, 1), false);
  save(s, project(guard.replace("12", "18")));
  assert.ok(s.compareArchitecture(3, 2, 3));
  for (let i = 4; i < 35; i++) save(s, project(guard.replace("12", String(20 + i))));
  const data = s.architecture();
  assert.ok(data.history.points.length <= 27);
  assert.equal(s.get(6), undefined);
  assert.equal(s.architectureRoundDiff(3, gate, 2).base.id, 2);
  assert.equal(data.round.rules[0].before.value, "17");
  s.select(null);
  assert.equal(s.architecture().round.base, 0);
  assert.equal(s.architecture().round.rules[0].after.value, "54");
});

test("when callers and policy change together, distinguish today's arguments from the historical path", () => {
  const s = new Session();
  save(s, project(guard, relay, { order: "submit(15)" }));
  const data = save(s, project(guard.replace("12", "18"), relay, { order: "submit(35)" }));
  const [input] = data.round.inputs;
  assert.deepEqual(
    [input.before, input.after, input.previous.revision, input.source.revision],
    ["15", "35", 0, 1],
  );
  assert.match(data.history.points[1].delta.labels.join(" "), /Page → submit · years · 15 → 35/);
  const check = graph(data).checks.find((c) => c.change.name === "accept");
  assert.equal(check.status, "unknown");
  assert.match(check.reason, /上游也有改动/);
  const repeated = save(s, project(guard, relay, { order: "[submit(35),submit(15)]" }));
  assert.deepEqual(repeated.round.inputs, []);
});

test("return changes in one guard branch only reach the matching calls in that step", () => {
  const s = new Session();
  save(s, project());
  const guarded = guard.replace("12", "18");
  save(s, project(guarded));
  save(s, project(guarded.replace("return false", "return true")));
  assert.ok(s.compareArchitecture(2, 1, 2));
  const step = s.architecture();
  assert.deepEqual(
    step.round.rules.map((r) => [r.kind, r.after.kind, r.before.value, r.after.value]),
    [["rule", "return", "false", "true"]],
  );
  assert.deepEqual(verdicts(graph(step), "minor"), ["candidate"]);
  assert.deepEqual(verdicts(graph(step), "adult"), ["bypassed"]);
  assert.ok(s.compareArchitecture(2, 0, null));
  assert.equal(s.architecture().round.rules[0].kind, "syntax");
  const changedElse = compare(project(guarded), project(guarded.replace("return true", "return false")));
  assert.deepEqual(verdicts(changedElse, "minor"), ["bypassed"]);
  assert.deepEqual(verdicts(changedElse, "adult"), ["candidate"]);
});

test("extension messages pin the right diff and reject stale endpoints without resetting the live baseline", async (t) => {
  const { workbenchHost } = await import("./fixtures/workbench-host.mjs");
  const app = await workbenchHost({ files: { "policy.ts": guard } });
  t.after(() => app.dispose());
  const { webview } = await app.sidebar();
  const { workspace } = app.host;
  const opened = [];
  app.commands.set("vscode.diff", (a, b) => opened.push([a, b].map((u) => new URLSearchParams(u.query).get("r"))));
  for (const n of [12, 18, 24]) {
    const rev =
      n === 12 ? workspace.session.current() : workspace.capture({ "policy.ts": guard.replace("12", String(n)) });
    const { issues, ...structure } = scriptStructure(rev.files, {});
    workspace.session.finishIndex(rev, "script", { issues, structure });
  }
  await webview.send({ type: "compareArchitecture", revision: 2, base: 0, end: 1 });
  assert.equal(webview.lastState().pinned, 1);
  const diff = { type: "diff", revision: 1, base: 0, file: "policy.ts", against: "round" };
  await webview.send(diff);
  await webview.send({ ...diff, revision: 2 });
  assert.deepEqual(opened, [["0", "1"]]);
  await webview.send({ type: "compareArchitecture", revision: 1, base: null, end: null });
  assert.equal(webview.lastState().pinned, null);
  assert.equal(webview.lastState().architecture.round.base, 0);
  await webview.send(diff);
  assert.equal(opened.length, 1);
});

test("two functions sharing a source line keep their own callers and bindings", () => {
  const same = (code) => {
    const files = project(code, relay, { minor: "submit(15)", status: "health()" });
    files[gate] = files[gate].replace("\nexport function health", " export function health");
    return files;
  };
  const g = compare(same(guard), same(guard.replace("12", "18")));
  assert.deepEqual(verdicts(g, "minor"), ["candidate"]);
  assert.ok(!g.routes.some((r) => r.title.endsWith("/status") && r.impact));
});
test("the startup argument survives folding Python's main function into the CLI entrance", () => {
  const s = new Session();
  const run = (threshold) => {
    const source = {
      "run.py":
        'from policy import accept\ndef main(years):\n    return accept(years)\nif __name__ == "__main__":\n    main(35)',
      "policy.py": "def accept(score):\n    return score >= " + threshold,
    };
    const { issues, pythonStructure } = JSON.parse(
      execFileSync("python", ["-B", "analyzer/analyze.py"], {
        input: JSON.stringify({ files: source, architectureOnly: true }),
      }),
    );
    assert.deepEqual(issues, []);
    const r = s.capture(source);
    s.finishIndex(r, "python", { issues, structure: pythonStructure });
    return graph(s.architecture());
  };
  run(12);
  const g = run(18);
  assert.equal(g.checks[0].status, "bypassed");
  assert.equal(g.checks[0].hops.length, 2);
  assert.match(g.checks[0].reason, /score = 35/);
});
