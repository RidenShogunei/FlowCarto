import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createServer } from "node:http";
import { once } from "node:events";
import { packHistory, unpackHistory } from "../src/historyArchive.ts";

const bundle = await build({
  stdin: {
    contents: ["projectLogic", "logicContext", "logicModel"]
      .map((n) => 'export * from "./src/' + n + '";')
      .join(""),
    resolveDir: process.cwd(),
  },
  platform: "node",
  format: "esm",
  bundle: true,
  write: false,
});
const { requestLogic, readLogicLayer, validAtlas, fromReport, logicFiles, packetText, detailPacket } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const selection = { scope: "product", paths: { include: [], exclude: [] } };
const profile = { model: "fixture", endpoint: "http://127.0.0.1", key: "never-serialize-this" };
const at = (file, revision = 0, line = 1) => ({ file, line, endLine: line, revision });
const revision = (
  id = 0,
  files = {
    "app.ts": "export function start(){ return run() }",
    "lib.ts": "export function run(){return 30}",
    "view.ts": "export function view(){return 3}",
  },
) => ({ id, files, changes: [], status: "ready" });
const dataFor = (r) => ({
  revision: r.id,
  files: Object.keys(r.files).map((file) => ({ file, language: "typescript", symbols: [] })),
  entries: [],
  links: [],
  issues: [],
  changes: [],
  round: { base: 0, changes: [] },
});
const node = (title, ref) => ({
  title,
  role: "用户",
  input: "事件",
  rule: "判断输入",
  output: "结果",
  refs: [ref],
});
const edge = (from, to) => ({ from, to, label: "通知", when: "输入有效时", kind: "condition", refs: [1, 2] });
const sample = { title: "项目目标", nodes: [node("开始", 1), node("处理", 2)], edges: [edge("开始", "处理")] };
const parse = (source = sample, refs = [at("app.ts"), at("lib.ts")]) =>
  readLogicLayer(JSON.stringify(source), refs);
test("model locations come only from supplied evidence, ambiguous or missing wires stay out of the graph", () => {
  const refs = [at("app.ts", 17), at("lib.ts", 17, 2)];
  const layer = parse(
    {
      ...sample,
      edges: [edge("用户开始", "处理"), edge("用户", "处理"), edge(2, 9), { ...edge(2, 1), refs: [55] }],
    },
    refs,
  );
  assert.equal(layer.omitted, 3);
  assert.deepEqual(layer.edges, [
    { from: 0, to: 1, kind: "condition", label: "通知", when: "输入有效时", evidence: refs },
  ]);
  assert.deepEqual(layer.nodes[1].evidence, [refs[1]]);
  assert.throws(() => parse({ ...sample, nodes: [node("编造", 3)] }, refs), /未提供/);
  assert.throws(() => parse({ ...sample, nodes: [node("重复", 1), node("重复", 2)] }), /不同/);
  assert.throws(() => readLogicLayer("not json", refs), /JSON/);
});

test("model drilldown supports projects without HTTP and respects the authorized scope", () => {
  const source = {
    ...revision().files,
    "tests/sample.test.ts": "export const demo='TEST';",
    "private.ts": "export const key='EXCLUDED';",
  };
  source["app.ts"] =
    Array.from({ length: 28 }, (_, i) => "export const named" + i + "=" + i + ";").join("\n") + "\n7";
  const rev = revision(1, source),
    data = dataFor(rev);
  data.links = [{ kind: "call", source: at("app.ts", 1, 29), target: at("private.ts", 1) }];
  rev.changes = [{ kind: "edited", file: "app.ts", ranges: [{ newStart: 29, newLength: 1 }] }];
  assert.ok(!logicFiles(rev, data, selection).includes("tests/sample.test.ts"));
  const allowed = logicFiles(rev, data, {
    scope: "all",
    paths: { include: ["app.ts", "lib.ts"], exclude: ["private.ts"] },
  });
  assert.deepEqual(allowed, ["app.ts", "lib.ts"]);
  const detail = detailPacket(rev, data, allowed, { ...node("输入", 1), evidence: [at("app.ts", 1, 29)] });
  assert.ok(detail.evidence.length);
  assert.doesNotMatch(packetText(detail), /private|EXCLUDED|sample\.test/);
});

test("the second model pass restricts endpoints to actions from this packet", async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const response =
      requests.length === 1
        ? { title: "项目目标", actions: sample.nodes.map(({ title, ...n }) => ({ action: title, ...n })) }
        : { edges: sample.edges };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: JSON.stringify(response) }, finish_reason: "stop" }],
      }),
    );
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const packet = { evidence: [at("app.ts"), at("lib.ts")].map((r) => ({ ...r, text: "function test(){}" })) };
  const layer = await requestLogic(
    { ...profile, key: "", endpoint: "http://127.0.0.1:" + server.address().port + "/v1" },
    packet,
    new AbortController().signal,
  );
  assert.equal(requests.length, 2);
  const props = requests[1].response_format.json_schema.schema.properties.edges.items.properties;
  assert.deepEqual(props.from.enum, ["开始", "处理"]);
  assert.deepEqual(props.to.enum, props.from.enum);
  assert.deepEqual(layer, parse());
});

test("legacy scenes preserve branches, never create a sequence from display order or mixed revisions", () => {
  const flow = {
    title: "程序",
    summary: "启动",
    steps: [
      { title: "读取", detail: "取输入", evidence: [at("app.ts")] },
      { title: "判断", detail: "处理", evidence: [at("lib.ts")] },
      { title: "旧", detail: "已失效", evidence: [at("old.ts", 1)] },
    ],
  };
  const report = {
    flows: [flow, { ...flow, title: "另一入口" }],
    sceneLinks: [{ ...edge(1, 2), title: "相邻", detail: "", evidence: [at("app.ts")] }],
  };
  const a = fromReport(report, 0, true);
  assert.ok(a.partial);
  assert.equal(a.layers.root.nodes.length, 2);
  assert.equal(a.layers["root/0"].nodes.length, 2);
  assert.equal(a.layers.root.edges.length + a.layers["root/0"].edges.length, 0);
});

test("history round trip validates graph locations and parent paths independently of source snapshots", () => {
  const files = revision().files,
    git = { kind: "none" };
  const graph = { revision: 0, origin: "model", files: 3, total: 3, layers: { root: parse(), "root/1": parse() } };
  const point = {
    id: 0,
    files,
    git,
    checkpoint: true,
    createdAt: 1,
    structure: { files: [], entries: [], links: [] },
  };
  const packed = packHistory(
    {
      base: 0,
      points: [point],
      startedAt: 1,
      readings: { identity: "b".repeat(64), notes: new Map(), graphs: new Map([[0, graph]]) },
    },
    files,
    git,
    1024 * 1024,
  );
  assert.ok(validAtlas(graph, files, 0));
  const restored = unpackHistory(structuredClone(packed), files, git, 0);
  assert.deepEqual(restored.readings.graphs.get(0), graph);
  const illegal = { ...graph, layers: { root: parse(), "root/3": parse() } };
  assert.equal(validAtlas(illegal, files, 0), false);
  packed.items[0].graph.layers.root.nodes[0].evidence[0].line = 99;
  const stillReadable = unpackHistory(packed, files, git, 0);
  assert.equal(stillReadable.points.length, 1);
  assert.equal(stillReadable.readings.graphs.size, 0);
});
