import assert from "node:assert/strict";
import test from "node:test";
import { buildProgramSlices, programContext } from "../src/programSlices.ts";
import { AnalysisCoverage } from "../src/analysisCoverage.ts";

const ref = (file, line, endLine = line) => ({ file, line, endLine, revision: 4 });

function revision() {
  const files = {
    "api.py": '@post("/orders")\ndef handle():\n    validate()\n    persist()\n',
    "domain.py": "def validate():\n    if allowed:\n        persist()\n\ndef persist():\n    write_order()\n",
    "store.py": 'def write_order():\n    db.insert("orders")\n',
  };
  return {
    id: 4,
    files,
    indexes: {
      python: {
        revision: 4,
        structure: {
          files: [
            { file: "api.py", symbols: [{ name: "handle", kind: "function", source: ref("api.py", 1, 4) }] },
            {
              file: "domain.py",
              symbols: [
                { name: "validate", kind: "function", source: ref("domain.py", 1, 3) },
                { name: "persist", kind: "function", source: ref("domain.py", 5, 6) },
              ],
            },
            {
              file: "store.py",
              symbols: [{ name: "write_order", kind: "function", source: ref("store.py", 1, 2) }],
            },
          ],
          entries: [{ title: "POST /orders", kind: "http", source: ref("api.py", 1, 4) }],
          links: [
            { kind: "call", label: "validate", source: ref("api.py", 3), target: ref("domain.py", 1) },
            {
              kind: "call",
              label: "persist",
              source: ref("domain.py", 3),
              target: ref("domain.py", 5),
              proofs: [{ label: "分支条件", ref: ref("domain.py", 2) }],
            },
            { kind: "call", label: "write_order", source: ref("domain.py", 6), target: ref("store.py", 1) },
            { kind: "call", label: "dynamic", source: ref("api.py", 3), target: ref("vendor.py", 1) },
            {
              kind: "call",
              label: "pending",
              source: ref("api.py", 3),
              target: ref("domain.py", 1),
              pending: true,
            },
          ],
          ports: [
            {
              kind: "table",
              direction: "write",
              operation: "insert",
              resource: "orders",
              name: "orders",
              owner: ref("store.py", 1, 2),
              source: ref("store.py", 2),
            },
          ],
        },
      },
    },
  };
}

test("a bounded entry slice follows source calls to a concrete data write", () => {
  const slices = buildProgramSlices(revision(), ["api.py", "domain.py", "store.py"]);
  assert.equal(slices.length, 1);
  const [slice] = slices;
  assert.equal(slice.entry.title, "POST /orders");
  assert.deepEqual(
    slice.nodes.map((node) => node.name),
    ["handle", "validate", "persist", "write_order"],
  );
  assert.deepEqual(
    slice.edges.map((edge) => edge.label),
    ["validate", "persist", "write_order"],
  );
  assert.deepEqual(slice.edges[1].proofs, [ref("domain.py", 2)]);
  assert.equal(slice.outcome.kind, "write");
  assert.match(slice.outcome.title, /insert.*orders/);
  assert.ok(slice.evidence.some((source) => source.file === "store.py" && source.line === 2));
  assert.ok(!slice.evidence.some((source) => source.file === "vendor.py"));
  const context = programContext(slices);
  assert.equal(context[0].path.length, 4);
  assert.equal(context[0].path[2].via.label, "persist");
});

test("scope filtering removes paths through an excluded file and keeps an explicit terminal gap", () => {
  const snap = revision();
  const slices = buildProgramSlices(snap, ["api.py", "domain.py"]);
  assert.equal(slices.length, 1);
  assert.equal(slices[0].outcome.kind, "terminal");
  assert.equal(slices[0].outcome.source.file, "domain.py");
  assert.ok(slices[0].evidence.every((source) => source.file !== "store.py"));
});

test("reused indexes keep request branches separate at the new revision and exclude old or out-of-scope proofs", () => {
  const snap = revision();
  snap.id = 5;
  const structure = snap.indexes.python.structure;
  structure.entries = [];
  structure.files[0].requests = [
    { title: "POST /create", handler: 2, line: 3, endLine: 3 },
    { title: "POST /cancel", handler: 2, line: 4, endLine: 4 },
  ];
  structure.links.push({ kind: "call", label: "cancel", source: ref("api.py", 4), target: ref("domain.py", 5) });
  structure.links[1].proofs.push({ ref: ref("secrets.py", 2) }, { ref: { ...ref("api.py", 1), revision: 3 } });
  const slices = buildProgramSlices(snap, Object.keys(snap.files));
  assert.deepEqual(
    slices.map((s) => [s.entry.title, s.edges[0].label]),
    [
      ["POST /create", "validate"],
      ["POST /cancel", "cancel"],
    ],
  );
  assert.ok(slices.every((s) => s.evidence.every((r) => r.revision === 5 && Object.hasOwn(snap.files, r.file))));
  assert.equal(structure.links[0].source.revision, 4);
});

test("the next batch gets its own paths even after a controller with many routes", () => {
  const snap = revision();
  const structure = snap.indexes.python.structure;
  snap.files["many.py"] = "run()\n".repeat(130);
  structure.files.unshift({ file: "many.py", symbols: [] });
  structure.entries.unshift(
    ...Array.from({ length: 130 }, (_, i) => ({
      kind: "http",
      title: "GET /" + i,
      source: ref("many.py", i + 1),
    })),
  );
  const scope = Object.keys(snap.files);
  const plan = new AnalysisCoverage(snap, scope, () => false);
  const targets = plan.targets(200);
  const orders = targets.find((t) => t.file === "api.py" && t.kind === "entry");
  const later = targets.find((t) => t.file === "many.py" && t.line === 70);
  assert.equal(plan.programContext([orders])[0].entry.title, "POST /orders");
  assert.equal(plan.programContext([later])[0].entry.title, "GET /69");
  assert.ok(Buffer.byteLength(JSON.stringify(plan.programContext(targets))) <= 6144);
});

test("an oversized route cannot exclude the next path, and pending writes are not results", () => {
  const snap = revision();
  snap.indexes.python.structure.ports[0].pending = "unresolved";
  const [slice] = buildProgramSlices(snap, Object.keys(snap.files));
  assert.equal(slice.outcome.kind, "terminal");
  const oversized = { ...slice, entry: { ...slice.entry, title: "长".repeat(3000) } };
  assert.deepEqual(
    programContext([oversized, slice]).map((s) => s.entry.title),
    ["POST /orders"],
  );
});
