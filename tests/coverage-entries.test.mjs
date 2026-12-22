import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: ["businessEvidence", "businessRun"].map((n) => 'export * from "./src/' + n + '"').join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { BusinessEvidence, BusinessRun } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

function revision(files, entries) {
  return {
    id: 11,
    parent: null,
    createdAt: 0,
    status: "ready",
    changes: [],
    files: Object.freeze(files),
    indexes: {
      script: {
        revision: 11,
        issues: [],
        structure: { files: [], links: [], entries },
      },
    },
  };
}

test("declared entry anchors survive sampling when their lines never enter the ranked pool", () => {
  const count = 38;
  const files = {};
  const entries = [];
  for (let i = 0; i < count; i++) {
    const file = "routes/r" + i + ".ts";
    const filler = Array.from(
      { length: 40 },
      (_, j) => '  if (ok) return respond({ status: "success", message: "row ' + j + '" });',
    ).join("\n");
    files[file] = "// entry anchor " + i + "\nexport function handler() {\n" + filler + "\n}";
    entries.push({
      kind: "http",
      title: "Route " + i,
      source: { file, line: 1, endLine: 1, revision: 11 },
    });
  }
  const scope = Object.keys(files);
  const packet = new BusinessEvidence(revision(files, entries), scope).packet();
  assert.equal(packet.entries.length, count);
  assert.equal(packet.omitted, 0);
  for (const entry of packet.entries) assert.ok(packet.lines.has(entry.id));
});

test("credential entry lines stay omitted instead of being invented into the packet", () => {
  const files = {
    "api.ts":
      "// public route\nexport function ok() { return 1; }\nconst token = 'secret-entry-credential-value';",
  };
  const entries = [
    { kind: "http", title: "OK", source: { file: "api.ts", line: 2, endLine: 2, revision: 11 } },
    { kind: "http", title: "Hidden", source: { file: "api.ts", line: 3, endLine: 3, revision: 11 } },
  ];
  const packet = new BusinessEvidence(revision(files, entries), ["api.ts"]).packet();
  assert.equal(packet.entries.length, 1);
  assert.equal(packet.omitted, 1);
  assert.doesNotMatch(packet.text, /secret-entry-credential-value/);
});

test("compact retries keep reserved entry refs from the original packet", () => {
  const files = {
    "svc.ts":
      "// entry root\n" +
      Array.from({ length: 80 }, (_, i) => "export function step" + i + "() { return guard(); }").join("\n"),
  };
  const entries = [
    { kind: "script", title: "Run", source: { file: "svc.ts", line: 1, endLine: 1, revision: 11 } },
  ];
  const rev = revision(files, entries);
  const evidence = new BusinessEvidence(rev, ["svc.ts"]);
  const full = evidence.packet();
  assert.equal(full.entries.length, 1);
  assert.ok(full.lines.has("F1:1"));
  const compact = evidence.packet([], [], full);
  assert.equal(compact.entries.length, 1);
  assert.ok(compact.lines.has("F1:1"));
  assert.equal(compact.omitted, 0);
});

test("overview coverage surfaces packet omitted counts without inventing entry coverage", () => {
  const files = {
    "only.ts": "// anchor\nexport function work() { return 1; }\nconst apiKey = 'hidden-entry-credential';",
  };
  const entries = [
    { kind: "http", title: "Work", source: { file: "only.ts", line: 2, endLine: 2, revision: 11 } },
    { kind: "http", title: "Secret", source: { file: "only.ts", line: 3, endLine: 3, revision: 11 } },
  ];
  const rev = revision(files, entries);
  const packet = new BusinessEvidence(rev, ["only.ts"]).packet();
  assert.equal(packet.omitted, 1);
  const scope = { projectFiles: 1, files: 1 };
  const run = new BusinessRun(rev, ["only.ts"], "gen", scope);
  run.state.omitted = packet.omitted;
  const gaps = run.coverage().analysis.gaps;
  assert.ok(gaps.some((g) => g.module === "入口覆盖" && /还有 1 个入口未分配/.test(g.reason)));
});
