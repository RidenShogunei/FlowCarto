import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { build } from "esbuild";
import { createWideProject } from "./fixtures/model/create-wide-project.mjs";

const bundle = await build({
  stdin: {
    contents:
      'export * from "./src/modelAnalysis"; export * from "./src/modelApi"; export * from "./src/workspaceCache"; export * from "./src/projectGuide"; export * from "./src/analysisExport";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { ModelAnalysis, probeCapabilities, WorkspaceCache, projectGuide, scenesMarkdown } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

async function server(t, respond) {
  const errors = [];
  const mock = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      await respond(JSON.parse(Buffer.concat(chunks).toString("utf8")), res);
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(async () => {
    mock.closeAllConnections();
    await new Promise((resolve) => mock.close(resolve));
    for (const error of errors) throw error;
  });
  return { endpoint: "http://127.0.0.1:" + mock.address().port + "/v1", model: "mock", key: "" };
}

async function waitFor(predicate) {
  for (let i = 0; i < 250; i++) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out waiting for an observable update");
}

function stream(res) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.flushHeaders();
  const send = (delta, reason) =>
    res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + "\n\n");
  return {
    text: (content) => send({ content }),
    thinking: (text) => send({ reasoning_content: text }),
    tool: (tool_calls) => send({ tool_calls }),
    finish: (reason = "stop", usage) => {
      send({}, reason);
      if (usage) res.write("data: " + JSON.stringify({ choices: [], usage }) + "\n\n");
      res.end("data: [DONE]\n\n");
    },
  };
}
const lines = (records) => records.map((record) => JSON.stringify(record) + "\n").join("");
const scene = (id, anchor) => [
  { type: "scene", id, title: "执行 " + id, trigger: "收到命令", outcome: "返回审核结果", anchor },
  {
    type: "step",
    scene: id,
    id: "audit",
    title: "核对额度",
    detail: "读取记录后生成审核结果。",
    evidence: [anchor],
  },
  { type: "scene_done", scene: id },
];
const completed = { type: "done", sufficient: true };
const snapshot = (id, files) => ({ id, files, changes: [], status: "ready" });

const extensionProject = () =>
  snapshot(8, {
    "package.json": JSON.stringify({
      name: "review-tools",
      engines: { vscode: "^1.100.0" },
      main: "./dist/host.cjs",
      contributes: {
        commands: [
          { command: "review.demo", title: "运行演示" },
          { command: "review.inspect", title: "审查代码" },
        ],
      },
    }),
    "README.md": "给审查者查看变更\n\n运行演示可以看示例。",
    "src/host.ts": [
      "export function activate(context) {",
      '  vscode.commands.registerCommand("review.demo", showExample);',
      '  vscode.commands.registerCommand("review.inspect", inspect);',
      "  const panel = createView();",
      "  return panel;",
      "}",
    ].join("\n"),
  });
test("compiled host entries are resolved inside the scope and demo commands stay secondary", () => {
  const rev = extensionProject();
  const files = Object.keys(rev.files);
  const found = projectGuide(rev, files, () => true);
  assert.equal(found.kind, "VS Code 扩展");
  assert.deepEqual(
    found.entries.map((e) => [e.source.file, e.source.line, e.source.revision]),
    [
      ["src/host.ts", 1, 8],
      ["src/host.ts", 3, 8],
    ],
  );
  assert.equal(
    projectGuide(rev, files, (f) => f !== "src/host.ts"),
    undefined,
  );
  assert.equal(
    projectGuide(rev, files, (f) => f !== "package.json"),
    undefined,
  );
  assert.ok(!projectGuide(rev, files, (f) => f !== "README.md").windows.some((w) => w.file === "README.md"));
  rev.files["src/host.js"] = rev.files["src/host.ts"];
  assert.equal(
    projectGuide(rev, Object.keys(rev.files), () => true),
    undefined,
  );
});
test("a Python console script resolves its actual function, never an excluded module", () => {
  const rev = snapshot(7, {
    "pyproject.toml": '[project]\nname = "exporter"\n[project.scripts]\nship = "pkg.send:main"\n',
    "src/pkg/send.py": "import sys\ndef main():\n    return process(sys.argv)",
  });
  const guide = projectGuide(rev, Object.keys(rev.files), () => true);
  assert.deepEqual(
    guide.entries.map((e) => [e.title, e.source.line]),
    [["ship", 2]],
  );
  assert.equal(
    projectGuide(rev, ["pyproject.toml"], () => true),
    undefined,
  );
});
test("project orientation and confirmed goals survive a restart, and a bad result cannot populate the map", async (t) => {
  const rev = extensionProject();
  let briefs = 0,
    attempts = 0;
  const profile = await server(t, (body, res) => {
    const packet = JSON.parse(body.messages[1].content);
    const output = stream(res);
    const root = packet.project.entries[0].entry;
    const docs = packet.checkpoint.readings.find((r) => r.file === "README.md").evidence;
    const source = packet.checkpoint.readings.find((r) => r.file === "src/host.ts" && r.line === 1).evidence;
    if (!packet.target) {
      briefs++;
      output.text(
        lines([{ type: "overview", audience: "维护者", purpose: "审查变更", evidence: [root, docs + "@1"] }]),
      );
    } else {
      attempts++;
      const entry = packet.target.entry;
      const result = source + (attempts === 1 ? "@90" : "@5");
      output.text(
        lines([
          {
            type: "journey",
            title: packet.target.title,
            trigger: "执行",
            input: "工作区",
            outcome: "面板",
            entry,
            result,
            core: 2,
            steps: [
              { title: "触发", detail: "接收", evidence: [entry], handoff: "请求" },
              { title: "准备", detail: "创建面板", evidence: [source + "@4"], handoff: "状态" },
              { title: "返回", detail: "交付面板", evidence: [result] },
            ],
          },
        ]),
      );
    }
    output.finish();
  });
  const run = async (saved, rounds) => {
    const model = new ModelAnalysis(profile, () => {});
    model.latestChanged(rev);
    if (saved) model.restore(rev, structuredClone(saved));
    model.roundBudget = () => rounds;
    await model.run(
      rev,
      model.view(rev).target,
      undefined,
      "product",
      !!saved,
      { include: [], exclude: [] },
      true,
    );
    return model.snapshot(rev);
  };
  const partial = await run(undefined, 2);
  assert.equal(partial.agent.overview.purpose, "审查变更");
  assert.equal(partial.agent.project.nodes.length, 0);
  const next = await run(partial, 1);
  assert.equal(next.agent.project.nodes.length, 3);
  const { report } = await run(next, 3);
  assert.equal(briefs, 1);
  assert.equal(attempts, 3);
  assert.equal(report.generationId, partial.agent.generationId);
  assert.equal(report.coverage.complete, true);
  assert.equal(report.coverage.analysis.verifiedPaths, 2);
  assert.deepEqual(
    report.overview.entries.map((e) => e.scene),
    report.flows.map((s) => s.id),
  );
  assert.deepEqual(
    report.flows.map((s) => s.category),
    ["core", "core"],
  );
  assert.deepEqual(
    report.project.nodes.map((n) => n.role),
    ["entry", "responsibility", "outcome", "entry", "responsibility", "outcome"],
  );
  assert.match(
    scenesMarkdown({ ...rev, createdAt: 0 }, report, false),
    /使用者.*维护者[\s\S]*主要入口[\s\S]*核心流程/,
  );
});

test("streaming native tools can reach files outside the initial map and publish a clickable report before the provider ends", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "workbench-agent-wide-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createWideProject(root);
  const names = await readdir(root, { recursive: true, withFileTypes: true });
  const files = Object.fromEntries(
    await Promise.all(
      names
        .filter((ent) => ent.isFile())
        .map(async (ent) => {
          const full = join(ent.parentPath, ent.name);
          return [full.slice(root.length + 1).replaceAll("\\", "/"), await readFile(full, "utf8")];
        }),
    ),
  );
  assert.ok(Object.keys(files).length > 240);
  let releaseStep,
    finish,
    automaticallyContinued = false;
  const deep = fixture.anchors.deepFeature;
  const auxiliary = fixture.anchors.checkoutFixture;
  const profile = await server(t, (body, res) => {
    const toolMessages = body.messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.parse(message.content));
    const output = stream(res);
    if (JSON.parse(body.messages[1].content).continuing) {
      automaticallyContinued = true;
      return;
    }
    assert.ok(body.tools.some((tool) => tool.function.name === "search_text"));
    if (!toolMessages.length) {
      assert.ok(!body.messages[1].content.includes(fixture.deepEvidence.marker));
      output.tool([{ index: 0, id: "search", function: { name: "search_text", arguments: '{"query":' } }]);
      output.tool([{ index: 0, function: { arguments: JSON.stringify(fixture.deepEvidence.marker) + "}" } }]);
      output.finish("tool_calls");
    } else if (!toolMessages.some((entry) => entry.file === deep)) {
      assert.ok(toolMessages[0].items.some((ref) => ref.file === deep));
      output.tool([
        { index: 0, id: "deep", function: { name: "read_file", arguments: JSON.stringify({ file: deep }) } },
        {
          index: 1,
          id: "example",
          function: { name: "read_file", arguments: JSON.stringify({ file: auxiliary }) },
        },
      ]);
      output.finish("tool_calls");
    } else {
      const ref = toolMessages.find((entry) => entry.file === deep);
      const fixtureRef = toolMessages.find((entry) => entry.file === auxiliary);
      assert.match(ref.text, /balance === 0/);
      output.text(lines([scene("feature-1", ref.evidence)[0]]));
      const step = JSON.stringify(scene("feature-1", ref.evidence)[1]);
      const offset = step.indexOf("读取记录") + 4;
      output.text(step.slice(0, offset));
      releaseStep = () => output.text(step.slice(offset) + "\n" + lines([scene("feature-1", ref.evidence)[2]]));
      finish = () => {
        output.text(
          lines(Array.from({ length: 7 }, (_, index) => scene("feature-" + (index + 2), ref.evidence)).flat()),
        );
        output.text(lines([...scene("test-fixture", fixtureRef.evidence), completed]));
        output.finish();
      };
    }
  });
  const original = snapshot(4, files);
  const controller = new ModelAnalysis(profile, () => {});
  const work = controller.run(original, controller.view(original).target);
  await waitFor(() => typeof releaseStep === "function");
  assert.equal(
    controller.view(original).draft?.text,
    undefined,
    "unvalidated provider text is not stored in the user-facing draft",
  );
  assert.equal(controller.view(original).report, undefined);
  const later = snapshot(5, { ...files, [deep]: "export const removed = true" });
  controller.latestChanged(later);
  releaseStep();
  const node = await waitFor(() => controller.view(later, true).draft?.report.flows[0]);
  assert.equal(node.id, "feature-1");
  assert.equal(controller.view(original).report, undefined);
  finish();
  await waitFor(() => automaticallyContinued);
  controller.cancelGeneration();
  await work;
  const view = controller.view(original);
  const { report, status } = view.draft;
  assert.equal(status, "cancelled");
  assert.equal(report.flows.length, 8);
  assert.equal(report.flows[0].id, "feature-1");
  assert.equal(report.flows[0].steps[0].evidence[0].revision, 4);
  assert.equal(report.flows[0].steps[0].evidence[0].file, deep);
  assert.ok(view.coverage.pending > 240);
  assert.equal(view.coverage.analysis.status, "gaps");
  assert.equal(
    report.flows.some((flow) => flow.id === "test-fixture"),
    false,
  );
});

test("compatible JSON actions retain a confirmed report when a new request is cancelled", async (t) => {
  let current;
  let fail = false;
  let awaitingResume = false;
  const file = "app.ts";
  const profile = await server(t, (body, res) => {
    if (body.tools) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "tools not supported" }));
      return;
    }
    const initial = JSON.parse(body.messages[1].content);
    const last = JSON.parse(body.messages.at(-1).content);
    const output = stream(res);
    const evidence = last.results?.[0]?.result?.evidence ?? initial.checkpoint.readings[0]?.evidence;
    const review = {
      type: "review",
      path: initial.coverageTargets[0].id,
      scene: "entry",
      entry: evidence,
      outcome: evidence,
      branches: [],
    };
    if (initial.resumed && awaitingResume) {
      output.text(lines([review, completed]));
      output.finish();
    } else if (!evidence) {
      output.text(lines([{ type: "action", tool: "read_file", args: { file } }]));
      output.finish();
    } else {
      output.text(lines([...scene("entry", evidence)]));
      if (awaitingResume) {
        output.text(lines([{ type: "done", sufficient: false }]));
        output.finish();
      } else if (!fail) {
        output.text(lines([review, completed]));
        output.finish();
      } else current = output;
    }
  });
  const revision = snapshot(3, { [file]: "export function run(){ return 'go'; }" });
  const controller = new ModelAnalysis(profile, () => {});
  const target = controller.view(revision).target;
  await controller.run(revision, target);
  const good = controller.view(revision).report;
  assert.equal(good.flows[0].id, "entry");
  fail = true;
  const running = controller.run(revision, target);
  const partial = await waitFor(() => current && controller.view(revision).draft?.report.flows[0]);
  assert.equal(partial.id, "entry");
  assert.equal(controller.view(revision).report, good);
  const diagnostics = controller.view(revision).diagnostics;
  assert.equal(diagnostics.rounds, 2);
  controller.cancelGeneration();
  await running;
  assert.equal(controller.view(revision).draft.status, "cancelled");
  assert.equal(controller.view(revision).diagnostics, diagnostics);
  assert.equal(controller.view(revision).report, good);

  awaitingResume = true;
  await controller.run(revision, target);
  const paused = controller.view(revision).draft;
  assert.equal(paused.status, "partial");
  await controller.run(revision, target, undefined, "product", true);
  assert.equal(controller.view(revision).report.generationId, paused.report.generationId);
});

test("repeated tool requests do not substitute for evidence from another module", async (t) => {
  let turn = 0;
  const file = "app/cli.ts";
  const other = "analyzer/inspect.py";
  const profile = await server(t, (body, res) => {
    turn++;
    const initial = JSON.parse(body.messages[1].content);
    const output = stream(res);
    if (turn <= 3) {
      assert.ok(body.tools.length);
      assert.ok(!initial.checkpoint.readings.some((item) => item.file === other));
      output.tool([
        { index: 0, id: "read-" + turn, function: { name: "read_file", arguments: JSON.stringify({ file }) } },
      ]);
      output.finish("tool_calls");
      return;
    }
    if (turn > 4) {
      assert.equal(initial.continuing, true);
      if (turn >= 6)
        assert.deepEqual(
          initial.coverageTargets.map((target) => target.file),
          [file],
        );
      output.text(lines([completed]));
      output.finish();
      return;
    }
    assert.equal(body.tools, undefined);
    assert.equal(
      body.messages.some((message) => message.role === "tool"),
      false,
    );
    const proof = initial.checkpoint.readings.find((item) => item.file === file);
    const newProof = initial.checkpoint.readings.find((item) => item.file === other);
    assert.match(proof.text, /execute/);
    assert.match(newProof.text, /inspect/);
    output.text(lines([...scene("cli", proof.evidence), completed]));
    output.finish();
  });
  const rev = snapshot(0, {
    [file]: "export function execute() { return 'ready'; }",
    [other]: "def inspect(): pass",
  });
  const controller = new ModelAnalysis(profile, () => {});
  await controller.run(rev, controller.view(rev).target);
  assert.equal(turn, 7);
  const view = controller.view(rev);
  assert.equal(view.draft.pauseReason, "no-progress");
  assert.equal(view.draft.report.flows[0].id, "cli");
  assert.equal(view.coverage.pending, 0);
  assert.equal(view.coverage.analysis.verifiedPaths, 0);
  assert.equal(view.coverage.analysis.status, "gaps");
});

test("the same source file can support both a user goal and a separate benchmark scene", async (t) => {
  const api = "app/qa.py",
    command = "scripts/build_dataset.py",
    evalScript = "agent_harness/eval/run_eval.py";
  const dataset = "maintenance/prepare_sample.py";
  const files = {
    "pyproject.toml": "[project.scripts]\ndataset-export = 'scripts.build_dataset:run'\n",
    [api]:
      "def ask(question):\n    query = question.strip()\n    hits = find(query)\n    return format_answer(hits)\n\ndef benchmark():\n    return score(ask('example'))",
    [command]: "def run():\n    return export_rows()",
    [evalScript]: "def run():\n    return score_fixtures()",
    [dataset]: "def prepare():\n    return seed_fixtures()",
  };
  const revision = {
    ...snapshot(0, files),
    indexes: {
      python: {
        revision: 0,
        structure: {
          files: [],
          entries: [{ kind: "http", title: "POST /ask", source: { file: api, line: 1, endLine: 1 } }],
          links: [],
        },
      },
    },
  };
  const points = [
    [api, 1],
    [api, 2],
    [api, 3],
    [api, 4],
    [api, 6],
    [command, 1],
    [evalScript, 1],
    [dataset, 1],
  ];
  let turn = 0;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content);
    const out = stream(res);
    if (++turn === 1) {
      out.text(
        lines(
          points.map(([file, line]) => ({ type: "action", tool: "read_file", args: { file, line, count: 1 } })),
        ),
      );
    } else if (turn === 2) {
      const proof = (file, line = 1) =>
        input.checkpoint.readings.find((item) => item.file === file && item.line === line).evidence;
      const evidence = proof(api);
      const start = {
        ...scene("ask", evidence)[0],
        title: "提交问题并查看引用答案",
        trigger: "读者调用 POST /ask",
        input: "问题文本",
        outcome: "答案和来源",
        purpose: { group: "product", reason: "公开问答入口", evidence: [evidence] },
      };
      const steps = [
        ["prepare", "处理输入", 2],
        ["search", "查询资料", 3],
        ["return", "返回引用答案", 4],
      ].map(([id, title, line]) => ({
        type: "step",
        scene: "ask",
        id,
        title,
        detail: title,
        evidence: [proof(api, line)],
      }));
      const benchmark = scene("benchmark", proof(api, 6));
      benchmark[0].purpose = { group: "development", reason: "开发者运行基准评分", evidence: [proof(api, 6)] };
      const path = input.coverageTargets.find((target) => target.file === api).id;
      out.text(
        lines([
          start,
          ...steps,
          { type: "scene_done", scene: "ask" },
          { type: "review", path, scene: "ask", entry: evidence, outcome: proof(api, 4) },
          ...scene("export", proof(command)),
          ...benchmark,
          ...scene("eval", proof(evalScript)),
          ...scene("seed", proof(dataset)),
          completed,
        ]),
      );
    } else out.text(lines([completed]));
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  await model.run(revision, model.view(revision).target, undefined, "all");
  const { flows } = model.view(revision).draft.report;
  assert.deepEqual(
    flows.filter((flow) => flow.group === "product").map((flow) => flow.id),
    ["ask", "export"],
  );
  assert.deepEqual(
    flows.filter((flow) => flow.group === "development").map((flow) => flow.id),
    ["benchmark", "eval", "seed"],
  );
  assert.deepEqual(
    flows[0].steps.map((step) => step.id),
    ["prepare", "search", "return"],
  );
  assert.equal(flows[0].input, "问题文本");
  assert.equal(flows[0].verification.entry.line, 1);
  assert.equal(flows[0].verification.outcome.line, 4);
  assert.equal(flows[2].purpose.evidence[0].line, 6);
  assert.equal(flows[2].verification.outcome, undefined);
});

test("after repeated reads, the workbench verifies a path by reading new lines in the same in-scope file", async (t) => {
  const file = "app/checkout.ts";
  const excluded = "app/other.ts";
  const files = {
    [file]: [
      "export function checkout(eligible: boolean) {",
      ...Array(24).fill("  // checkout rules"),
      "  if (!eligible) return 'ineligible';",
      "  return 'placed';",
      "}",
    ].join("\n"),
    [excluded]: "export const unrelated = 'EXCLUDED_CHECKOUT_NOTE';",
  };
  let repeated = 0;
  let firstEvidence;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content);
    assert.ok(!JSON.stringify(body).includes("EXCLUDED_CHECKOUT_NOTE"));
    const output = stream(res);
    const readings = input.checkpoint.readings;
    const result = readings.find((item) => item.text.includes("return 'placed'"));
    if (!result) {
      assert.ok(++repeated <= 3);
      firstEvidence ??= readings.find((item) => item.file === file && item.line === 1)?.evidence;
      output.tool([
        {
          index: 0,
          id: "checkout-" + repeated,
          function: { name: "read_file", arguments: JSON.stringify({ file, line: 1, count: 1 }) },
        },
      ]);
      output.finish("tool_calls");
      return;
    }
    assert.equal(repeated, 3);
    assert.equal(input.continuing, true);
    assert.equal(input.coverage.scopeRead, 1);
    assert.equal(input.coverage.scopeFiles, 1);
    assert.equal(result.line, 2);
    output.text(
      lines([
        {
          type: "scene",
          id: "checkout",
          title: "结算",
          trigger: "提交订单",
          outcome: "返回下单状态",
          anchor: firstEvidence,
        },
        {
          type: "step",
          scene: "checkout",
          id: "entry",
          title: "接收订单",
          detail: "接收结算调用。",
          evidence: [firstEvidence],
        },
        {
          type: "step",
          scene: "checkout",
          id: "result",
          title: "返回结算结果",
          detail: "按资格返回下单状态。",
          evidence: [result.evidence],
        },
        { type: "scene_done", scene: "checkout" },
        {
          type: "review",
          path: input.coverageTargets[0].id,
          scene: "checkout",
          entry: firstEvidence,
          outcome: result.evidence,
        },
        completed,
      ]),
    );
    output.finish();
  });
  const revision = snapshot(0, files);
  const controller = new ModelAnalysis(profile, () => {});
  await controller.run(revision, controller.view(revision).target, undefined, "product", false, {
    include: [file],
    exclude: [],
  });
  const view = controller.view(revision);
  assert.equal(view.draft, undefined);
  assert.equal(view.report.coverage.analysis.status, "grounded");
  assert.equal(view.report.coverage.analysis.verifiedPaths, 1);
  assert.deepEqual(
    view.report.flows[0].steps.map((step) => step.evidence[0].line),
    [1, 2],
  );
});

test("automatic analysis follows an indexed call before the Python script entry", async (t) => {
  const file = "agent_harness/eval/run_eval.py";
  const code = [
    "def evaluate():",
    "    return 'score'",
    ...Array(295).fill(""),
    "if __name__ == '__main__':",
    "    evaluate()",
  ].join("\n");
  const ref = (line, endLine = line) => ({ file, line, endLine, revision: 0 });
  const revision = {
    ...snapshot(0, { [file]: code }),
    indexes: {
      python: {
        revision: 0,
        structure: {
          files: [{ file, symbols: [{ kind: "function", name: "evaluate", source: ref(1, 2) }] }],
          entries: [{ kind: "script", source: ref(298, 299) }],
          links: [{ kind: "call", source: ref(299), target: ref(1), label: "evaluate" }],
        },
      },
    },
  };
  let requested = false;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content);
    const out = stream(res);
    const target = input.coverageTargets[0];
    const entry = input.checkpoint.readings.find((item) => item.file === file && item.line === 298);
    if (!requested) {
      requested = true;
      out.tool([
        {
          index: 0,
          id: "entry",
          function: { name: "read_file", arguments: JSON.stringify({ file, line: 298, count: 2 }) },
        },
      ]);
      out.finish("tool_calls");
      return;
    }
    const result = input.checkpoint.readings.find(
      (item) => item.file === file && item.text.includes("return 'score'"),
    );
    const records = result
      ? [
          ...scene("eval", entry.evidence).slice(0, 2),
          {
            type: "step",
            scene: "eval",
            id: "result",
            title: "返回评分",
            detail: "返回本次评分。",
            evidence: [result.evidence],
          },
          { type: "scene_done", scene: "eval" },
          { type: "review", path: target.id, scene: "eval", entry: entry.evidence, outcome: result.evidence },
        ]
      : [{ type: "review", path: target.id, gap: "还缺 evaluate 的结果。" }];
    out.text(lines([...records, completed]));
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  await model.run(revision, model.view(revision).target);
  const view = model.view(revision);
  assert.equal(view.report?.coverage.analysis.verifiedPaths, 1);
  assert.deepEqual(
    view.report.flows[0].steps.map((step) => step.evidence[0].line),
    [298, 1],
  );
});

test("formal CLI coverage verifies a mid-scene call while keeping the user-facing result", async (t) => {
  const cli = "report/cli.py",
    config = "support/config.py",
    benchmark = "eval/benchmark.py";
  const files = {
    [cli]: [
      "from support.config import load_config",
      "def run():",
      "    settings = load_config()",
      "    return settings['format']",
      "if __name__ == '__main__':",
      "    print(run())",
    ].join("\n"),
    [config]: "def load_config():\n    return {'format': 'text'}",
    [benchmark]: "if __name__ == '__main__':\n    print('benchmark result')",
  };
  const ref = (file, line, endLine = line) => ({ file, line, endLine, revision: 0 });
  const revision = {
    ...snapshot(0, files),
    indexes: {
      python: {
        revision: 0,
        structure: {
          files: [{ file: config, symbols: [{ kind: "function", source: ref(config, 1, 2) }] }],
          entries: [
            { kind: "script", source: ref(cli, 5, 6) },
            { kind: "script", source: ref(benchmark, 1, 2) },
          ],
          links: [{ kind: "call", source: ref(cli, 3), target: ref(config, 1), label: "load_config" }],
        },
      },
    },
  };
  const points = [
    [cli, 5],
    [cli, 3],
    [cli, 4],
    [config, 1],
    [config, 2],
    [benchmark, 1],
  ];
  let turn = 0;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content);
    const out = stream(res);
    const { coverageTargets, checkpoint } = input;
    assert.equal(coverageTargets.length, 3);
    assert.ok(coverageTargets.every((target) => target.file !== benchmark));
    if (++turn === 1) {
      out.text(
        lines(
          points.map(([file, line]) => ({ type: "action", tool: "read_file", args: { file, line, count: 1 } })),
        ),
      );
    } else {
      const [entry, call, result, receiver, value, auxiliary] = points.map(
        ([file, line]) =>
          checkpoint.readings.find((read) => read.file === file && read.line === line && read.endLine === line)
            .evidence,
      );
      const root = coverageTargets.find((target) => target.kind === "entry");
      const module = coverageTargets.find((target) => target.kind === "module");
      const cross = coverageTargets.find((target) => target.kind === "call");
      if (turn === 2) {
        out.text(
          lines([
            scene("report", entry)[0],
            {
              type: "step",
              scene: "report",
              id: "config",
              title: "加载配置",
              detail: "读取报告格式。",
              evidence: [call, receiver, value],
            },
            {
              type: "step",
              scene: "report",
              id: "write",
              title: "输出报告",
              detail: "返回报告结果。",
              evidence: [result],
            },
            { type: "scene_done", scene: "report" },
            ...scene("benchmark", auxiliary),
            { type: "review", path: root.id, scene: "report", entry, outcome: result },
            { type: "review", path: module.id, scene: "report", entry: receiver, outcome: value },
            { type: "review", path: cross.id, scene: "report", entry: call, outcome: result },
            completed,
          ]),
        );
      } else {
        assert.equal(turn, 3);
        assert.equal(input.coverage.analysis.verifiedPaths, 2);
        assert.match(cross.gap, /缺少接收侧源码证据/);
        out.text(
          lines([{ type: "review", path: cross.id, scene: "report", entry: call, outcome: receiver }, completed]),
        );
      }
    }
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  await model.run(revision, model.view(revision).target, undefined, "product", false, {
    include: Object.keys(files),
    exclude: [],
  });
  const view = model.view(revision);
  assert.equal(view.draft, undefined);
  assert.equal(view.report.coverage.analysis.status, "grounded");
  assert.equal(view.report.coverage.analysis.verifiedPaths, 3);
  assert.deepEqual(
    view.report.flows.map((flow) => flow.id),
    ["report"],
  );
  const [report] = view.report.flows;
  assert.deepEqual(report.verification, { entry: ref(cli, 5), outcome: ref(cli, 4) });
  assert.deepEqual(report.steps[0].evidence, [ref(cli, 3), ref(config, 1), ref(config, 2)]);
});

test("a restored draft reuses only an indexed call supported by one completed scene, including its branch", async (t) => {
  const cli = "cli/submit.py",
    store = "storage/write.py";
  const ref = (file, line) => ({ file, line, endLine: line, revision: 2 });
  const files = {
    [cli]: "def submit(ok):\n    if ok:\n        save()\n    return ok",
    [store]: "def save():\n    return 'saved'",
  };
  const revision = {
    ...snapshot(2, files),
    indexes: {
      python: {
        revision: 2,
        structure: {
          files: [],
          entries: [{ kind: "script", source: ref(cli, 1) }],
          links: [
            {
              kind: "call",
              source: ref(cli, 3),
              target: ref(store, 1),
              label: "save",
              proofs: [{ label: "分支条件", ref: ref(cli, 2) }],
            },
          ],
        },
      },
    },
  };
  let requests = 0;
  const profile = await server(t, (body, res) => {
    requests++;
    const input = JSON.parse(body.messages[1].content);
    const out = stream(res);
    if (requests === 1) {
      out.text(
        lines(
          Object.entries(files).flatMap(([file, text]) =>
            text.split("\n").map((_, i) => ({
              type: "action",
              tool: "read_file",
              args: { file, line: i + 1, count: 1 },
            })),
          ),
        ),
      );
    } else if (requests === 2) {
      const proof = (file, line) =>
        input.checkpoint.readings.find((item) => item.file === file && item.line === line).evidence;
      const path = (kind) => input.coverageTargets.find((target) => target.kind === kind).id;
      out.text(
        lines([
          scene("submit", proof(cli, 1))[0],
          {
            type: "step",
            scene: "submit",
            id: "save",
            title: "确认后写入",
            detail: "检查条件，满足时保存。",
            evidence: [proof(cli, 2), proof(cli, 3), proof(store, 1), proof(store, 2)],
          },
          {
            type: "step",
            scene: "submit",
            id: "return",
            title: "返回",
            detail: "返回写入状态。",
            evidence: [proof(cli, 4)],
          },
          { type: "scene_done", scene: "submit" },
          { type: "review", scene: "submit", path: path("entry"), entry: proof(cli, 1), outcome: proof(cli, 4) },
          {
            type: "review",
            scene: "submit",
            path: path("module"),
            entry: proof(store, 1),
            outcome: proof(store, 2),
          },
          completed,
        ]),
      );
    } else {
      assert.ok(input.resumed);
      const call = input.coverageTargets.find((target) => target.kind === "call");
      assert.deepEqual(call.branchPoints, [{ file: cli, line: 2, endLine: 2 }]);
      assert.equal(call.reuse.scenes[0].id, "submit");
      assert.deepEqual(
        [call.reuse.entry, call.reuse.receiver, ...call.reuse.branches].map((id) => {
          const item = input.checkpoint.readings.find((read) => read.evidence === id);
          return [item.file, item.line];
        }),
        [
          [cli, 3],
          [store, 1],
          [cli, 2],
        ],
      );
      out.text(lines([completed]));
    }
    out.finish();
  });
  const first = new ModelAnalysis(profile, () => {});
  first.roundBudget = () => 2;
  await first.run(revision, first.view(revision).target);
  const draft = first.view(revision).draft;
  assert.equal(draft.report.coverage.analysis.verifiedPaths, 2);
  assert.equal(draft.report.coverage.pending, 0);
  const saved = structuredClone(first.snapshot(revision));
  for (const path of saved.agent.coverage.paths) {
    delete path.reportedGap;
    if (!path.verified) path.deferred = true;
  }
  async function resume(data) {
    const restarted = new ModelAnalysis(profile, () => {});
    restarted.restore(revision, data);
    await restarted.run(revision, restarted.view(revision).target, undefined, "product", true);
    return restarted.view(revision);
  }
  const complete = await resume(structuredClone(saved));
  assert.equal(complete.draft, undefined);
  assert.equal(complete.report.coverage.analysis.verifiedPaths, 3);
  assert.equal(complete.report.generationId, draft.report.generationId);
  assert.equal(complete.report.flows[0].verification.outcome.line, 4);
  assert.equal(requests, 2, "the cached call requires no new generation or source read");

  // Reading the guard is insufficient if no step or transition in this scene cites it.
  const missing = structuredClone(saved);
  missing.agent.scenes[0].steps[0].evidence.shift();
  const blocked = await resume(missing);
  assert.equal(blocked.report, undefined);
  assert.equal(blocked.draft.report.coverage.analysis.verifiedPaths, 2);
  assert.match(blocked.draft.report.coverage.analysis.gaps[0].reason, /分支/);
  assert.equal(blocked.diagnostics.toolCalls, 0);
  assert.equal(requests, 4);
});

test("continuation offers the existing scene result for explicit review with no unread lines", async (t) => {
  const file = "src/query.ts";
  const revision = {
    ...snapshot(0, { [file]: "function query() {\n  return search();\n}" }),
    indexes: {
      script: {
        revision: 0,
        structure: { files: [], entries: [{ kind: "http", source: { file, line: 1, endLine: 1 } }], links: [] },
      },
    },
  };
  let requests = 0;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content),
      out = stream(res);
    const [target] = input.coverageTargets;
    if (++requests === 1) {
      out.text(
        lines([1, 2].map((line) => ({ type: "action", tool: "read_file", args: { file, line, count: line } }))),
      );
    } else if (requests === 2) {
      const proof = (line) => input.checkpoint.readings.find((item) => item.line === line).evidence;
      out.text(
        lines([
          ...scene("query", proof(1)).slice(0, 2),
          {
            type: "step",
            scene: "query",
            id: "answer",
            title: "回复",
            detail: "返回检索结果。",
            evidence: [proof(2)],
          },
          { type: "scene_done", scene: "query" },
          { type: "review", path: target.id, gap: "核实返回值。" },
          completed,
        ]),
      );
    } else if (input.resumed) {
      const {
        entry,
        scenes: [{ id, resultCandidates }],
      } = target.reuse;
      assert.deepEqual(input.checkpoint.priorities, []);
      assert.equal(id, "query");
      assert.equal(resultCandidates.length, 1);
      assert.equal(target.gap, "核实返回值。");
      out.text(
        lines([{ type: "review", path: target.id, scene: id, entry, outcome: resultCandidates[0] }, completed]),
      );
    } else out.text(lines([completed]));
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  const target = model.view(revision).target;
  await model.run(revision, target);
  const draft = model.view(revision).draft;
  assert.equal(draft.pauseReason, "no-progress");
  assert.equal(draft.report.coverage.analysis.verifiedPaths, 0);
  const before = requests;
  await model.run(revision, target, undefined, "product", true);
  const view = model.view(revision);
  assert.equal(requests, before + 1);
  assert.equal(view.report.generationId, draft.report.generationId);
  assert.equal(view.report.coverage.analysis.status, "grounded");
  assert.equal(view.report.flows[0].verification.outcome.line, 2);
  assert.equal(view.diagnostics.toolCalls, 0);
});

test("absolute line citations from one reading survive a draft reload and verify distinct entry and result", async (t) => {
  const file = "src/route.ts",
    entry = 12;
  const source = [
    ...Array(11).fill("// other code"),
    "function route(input) {",
    "  const item = lookup(input);",
    "  if (!item) return null;",
    "  return item.id;",
    "}",
  ].join("\n");
  const revision = {
    ...snapshot(8, { [file]: source }),
    indexes: {
      script: {
        revision: 8,
        structure: {
          files: [],
          entries: [{ kind: "http", source: { file, line: entry, endLine: entry, revision: 8 } }],
          links: [],
        },
      },
    },
  };
  let requests = 0;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content),
      out = stream(res);
    const [target] = input.coverageTargets;
    assert.match(body.messages[0].content, /E1@12/);
    if (++requests === 1) {
      out.text(lines([{ type: "action", tool: "read_file", args: { file, line: entry, count: 40 } }]));
    } else if (requests === 2) {
      const [{ evidence }] = input.checkpoint.readings;
      const start = evidence + "@12";
      out.text(
        lines([
          ...scene("route", start).slice(0, 2),
          {
            type: "step",
            scene: "route",
            id: "reply",
            title: "返回结果",
            detail: "未命中返回空值，命中则返回标识。",
            evidence: [evidence + "@14-15"],
          },
          { type: "scene_done", scene: "route" },
          completed,
        ]),
      );
    } else {
      assert.equal(requests, 3);
      assert.ok(input.resumed);
      const {
        entry,
        scenes: [{ id, resultCandidates }],
      } = target.reuse;
      assert.equal(entry, "E1@12");
      assert.deepEqual(resultCandidates, ["E1@14-15"]);
      assert.equal(input.existing[0].anchor, entry);
      assert.deepEqual(
        input.checkpoint.readings.map((item) => item.evidence),
        ["E1"],
      );
      out.text(
        lines([
          { type: "review", path: target.id, scene: id, entry, outcome: "E1@15", branches: ["E1@14"] },
          completed,
        ]),
      );
    }
    out.finish();
  });
  const first = new ModelAnalysis(profile, () => {});
  first.roundBudget = () => 2;
  await first.run(revision, first.view(revision).target);
  const saved = JSON.parse(JSON.stringify(first.snapshot(revision)));
  assert.equal(saved.agent.sources.keys.length, 1);
  assert.equal(saved.agent.checkpoint.readings.length, 1);
  const second = new ModelAnalysis(profile, () => {});
  second.restore(revision, saved);
  assert.equal(second.view(revision).draft.report.coverage.analysis.verifiedPaths, 0);
  await second.run(revision, second.view(revision).target, undefined, "product", true);
  const view = second.view(revision);
  assert.equal(view.diagnostics.toolCalls, 0);
  assert.equal(view.report.coverage.analysis.status, "grounded");
  const [flow] = view.report.flows;
  assert.deepEqual(flow.verification.entry, { file, line: 12, endLine: 12, revision: 8 });
  assert.deepEqual(flow.verification.outcome, { file, line: 15, endLine: 15, revision: 8 });
  assert.deepEqual(flow.steps[1].evidence, [{ file, line: 14, endLine: 15, revision: 8 }]);
});

test("line citations cannot escape their original reading, file, or completion checks", async (t) => {
  const file = "src/route.ts",
    other = "src/other.ts";
  const code = "// earlier\nfunction run(){\n return true;\n}\n// later";
  const revision = {
    ...snapshot(4, { [file]: code, [other]: code }),
    indexes: {
      script: {
        revision: 4,
        structure: {
          files: [],
          entries: [{ kind: "http", source: { file, line: 2, endLine: 2 } }],
          links: [],
        },
      },
    },
  };
  let requests = 0;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content),
      out = stream(res);
    if (++requests === 1) {
      out.text(
        lines(
          [file, other].map((file) => ({ type: "action", tool: "read_file", args: { file, line: 2, count: 3 } })),
        ),
      );
    } else if (requests === 2) {
      const path = input.coverageTargets[0].id;
      const review = { type: "review", path, scene: "route", entry: "E1@2", outcome: "E1@3" };
      out.text(
        lines([
          ...scene("route", "E1").slice(0, 2),
          review,
          { type: "scene_done", scene: "route" },
          ...[
            "E1@0",
            "E1@1",
            "E1@2-5",
            "E1@4-3",
            "E1@2-3@4",
            "E1@3.5",
            "E1@9007199254740992",
            "E1@3:other.ts",
            "E99@3",
            "E2@3",
            "E1@2",
          ].map((outcome) => ({ ...review, outcome })),
          { ...review, entry: "E1", outcome: "E1@2-4" },
          completed,
        ]),
      );
    } else {
      assert.equal(requests, 3);
      const feedback = JSON.parse(body.messages.at(-1).content);
      const errors = feedback.validation.join("\n");
      assert.match(errors, /scene_done/);
      assert.match(errors, /已读的第 2 至 4 行内/);
      assert.match(errors, /引用格式无效/);
      assert.match(errors, /未读取的源码/);
      assert.match(errors, /路径证据须由该场景/);
      assert.match(errors, /分别提供入口和结果.*绝对行号/);
      out.text(lines([completed]));
    }
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  model.roundBudget = () => 3;
  await model.run(revision, model.view(revision).target);
  const view = model.view(revision);
  assert.equal(requests, 3);
  assert.equal(view.report, undefined);
  assert.equal(view.draft.report.coverage.analysis.verifiedPaths, 0);
  assert.equal(view.draft.report.flows[0].verification.outcome, undefined);
});

test("a stalled path batch leaves later paths reachable and passes review failures into manual continuation", async (t) => {
  const files = Object.fromEntries(
    Array.from({ length: 25 }, (_, i) => {
      const module = "module" + String(i + 1).padStart(2, "0");
      return [module + "/run.py", "def run(): return '" + module + "'"];
    }),
  );
  const [start, adjacent] = Object.keys(files),
    later = Object.keys(files).at(-1);
  let requests = 0,
    resumedRequests = 0,
    sawFailedReview = false;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content);
    const out = stream(res);
    const round = input.resumed ? ++resumedRequests : ++requests;
    assert.ok(round < 60, "analysis must finish after the available batches are tried");
    if (!input.resumed && round <= 2) {
      out.text(
        lines(
          Object.keys(files)
            .slice((requests - 1) * 13, requests * 13)
            .map((file) => ({
              type: "action",
              tool: "read_file",
              args: { file },
            })),
        ),
      );
      out.finish();
      return;
    }
    const pending = input.coverageTargets.filter(
      (target) => !input.existing.some((existing) => existing.id === target.module),
    );
    const first = pending.find((target) => target.file === start),
      last = pending.find((target) => target.file === later);
    if (input.resumed) {
      sawFailedReview ||= !!first?.gap?.includes("本次未读取的源码");
    }
    const records = [];
    for (const target of pending) {
      const proof = input.checkpoint.readings.find((item) => item.file === target.file)?.evidence;
      if (
        target === last ||
        (target.file === adjacent && target === pending[0]) ||
        (target === first && input.resumed && sawFailedReview)
      ) {
        records.push(...scene(target.module, proof), {
          type: "review",
          path: target.id,
          scene: target.module,
          entry: proof,
          outcome: proof,
        });
      } else if (target === first) {
        records.push({ type: "review", path: target.id, scene: target.module, entry: "missing", outcome: proof });
      }
    }
    out.text(lines([...records, completed]));
    out.finish();
  });
  const revision = snapshot(0, files);
  const model = new ModelAnalysis(profile, () => {});
  const target = model.view(revision).target;
  await model.run(revision, target);
  const paused = model.view(revision).draft;
  assert.equal(paused.pauseReason, "no-progress");
  assert.equal(paused.report.coverage.analysis.verifiedPaths, 2);
  assert.deepEqual(
    paused.report.flows.map((flow) => flow.id),
    ["module02", "module25"],
  );
  assert.ok(
    paused.report.coverage.analysis.gaps.some(
      (gap) => gap.path?.file === start && gap.reason.includes("本次未读取的源码"),
    ),
  );

  await model.run(revision, target, undefined, "product", true);
  const resumed = model.view(revision).draft;
  assert.ok(resumedRequests);
  assert.equal(sawFailedReview, true);
  assert.equal(resumed.report.generationId, paused.report.generationId);
  assert.equal(resumed.report.coverage.analysis.verifiedPaths, 3);
  assert.deepEqual(
    resumed.report.flows.map((flow) => flow.id),
    ["module02", "module25", "module01"],
  );
});

test("an empty stream switches to plain JSON without losing the current source evidence", async (t) => {
  const requests = [];
  const profile = await server(t, (body, res) => {
    requests.push(body);
    if (requests.length === 1) {
      const out = stream(res);
      out.text(lines([{ type: "action", tool: "read_file", args: { file: "entry.py" } }]));
      out.finish();
    } else if (requests.length === 2) {
      const out = stream(res);
      out.thinking("provider-only");
      out.text("  \n");
      out.finish();
    } else {
      const content = lines([
        ...scene("entry", "E1"),
        { type: "review", path: "P1", scene: "entry", entry: "E1@1", outcome: "E1@2" },
        completed,
      ]);
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
    }
  });
  const rev = snapshot(4, { "entry.py": "def main():\n    return 1" });
  const model = new ModelAnalysis(profile, () => {});
  await model.run(rev, model.view(rev).target);
  const view = model.view(rev);
  assert.deepEqual(
    requests.map((body) => body.stream),
    [true, true, false],
  );
  assert.equal(requests[2].tools, undefined);
  assert.equal(requests[2].stream_options, undefined);
  assert.equal(JSON.parse(requests[2].messages[1].content).checkpoint.readings[0].evidence, "E1");
  assert.ok(!JSON.stringify(requests[2]).includes("provider-only"));
  assert.equal(view.diagnostics.retryCount, 1);
  assert.equal(view.report.coverage.complete, true);
});

test("persistent missing answers are bounded and leave a resumable draft, but explicit refusals do not retry", async (t) => {
  let calls = 0;
  const profile = await server(t, (_, res) => {
    calls++;
    const out = stream(res);
    if (calls === 1) out.text(lines([{ type: "action", tool: "read_file", args: { file: "entry.py" } }]));
    out.finish(calls === 5 ? "content_filter" : "stop");
  });
  const rev = snapshot(4, { "entry.py": "def main():\n    return 1" });
  const model = new ModelAnalysis(profile, () => {});
  await model.run(rev, model.view(rev).target);
  assert.equal(calls, 4);
  const first = model.view(rev);
  assert.equal(first.draft.pauseReason, "service-interrupted");
  assert.equal(first.draft.resumable, true);
  assert.equal(first.draft.report.coverage.scopeRead, 1);
  await model.run(rev, first.target, undefined, "product", true);
  assert.equal(calls, 5);
  assert.match(model.view(rev).error, /拒绝/);
  assert.equal(model.view(rev).draft.report.generationId, first.draft.report.generationId);
});

test("a rejected target gets numbered evidence, another target advances, and the deferred target is revisited", async (t) => {
  const files = {
    "a/run.py": "def start():\n    return 1",
    "a/zextra.py": "def extra(): return 2",
    "b/run.py": "def end():\n    return 3",
  };
  const rev = snapshot(0, files);
  const focus = [];
  let requests = 0,
    surveyed = false,
    rebuilt = false;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content),
      out = stream(res);
    requests++;
    const target = input.coverageTargets?.[0];
    if (requests === 1) {
      out.text(lines([{ type: "review", path: target.id, gap: "未读取调用点" }]));
    } else if (input.scenes) {
      rebuilt = true;
      const proof = input.scenes[0].steps[0].evidence;
      out.text(
        lines([
          ...["entry", "responsibility", "outcome"].map((role) => ({
            type: "project_node",
            id: role,
            role,
            title: role,
            detail: role,
            evidence: proof,
          })),
          ...[
            ["entry", "responsibility"],
            ["responsibility", "outcome"],
          ].map(([from, to]) => ({
            type: "project_link",
            id: from,
            from,
            to,
            title: from,
            detail: to,
            fromRef: 1,
            toRef: 1,
          })),
        ]),
      );
    } else if (!target) {
      surveyed = true;
      const proof = input.checkpoint.readings[0].evidence;
      out.text(
        lines([{ type: "module", id: "aux", title: "辅助职责", detail: "查证额外文件", evidence: [proof] }]),
      );
    } else {
      focus.push(target.id);
      const item = input.checkpoint.readings.find((item) => item.file === target.file);
      assert.ok(item.text.includes(item.evidence + "@1 | "));
      if (focus.length < 3) out.text(lines([{ type: "review", path: target.id, gap: "仍有缺口" }]));
      else {
        const proof = item.evidence;
        out.text(
          lines([
            ...scene(target.id, proof),
            { type: "review", scene: target.id, path: target.id, entry: proof + "@1", outcome: proof + "@2" },
          ]),
        );
      }
    }
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  model.roundBudget = () => 10;
  await model.run(rev, model.view(rev).target, undefined, "product", false, undefined, true);
  const result = model.view(rev);
  assert.deepEqual(focus, ["P1", "P1", "P2", "P1"]);
  assert.ok(rebuilt && surveyed);
  assert.equal(result.report.coverage.scopeRead, 3);
  assert.equal(result.report.coverage.analysis.verifiedPaths, 2);
  assert.equal(result.report.coverage.complete, true);
});

test("a rejected module review can recheck one operation without combining unrelated steps", async (t) => {
  const rev = snapshot(0, { "shop/cost.py": "def price(raw):\n    n=int(raw)\n    cost=n*2\n    return cost" });
  let calls = 0;
  const profile = await server(t, (body, res) => {
    const input = JSON.parse(body.messages[1].content);
    const out = stream(res);
    calls++;
    if (calls === 1) out.text(lines([{ type: "action", tool: "read_file", args: { file: "shop/cost.py" } }]));
    else if (calls === 2) {
      assert.equal(input.coverageTargets[0].kind, "module");
      out.text(
        lines([
          scene("price", "E1@1")[0],
          ...[
            ["submit", ["E1@1"]],
            ["calc", ["E1@2", "E1@3"]],
            ["emit", ["E1@4"]],
          ].map(([id, evidence]) => ({
            type: "step",
            scene: "price",
            id,
            title: id,
            detail: id,
            evidence,
          })),
          { type: "scene_done", scene: "price" },
          { type: "review", path: "P1", scene: "price", entry: "E1@1", outcome: "E1@3" },
        ]),
      );
    } else {
      assert.equal(input.coverage.analysis.verifiedPaths, 0);
      assert.match(input.coverageTargets[0].gap, /同一步骤/);
      assert.deepEqual(input.moduleSteps, [
        { scene: "price", step: "calc", title: "calc", evidence: ["E1@2", "E1@3"] },
      ]);
      out.text(lines([{ type: "review", path: "P1", scene: "price", entry: "E1@2", outcome: "E1@3" }]));
    }
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  model.roundBudget = () => 3;
  await model.run(rev, model.view(rev).target, undefined, "product", false, undefined, true);
  const result = model.view(rev).draft.report;
  assert.equal(calls, 3);
  assert.equal(result.coverage.analysis.verifiedPaths, 1);
  assert.equal(result.flows[0].verification.outcome, undefined);
  assert.equal(result.coverage.complete, false);
});

test("restoring a pending rebuild cannot finalize an earlier connected subset of the project", async (t) => {
  const rev = snapshot(0, { "entry.py": "def main():\n    return 1" });
  const graph = (prefix) => [
    ...["entry", "responsibility", "outcome"].map((role) => ({
      type: "project_node",
      id: prefix + role,
      role,
      title: role,
      detail: role,
      evidence: ["E1"],
    })),
    ...[
      ["entry", "responsibility"],
      ["responsibility", "outcome"],
    ].map(([from, to]) => ({
      type: "project_link",
      id: prefix + from,
      from: prefix + from,
      to: prefix + to,
      title: from,
      detail: to,
      evidence: ["E1"],
    })),
  ];
  let calls = 0;
  const profile = await server(t, (body, res) => {
    const out = stream(res);
    calls++;
    if (calls === 1) out.text(lines([{ type: "action", tool: "read_file", args: { file: "entry.py" } }]));
    else if (calls === 2) out.text(lines([...graph("old"), { type: "review", path: "P1", gap: "需要补查" }]));
    else if (calls === 3)
      out.text(
        lines([
          ...scene("entry", "E1"),
          { type: "review", path: "P1", scene: "entry", entry: "E1@1", outcome: "E1@2" },
        ]),
      );
    else {
      assert.ok(JSON.parse(body.messages[1].content).scenes.some((s) => s.id === "entry"));
      out.text(lines(graph("new")));
    }
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {});
  model.roundBudget = () => 3;
  await model.run(rev, model.view(rev).target, undefined, "product", false, undefined, true);
  const saved = structuredClone(model.snapshot(rev));
  assert.equal(saved.agent.rebuildProject, true);
  assert.equal(saved.agent.project.nodes[0].id, "oldentry");
  const resumed = new ModelAnalysis(profile, () => {});
  resumed.restore(rev, saved);
  resumed.roundBudget = () => 2;
  await resumed.run(rev, resumed.view(rev).target, undefined, "product", true, undefined, true);
  const result = resumed.view(rev);
  assert.equal(calls, 4);
  assert.equal(result.report.project.nodes[0].id, "newentry");
  assert.equal(result.report.generationId, saved.agent.generationId);
  assert.equal(result.report.coverage.complete, true);
});

test("a full diagram with no outcome can be replaced atomically after validation", async (t) => {
  let calls = 0;
  const rev = snapshot(0, { "entry.py": "def main():\n    return 1" });
  const states = [];
  const node = (id, role) => ({
    type: "project_node",
    id,
    role,
    title: id,
    detail: "对应职责",
    evidence: ["E1"],
    scenes: ["entry"],
  });
  const edge = (from, to) => ({
    type: "project_link",
    id: from + "-" + to,
    from,
    to,
    title: "传递",
    detail: "交付",
    evidence: ["E1"],
  });
  const profile = await server(t, (body, res) => {
    const out = stream(res);
    calls++;
    if (calls === 1) out.text(lines([{ type: "action", tool: "read_file", args: { file: "entry.py" } }]));
    else if (calls === 2)
      out.text(
        lines([
          ...scene("entry", "E1"),
          ...Array.from({ length: 24 }, (_, i) => node("old" + i, i ? "responsibility" : "entry")),
          { type: "review", path: "P1", scene: "entry", entry: "E1@1", outcome: "E1@2" },
          completed,
        ]),
      );
    else {
      const input = JSON.parse(body.messages[1].content);
      assert.ok(input.scenes.some((s) => s.id === "entry"));
      if (calls === 4) assert.ok(input.validation.length);
      out.text(
        lines([
          node("start", "entry"),
          node("core", "responsibility"),
          node("end", "outcome"),
          edge("start", "core"),
          edge("core", calls === 3 ? "absent" : "end"),
          completed,
        ]),
      );
    }
    out.finish();
  });
  const model = new ModelAnalysis(profile, () => {
    const draft = model.view(rev).draft;
    if (draft?.report.project) states.push(draft.report.project.nodes.map((n) => n.id));
  });
  await model.run(rev, model.view(rev).target, undefined, "product", false, undefined, true);
  const result = model.view(rev);
  assert.equal(calls, 4);
  assert.deepEqual(
    result.report.project.nodes.map((n) => n.id),
    ["start", "core", "end"],
  );
  assert.ok(states.every((ids) => !ids.includes("start") || ids.length === 3));
  assert.equal(result.report.coverage.complete, true);
});

test("provider stalls preserve revision-specific evidence across a workspace cache reload", async (t) => {
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    setTimer(callback, ms === 90_000 ? 350 : ms, ...args),
  );
  const entry = "src/extension.ts",
    runtime = "analyzer/analyze.py";
  let evidenceId,
    stalls = 0;
  const profile = await server(t, (body, res) => {
    const initial = JSON.parse(body.messages[1].content);
    const tools = body.messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.parse(message.content));
    const out = stream(res);
    if (initial.resumed) {
      assert.equal(initial.existing[0].id, "open");
      const old = initial.checkpoint.readings.find((item) => item.file === entry);
      assert.equal(old.evidence, evidenceId);
      assert.match(old.text, /old entry/);
      const next = initial.checkpoint.readings.find((item) => item.file === runtime);
      assert.match(next.text, /runtime result/);
      assert.equal(initial.coverage.pending, 0);
      out.text(lines([...scene("index", next.evidence), { type: "done", sufficient: false }]));
      out.finish();
    } else if (tools.length || initial.existing.some((item) => item.id === "open")) {
      stalls++;
      evidenceId = tools[0]?.evidence ?? initial.existing[0].anchor;
      out.text(lines(scene("open", evidenceId)));
      // Provider activity keeps arriving without evidence or user-facing output.
      const tick = setInterval(() => out.thinking("provider-only activity"), 30);
      res.on("close", () => clearInterval(tick));
    } else {
      out.tool([
        { index: 0, id: "entry", function: { name: "read_file", arguments: JSON.stringify({ file: entry }) } },
      ]);
      out.finish("tool_calls");
    }
  });
  const inventory = { gitFiltered: true, unavailable: [], excluded: 0, byteLimitReached: false };
  const git = { kind: "git", branch: "main", commit: "a".repeat(40), dirty: false };
  const rev = {
    ...snapshot(3, { [entry]: "export const mode = 'old entry';", [runtime]: "result = 'runtime result'" }),
    inventory,
    git,
    createdAt: Date.now(),
  };
  const settings = { ...profile, key: "secret-only-in-the-profile" };
  const controller = new ModelAnalysis(settings, () => {});
  const target = controller.view(rev).target;
  await controller.run(rev, target);
  const timedOut = controller.view(rev);
  assert.equal(stalls, 3);
  assert.equal(timedOut.error, undefined);
  assert.equal(timedOut.activity.progress.phase, "partial");
  assert.equal(timedOut.draft.pauseReason, "service-stalled");
  assert.equal(timedOut.draft.resumable, true);
  assert.equal(timedOut.draft.report.coverage.pending, 1);
  const folder = await mkdtemp(join(tmpdir(), "workbench-reload-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const filename = join(folder, "snapshot.json");
  const cache = new WorkspaceCache(filename, () => 1024 * 1024, { record() {} });
  const saved = controller.snapshot(rev);
  saved.agent.coverage = {
    paths: saved.agent.coverage.paths.map(({ identity, verified, gap }) => ({ identity, verified, gap })),
  };
  cache.remember(rev, controller.cacheVersion(rev), () => saved);
  await cache.flush();
  assert.doesNotMatch(await readFile(filename, "utf8"), /secret-only-in-the-profile/);
  assert.equal(await cache.restore(rev.files, inventory, { ...git, branch: "another" }), undefined);
  assert.equal(await cache.restore({ ...rev.files, [entry]: "new contents" }, inventory, git), undefined);
  const reload = await cache.restore(rev.files, inventory, git);
  assert.equal(reload.id, 3);
  const other = new ModelAnalysis({ ...settings, model: "another" }, () => {});
  other.restore(rev, reload.model);
  assert.equal(
    other.view(rev).draft.pauseReason,
    "reloaded",
    "a saved source-backed checkpoint should survive a provider change",
  );
  const restarted = new ModelAnalysis(settings, () => {});
  restarted.restore(rev, reload.model);
  assert.equal(restarted.view(rev).draft.pauseReason, "reloaded");
  assert.equal(restarted.view(rev).draft.report.generationId, timedOut.draft.report.generationId);
  await restarted.run(rev, restarted.view(rev).target, undefined, "product", true);
  const resumed = restarted.view(rev).draft;
  assert.equal(resumed.report.generationId, timedOut.draft.report.generationId);
  assert.deepEqual(
    resumed.report.flows.map((flow) => flow.id),
    ["open", "index"],
  );
  assert.equal(resumed.report.flows[0].steps[0].evidence[0].revision, 3);
  assert.equal(resumed.report.coverage.pending, 0);
  await cache.clear();
  assert.equal(await cache.restore(rev.files, inventory, git), undefined);
});

test("a project stalled after 31 of 44 files resumes automatically and grounds every planned path", async (t) => {
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    setTimer(callback, ms === 90_000 ? 350 : ms, ...args),
  );
  const files = Object.fromEntries(
    Array.from({ length: 44 }, (_, i) => [
      "module" + String(i + 1).padStart(2, "0") + "/run.py",
      "def run(): return True",
    ]),
  );
  const names = Object.keys(files);
  let stalled = false,
    recovered = false,
    requests = 0,
    keptScene,
    coreEvidence,
    outputEvidence;
  const profile = await server(t, (body, res) => {
    assert.ok(++requests < 90, "recovery must converge");
    const input = JSON.parse(body.messages[1].content);
    const out = stream(res);
    const count = input.coverage.scopeRead;
    const proofFor = (file) => input.checkpoint.readings.find((item) => item.file === file)?.evidence;
    if (count < 31) {
      out.text(
        lines(
          names
            .slice(count, Math.min(31, count + 16))
            .map((file) => ({ type: "action", tool: "read_file", args: { file } })),
        ),
      );
    } else if (!stalled) {
      assert.equal(count, 31);
      const target = input.coverageTargets.find((item) => proofFor(item.file));
      const core = input.coverageTargets.find((item) => item.file !== target.file && proofFor(item.file));
      assert.ok(core);
      keptScene = target.module;
      const entryProof = proofFor(target.file),
        coreProof = proofFor(core.file);
      coreEvidence = coreProof;
      outputEvidence = entryProof;
      out.text(
        lines([
          {
            type: "project_node",
            id: "main-entry",
            role: "entry",
            title: "接受主要请求",
            detail: "从产品入口接收用户输入",
            evidence: [entryProof],
            scenes: [keptScene],
          },
          {
            type: "project_node",
            id: "shared-core",
            role: "responsibility",
            title: "执行共享业务规则",
            detail: "校验输入并完成主要计算",
            evidence: [coreProof],
            scenes: [keptScene],
          },
          {
            type: "project_link",
            id: "entry-to-core",
            from: "main-entry",
            to: "shared-core",
            title: "传入已校验请求",
            detail: "将用户输入交给业务处理",
            evidence: [entryProof, coreProof],
          },
          ...scene(keptScene, entryProof),
        ]),
      );
      out.text('{"type":"review"');
      stalled = true;
      return;
    } else {
      if (!recovered) {
        assert.equal(count, 31);
        assert.ok(input.existing.some((item) => item.id === keptScene));
        assert.deepEqual(
          input.projectMap.nodes.map((node) => node.id),
          ["main-entry", "shared-core"],
        );
        assert.equal(input.projectMap.links[0].from, "main-entry");
        recovered = true;
      }
      const records = [];
      for (const target of input.coverageTargets.filter((item) => !item.verified)) {
        const proof = proofFor(target.file);
        if (!proof) records.push({ type: "action", tool: "read_file", args: { file: target.file } });
        else {
          if (!input.existing.some((item) => item.id === target.module))
            records.push(...scene(target.module, proof));
          records.push({ type: "review", path: target.id, scene: target.module, entry: proof, outcome: proof });
        }
      }
      if (count === 44 && input.coverage.analysis.status === "grounded") {
        records.push(
          {
            type: "project_node",
            id: "final-result",
            role: "outcome",
            title: "返回处理结果",
            detail: "对使用者交付处理结果",
            evidence: [outputEvidence],
            scenes: [keptScene],
          },
          {
            type: "project_link",
            id: "core-to-result",
            from: "shared-core",
            to: "final-result",
            title: "提交业务结果",
            detail: "将计算结果转成外部返回",
            evidence: [coreEvidence, outputEvidence],
          },
        );
      }
      out.text(lines([...records, completed]));
    }
    out.finish();
  });
  const rev = snapshot(1, files);
  const model = new ModelAnalysis(profile, () => {});
  await model.run(rev, model.view(rev).target, undefined, "product", false, undefined, true);
  const view = model.view(rev);
  assert.equal(view.activity.progress.phase, "done", view.error);
  assert.equal(recovered, true);
  assert.equal(view.diagnostics.retryCount, 1);
  const { coverage } = view.report;
  assert.equal(coverage.scopeRead, 44);
  assert.deepEqual(
    view.report.project.nodes.map((node) => node.title),
    ["接受主要请求", "执行共享业务规则", "返回处理结果"],
  );
  assert.equal(view.report.project.links.length, 2);
  assert.equal(coverage.complete, true);
  assert.equal(coverage.analysis.verifiedPaths, coverage.analysis.paths);
  assert.equal(view.report.flows.filter((item) => item.id === keptScene).length, 1);
});

test("project analysis continues automatically beyond the old task deadline until paths are grounded", async (t) => {
  const setTimer = globalThis.setTimeout;
  let oldCapRegistered = false;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms === 600_000) {
      oldCapRegistered = true;
      return setTimer(callback, 100, ...args);
    }
    return setTimer(callback, ms, ...args);
  });
  const entry = "src/main.ts";
  const target = "analyzer/scan.py";
  let requests = 0;
  const profile = await server(t, async (body, res) => {
    requests++;
    const initial = JSON.parse(body.messages[1].content);
    const tools = body.messages
      .filter((message) => message.role === "tool")
      .map((message) => JSON.parse(message.content));
    const out = stream(res);
    if (initial.continuing) {
      assert.equal(initial.resumed, false);
      assert.equal(initial.project.revision, 7);
      assert.equal(initial.coverage.pending, 0);
      const old = initial.checkpoint.readings.find((item) => item.file === entry);
      const latest = initial.checkpoint.readings.find((item) => item.file === target);
      assert.equal(initial.existing[0].anchor, old.evidence);
      const targetPlan = initial.coverageTargets.find((item) => item.file === target);
      out.text(
        lines([
          ...scene("analyze", latest.evidence),
          {
            type: "review",
            path: targetPlan.id,
            scene: "analyze",
            entry: latest.evidence,
            outcome: latest.evidence,
          },
          { type: "done", sufficient: false },
        ]),
      );
      out.finish();
    } else if (tools.length) {
      const original = tools[0].evidence;
      const plan = initial.coverageTargets.find((item) => item.file === entry);
      out.text(
        lines([
          ...scene("open", original),
          { type: "review", path: plan.id, scene: "open", entry: original, outcome: original },
        ]),
      );
      await delay(160);
      out.text(lines([{ type: "done", sufficient: false }]));
      out.finish();
    } else {
      out.tool([
        { index: 0, id: "start", function: { name: "read_file", arguments: JSON.stringify({ file: entry }) } },
      ]);
      out.finish("tool_calls");
    }
  });
  const rev = snapshot(7, { [entry]: "export const open = () => 'ok';", [target]: "def scan(): return 'ready'" });
  const model = new ModelAnalysis(profile, () => {});
  await model.run(rev, model.view(rev).target);
  assert.equal(oldCapRegistered, false);
  assert.equal(requests, 3);
  assert.equal(model.view(rev).activity.progress.phase, "done");
  assert.deepEqual(
    model.view(rev).report.flows.map((flow) => flow.id),
    ["open", "analyze"],
  );
  assert.equal(model.view(rev).report.coverage.analysis.verifiedPaths, 2);
});

test("an opt-in model round limit pauses with usable evidence and tracks reported tokens", async (t) => {
  const file = "src/commands.ts";
  let calls = 0;
  const profile = await server(t, (body, res) => {
    const out = stream(res);
    const usage = { prompt_tokens: 50, completion_tokens: 10 };
    assert.equal(body.stream_options.include_usage, true);
    if (++calls === 1) {
      out.tool([{ index: 0, id: "entry", function: { name: "read_file", arguments: JSON.stringify({ file }) } }]);
      out.finish("tool_calls", usage);
    } else {
      const proof = body.messages
        .filter((message) => message.role === "tool")
        .map((row) => JSON.parse(row.content))[0];
      out.text(lines([...scene("command", proof.evidence), completed]));
      out.finish("stop", usage);
    }
  });
  const rev = snapshot(2, {
    [file]: "export const command = () => 1;",
    "src/config/options.ts": "export const config = true;",
  });
  const model = new ModelAnalysis(profile, () => {});
  model.roundBudget = () => 2;
  await model.run(rev, model.view(rev).target);
  const view = model.view(rev);
  assert.equal(calls, 2);
  assert.equal(view.draft.pauseReason, "round-budget");
  assert.equal(view.draft.resumable, true);
  assert.equal(view.draft.report.flows[0].id, "command");
  assert.equal(view.diagnostics.rounds, 2);
  assert.ok(view.diagnostics.toolCalls >= 1);
  assert.deepEqual(view.diagnostics.usage, { rounds: 2, input: 100, output: 20 });
});

test("connection probe verifies transport and tool calling", async (t) => {
  const profile = await server(t, (body, res) => {
    assert.ok(body.tools);
    const output = stream(res);
    output.tool([{ index: 0, id: "probe", function: { name: "sample_number", arguments: "{}" } }]);
    output.finish("tool_calls");
  });
  assert.deepEqual(await probeCapabilities(profile, new AbortController().signal, () => {}), {
    stream: true,
    tool: true,
  });
});
