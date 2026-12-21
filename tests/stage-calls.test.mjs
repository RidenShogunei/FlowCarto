import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { stageCalls } from "../src/stageCalls.ts";

const main = "src/entry.py",
  parser = "src/parser.py",
  output = "src/format.py";
const ref = (file, line, endLine = line) => ({ file, line, endLine });
const link = (line, target = parser) => ({
  kind: "call",
  label: "submit → parse",
  source: ref(main, line),
  target: ref(target, 2, 5),
});
const step = (...evidence) => ({ title: "处理", detail: "处理输入", evidence });
const scene = (...steps) => ({ title: "接收请求", steps, transitions: [] });
const snapshot = (links) => ({
  id: 0,
  files: { [main]: "\n".repeat(50), [parser]: "\n".repeat(10), [output]: "\n".repeat(10) },
  indexes: {
    python: {
      revision: 0,
      structure: {
        links,
        files: [{ file: parser, symbols: [{ kind: "function", name: "parse_input", source: ref(parser, 2, 5) }] }],
      },
    },
  },
});
const all = () => true;

test("a local relay resolves one cross-file hop inside its own lexical function, never its nested helper", () => {
  const files = {
    "main.py": [
      "from query import query",
      "def run(text):",
      "    def hidden():",
      "        return query('inner')",
      "    return query(text)",
      "def other():",
      "    return query('other')",
      "if __name__ == '__main__':",
      "    run('input')",
    ].join("\n"),
    "query.py": "def query(text):\n    return text.strip()",
  };
  const { pythonStructure: structure } = JSON.parse(
    execFileSync("python", ["-B", "analyzer/analyze.py"], {
      input: JSON.stringify({ files }),
      encoding: "utf8",
    }),
  );
  const revision = { id: 7, files, indexes: { python: { revision: 7, structure } } };
  const entry = step(ref("main.py", 8, 9)),
    direct = step(ref("main.py", 5));
  const flows = [scene(entry, entry), scene(entry, direct)];
  const [relay, preferred] = stageCalls(revision, flows, all);
  assert.deepEqual(relay.steps[0].calls, [
    {
      via: {
        title: "run",
        source: { ...ref("main.py", 9), revision: 7 },
        target: { ...ref("main.py", 2), revision: 7 },
      },
      title: "query",
      source: { ...ref("main.py", 5), revision: 7 },
      target: { ...ref("query.py", 1), revision: 7 },
    },
  ]);
  assert.equal(relay.steps[1].calls, undefined);
  assert.equal(preferred.steps[0].calls, undefined);
  assert.equal(preferred.steps[1].calls.length, 1);
  assert.equal(preferred.steps[1].calls[0].via, undefined);
  assert.deepEqual(
    stageCalls(revision, flows, (file) => file !== "query.py"),
    flows,
  );
});

test("a relay needs an exact declaration and an indexed caller, with no ambiguous inner scope", () => {
  const local = { ...link(25), target: ref(main, 2), label: "main → run" };
  const cross = { ...link(6), label: "run → parse" };
  const revision = snapshot([cross, local]);
  const flows = [scene(step(ref(main, 25)))];
  const symbols = [];
  revision.indexes.python.structure.files.push({ file: main, symbols });
  assert.deepEqual(stageCalls(revision, flows, all), flows);
  symbols.push({ kind: "function", name: "run", source: ref(main, 2, 12) });
  assert.equal(stageCalls(revision, flows, all)[0].steps[0].calls[0].via.title, "run");
  cross.label = "parse";
  assert.deepEqual(stageCalls(revision, flows, all), flows);
  cross.label = "run → parse";
  symbols.push({ kind: "function", name: "other", source: ref(main, 5, 8) });
  assert.deepEqual(stageCalls(revision, flows, all), flows);
});

test("shared 30-line evidence attaches each direct call to the first citing step per scene only", () => {
  const range = ref(main, 5, 34);
  const flows = [scene(step(range, range), step(range), step(ref(main, 35))), scene(step(range))];
  const revision = snapshot([
    link(4),
    link(5),
    link(5),
    { ...link(34, output), label: "submit → format" },
    link(35),
    { ...link(36), source: ref(parser, 4), target: ref(output, 2) },
  ]);
  const before = structuredClone({ revision, flows });
  const result = stageCalls(revision, flows, all);
  const [first, second, third] = result[0].steps;
  assert.deepEqual(
    first.calls.map((call) => call.title),
    ["parse_input", "format"],
  );
  assert.deepEqual(first.calls[0].source, { ...ref(main, 5), revision: 0 });
  assert.deepEqual(first.calls[0].target, { ...ref(parser, 2, 5), revision: 0 });
  assert.equal(second.calls, undefined);
  assert.deepEqual(
    third.calls.map((call) => call.source.line),
    [35],
  );
  assert.deepEqual(result[1].steps[0].calls, first.calls);
  assert.deepEqual(result[0].transitions, []);
  assert.deepEqual({ revision, flows }, before);
});

test("skip non-calls, stale, unresolved, same-file, missing or partially cited locations", () => {
  const revision = snapshot([
    { ...link(5), kind: "import" },
    link(6, main),
    { ...link(7), pending: true },
    { ...link(8), unresolved: true },
    { ...link(9), target: undefined },
    link(10, "unknown.py"),
    { ...link(11), target: { ...ref(parser, 2), revision: 2 } },
    { ...link(12), source: ref(main, 12, 13) },
    link(14),
  ]);
  revision.indexes.script = { failed: true, structure: { files: [], links: [link(5)] } };
  const flows = [scene(step(ref(main, 5, 12)), step({ ...ref(main, 14), revision: 1 }))];
  assert.deepEqual(stageCalls(revision, flows, all), flows);
  assert.deepEqual(stageCalls({ ...revision, indexes: undefined }, flows, all), flows);
});

test("respect both ends of the path scope, including narrower scopes after a previous projection", () => {
  const revision = snapshot([link(5), link(6, output)]);
  const flows = [scene(step(ref(main, 1, 10)))];
  const first = stageCalls(revision, flows, all);
  const restricted = stageCalls(revision, first, (file) => file !== parser);
  assert.deepEqual(
    restricted[0].steps[0].calls.map((call) => call.target.file),
    [output],
  );
  assert.deepEqual(
    stageCalls(revision, first, (file) => file !== main),
    flows,
  );
  revision.inventory = { unavailable: [output] };
  assert.deepEqual(
    stageCalls(revision, first, (file) => file !== parser),
    flows,
  );
  assert.equal(first[0].steps[0].calls.length, 2);
});

test("a reused language index keeps exact locations but opens the current revision", () => {
  const revision = snapshot([
    { ...link(3), source: { ...ref(main, 3), revision: 0 }, target: { ...ref(parser, 2, 5), revision: 0 } },
  ]);
  revision.id = 8;
  const flows = [scene(step({ ...ref(main, 3), revision: 8 }))];
  const [call] = stageCalls(revision, flows, all)[0].steps[0].calls;
  assert.deepEqual(call.source, { ...ref(main, 3), revision: 8 });
  assert.deepEqual(call.target, { ...ref(parser, 2, 5), revision: 8 });
});
