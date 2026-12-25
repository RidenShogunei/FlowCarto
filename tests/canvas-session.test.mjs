import { build } from "esbuild";
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

const { outputFiles } = await build({
  stdin: {
    contents:
      'export {CanvasSession} from "./src/canvasSession";export {CodexThread} from "./src/codexThread"; export {setCliWorkspaceTrust,cliProfile} from "./src/codexCli";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { CanvasSession, CodexThread, setCliWorkspaceTrust, cliProfile } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
setCliWorkspaceTrust(() => true);
const signal = new AbortController().signal;
const profile = cliProfile("local", "test-model");
const instructions = "核对当前修改";
function request(value, scope = "fee") {
  return {
    messages: [
      { role: "system", content: instructions },
      {
        role: "user",
        content: JSON.stringify([
          {
            id: "price",
            file: "shipping.py",
            before: ["LIMIT = 99"],
            after: ["LIMIT = " + value],
            context: [scope],
            direct: ["运费"],
          },
        ]),
      },
    ],
    formats: [],
    reasoningEffortNone: true,
  };
}
function fake() {
  const messages = [],
    closed = [];
  const session = new CanvasSession(async () => ({
    ready: true,
    async turn(text) {
      messages.push(text);
      return { content: '{"items":[]}', tools: [] };
    },
    async close() {
      closed.push(true);
    },
  }));
  const send = (v, s, p = profile, mode = "review") => session.answer(p, signal, () => {}, request(v, s), mode);
  return { session, messages, closed, send };
}
test("one map session reuses only unchanged evidence on repeated saves and resets at project boundaries", async () => {
  const { session, messages, closed, send } = fake();
  await send(90, "initial", profile, "build");
  await send(100);
  await send(110);
  assert.equal(session.status, "delta");
  assert.match(messages[0], /initial/);
  assert.match(messages[1], /shipping.py/);
  assert.deepEqual(JSON.parse(messages[2]), [{ id: "price", before: ["LIMIT = 99"], after: ["LIMIT = 110"] }]);
  await send(115, "quantity");
  assert.match(messages[3], /quantity/);
  await send(120, "quantity", cliProfile("local", "different"));
  assert.match(messages[4], /shipping.py/);
  assert.equal(closed.length, 1);
  session.reset();
  await session.settled();
  assert.equal(closed.length, 2);
  await send(105);
  assert.match(messages.at(-1), /shipping.py/);
  assert.equal(await send(1, "api", { backend: "api" }), undefined);
  assert.equal(await send(1, "other", cliProfile("local", "model", "claude")), undefined);
  session.reset();
});
test("session cannot fall back and spend twice after a turn is submitted", async () => {
  let attempts = 0;
  const unavailable = new CanvasSession(async () => {
    attempts++;
    throw Error("unsupported");
  });
  for (let i = 0; i < 2; i++)
    assert.equal(await unavailable.answer(profile, signal, () => {}, request(110), "review"), undefined);
  assert.equal(attempts, 1);
  assert.equal(unavailable.status, "single");
  const broken = new CanvasSession(async () => ({
    ready: true,
    turn() {
      attempts++;
      throw Error("provider stopped");
    },
    close() {},
  }));
  await assert.rejects(
    broken.answer(profile, signal, () => {}, request(110), "review"),
    /provider stopped/,
  );
  assert.equal(attempts, 2);
  setCliWorkspaceTrust(() => false);
  try {
    await assert.rejects(
      broken.answer(profile, signal, () => {}, request(110), "review"),
      /受限模式/,
    );
  } finally {
    setCliWorkspaceTrust(() => true);
  }
});
function fixture(overrides = {}, hooks = []) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const send = (m) => child.stdout.write(JSON.stringify(m) + "\n");
  const log = [];
  child.stdin.on("data", (chunk) => {
    const msg = JSON.parse(String(chunk));
    log.push(msg);
    if (msg.id == null) return;
    const result =
      msg.method === "thread/start"
        ? {
            thread: { id: "only", ephemeral: true },
            model: "test-model",
            modelProvider: "openai",
            cwd: process.cwd(),
            sandbox: { type: "readOnly" },
            instructionSources: [],
            approvalPolicy: "never",
            ...overrides,
          }
        : msg.method === "hooks/list"
          ? { data: [{ hooks, errors: [], warnings: [] }] }
          : msg.method === "turn/start"
            ? { turn: { id: "active" } }
            : {};
    send({ id: msg.id, result });
  });
  const client = new CodexThread(child);
  const init = () => client.initialize(process.cwd(), "test-model", signal);
  const event = (method, data = {}, turnId = "active") =>
    send({ method, params: { threadId: "only", turnId, ...data } });
  return { client, init, log, event };
}
test("the handshake refuses tools, persistent threads, extra instructions and wrong model before any input", async () => {
  for (const mismatch of [
    { model: "other" },
    { thread: { id: "a", ephemeral: false } },
    { sandbox: { type: "workspaceWrite" } },
    { instructionSources: ["workspace"] },
    { modelProvider: "other" },
  ]) {
    const { client, init, log } = fixture(mismatch);
    await assert.rejects(init());
    assert.equal(log.filter((x) => x.method === "turn/start").length, 0);
    await client.close();
  }
});
test("a thread ignores superseded messages, records usage, and rotates after compaction", async () => {
  const { client, init, log, event } = fixture();
  await init();
  const result = client.turn("synthetic", signal, () => {});
  assert.equal(log.at(-1).params.threadId, "only");
  const message = (text) => ({ item: { type: "agentMessage", text } });
  event("item/completed", message("old"), "obsolete");
  event("item/completed", message("fresh"));
  event("item/completed", message("late"), "obsolete");
  event("thread/tokenUsage/updated", {
    tokenUsage: { modelContextWindow: 5000, last: { inputTokens: 202, outputTokens: 5 } },
  });
  event("thread/compacted");
  event("turn/completed", { turn: { id: "active", status: "completed" } });
  assert.deepEqual(await result, { content: "fresh", tools: [], usage: { input: 202, output: 5 } });
  assert.equal(client.ready, false);
  await client.close();
});
test("pause and unexpected tool requests close the channel and discard in-flight replies", async () => {
  for (const cancel of [false, true]) {
    const { client, init, event } = fixture();
    await init();
    const controller = new AbortController();
    const result = client.turn("synthetic", controller.signal, () => {});
    if (cancel) controller.abort();
    else event("item/started", { item: { type: "commandExecution" } });
    await assert.rejects(result);
    assert.equal(client.ready, false);
    await client.close();
  }
});

test("CLI policy hooks are bound to the managed list before any project message", async () => {
  const managed = {
    enabled: true,
    source: "system",
    sourcePath: "policy",
    eventName: "userPromptSubmit",
    displayOrder: 0,
    isManaged: true,
    trustStatus: "managed",
  };
  for (const mismatch of [
    { source: "user" },
    { source: "project" },
    { isManaged: false },
    { trustStatus: "untrusted" },
  ]) {
    const { client, init, log } = fixture({}, [{ ...managed, ...mismatch }]);
    await assert.rejects(init());
    assert.equal(
      log.some((m) => m.method === "turn/start"),
      false,
    );
    await client.close();
  }
  const { client, init, event, log } = fixture({}, [managed]);
  await init();
  assert.equal(log.at(-1).method, "hooks/list");
  const ok = client.turn("synthetic", signal, () => {});
  event("hook/started", { run: managed });
  event("item/completed", { item: { type: "agentMessage", text: "done" } });
  event("turn/completed", { turn: { id: "active", status: "completed" } });
  assert.equal((await ok).content, "done");
  const bad = client.turn("synthetic", signal, () => {});
  event("hook/started", { run: { ...managed, sourcePath: "not-listed" } });
  await assert.rejects(bad);
  assert.equal(client.ready, false);
});
