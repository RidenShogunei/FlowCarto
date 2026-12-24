import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const bundle = await build({
  stdin: {
    contents: ["evidenceWorker", "flowEvidence", "businessEvidence", "decisionReview", "view/evidencePanel"]
      .map((f) => 'export * from "./src/' + f + '"')
      .join(";"),
    resolveDir: process.cwd(),
  },
  platform: "node",
  format: "cjs",
  write: false,
  bundle: true,
  external: ["typescript", "react", "react-dom"],
  loader: { ".css": "empty" },
});
const lib = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  lib,
  lib.exports,
  createRequire(import.meta.url),
);
const { EvidenceQueue, compareEvidence, evidenceByRevision, analyzeEvidence, BusinessEvidence, EvidencePanel } =
  lib.exports;
const ref = (file, line = 1) => ({ file, line, endLine: line });
function snapshot(labels = ["Local.pick"], extra = {}) {
  const targets = labels.map((n) => ref(n + ".py"));
  return {
    snapshot: "test",
    hashes: Object.fromEntries(["app.py", ...targets.map((r) => r.file)].map((f) => [f, f])),
    pycg: true,
    warnings: [],
    findings: [
      {
        consumer: "Checkout.run:store.pick",
        kind: "call",
        producer: { name: "PyCG", rule: "dispatch" },
        status: "candidate",
        site: ref("app.py"),
        targets,
        support: labels.map((_, i) => ref("app.py", 2 + i)),
        conditions: [ref("app.py", 4)],
        conflicts: [],
        labels,
        assembled: true,
        ...extra,
      },
    ],
  };
}
const view = (now, base = snapshot()) => compareEvidence(now, base, 2, 1);
const both = ["Local.pick", "Service.pick"];
test("one consumer with two assembled alternatives preserves the original target", () => {
  const current = snapshot(both);
  const report = view(current);
  const item = report.items[0];
  assert.equal(item.change, "optional");
  assert.deepEqual(item.added, [1]);
  assert.equal(report.calls, 1);
  assert.match(renderToStaticMarkup(createElement(EvidencePanel, { report })), /新增可选实现，原路径仍保留/);
  assert.equal(view(snapshot(both, { assembled: false })).items[0].change, "added");
  assert.equal(view(snapshot(both, { partial: true })).items[0].change, "coverage");
  assert.equal(view({ ...current, warnings: ["unavailable"] }).items[0].change, "coverage");
  assert.equal(view(snapshot(["Service.pick"])).items[0].change, "changed");
  assert.equal(view(snapshot(["Local.pick"], { signature: "different" })).items[0].change, "conditions");
  assert.equal(view(snapshot(both, { consumer: "Other.run:store.pick" })).items[0].change, undefined);
});
test("rename-only and equivalent calls never fabricate a replacement", () => {
  const moved = snapshot();
  moved.hashes["moved.py"] = moved.hashes["Local.pick.py"];
  delete moved.hashes["Local.pick.py"];
  moved.findings[0].targets = [ref("moved.py")];
  assert.deepEqual(view(moved).items, []);
  const ambiguous = snapshot(both);
  ambiguous.findings.push({ ...ambiguous.findings[0], site: ref("app.py", 6) });
  assert.ok(view(ambiguous).items.every((i) => !i.change));
});
test("only scoped evidence identifiers enter model packets and no uncertain edge is confirmed", () => {
  const rev = {
    id: 5,
    files: {
      "app.py": "s.pick()\ns = Local()\ns = Service()\nif mode: pass",
      "Local.pick.py": "def pick(): pass",
      "Service.pick.py": "def pick(): pass",
    },
  };
  const snap = snapshot(both);
  evidenceByRevision.set(rev, snap);
  const packet = new BusinessEvidence(rev, Object.keys(rev.files)).packet();
  assert.equal(packet.discovery.alternatives.length, 1);
  const choice = packet.discovery.alternatives[0];
  assert.equal(choice.targets.length, 2);
  assert.ok(
    [...choice.support, ...choice.targets, ...choice.conditions, choice.site].every((id) => packet.lines.has(id)),
  );
  assert.deepEqual(packet.discovery.calls, []);
  const limited = new BusinessEvidence(rev, ["app.py", "Local.pick.py"]).packet();
  assert.equal(limited.discovery.alternatives, undefined);
  assert.ok(!limited.text.includes("Service.pick.py"));
});
const revision = (id) => ({
  id,
  files: { "app.py": "def run(): pass" },
  indexes: { http: { structure: { links: [], files: [], entries: [] } } },
  changes: [],
});
test("saving while a batch runs skips the stale result and keeps the first baseline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-test-"));
  const runs = [],
    published = [];
  let started, release, done;
  const waiting = new Promise((r) => (started = r)),
    block = new Promise((r) => (release = r)),
    complete = new Promise((r) => (done = r));
  const compute = async (rev) => {
    runs.push(rev.id);
    if (rev.id === 1 && runs.length === 1) {
      started();
      await block;
    }
    return snapshot(rev.id > 1 ? both : undefined);
  };
  const queue = new EvidenceQueue(
    dir,
    dir,
    () => {
      published.push(queue.view);
      done();
    },
    compute,
    1,
  );
  t.after(() => {
    queue.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const scope = { scope: "all", paths: { include: [], exclude: [] } };
  queue.schedule(revision(1), scope);
  await waiting;
  queue.schedule(revision(2), scope);
  queue.schedule(revision(3), scope);
  release();
  await complete;
  assert.equal(published.length, 1);
  assert.equal(published[0].revision, 3);
  assert.equal(published[0].base, 1);
  assert.ok(!runs.includes(2));
  assert.equal(published[0].items[0].change, "optional");
});
test("missing optional runtime leaves the local index usable without running project code", async () => {
  const rev = revision(1);
  const result = await analyzeEvidence(
    rev,
    new Set(["app.py"]),
    {},
    join(tmpdir(), "missing-flowcarto-analyzer"),
    new AbortController().signal,
  );
  assert.equal(result.pycg, false);
  assert.ok(result.warnings.length);
  assert.ok(rev.indexes.http);
});

const gate = (id, op = ">", one = false) => {
  const rev = revision(id);
  const rule = {
    kind: "guard",
    line: 3,
    endLine: 3,
    parameter: "n",
    value: "0",
    operator: op,
    effect: "返回 True",
    otherwise: "返回 False",
  };
  const files = {
    "app.py":
      "def submit(g,n):\n    return g.allow(n)\ndef batch(g,n):\n    return " + (one ? "False" : "g.allow(n)"),
    "policy.py": "class Gate:\n    def allow(self,n):\n        return n " + op + " 0\napi_key = 'never-send-this'",
  };
  const procedures = [{ name: "allow", line: 2, endLine: 3, facts: { mask: "stable", hash: op, rule } }];
  const data = Object.keys(files).map((file) => ({
    file,
    symbols: [],
    procedures: file === "policy.py" ? procedures : [],
  }));
  rev.files = files;
  rev.indexes.python = { revision: id, structure: { files: data, entries: [], links: [] }, issues: [] };
  const snap = snapshot();
  snap.hashes = files;
  snap.findings = (one ? [2] : [2, 4]).map((n) => ({
    ...snap.findings[0],
    consumer: n === 2 ? "submit:g.allow" : "batch:g.allow",
    site: ref("app.py", n),
    targets: [ref("policy.py", 2)],
    conditions: [],
    support: [],
    role: "return",
    assembled: false,
  }));
  return { rev, snap };
};
const { decisionSeeds, reviewDecisions } = lib.exports;
const layer = (detail) => ({
  nodes: [
    { id: "gate", title: "核对额度", detail, evidence: [ref("policy.py", 3), ref("app.py", 2), ref("app.py", 4)] },
  ],
  links: [],
});
const sent = { rows: { "policy.py": [3], "app.py": [2, 4] }, pairs: [] };
test("rule trace stays advisory, compares exact thresholds, and keeps the remaining caller", () => {
  const a = gate(1),
    b = gate(2, ">="),
    c = gate(3, ">=", true);
  const first = decisionSeeds(b.rev, b.snap, a.rev, a.snap);
  const second = decisionSeeds(c.rev, c.snap, b.rev, b.snap);
  assert.equal(first.rows.length, 1);
  assert.match(first.rows[0].change, /n = 0/);
  assert.deepEqual(
    first.rows[0].callers.map((c) => c.source.line),
    [2, 4],
  );
  assert.ok(first.rows[0].callers.every((c) => c.candidate));
  assert.deepEqual(
    second.rows[0].callers.map((c) => c.source.line),
    [2],
  );
  assert.equal(second.rows[0].key, first.rows[0].key);
  assert.equal(second.rows[0].change, undefined);
  assert.deepEqual(new BusinessEvidence(b.rev, Object.keys(b.rev.files)).packet().dependencies, []);
});
test("a missing gate stays visible, a bare reference does not explain it, a child can cover both callers", () => {
  const a = gate(1),
    b = gate(2);
  const seeds = decisionSeeds(b.rev, b.snap, a.rev, a.snap);
  const empty = { tasks: { overview: { sent } } };
  const bare = { tasks: { ...empty.tasks, child: { layer: layer("基础校验") } } };
  const explained = { tasks: { ...empty.tasks, child: { layer: layer("当 n > 0 时放行，否则暂存") } } };
  assert.equal(reviewDecisions(seeds, empty).rows[0].status, "图中未解释");
  assert.equal(reviewDecisions(seeds, bare).explained, 0);
  assert.equal(reviewDecisions(seeds, explained).explained, 1);
  assert.equal(reviewDecisions(seeds, empty, false, explained).rows[0].status, "原图有说明，本轮待核对");
  assert.equal(reviewDecisions(seeds, explained, true).explained, 0);
  const report = { ...view(b.snap), decisions: reviewDecisions(seeds, empty) };
  const html = renderToStaticMarkup(createElement(EvidencePanel, { report, supplement: () => {} }));
  for (const word of ["关键决策", "AI 补充分析", "app.py L2", "app.py L4", "图中未解释"])
    assert.ok(html.includes(word), word);
});
test("local rules work without PyCG, missing declarations are distinct from budget omissions", () => {
  const a = gate(1),
    b = gate(2);
  b.snap.findings = [];
  b.snap.pycg = false;
  const seeds = decisionSeeds(b.rev, b.snap, a.rev, a.snap);
  assert.equal(seeds.rows.length, 1);
  assert.deepEqual(seeds.rows[0].callers, []);
  b.rev.indexes.python.structure.files[1].procedures = [];
  b.rev.files["policy.py"] = "class Gate: pass";
  assert.match(decisionSeeds(b.rev, b.snap, a.rev, a.snap).lost[0], /原函数/);
  b.snap.findings = Array.from({ length: 20 }, (_, i) => ({ ...a.snap.findings[0], consumer: "entry" + i }));
  const many = reviewDecisions(decisionSeeds(b.rev, b.snap, b.rev));
  assert.equal(many.omitted, 4);
  assert.equal(many.skipped.length, 4);
});
test("a manual note uses scoped, filtered lines once, and never runs on worker completion", async (t) => {
  const a = gate(1);
  let requests = 0,
    resolve;
  const ready = new Promise((r) => (resolve = r));
  const queue = new EvidenceQueue(
    process.cwd(),
    "",
    () => resolve(),
    async () => a.snap,
    1,
  );
  t.after(() => queue.dispose());
  queue.schedule(a.rev, { scope: "all", paths: { include: ["app.py", "policy.py"], exclude: [] } });
  await ready;
  const key = queue.report().decisions.rows[0].key;
  const profile = { endpoint: "http://localhost:28182/v1", model: "test", key: "fixture" };
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    requests++;
    assert.doesNotMatch(opts.body, /never-send-this/);
    const payload = JSON.parse(JSON.parse(opts.body).messages[1].content);
    const line = payload.lines.find((x) => x[1] === payload.decision)[0];
    const content = JSON.stringify({ summary: "正数才允许提交", refs: [line] });
    return Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] });
  });
  await queue.supplement(0, key, profile);
  await queue.supplement(1, "not-a-key", profile);
  assert.equal(requests, 0);
  await queue.supplement(1, key, profile);
  assert.equal(requests, 1);
  assert.equal(queue.report().decisions.rows[0].note, "正数才允许提交");
  queue.schedule(a.rev, { scope: "all", paths: { include: ["app.py"], exclude: [] } });
  assert.equal(queue.report().decisions, undefined);
  assert.equal(evidenceByRevision.get(a.rev), undefined);
});
test("decisions beyond 200 can be paged without requesting a model", () => {
  const a = gate(5);
  a.snap.findings = Array.from({ length: 203 }, (_, i) => ({
    ...a.snap.findings[0],
    consumer: "entry" + i,
    targets: [ref("policy.py", 1)],
  }));
  const seeds = decisionSeeds(a.rev, a.snap, a.rev);
  const first = reviewDecisions(seeds);
  const second = reviewDecisions(seeds, undefined, false, undefined, 1);
  assert.equal(first.pages, 2);
  assert.equal(first.rows.length, 200);
  assert.equal(second.rows.length, 4);
  assert.equal(new Set([...first.rows, ...second.rows].map((r) => r.key)).size, 204);
});
test("a second class with the same method never receives the threshold or callers of Gate", () => {
  const a = gate(1),
    b = gate(2, ">=");
  for (const { rev, snap } of [a, b]) {
    const data = rev.indexes.python.structure.files[1];
    data.symbols = ["Gate", "Unused"].map((name, i) => ({
      name,
      kind: "class",
      source: { file: "policy.py", line: i * 3 + 1, endLine: i * 3 + 3, revision: rev.id },
    }));
    const original = data.procedures[0];
    data.procedures.push({
      ...original,
      line: 5,
      endLine: 6,
      facts: {
        ...original.facts,
        hash: "unchanged",
        rule: { ...original.facts.rule, line: 6, endLine: 6, operator: ">", value: "7" },
      },
    });
    rev.files["policy.py"] =
      rev.files["policy.py"].split("\n").slice(0, 3).join("\n") +
      "\nclass Unused:\n    def allow(self, n):\n        return n > 7";
    snap.hashes = rev.files;
  }
  const { rows } = decisionSeeds(b.rev, b.snap, a.rev, a.snap);
  assert.match(rows[0].title, /Gate.allow/);
  assert.match(rows[0].change, /n = 0/);
  assert.equal(rows[0].callers.length, 2);
  assert.equal(rows[1].callers.length, 0);
  assert.equal(rows[1].change, undefined);
});

test("an indirect result needs a decision explanation, with navigable downstream evidence", () => {
  const { rev, snap } = gate(2);
  const f = snap.findings[0];
  f.role = "condition";
  f.decisionUses = [ref("app.py", 3)];
  const seeds = decisionSeeds(rev, snap, rev, snap);
  const state = { tasks: { overview: { sent, layer: layer("当 n > 0 时放行，否则暂存") } } };
  const report = reviewDecisions(seeds, state);
  const indirect = report.rows.find((r) => r.decisionUses);
  assert.equal(indirect.status, "后续判断待核对");
  const html = renderToStaticMarkup(
    createElement(EvidencePanel, { report: { ...view(snap), decisions: report, resultFlow: "partial" } }),
  );
  for (const label of ["检查条件", "app.py L3", "部分变量或路径未能追踪"]) assert.ok(html.includes(label), label);
  state.tasks.overview.layer.nodes[0].evidence.push(ref("app.py", 3));
  assert.equal(reviewDecisions(seeds, state).rows.find((r) => r.decisionUses).status, "已找到说明");
});
