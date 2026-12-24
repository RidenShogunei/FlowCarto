import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";

const bundle = await build({
  stdin: {
    contents: [
      'export * from "./src/dispatchSelection"',
      'export * from "./src/businessEvidence"',
      'export * from "./src/flowEvidence"',
    ].join(";"),
    resolveDir: process.cwd(),
  },
  platform: "node",
  format: "cjs",
  write: false,
  bundle: true,
  external: ["typescript"],
});
const lib = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  lib,
  lib.exports,
  createRequire(import.meta.url),
);
const { BusinessEvidence, evidenceByRevision, selectDispatch, dispatchPool } = lib.exports;

const ref = (file, line = 1, column) => ({
  file,
  line,
  endLine: line,
  ...(column == null ? {} : { column, endColumn: column + 1 }),
});
const pycg = (site, targets, extra = {}) => ({
  snapshot: "s",
  producer: { name: "PyCG", version: "1.0.0", rule: "dispatch" },
  kind: "call",
  status: "candidate",
  site,
  targets,
  conditions: [],
  support: [],
  conflicts: [],
  consumer: extra.consumer ?? `c:${site.file}:${site.line}`,
  ...extra,
});
const tsCall = (site, target, status = "observed") => ({
  snapshot: "s",
  producer: { name: "TypeScript", version: "5.9.3", rule: "resolved-signature" },
  kind: "call",
  status,
  site,
  targets: target ? [target] : [],
  conditions: [],
  support: [],
  conflicts: [],
});

test("single PyCG candidates survive when unresolved in the index and drop on exact edges", () => {
  const revision = { id: 1, files: { "a.py": "x()\n", "b.py": "def x(): pass\n", "c.py": "def y(): pass\n" } };
  const site = ref("a.py", 1, 4);
  const resolved = ref("b.py", 1);
  const spare = ref("c.py", 1);
  const findings = [pycg(site, [resolved]), pycg(ref("a.py", 2, 4), [spare])];
  const without = selectDispatch(Object.keys(revision.files), findings, []);
  assert.equal(without.selected.length, 2);
  const withEdge = selectDispatch(Object.keys(revision.files), findings, [
    { kind: "call", label: "", source: site, target: resolved },
  ]);
  assert.equal(withEdge.selected.length, 1);
  assert.equal(withEdge.selected[0].targets[0].file, "c.py");
  assert.equal(withEdge.omitted.length, 0);
  // Issue #4, case C: an annotated parameter resolves the method while
  // Python cannot bind all arguments. PyCG also supplies a precise column.
  const call = {
    kind: "call",
    source: ref("a.py", 1),
    target: resolved,
    flow: { arguments: [], uncertain: true },
  };
  assert.equal(dispatchPool(Object.keys(revision.files), [findings[0]], [call]).length, 0);
  assert.equal(
    dispatchPool(Object.keys(revision.files), [findings[0]], [{ ...call, unresolved: true }]).length,
    1,
  );
});

test("multi, filter, and callback stay eligible while TypeScript and unknown singles drop out", () => {
  const revision = { id: 2, files: { "a.py": "s\n", "b.py": "t\n" } };
  const findings = [
    pycg(ref("a.py"), [ref("b.py"), ref("a.py", 2)], { assembled: true }),
    {
      ...pycg(ref("a.py", 3), [ref("b.py", 2)]),
      kind: "filter",
      producer: { name: "Python AST", version: "3.12.0", rule: "return-to-filter" },
      status: "observed",
      conditions: [ref("a.py", 4)],
    },
    {
      ...pycg(ref("a.py", 5), [ref("b.py", 3)]),
      kind: "callback",
      producer: { name: "Python AST", version: "3.12.0", rule: "executor-submit" },
    },
    tsCall(ref("a.py", 6), ref("b.py", 4)),
    { ...pycg(ref("a.py", 7), []), status: "unknown" },
  ];
  const pool = dispatchPool(Object.keys(revision.files), findings, []);
  const kinds = new Set(pool.map((f) => f.kind));
  assert.ok(kinds.has("call"));
  assert.ok(kinds.has("filter"));
  assert.ok(kinds.has("callback"));
  assert.equal(
    pool.some((f) => f.producer.name === "TypeScript"),
    false,
  );
  assert.equal(
    pool.some((f) => f.status === "unknown"),
    false,
  );
});

test("budget sixteen is deterministic, omits only overflow, and keys stay unique", () => {
  const revision = { id: 3, files: Object.fromEntries([...Array(24)].map((_, i) => [`f${i}.py`, "pass\n"])) };
  const findings = [];
  for (let i = 0; i < 22; i++) {
    findings.push(
      pycg(ref(`f${i}.py`, 1, i), [ref(`f${(i + 1) % 22}.py`)], {
        consumer: `u${i}`,
        conditions: i % 3 === 0 ? [ref(`f${i}.py`, 2)] : [],
        assembled: i === 0,
      }),
    );
  }
  const first = selectDispatch(Object.keys(revision.files), findings, []);
  const again = selectDispatch(Object.keys(revision.files), [...findings].reverse(), []);
  assert.deepEqual(first.selected, again.selected);
  assert.equal(first.selected.length, 16);
  assert.equal(first.omitted.length, 6);
  assert.equal(new Set(first.selected.map((f) => f.consumer)).size, 16);
  assert.ok(first.selected[0].assembled);
  assert.ok(first.selected.some((f) => f.conditions.length));
});

test("overview freezes dispatch while local drilldown can pick up late worker findings", () => {
  const files = {
    "app.py": "def run():\n    s.pick()\n    if mode:\n        pass\n",
    "impl.py": "def pick():\n    return 1\n",
    "alt.py": "def pick():\n    return 2\n",
  };
  const at = (file, line, endLine = line) => ({ file, line, endLine, revision: 4 });
  const structure = {
    files: [
      { file: "app.py", symbols: [{ name: "run", kind: "function", source: at("app.py", 1, 4) }] },
      { file: "impl.py", symbols: [{ name: "pick", kind: "function", source: at("impl.py", 1, 2) }] },
      { file: "alt.py", symbols: [{ name: "pick", kind: "function", source: at("alt.py", 1, 2) }] },
    ],
    entries: [],
    links: [],
  };
  const revision = { id: 4, files, indexes: { python: { revision: 4, structure } } };
  evidenceByRevision.set(revision, { findings: [], snapshot: "old", hashes: {}, pycg: true, warnings: [] });
  const evidence = new BusinessEvidence(revision, Object.keys(files));
  const overview = evidence.packet();
  assert.equal(overview.discovery?.alternatives, undefined);

  const focus = [{ file: "app.py", line: 2, endLine: 2, revision: 4 }];
  const site = ref("app.py", 2, 6);
  evidenceByRevision.set(revision, {
    snapshot: "new",
    hashes: {},
    pycg: true,
    warnings: [],
    findings: [
      pycg(site, [ref("impl.py", 1), ref("alt.py", 1)], {
        assembled: true,
        conditions: [ref("app.py", 3)],
        support: [ref("app.py", 2)],
      }),
    ],
  });
  const stillFrozen = evidence.packet();
  assert.equal(stillFrozen.discovery?.alternatives, undefined);

  const local = evidence.packet(focus);
  assert.ok(local.candidates?.length);
  assert.equal(local.discovery, undefined);
  assert.ok(local.candidates[0].targets.length === 2);
  assert.equal(local.candidates[0].producer, "PyCG");
  assert.ok(
    [...local.candidates[0].support, ...local.candidates[0].targets, ...local.candidates[0].conditions].every(
      (id) => local.lines.has(id),
    ),
  );
  assert.deepEqual(stillFrozen.discovery?.calls ?? [], []);
});

test("assembled overview alternatives stay scoped without confirming uncertain graph edges", () => {
  const rev = {
    id: 6,
    files: {
      "app.py": "s.pick()\ns = Local()\ns = Service()\nif mode: pass",
      "Local.pick.py": "def pick(): pass",
      "Service.pick.py": "def pick(): pass",
    },
    indexes: { http: { structure: { links: [], files: [], entries: [] } } },
  };
  const targets = ["Local.pick", "Service.pick"].map((n) => ref(n + ".py"));
  evidenceByRevision.set(rev, {
    snapshot: "snap",
    hashes: {},
    pycg: true,
    warnings: [],
    findings: [
      {
        ...pycg(ref("app.py"), targets, { assembled: true }),
        support: [ref("app.py", 2), ref("app.py", 3)],
        conditions: [ref("app.py", 4)],
        labels: ["Local.pick", "Service.pick"],
      },
    ],
  });
  const packet = new BusinessEvidence(rev, Object.keys(rev.files)).packet();
  assert.equal(packet.discovery.alternatives.length, 1);
  assert.equal(packet.discovery.alternatives[0].targets.length, 2);
  assert.equal(packet.discovery.alternatives[0].producer, "PyCG");
  assert.deepEqual(packet.discovery.calls, []);
  const limited = new BusinessEvidence(rev, ["app.py", "Local.pick.py"]).packet();
  assert.equal(limited.discovery?.alternatives, undefined);
});

test("scoped-out files never count toward omitted", () => {
  const revision = { id: 5, files: { "in.py": "x\n", "out.py": "y\n" } };
  const findings = [pycg(ref("in.py"), [ref("out.py")]), pycg(ref("out.py"), [ref("in.py")])];
  const { selected, omitted } = selectDispatch(["in.py"], findings, []);
  assert.equal(selected.length, 0);
  assert.equal(omitted.length, 0);
});
test("column-specific direct calls do not discard other calls on the same line", () => {
  const target = ref("b.py", 1);
  const f = pycg(ref("a.py", 1, 18), [target]);
  const link = { kind: "call", source: ref("a.py", 1, 1), target };
  assert.equal(dispatchPool(["a.py", "b.py"], [f, f], [link]).length, 1);
  assert.equal(dispatchPool(["a.py", "b.py"], [f], [{ ...link, source: ref("a.py", 1) }]).length, 0);
});
test("different exceptions and decisions get a turn before repeated returns", () => {
  const list = Array.from({ length: 30 }, (_, i) =>
    pycg(ref("a.py", i + 1), [ref("b.py")], { consumer: "batch:check", role: "return" }),
  );
  const guard = pycg(ref("z.py"), [ref("b.py")], { consumer: "review:check", role: "condition" });
  const block = pycg(ref("z.py", 2), [ref("b.py")], { consumer: "review:deny", role: "block" });
  const x = selectDispatch(["z.py", "b.py", "a.py"], [...list, guard, block], []);
  assert.ok(x.selected.includes(guard) && x.selected.includes(block));
  assert.equal(x.omitted.length, 16);
});

test("retain two consumers of a shared result, label later tests separately and honor scope", () => {
  const files = {
    "entry.py": "def start(g):\n    v = g.check()\n    if v: return 1",
    "batch.py": "def run(g):\n    v = g.check()\n    if not v: return 0",
    "gate.py": "def check(): return True",
    "helpers.py": "pass\n".repeat(32),
  };
  const rev = { id: 10, files };
  const findings = ["entry.py", "batch.py"].map((file) =>
    pycg(ref(file, 2), [ref("gate.py")], {
      role: "condition",
      decisionUses: [ref(file, 3)],
      consumer: file + ":check",
    }),
  );
  const noise = Array.from({ length: 28 }, (_, i) =>
    pycg(ref("helpers.py", i + 1), [ref("helpers.py", i + 2)], {
      role: "condition",
      conditions: [ref("helpers.py", i + 1)],
      assembled: true,
    }),
  );
  const all = [...noise, ...findings];
  const first = selectDispatch(Object.keys(files), all, []);
  assert.equal(first.selected.length, 16);
  assert.deepEqual(first.selected, selectDispatch(Object.keys(files), [...all].reverse(), []).selected);
  assert.ok(findings.every((f) => first.selected.includes(f)));
  evidenceByRevision.set(rev, { findings: all });
  const reader = new BusinessEvidence(rev, Object.keys(files), true);
  const p = reader.packet();
  const rows = p.discovery.alternatives.filter((c) => c.decisionUses);
  assert.equal(rows.length, 2);
  for (const c of rows) {
    assert.equal(c.conditions.length, 0);
    assert.equal(p.lines.get(c.site).line, 2);
    assert.equal(p.lines.get(c.decisionUses[0]).line, 3);
    assert.equal(p.lines.get(c.decisionUses[0]).file, p.lines.get(c.site).file);
  }
  assert.deepEqual(p.dependencies, []);
  assert.ok(reader.packet([ref("entry.py", 3)]).candidates.some((c) => c.decisionUses?.length));
  const excluded = { ...findings[0], decisionUses: [ref("excluded.py")] };
  assert.equal(dispatchPool(Object.keys(files), [excluded], []).length, 0);
});
