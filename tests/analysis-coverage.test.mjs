import assert from "node:assert/strict";
import test from "node:test";
import { AnalysisCoverage } from "../src/analysisCoverage.ts";

const ref = (file, line, endLine = line, revision = 4) => ({ file, line, endLine, revision });

function fixture(files, structure, inventory) {
  return {
    id: 4,
    parent: null,
    createdAt: 0,
    status: "ready",
    changes: [],
    files: Object.freeze(files),
    inventory,
    indexes: structure && { script: { revision: 4, evidence: [], issues: [], structure } },
  };
}

test("resume chooses source from untouched modules before more reads in a familiar module", () => {
  const files = {
    "README.md": "# Product overview",
    "package.json": JSON.stringify({ name: "project" }),
    "src/extension.ts": "function activate() {}\n",
    "src/session.ts": "export const session = {};",
    "src/view/main.tsx": "function render() {}",
    "analyzer/engine.py": "def review():\n    return 1",
    "tests/fixtures/review.py": "def fixture(): pass",
    "src/model.d.ts": "export declare const api: boolean",
    "src/empty.ts": "  \n ",
  };
  const scope = Object.keys(files).filter((file) => !file.startsWith("tests/"));
  const read = new Set(["README.md", "package.json", "src/extension.ts"]);
  const planner = new AnalysisCoverage(fixture(files), scope, (file) => read.has(file));
  assert.deepEqual(
    planner.priorities(3).map(({ module, file, line }) => ({ module, file, line })),
    [
      { module: "analyzer", file: "analyzer/engine.py", line: 1 },
      { module: "src/view", file: "src/view/main.tsx", line: 1 },
      { module: "src", file: "src/session.ts", line: 1 },
    ],
  );
  assert.equal(planner.summary(false).status, "outline");
  assert.equal(planner.summary(true).checked, 0);
  for (const file of scope) read.add(file);
  assert.equal(planner.summary(true).status, "gaps");
  assert.equal(planner.summary(true).modules, 3);
  assert.equal(planner.summary(true).verifiedPaths, 0);
  assert.deepEqual(planner.priorities(), []);
});

test("grounded coverage needs entry, result, receiving module and available branch evidence", () => {
  const files = {
    "src/main.ts": "// init\nfunction cli() {\n  if (allowed) {\n    return sink();\n  }\n}",
    "src/unused.ts": "export const untouched = true;",
    "sink/store.ts": '// sink\nexport function sink() {\n  return "saved";\n}',
    "README.md": "# Docs\nA user can invoke the CLI.",
  };
  const from = ref("src/main.ts", 4);
  const to = ref("sink/store.ts", 2);
  const branch = ref("src/main.ts", 3);
  const entry = ref("src/main.ts", 2);
  const result = ref("sink/store.ts", 3);
  const structure = {
    files: [],
    entries: [{ kind: "manifest", title: "Run", source: entry }],
    links: [
      {
        kind: "call",
        label: "sink",
        source: from,
        target: to,
        conditions: ["allowed"],
        proofs: [{ label: "分支条件", ref: branch }],
      },
    ],
  };
  const revision = fixture(files, structure);
  const read = new Set(["src/main.ts", "sink/store.ts"]);
  const planner = new AnalysisCoverage(revision, Object.keys(files), (file) => read.has(file));
  const targets = planner.targets();
  const cli = targets.find((target) => target.file === entry.file && target.line === entry.line);
  const sink = targets.find((target) => target.module === "sink");
  const cross = targets.find((target) => target.landing);
  assert.equal(cross.requiresBranch, true);
  assert.deepEqual(cross.branchPoints, [{ file: branch.file, line: 3, endLine: 3 }]);
  assert.deepEqual(cross.landing, { file: to.file, line: 2 });
  assert.throws(() => planner.review(cli.id, ref(entry.file, 1), from, []), /实际入口/);
  assert.throws(() => planner.review(cli.id, ref(entry.file, 2, 2, 3), from, []), /本次源码修订/);
  assert.throws(() => planner.review(cli.id, entry, ref("README.md", 2), []), /已选范围/);
  assert.throws(() => planner.review(cli.id, entry, entry, []), /分别提供入口和结果/);
  assert.throws(() => planner.review(cross.id, from, result, [branch]), /接收侧/);
  assert.throws(() => planner.review(cross.id, from, ref(to.file, 2, 3), []), /分支证据/);
  planner.noteGap(cross.id, "调用的运行时入口没有确认");
  assert.equal(planner.summary(true).blocked, 1);
  assert.equal(planner.summary(true).verifiedPaths, 0);
  planner.review(cli.id, entry, from, [branch]);
  assert.equal(planner.summary(true).checked, 0);
  assert.equal(planner.summary(true).verifiedPaths, 1);
  assert.equal(planner.targets()[0].id, sink.id);
  assert.ok(planner.targets().some((target) => target.id === cli.id));
  planner.review(sink.id, to, result, []);
  assert.equal(planner.summary(true).checked, 1);
  planner.review(cross.id, from, ref(to.file, 2, 3), [branch]);
  assert.equal(planner.summary(true).status, "grounded");
  assert.equal(planner.summary(true).checked, 2);
  assert.equal(planner.summary(true).verifiedPaths, 3);
  assert.equal(planner.summary(true).blocked, 0);
  assert.equal(read.has("src/unused.ts"), false);
});

test("an exhausted batch preserves declared gaps across reloads and advances to other modules", () => {
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["part" + i + "/main.ts", "run()"]));
  const create = () => new AnalysisCoverage(fixture(files), Object.keys(files), () => true);
  const planner = create();
  const batch = planner.targets();
  const [first, second] = batch;
  planner.noteGap(first.id, "动态分发目标未确认", true);
  const reasons = new Map(batch.map((path) => [path.id, "缺少场景引用"]));
  assert.equal(planner.defer(batch, reasons, true), true);
  assert.equal(planner.targets().length, 2);
  assert.equal(planner.summary(true).blocked, 6);
  const restored = create();
  restored.restore(planner.snapshot());
  restored.retryDeferred();
  assert.equal(
    restored.reusableTargets().some((path) => path.id === first.id),
    false,
  );
  assert.equal(
    restored.reusableTargets().some((path) => path.id === second.id),
    true,
  );
  assert.equal(restored.targets().find((path) => path.id === first.id).gap, "动态分发目标未确认");
  assert.equal(restored.summary(true).verifiedPaths, 0);
  restored.review(first.id, ref(first.file, 1), ref(first.file, 1), []);
  assert.equal(restored.summary(true).verifiedPaths, 1);
  assert.equal(restored.summary(true).status, "gaps");
});

test("unreadable runtime sources remain project gaps and a one-line CLI can still be evidenced", () => {
  const files = {
    "main.go": 'func main() { print("done") }\n',
    "README.md": "# See CLI",
    "tests/run_test.go": "func TestCheckout(t *testing.T) {}",
  };
  const scope = ["main.go", "README.md"];
  const optionalDocument = {
    gitFiltered: true,
    excluded: 0,
    byteLimitReached: false,
    unavailable: ["docs/design.md", "tests/broken.py"],
  };
  const simple = new AnalysisCoverage(fixture(files, undefined, optionalDocument), scope, () => false);
  const cli = simple.targets()[0];
  simple.review(cli.id, ref("main.go", 1), ref("main.go", 1), []);
  assert.equal(simple.summary(true).status, "grounded");
  assert.equal(simple.summary(true).paths, 1);

  const blocked = new AnalysisCoverage(
    fixture(files, undefined, {
      ...optionalDocument,
      unavailable: [...optionalDocument.unavailable, "engine/core.rs"],
    }),
    scope,
    () => false,
  );
  blocked.review(cli.id, ref("main.go", 1), ref("main.go", 1), []);
  assert.equal(blocked.summary(true).status, "gaps");
  assert.equal(blocked.summary(true).blocked, 1);
  assert.match(blocked.summary(true).gaps[0].reason, /engine\/core\.rs/);
});
