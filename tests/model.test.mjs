import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush, setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { build } from "esbuild";
import { scriptStructure } from "../src/scriptStructure.ts";

const bundle = await build({
  stdin: {
    contents:
      'export * from "./src/modelApi"; export * from "./src/modelAnalysis"; export * from "./src/modelContext"; export * from "./src/workspaceSources"',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  buildModelContext,
  endpointFor,
  ModelAnalysis,
  probeModel,
  profileFromDraft,
  pythonSources,
  readReport,
  requestReport,
  scanSources,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

function revision(id, files = { "checkout.py": "def total():\n    return " + id }) {
  return { id, files, status: "ready", changes: [] };
}

const profile = { endpoint: "http://localhost:9100/v1", model: "fixture-model", key: "fixture-key" };
test("the settings draft reuses credentials only at the same normalized endpoint", () => {
  const saved = { endpoint: endpointFor(profile.endpoint), model: "old-model", key: "saved-key" };
  const draft = { address: profile.endpoint, model: " updated ", key: "", removeKey: false };
  assert.deepEqual(profileFromDraft(draft, saved), { ...saved, model: "updated" });
  assert.equal(profileFromDraft({ ...draft, removeKey: true }, saved).key, "");
  assert.equal(profileFromDraft({ ...draft, address: "http://localhost:9101/v1" }, saved).key, "");
  assert.equal(profileFromDraft({ ...draft, key: "new-key" }, saved).key, "new-key");
  assert.throws(() => profileFromDraft({ ...draft, address: "http://example.com/v1" }, saved), /HTTPS/);
});

const claim = { title: "计算结算金额", detail: "读取结算规则并返回金额。", evidence: ["E1"] };
const answer = { flows: [{ title: "结算", steps: [claim] }], modules: [claim] };

test("mixed projects include frontend and backend evidence while the static analyzer sees only Python", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "logic-workbench-model-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "dist"));
  for (const [file, content] of Object.entries({
    "checkout.tsx": 'fetch("/coupon")',
    "rules.js": "export const cap = 12;",
    "server.py": "def coupon(): return 12",
    "dist/generated.js": "generated",
    ".env": "ignored",
    "library.d.ts": "declare const provider: string;",
    "README.md": "# Local documentation",
    "package.json": '{"name":"local"}',
  }))
    await writeFile(join(root, file), content);
  const { files } = await scanSources(root);
  assert.deepEqual(Object.keys(files).sort(), ["checkout.tsx", "rules.js", "server.py"]);
  assert.deepEqual(Object.keys(pythonSources(files)), ["server.py"]);
  assert.equal(buildModelContext(revision(0, files)).excerpts.length, 3);
  const workspace = await scanSources(root, true);
  assert.ok(workspace.files["README.md"] && workspace.files["package.json"]);
  assert.deepEqual(
    [...new Set(buildModelContext(revision(1, workspace.files)).excerpts.map((chunk) => chunk.file))].sort(),
    Object.keys(files).sort(),
  );
});

test("context is bounded in UTF-8, prioritizes current edits and resolves only known evidence", () => {
  const lines = Array(120)
    .fill("    " + "优惠".repeat(110))
    .join("\n");
  const snap = revision(
    3,
    Object.fromEntries(Array.from({ length: 90 }, (_, i) => ["service_" + i + ".py", lines])),
  );
  snap.changes = [{ file: "service_88.py", ranges: [{ newStart: 78 }] }];
  const evidence = buildModelContext(snap);
  assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= 24 * 1024);
  assert.ok(evidence.excerpts.length > 0);
  assert.equal(evidence.excerpts[0].file, "service_88.py");
  assert.ok(evidence.excerpts[0].line <= 78 && evidence.excerpts[0].endLine >= 78);
  assert.deepEqual(readReport(JSON.stringify(answer), evidence).modules[0].evidence[0], {
    file: "service_88.py",
    line: 61,
    endLine: 80,
    revision: 3,
  });
  assert.throws(
    () => readReport(JSON.stringify({ flows: [], modules: [{ ...claim, evidence: ["invented"] }] }), evidence),
    /未发送/,
  );
  assert.throws(
    () => readReport(JSON.stringify({ flows: [], modules: [{ ...claim, evidence: [] }] }), evidence),
    /缺少/,
  );
});

test("route-free Python and TypeScript models use the source snapshot and newly available entry indexes", async () => {
  const fixtureFiles = async (language, paths) =>
    Object.fromEntries(
      await Promise.all(
        paths.map(async (file) => [
          file,
          await readFile(new URL(`./fixtures/model/${language}/${file}`, import.meta.url), "utf8"),
        ]),
      ),
    );
  const py = await fixtureFiles("python", ["runner.py", "inventory.py"]);
  const ts = await fixtureFiles("typescript", ["package.json", "src/index.ts", "src/inventory.ts"]);
  const python = JSON.parse(
    execFileSync("python", ["-B", "analyzer/analyze.py"], {
      input: JSON.stringify({ files: py, architectureOnly: true }),
      encoding: "utf8",
    }),
  );
  const { "package.json": manifest, ...scripts } = ts;
  const typescript = scriptStructure(scripts, { "package.json": manifest });
  for (const { files, kind, index, entry } of [
    { files: py, kind: "python", index: python.pythonStructure, entry: "script" },
    { files: ts, kind: "script", index: typescript, entry: "manifest" },
  ]) {
    const snap = { ...revision(3, files), status: "pending" };
    const requests = [];
    const controller = new ModelAnalysis(
      profile,
      () => {},
      async (_profile, input) => {
        requests.push(input);
        return readReport(JSON.stringify(answer), input);
      },
    );
    controller.show(true);
    const beforeIndex = controller.view(snap);
    assert.equal(beforeIndex.context.entries.length, 0);
    assert.equal(beforeIndex.context.excerpts.length, 2);
    snap.indexes = { [kind]: { revision: snap.id, structure: index } };
    assert.equal(controller.view(snap).context.entries[0].kind, entry);
    assert.deepEqual(controller.view(snap).context.routes, []);
    await controller.run(snap, beforeIndex.target);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].excerpts[0].file, requests[0].entries[0].source.file);
    assert.equal(controller.view(snap).report.flows[0].steps[0].evidence[0].revision, snap.id);
  }
});

test("the user's selected source is prioritized only for the matching snapshot", async () => {
  const snap = {
    ...revision(5, {
      "a.ts": "export const unrelated = 3",
      "focus.py": "\n".repeat(21) + "def calculate(): pass",
    }),
    status: "pending",
  };
  const focus = { file: "focus.py", revision: 5, line: 22, endLine: 22 };
  const captured = [];
  const controller = new ModelAnalysis(
    profile,
    () => {},
    async (_profile, input) => {
      captured.push(input);
      return readReport(JSON.stringify(answer), input);
    },
  );
  const target = controller.view(snap).target;
  await controller.run(snap, target, { ...focus, revision: 4 });
  assert.equal(captured.length, 0);
  await controller.run(snap, target, focus);
  assert.equal(captured[0].entries[0].kind, "function");
  assert.deepEqual(captured[0].entries[0].source, focus);
  assert.equal(captured[0].excerpts[0].file, focus.file);
  assert.ok(captured[0].excerpts[0].text.includes("def calculate"));
});

test("model business edges resolve actual source references", () => {
  const scoped = buildModelContext(
    revision(1, { "backend/coaching.py": "# Evidence\nclass CoachingMemory: pass" }),
  );
  const result = {
    flows: [{ title: "辅导记录", steps: [claim, claim], transitions: [{ ...claim, from: 1, to: 2 }] }],
    modules: [],
  };
  assert.equal(
    readReport(JSON.stringify(result), scoped).flows[0].transitions[0].evidence[0].file,
    "backend/coaching.py",
  );
  result.flows[0].transitions[0].to = 3;
  assert.throws(() => readReport(JSON.stringify(result), scoped), /无效的步骤/);
});

test("cross-scene arrows resolve two known endpoints and real source excerpts", () => {
  const context = buildModelContext(revision(0, { "writer.py": "create()", "reader.py": "read()" }));
  const flow = (title) => ({ title, summary: title + "的触发与结果", steps: [claim], transitions: [] });
  const together = {
    flows: [flow("写入场景"), flow("读取场景")],
    modules: [],
    sceneLinks: [{ ...claim, from: 1, to: 2, evidence: ["E1", "E2"] }],
  };
  const report = readReport(JSON.stringify(together), context);
  assert.equal(report.flows[0].summary, "写入场景的触发与结果");
  assert.deepEqual(
    report.sceneLinks[0].evidence.map((ref) => ref.file),
    ["reader.py", "writer.py"],
  );
  together.sceneLinks[0].to = 3;
  assert.throws(() => readReport(JSON.stringify(together), context), /无效的业务场景/);
});

test("client sends valid requests over HTTP and reports provider errors without echoing inputs", async (t) => {
  const calls = [];
  let status = 200;
  let redirect = false;
  let plainOnly = false;
  const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    calls.push({
      url: req.url,
      token: req.headers.authorization,
      body: JSON.parse(Buffer.concat(body).toString()),
    });
    if (redirect) {
      res.writeHead(307, { Location: "/other" }).end();
      return;
    }
    if (plainOnly && calls.at(-1).body.reasoning_effort) {
      res.writeHead(400).end(JSON.stringify({ error: "unsupported reasoning_effort" }));
      return;
    }
    if (plainOnly && calls.at(-1).body.response_format) {
      res.writeHead(400).end(JSON.stringify({ error: "unsupported parameter response_format" }));
      return;
    }
    res
      .writeHead(status, { "Content-Type": "application/json" })
      .end(
        JSON.stringify(
          status === 200
            ? { choices: [{ message: { content: JSON.stringify(answer) } }] }
            : { error: profile.key },
        ),
      );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const local = { ...profile, endpoint: "http://127.0.0.1:" + server.address().port + "/v1/" };
  const evidence = buildModelContext(revision(1));
  const signal = new AbortController().signal;
  const result = await requestReport(local, evidence, signal);
  assert.equal(result.flows[0].steps[0].evidence[0].file, "checkout.py");
  assert.equal(calls[0].url, "/v1/chat/completions");
  assert.equal(calls[0].token, "Bearer fixture-key");
  assert.equal(calls[0].body.model, local.model);
  assert.deepEqual(
    calls[0].body.response_format.json_schema.schema.properties.modules.items.properties.evidence.items.enum,
    ["E1"],
  );
  assert.deepEqual(JSON.parse(calls[0].body.messages[1].content), evidence);
  assert.ok(!JSON.stringify(calls[0].body).includes(profile.key));
  status = 401;
  await assert.rejects(
    requestReport(local, evidence, signal),
    (e) => e.message.includes("401") && !e.message.includes(profile.key),
  );
  status = 429;
  await assert.rejects(requestReport(local, evidence, signal), /429/);
  redirect = true;
  await assert.rejects(requestReport(local, evidence, signal));
  assert.equal(calls.length, 4);
  redirect = false;
  status = 200;
  plainOnly = true;
  await requestReport(local, evidence, signal);
  assert.equal(calls.length, 8);
  assert.equal(calls.at(-1).body.reasoning_effort, undefined);
  assert.equal(calls.at(-2).body.response_format.type, "json_object");
  assert.equal(calls.at(-1).body.response_format, undefined);
  assert.equal(endpointFor(endpointFor(local.endpoint)), endpointFor(local.endpoint));
  assert.throws(() => endpointFor("https://user:secret@example.com/v1"));
  assert.throws(() => endpointFor("http://remote.example.org/v1"));
});

test("streamed replies report received content before completion, with compatible JSON fallback", async (t) => {
  const accepted = [];
  let fallback = false;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const data of req) parts.push(data);
    const body = JSON.parse(Buffer.concat(parts).toString());
    accepted.push({ body, res });
    if (fallback && body.stream) res.writeHead(400).end("Streaming is not supported");
    else if (fallback)
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const local = { ...profile, endpoint: "http://127.0.0.1:" + server.address().port + "/v1" };
  const context = buildModelContext(revision(1));
  const progress = [];
  let report;
  const signal = new AbortController().signal;
  const pending = requestReport(local, context, signal, (event) => progress.push(event)).then((value) => {
    report = value;
  });
  const waitFor = async (condition) => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await wait(5);
    }
    assert.fail("timed out waiting for model progress");
  };
  await waitFor(() => accepted.length === 1);
  const { body, res } = accepted[0];
  assert.equal(body.stream, true);
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  res.write(": keepalive\r\n\r\n");
  res.write('data: {"choices":[{"index":0,"delta":{"reasoning_content":"private fixture"}}]}\r\n\r\n');
  const content = JSON.stringify(answer);
  const first = content.slice(0, content.indexOf("结") + 1);
  const frame = Buffer.from(
    "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: first } }] }) + "\r\n\r\n",
  );
  const split = frame.indexOf(Buffer.from("结")) + 1;
  res.write(frame.subarray(0, split));
  await wait(15);
  res.write(frame.subarray(split, -1));
  await wait(15);
  res.write(frame.subarray(-1));
  await waitFor(() =>
    progress.some((event) => event.phase === "streaming" && event.characters === [...first].length),
  );
  assert.equal(report, undefined);
  assert.ok(!JSON.stringify(progress).includes("private fixture"));
  res.write(
    "data: " +
      JSON.stringify({ choices: [{ index: 0, delta: { content: content.slice(first.length) } }] }) +
      "\n\n",
  );
  res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
  await pending;
  assert.equal(report.flows[0].steps[0].evidence[0].file, "checkout.py");
  assert.equal(progress.at(-1).phase, "validating");

  fallback = true;
  const retry = [];
  await requestReport(local, context, signal, (event) => retry.push(event));
  assert.deepEqual(
    accepted.slice(1).map((item) => item.body.stream),
    [true, false],
  );
  assert.ok(retry.some((event) => event.phase === "waiting" && event.retry && !event.stream));
  assert.ok(retry.some((event) => event.phase === "receiving" && event.bytes > 0));
  assert.equal(retry.at(-1).phase, "validating");
});

function mockModelClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const streams = [];
  const encoder = new TextEncoder();
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    const body = new ReadableStream({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        const send = (frame) => controller.enqueue(encoder.encode(frame));
        streams.push({
          heartbeat: () => send(": heartbeat\n\n"),
          output: (content) =>
            send("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + "\n\n"),
          finish: () => {
            send("data: [DONE]\n\n");
            controller.close();
          },
          disconnect: () => controller.error(new TypeError("socket closed")),
        });
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });
  const elapsed = async (milliseconds) => {
    await flush();
    t.mock.timers.tick(milliseconds);
    await flush();
  };
  const remote = { ...profile, endpoint: "https://provider.invalid/v1" };
  const input = buildModelContext(revision(1));
  const start = () => requestReport(remote, input, new AbortController().signal, () => {});
  return { streams, elapsed, start };
}

test("streaming can cross the remote first output deadline and stops after 90 seconds without content", async (t) => {
  const { streams, elapsed, start } = mockModelClock(t);
  const content = JSON.stringify(answer);
  const completing = start();
  await elapsed(100_000);
  streams[0].output(content.slice(0, 10));
  await elapsed(80_000);
  streams[0].output(content.slice(10));
  streams[0].finish();
  assert.equal((await completing).flows[0].steps[0].evidence[0].revision, 1);

  const stalled = assert.rejects(start(), /停滞（90 秒/);
  await flush();
  streams[1].output("{");
  await elapsed(89_999);
  streams[1].heartbeat();
  await elapsed(1);
  await stalled;
});

test("a completed answer is available even when transport cleanup never settles", async (t) => {
  let cancelled = false;
  const body = new ReadableStream({
    start(stream) {
      const choice = { delta: { content: JSON.stringify(answer) }, finish_reason: "stop" };
      stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ choices: [choice] }) + "\n\n"));
    },
    cancel() {
      cancelled = true;
      return new Promise(() => {});
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  );
  const task = requestReport(profile, buildModelContext(revision(1)), new AbortController().signal, () => {});
  const report = await Promise.race([task, wait(1000, undefined, { ref: false })]);
  assert.ok(cancelled);
  assert.equal(report?.flows?.[0].title, "结算");
});

test("the deadline interrupts a response stream that ignores the fetch abort signal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const body = new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"{"}}]}\n\n'));
    },
    cancel() {
      // A transport may stall while closing; the task must still report the timeout.
      return new Promise(() => {});
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  );
  const input = buildModelContext(revision(1));
  const pending = assert.rejects(
    requestReport(profile, input, new AbortController().signal, () => {}),
    /停滞（90 秒/,
  );
  await flush();
  t.mock.timers.tick(90_000);
  await pending;
});

test("heartbeats do not reset first output or probe budgets; productive streams still respect the overall cap", async (t) => {
  const { streams, elapsed, start } = mockModelClock(t);
  const waiting = assert.rejects(start(), /首次输出超时（120 秒/);
  await elapsed(119_999);
  streams[0].heartbeat();
  await elapsed(1);
  await waiting;

  const probing = assert.rejects(
    probeModel(profile, new AbortController().signal, () => {}),
    /连接测试达到 60 秒上限/,
  );
  await elapsed(50_000);
  streams[1].output("{");
  await elapsed(10_000);
  await probing;

  const overBudget = assert.rejects(start(), /生成达到 10 分钟上限/);
  for (let second = 80; second < 600; second += 80) {
    await elapsed(80_000);
    streams[2].output("x");
  }
  await elapsed(40_000);
  await overBudget;
});

test("loopback first output gets 240 seconds shared across compatibility retries", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reply;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, { body, signal }) => {
    requests.push(JSON.parse(body));
    return new Promise((resolve, reject) => {
      reply = resolve;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const context = buildModelContext(revision(1));
  const pending = assert.rejects(
    requestReport(profile, context, new AbortController().signal),
    /首次输出超时（240 秒/,
  );
  t.mock.timers.tick(239_000);
  reply(new Response("unsupported reasoning_effort", { status: 400 }));
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].reasoning_effort, "none");
  assert.equal(requests[1].reasoning_effort, undefined);
  t.mock.timers.tick(1000);
  await pending;
});

test("reception failures are reported separately from failed connections", async (t) => {
  const { streams, start } = mockModelClock(t);
  const disconnected = assert.rejects(start(), /接收模型响应时连接中断/);
  await flush();
  streams[0].output("{");
  streams[0].disconnect();
  await disconnected;
});

test("project and settings probe requests report their own progress and cancel independently", async (t) => {
  const { streams } = mockModelClock(t);
  const controller = new ModelAnalysis(profile, () => {}, requestReport);
  const opening = revision(1),
    live = revision(2);
  controller.show(true);
  const target = controller.view(opening).target;
  const generating = controller.run(opening, target);
  const probe = new AbortController();
  const probeProgress = [];
  const testing = assert.rejects(
    probeModel(profile, probe.signal, (event) => probeProgress.push(event)),
    /已取消/,
  );
  const content = JSON.stringify(answer);
  await flush();
  streams[0].output(content.slice(0, 12));
  streams[1].output(content.slice(0, 6));
  await flush();
  assert.equal(controller.view(live).activity.revision, 1);
  assert.equal(controller.view(live).activity.progress.characters, 12);
  assert.equal(probeProgress.at(-1).characters, 6);
  probe.abort();
  streams[0].output(content.slice(12));
  streams[0].finish();
  await Promise.all([generating, testing]);
  assert.equal(controller.view(live).activity.progress.phase, "done");
  assert.equal(controller.view(live, true).fallback.revision, 1);
  assert.deepEqual([...new Set(controller.evidenceRevisions())], [1]);
});

test("latest successful scene graph remains available during a failed or cancelled update in live view only", async () => {
  const requests = [];
  const request = (_config, input, signal) =>
    new Promise((resolve, reject) => requests.push({ input, signal, resolve, reject }));
  const controller = new ModelAnalysis(profile, () => {}, request);
  const r0 = revision(0),
    r1 = { ...revision(1), status: "skipped" },
    r2 = { ...revision(2), status: "pending" };
  controller.show(true);
  const target = controller.view(r0).target;
  const first = controller.run(r1, target);
  const report = readReport(JSON.stringify(answer), requests[0].input);
  requests[0].resolve(report);
  await first;
  controller.show(false);
  assert.equal(controller.view(r1).report, report);
  assert.equal(controller.view(r1).context, undefined);
  assert.equal(controller.view(r0, true).fallback, undefined);
  assert.equal(controller.view(r2, false).fallback, undefined);
  assert.deepEqual(controller.view(r2, true).fallback, { revision: 1, report });

  const update = controller.run(r2, target);
  requests[1].reject(new Error("request failed"));
  await update;
  assert.equal(controller.view(r2, true).error, "request failed");
  assert.equal(controller.view(r2, true).fallback.report, report);
  const retry = controller.run(r2, target);
  controller.cancelGeneration();
  assert.ok(requests[2].signal.aborted);
  requests[2].resolve(readReport(JSON.stringify(answer), requests[2].input));
  await retry;
  assert.equal(controller.view(r2, true).fallback.report, report);
  assert.deepEqual(controller.evidenceRevisions(), [2, 1]);

  const focus = { file: "checkout.py", line: 1, endLine: 1, revision: 1 };
  const focused = controller.run(r1, target, focus);
  assert.equal(controller.view(r1).report, report);
  requests[3].reject(new Error("focused request failed"));
  await focused;
  assert.equal(controller.view(r1).report, report);
});

test("manual and follow requests are revision-specific, coalesced, cancellable and credential-bound", async () => {
  const pending = [];
  const request = (config, input, signal) =>
    new Promise((resolve) => pending.push({ config, input, signal, resolve }));
  const controller = new ModelAnalysis(profile, () => {}, request, 12);
  const r0 = revision(0),
    r1 = revision(1),
    r2 = revision(2);
  controller.show(true);
  controller.latestChanged(r0);
  await wait(25);
  assert.equal(pending.length, 0);
  const target = controller.view(r0).target;
  const run = controller.run(r0, target);
  await controller.run(r0, target);
  assert.equal(pending.length, 1);
  assert.ok(!JSON.stringify(controller.view(r0)).includes(profile.key));
  controller.follow(true, target);
  controller.latestChanged(r1);
  controller.latestChanged(r2);
  pending[0].resolve({ flows: [], modules: [] });
  await run;
  await wait(45);
  assert.equal(pending.length, 2);
  assert.equal(controller.view(r0).report.modules.length, 0);
  assert.equal(controller.view(r2).report, undefined);
  assert.ok(pending[1].input.excerpts[0].text.endsWith("2"));
  controller.setProfile({ ...profile, model: "another" });
  assert.ok(pending[1].signal.aborted);
  pending[1].resolve({ flows: [], modules: [] });
  await wait(0);
  assert.equal(controller.view(r2).report, undefined);
  assert.equal(
    controller.view(r0).report.modules.length,
    0,
    "changing providers should keep completed analysis for the same source revision",
  );
  await controller.run(r2, target);
  assert.equal(pending.length, 2);
  controller.stop();
});

test("completed analysis cache can be restored under a different model profile", async () => {
  let calls = 0;
  const controller = new ModelAnalysis(
    profile,
    () => {},
    async () => {
      calls++;
      return { flows: [], modules: [] };
    },
  );
  const snap = revision(9, { "src/main.ts": "export function run() { return 1; }" });
  controller.show(true);
  await controller.run(snap, controller.view(snap).target);
  const saved = controller.snapshot(snap);
  assert.ok(saved);
  assert.equal(saved.profile, "source-backed-analysis-v1");
  controller.setProfile({ ...profile, endpoint: "http://localhost:9200/v1", model: "different-provider" });
  assert.equal(controller.view(snap).report, saved.report);

  const restarted = new ModelAnalysis({ ...profile, model: "different-provider" }, () => {});
  restarted.show(true);
  restarted.restore(snap, saved);
  assert.equal(restarted.view(snap).report, saved.report);
  assert.equal(calls, 1, "restoring a report must not issue a new request");
});
