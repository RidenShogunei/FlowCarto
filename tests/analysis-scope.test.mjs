import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { build } from "esbuild";
import { workbenchHost } from "./fixtures/workbench-host.mjs";

const bundle = await build({
  stdin: {
    contents: `export * from "./src/analysisScope";
    export { addScopeRules, readProgress, ReadProgress, removeScopeRules } from "./src/view/scopePicker";
    export { createElement } from "react"; export { renderToStaticMarkup } from "react-dom/server";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  jsx: "automatic",
  banner: {
    js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(process.cwd() + "/tests/")});`,
  },
});
const {
  validPathScope,
  pathScopeFilter,
  pathScopeEmpty,
  scopeMembership,
  grantPath,
  revokePath,
  samePathScope,
  addScopeRules,
  removeScopeRules,
  readProgress,
  ReadProgress,
  createElement,
  renderToStaticMarkup,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

const files = {
  "src/orders/app.py":
    "def checkout(order):\n    if order['paid']:\n        return 'shipped'\n    return 'waiting'\n",
  "src/orders/legacy/old.py": "def old_checkout():\n    return 'legacy'\n",
  "src/orders/test_orders.py": "def test_orders():\n    assert checkout\n",
  "src/main.py": "from orders.app import checkout\n\ndef main():\n    return checkout({'paid': True})\n",
  "src/billing/pay.py": "def charge(order):\n    return 'charged'\n",
  "tests/test_app.py": "def test_checkout():\n    assert True\n",
};
const paths = { include: ["src/main.py", "src/orders"], exclude: ["src/orders/legacy"] };

async function modelService(t) {
  const requests = [];
  let waiting;
  const service = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
    const send = (delta, reason) =>
      res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + "\n\n");
    const request = {
      initial: JSON.parse(body.messages[1].content),
      results: body.messages
        .filter((message) => message.role === "tool")
        .map((message) => JSON.parse(message.content)),
      closed: false,
      reply(content) {
        send({ content });
        send({}, "stop");
        res.end("data: [DONE]\n\n");
      },
      call(calls) {
        send({
          tool_calls: calls.map(([name, args], index) => ({
            index,
            id: "call-" + requests.length + "-" + index,
            function: { name, arguments: JSON.stringify(args) },
          })),
        });
        send({}, "tool_calls");
        res.end("data: [DONE]\n\n");
      },
    };
    res.on("close", () => {
      request.closed = true;
    });
    requests.push(request);
    waiting?.();
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(async () => {
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
  });
  return {
    count: () => requests.length,
    profile: { endpoint: "http://127.0.0.1:" + service.address().port + "/v1", model: "mock", key: "" },
    async next(count) {
      while (requests.length < count)
        await new Promise((resolve) => {
          waiting = resolve;
        });
      return requests[count - 1];
    },
    // Synthesis turns omit tool history, so answer them until a turn carries tool results.
    async results(count) {
      for (; ; count++) {
        const request = await this.next(count);
        if (request.results.length) return { request, count };
        request.reply(JSON.stringify({ type: "done" }) + "\n");
      }
    },
  };
}

async function waitFor(predicate) {
  for (let i = 0; i < 300; i++) {
    const value = predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out waiting for the workbench state");
}

async function preview(view, request, scope, selection, page = {}) {
  const { activeRevision } = view.webview.lastState();
  await view.webview.send({
    type: "modelScopePreview",
    request,
    revision: activeRevision,
    scope,
    paths: selection,
    ...page,
  });
  return view.webview.posted.find(
    (message) => message.type === "modelScopePreview" && message.request === request,
  );
}

async function browse(view, request, scope, selection, directory, offset) {
  const { activeRevision } = view.webview.lastState();
  await view.webview.send({
    type: "modelScopeBrowse",
    request,
    revision: activeRevision,
    scope,
    paths: selection,
    directory,
    offset,
  });
  return view.webview.posted.find((message) => message.type === "modelScopeBrowse" && message.request === request);
}

test("scope paths are validated and normalised before they reach the host", () => {
  assert.deepEqual(validPathScope({ include: ["src\\orders\\", "./src/main.py", "src/orders"], exclude: [] }), {
    include: ["src/main.py", "src/orders"],
    exclude: [],
  });
  assert.deepEqual(validPathScope(undefined), { include: [], exclude: [] });
  for (const bad of ["../secret", "/etc/passwd", "C:/Windows", "src/../x", ""]) {
    assert.equal(validPathScope({ include: [bad], exclude: [] }), undefined, bad);
  }
  const page = Array.from({ length: 200 }, (_, i) => "d" + i);
  assert.equal(validPathScope({ include: page, exclude: [] }).include.length, page.length);
  assert.equal(
    validPathScope({ include: Array.from({ length: 4097 }, (_, i) => "d" + i), exclude: [] }),
    undefined,
  );
});

test("path rules pick the most specific rule, keep named files and grants, and never cross include with exclude", () => {
  const nested = pathScopeFilter({ include: ["src", "src/a/keep.py"], exclude: ["src/a"] });
  assert.deepEqual(["src/b.py", "src/a/x.py", "src/a/keep.py", "lib/x.py"].map(nested), [
    true,
    false,
    true,
    false,
  ]);
  const excludeOnly = pathScopeFilter({ include: [], exclude: ["tests"] });
  assert.deepEqual(["src/x.py", "tests/x.py"].map(excludeOnly), [true, false]);
  assert.equal(
    pathScopeFilter({ include: ["src"], exclude: ["src"] })("src/x.py"),
    false,
    "an exclude wins a tie",
  );

  const isProduct = (file) => !/test/.test(file);
  const product = scopeMembership({ include: ["src"], exclude: [] }, "product", isProduct);
  assert.deepEqual(["src/x.py", "src/test_x.py"].map(product), [true, false]);
  assert.equal(
    scopeMembership({ include: ["src", "src/test_x.py"], exclude: [] }, "product", isProduct)("src/test_x.py"),
    true,
  );
  assert.equal(
    scopeMembership({ include: [], exclude: [] }, "product", isProduct)("anything/test.py"),
    true,
    "unscoped runs keep full access",
  );

  const granted = grantPath({ include: [], exclude: ["tests"] }, "tests/t.py");
  assert.deepEqual(granted, { include: [], exclude: ["tests"], grant: ["tests/t.py"] });
  assert.deepEqual(["tests/t.py", "tests/other.py", "src/x.py"].map(pathScopeFilter(granted)), [
    true,
    false,
    true,
  ]);
  assert.equal(
    scopeMembership(granted, "product", isProduct)("tests/t.py"),
    true,
    "a grant bypasses the scene group",
  );
  assert.deepEqual(revokePath(granted, "tests/t.py"), { include: [], exclude: ["tests"] });
  assert.equal(samePathScope(granted, { include: [], exclude: ["tests"] }), false);
  assert.equal(pathScopeEmpty({ include: [], exclude: [], grant: ["a.py"] }), false);
  assert.deepEqual(validPathScope({ include: [], exclude: [], grant: ["a\\b.py"] }), {
    include: [],
    exclude: [],
    grant: ["a/b.py"],
  });
  assert.equal(validPathScope({ include: [], exclude: [], grant: ["../x"] }), undefined);

  const picked = addScopeRules({ include: ["src/x", "lib"], exclude: [], grant: ["src/x/a.py"] }, "exclude", [
    "src/x",
    "src/x/a.py",
  ]);
  assert.deepEqual(picked, { include: ["lib"], exclude: ["src/x", "src/x/a.py"] });
  assert.deepEqual(addScopeRules(picked, "include", ["src/x"]), {
    include: ["lib", "src/x"],
    exclude: ["src/x/a.py"],
  });
  assert.deepEqual(removeScopeRules(picked, ["src/x", "src/x/a.py"]), { include: ["lib"], exclude: [] });
});

test("the scope preview pages through every selected file, filters by path and the browser counts each folder", async (t) => {
  const many = Object.fromEntries(
    Array.from({ length: 450 }, (_, i) => ["src/many/f" + String(i).padStart(3, "0") + ".py", "x = " + i + "\n"]),
  );
  const app = await workbenchHost({
    files: { ...files, ...many },
    profile: { endpoint: "http://127.0.0.1:9/v1", model: "mock", key: "" },
  });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  const chosen = (await preview(side, 1, "product", paths)).preview;
  assert.equal(chosen.projectFiles, 456);
  assert.equal(chosen.files, 2);
  assert.equal(chosen.groupExcluded, 1, "the test file inside an included folder is not selected");
  assert.deepEqual(chosen.list, ["src/main.py", "src/orders/app.py"]);
  assert.deepEqual(chosen.unmatched, []);

  const named = (
    await preview(side, 2, "product", {
      include: ["src/billing/pay.py", "tests/test_app.py", "docs"],
      exclude: [],
    })
  ).preview;
  assert.deepEqual(
    named.list,
    ["src/billing/pay.py", "tests/test_app.py"],
    "files named one by one are visibly included",
  );
  assert.equal(named.groupExcluded, 0);
  assert.deepEqual(named.unmatched, ["docs"]);

  const all = (await preview(side, 3, "product", { include: ["src/many"], exclude: [] })).preview;
  assert.equal(all.files, 450);
  assert.equal(all.list.length, 200);
  assert.equal(all.listNext, 200);
  const seen = [...all.list];
  for (let offset = all.listNext, request = 4; offset !== null; request++) {
    const page = (await preview(side, request, "product", { include: ["src/many"], exclude: [] }, { offset }))
      .preview;
    assert.equal(page.listOffset, offset);
    seen.push(...page.list);
    offset = page.listNext;
  }
  assert.equal(new Set(seen).size, 450, "every selected file can be listed");
  const filtered = (await preview(side, 10, "product", { include: ["src/many"], exclude: [] }, { query: "F04" }))
    .preview;
  assert.equal(filtered.files, 450);
  assert.equal(filtered.listTotal, 10);
  assert.ok(filtered.list.every((file) => file.includes("f04")));

  const root = (await browse(side, 11, "product", paths, "")).listing;
  assert.deepEqual(
    root.items.map((item) => [item.path, item.directory, item.files, item.selected]),
    [
      ["src", true, 455, 2],
      ["tests", true, 1, 0],
    ],
  );
  const orders = (await browse(side, 12, "product", paths, "src/orders")).listing;
  assert.deepEqual(
    orders.items.map((item) => [item.path, item.selected]),
    [
      ["src/orders/legacy", 0],
      ["src/orders/app.py", 1],
      ["src/orders/test_orders.py", 0],
    ],
  );
  const folder = (await browse(side, 13, "all", { include: [], exclude: [] }, "src/many")).listing;
  assert.equal(folder.total, 450);
  assert.equal(folder.items.length, 200);
  const last = (await browse(side, 14, "all", { include: [], exclude: [] }, "src/many", 400)).listing;
  assert.equal(last.items.length, 50);
  assert.equal(last.next, null);
  assert.match((await browse(side, 15, "all", { include: [], exclude: [] }, "../x")).error, /无效/);

  const invalid = await preview(side, 16, "product", { include: ["../outside"], exclude: [] });
  assert.equal(invalid.preview, undefined);
  assert.match(invalid.error, /无效路径/);
});

test("model tools only see the preview, wait for the user before reading other files and keep grants on resume", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  await side.webview.send({ type: "modelTab", open: true });
  const { modelView, activeRevision } = side.webview.lastState();

  void side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    paths: { include: ["src/billing"], exclude: ["src/billing/pay.py"] },
  });
  await delay(20);
  assert.equal(side.webview.lastState().modelView.running, null, "an empty selection must not start a run");

  const first = side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    paths,
  });
  const opening = await service.next(1);
  assert.deepEqual(opening.initial.pathScope.include, paths.include);
  assert.deepEqual(
    opening.initial.project.project.items.map((item) => item.path),
    ["src"],
  );
  assert.equal(opening.initial.project.project.items[0].files, 2);
  assert.equal(opening.initial.coverage.scopeFiles, 2);
  // pathScope and paths repeat the user's own rules; everything else must stay inside the selection.
  const openingText = JSON.stringify(opening.initial, (key, value) =>
    key === "pathScope" || key === "paths" ? undefined : value,
  );
  for (const hidden of ["test_orders", "billing", "legacy", "tests/"]) {
    const at = openingText.indexOf(hidden);
    assert.ok(at < 0, hidden + ": " + openingText.slice(Math.max(0, at - 300), at + 100));
  }
  opening.call([
    ["list_files", { directory: "src/orders" }],
    ["search_text", { query: "def " }],
    ["find_symbols", { query: "charge" }],
    ["read_file", { file: "src/orders/app.py", line: 1, count: 4 }],
  ]);
  let { request: answered, count } = await service.results(2);
  const [listing, search, symbols, read] = answered.results;
  assert.deepEqual(
    listing.items.map((item) => item.path),
    ["src/orders/app.py"],
  );
  assert.deepEqual([...new Set(search.items.map((item) => item.file))].sort(), [
    "src/main.py",
    "src/orders/app.py",
  ]);
  assert.equal(symbols.items.length, 0);
  assert.ok(read.evidence && read.text.includes("checkout"));
  assert.equal(side.webview.lastState().modelView.scopeRequests, undefined);

  // Tools run one at a time, so the second question appears once the first is answered.
  answered.call([
    ["read_file", { file: "src/billing/pay.py" }],
    ["read_file", { file: "src/orders/test_orders.py" }],
    ["read_file", { file: "src/orders/test_orders.py", line: 2 }],
    ["search_text", { query: "assert" }],
  ]);
  const asking = await waitFor(
    () => side.webview.lastState().modelView.scopeRequests && side.webview.lastState().modelView,
  );
  assert.deepEqual(asking.scopeRequests.files, ["src/billing/pay.py"]);
  assert.match(asking.activity.progress.message, /等待确认/);
  assert.deepEqual(asking.draft.paths, paths);
  assert.equal(asking.draft.report.scope.files, 2);
  await delay(50);
  assert.equal(service.count(), count, "the model gets no answer before the user decides");

  await side.webview.send({
    type: "modelScopeDecision",
    revision: activeRevision,
    file: "src/billing/pay.py",
    allow: true,
  });
  const decided = side.webview.lastState().modelView;
  const granted = { ...paths, grant: ["src/billing/pay.py"] };
  assert.ok(!decided.scopeRequests?.files.includes("src/billing/pay.py"));
  assert.deepEqual(decided.draft.paths, granted);
  assert.deepEqual(decided.draft.report.scope.extended, ["src/billing/pay.py"]);
  assert.equal(decided.draft.report.scope.files, 3);
  assert.equal(decided.draft.report.coverage.scopeFiles, 3);

  await waitFor(() =>
    side.webview.lastState().modelView.scopeRequests?.files.includes("src/orders/test_orders.py"),
  );
  await side.webview.send({
    type: "modelScopeDecision",
    revision: activeRevision,
    file: "src/orders/test_orders.py",
    allow: false,
  });
  ({ request: answered, count } = await service.results(count + 1));
  const [paid, denied, refused, searched] = answered.results.slice(-4);
  assert.ok(paid.text.includes("charged"), "the original read resumes with the file content");
  assert.match(denied.error, /保持原范围/);
  assert.ok(!JSON.stringify(denied).includes("assert"));
  assert.match(refused.error, /保持原范围/, "a declined file is refused without asking again");
  assert.equal(searched.items.length, 0);
  assert.equal(side.webview.lastState().modelView.scopeRequests, undefined);
  assert.deepEqual(side.webview.lastState().modelView.draft.paths, granted, "a denial grants nothing");

  await side.webview.send({ type: "modelCancel" });
  await first;
  await waitFor(() => answered.closed);
  const paused = side.webview.lastState().modelView;
  assert.equal(paused.draft.status, "cancelled");
  assert.equal(paused.draft.resumable, true);
  assert.deepEqual(paused.draft.paths, granted);

  const resumed = side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    paths: paused.draft.paths,
    resume: true,
  });
  const again = await service.next(count + 1);
  assert.deepEqual(again.initial.pathScope.extended, ["src/billing/pay.py"]);
  assert.deepEqual(again.initial.pathScope.declined, ["src/orders/test_orders.py"]);
  assert.ok(again.initial.coverage.scopeRead >= 2, "resumed coverage keeps the files already read");
  again.call([
    ["read_file", { file: "src/billing/pay.py" }],
    ["read_file", { file: "src/orders/test_orders.py" }],
  ]);
  const { request: reread } = await service.results(count + 2);
  assert.ok(reread.results[0].text.includes("charged"));
  assert.match(reread.results[1].error, /保持原范围/);
  const running = await waitFor(
    () =>
      side.webview.lastState().modelView.draft?.report.coverage.pending === 0 &&
      side.webview.lastState().modelView,
  );
  assert.equal(running.draft.status, "running");
  assert.equal(running.draft.report.coverage.scopeRead, 3);
  assert.equal(running.draft.report.coverage.scopeFiles, 3);
  assert.equal(running.scopeRequests, undefined);
  await side.webview.send({ type: "modelCancel" });
  await resumed;
});

test("cancelling while a scope question is open withdraws it, and relations never name files outside the scope", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  await side.webview.send({ type: "modelTab", open: true });
  const { modelView, activeRevision } = side.webview.lastState();
  const only = { include: ["src/main.py"], exclude: [] };
  const run = side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    paths: only,
  });
  const opening = await service.next(1);
  opening.call([["find_relations", { file: "src/main.py" }]]);
  const { request: answered } = await service.results(2);
  assert.ok(!JSON.stringify(answered.results).includes("src/orders"));
  answered.call([["read_file", { file: "src/orders/app.py" }]]);
  await waitFor(() => side.webview.lastState().modelView.scopeRequests);
  await side.webview.send({ type: "modelCancel" });
  await run;
  const after = side.webview.lastState().modelView;
  assert.equal(after.scopeRequests, undefined);
  assert.equal(after.running, null);
  assert.deepEqual(after.draft.paths, only, "a cancelled question grants nothing");
});

test("a focus outside the scope waits for the user and automatic follow-up keeps the latest scope", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  await side.webview.send({ type: "modelTab", open: true });
  const { modelView, activeRevision } = side.webview.lastState();
  const focus = { revision: activeRevision, file: "src/billing/pay.py", line: 1, endLine: 2 };

  await side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    paths,
    focus,
  });
  let state = side.webview.lastState().modelView;
  assert.equal(state.running, null, "a focus outside the scope never widens it on its own");
  assert.deepEqual(state.focusConsent, { revision: activeRevision, focus, scope: "product", paths });
  assert.equal(service.count(), 0);
  await side.webview.send({ type: "modelFocusDismiss" });
  assert.equal(side.webview.lastState().modelView.focusConsent, undefined);

  await side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    paths,
    focus,
  });
  const granted = { ...paths, grant: ["src/billing/pay.py"] };
  const run = side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
    paths: granted,
    focus,
  });
  const opening = await service.next(1);
  state = side.webview.lastState().modelView;
  assert.equal(state.focusConsent, undefined);
  assert.equal(opening.initial.project.focus.file, "src/billing/pay.py");
  assert.deepEqual(opening.initial.pathScope.extended, ["src/billing/pay.py"]);
  assert.equal(opening.initial.coverage.scopeFiles, 3);
  assert.equal(state.draft.report.scope.files, 3);
  assert.deepEqual(state.followScope, { scope: "product", paths: granted });
  await side.webview.send({ type: "modelCancel" });
  await run;

  await side.webview.send({
    type: "modelFollow",
    enable: true,
    revision: activeRevision,
    target: modelView.target,
  });
  const followed = await service.next(2);
  assert.deepEqual(followed.initial.pathScope.include, paths.include);
  assert.deepEqual(followed.initial.pathScope.exclude, paths.exclude);
  assert.equal(followed.initial.coverage.scopeFiles, 3);
  assert.ok(!JSON.stringify(followed.initial).includes("test_orders"));
  await side.webview.send({
    type: "modelFollow",
    enable: false,
    revision: activeRevision,
    target: modelView.target,
  });
  await side.webview.send({ type: "modelCancel" });
});

test("unscoped runs keep whole-project access and count the scene group", async (t) => {
  const service = await modelService(t);
  const app = await workbenchHost({ files, profile: service.profile });
  t.after(() => app.dispose());
  const side = await app.sidebar();
  await side.webview.send({ type: "modelTab", open: true });
  const { modelView, activeRevision } = side.webview.lastState();
  const run = side.webview.send({
    type: "modelRun",
    revision: activeRevision,
    target: modelView.target,
    scope: "product",
  });
  const opening = await service.next(1);
  assert.equal(opening.initial.coverage.scopeFiles, 4);
  opening.call([["read_file", { file: "tests/test_app.py" }]]);
  const { request: answered } = await service.results(2);
  assert.ok(answered.results[0].text.includes("assert"));
  assert.equal(side.webview.lastState().modelView.scopeRequests, undefined);
  await side.webview.send({ type: "modelCancel" });
  await run;
});

test("file reading progress uses the scoped numerator and denominator and has unknown, empty and complete states", () => {
  const progress = readProgress({
    files: 155,
    scopeFiles: 105,
    scopeRead: 5,
    read: 5,
    pending: 100,
    unavailable: 0,
    excluded: 0,
    complete: false,
  });
  assert.deepEqual(
    { read: progress.read, total: progress.total, percent: progress.percent, state: progress.state },
    { read: 5, total: 105, percent: 5, state: "partial" },
  );
  assert.equal(progress.text, "5/105 · 约 5% · 100 个待检查");
  assert.equal(
    readProgress({
      files: 155,
      scopeFiles: 105,
      read: 6,
      pending: 99,
      unavailable: 0,
      excluded: 0,
      complete: false,
    }).read,
    6,
  );
  assert.equal(
    readProgress({
      files: 500,
      scopeFiles: 500,
      scopeRead: 1,
      read: 1,
      pending: 499,
      unavailable: 0,
      excluded: 0,
      complete: false,
    }).percent,
    1,
  );
  assert.equal(
    readProgress({
      files: 200,
      scopeFiles: 200,
      scopeRead: 199,
      read: 199,
      pending: 1,
      unavailable: 0,
      excluded: 0,
      complete: false,
    }).percent,
    99,
  );
  assert.equal(
    readProgress({
      files: 9,
      scopeFiles: 9,
      scopeRead: 9,
      read: 9,
      pending: 0,
      unavailable: 0,
      excluded: 0,
      complete: false,
    }).state,
    "complete",
  );
  assert.equal(
    readProgress({
      files: 9,
      scopeFiles: 0,
      scopeRead: 0,
      read: 0,
      pending: 0,
      unavailable: 0,
      excluded: 0,
      complete: false,
    }).state,
    "empty",
  );
  assert.equal(readProgress(undefined).state, "unknown");

  const running = renderToStaticMarkup(
    createElement(ReadProgress, {
      phase: "生成中",
      coverage: {
        files: 155,
        scopeFiles: 105,
        scopeRead: 105,
        read: 120,
        pending: 0,
        unavailable: 0,
        excluded: 0,
        complete: false,
      },
    }),
  );
  assert.match(running, /data-phase="生成中"/);
  assert.match(running, /role="progressbar"[^>]*aria-valuemax="105"[^>]*aria-valuenow="105"/);
  assert.match(running, /本次范围 105 个 · 项目共 155 个文件/);
  const preparing = renderToStaticMarkup(createElement(ReadProgress, { phase: "准备" }));
  assert.match(preparing, /data-state="unknown"/);
  assert.doesNotMatch(preparing, /aria-valuenow/);
});
