import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: [
      'export * from "./src/codexCli";',
      'export { ModelAnalysis } from "./src/modelAnalysis";',
      'export { probeModel } from "./src/modelApi";',
    ].join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  CliModelRejectedError,
  ModelAnalysis,
  advertisedTools,
  cliConnection,
  cliProfile,
  cliProfileFromDraft,
  codexExecArgs,
  discoverCodex,
  inspectCodex,
  listLocalCliModels,
  probeModel,
  resolveCodexCommand,
  restrictCodexCatalog,
  setCliWorkspaceTrust,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

setCliWorkspaceTrust(() => true);
const fixture = join(process.cwd(), "tests", "fixtures", "codex-cli", "fake-codex.cjs");
const windows = process.platform === "win32";
const triples = {
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
};

function hostWith(entries, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
  return {
    platform: process.platform,
    arch: process.arch,
    env: { ...env, ...extra, PATH: entries.join(windows ? ";" : ":") },
  };
}

async function temporary(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

async function install(t, mode = "success") {
  const root = await temporary(t, "workbench-codex-fixture-");
  const pkg = join(root, "node_modules", "@openai", "codex");
  const script = join(pkg, "bin", "codex.js");
  await mkdir(dirname(script), { recursive: true });
  await copyFile(fixture, script);
  await writeFile(join(pkg, "package.json"), "{}");
  const shim = join(root, windows ? "codex.cmd" : "codex");
  if (windows)
    await writeFile(shim, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  else
    await writeFile(
      shim,
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/node_modules/@openai/codex/bin/codex.js" "$@"\n',
      { mode: 0o755 },
    );
  const bin = dirname(script);
  const setMode = (value) => writeFile(join(bin, "mode"), value);
  await setMode(mode);
  return {
    root,
    pkg,
    script,
    shim,
    setMode,
    host: hostWith([dirname(process.execPath)]),
    calls: () => lines(join(bin, "calls.jsonl")),
    checks: () => lines(join(bin, "checks.jsonl")),
    pids: async () => {
      for (let i = 0; i < 500; i++) {
        // Windows may expose the file between creation and the first write.
        if (existsSync(join(bin, "pids.json"))) {
          const contents = await readFile(join(bin, "pids.json"), "utf8");
          if (contents.trim()) return JSON.parse(contents);
        }
        await delay(10);
      }
      assert.fail("The fixture did not start");
    },
    reset: () => rm(join(bin, "pids.json"), { force: true }),
  };
}

async function lines(file) {
  return existsSync(file)
    ? (await readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
}

const execArgs = (call, model) => codexExecArgs(call.cwd, join(dirname(call.cwd), "models.json"), model);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function exited(pids) {
  for (let i = 0; i < 500; i++) {
    if (!pids.some(alive)) return;
    await delay(10);
  }
  assert.fail("Processes are still running: " + pids.filter(alive).join(", "));
}

const conversation = (call) => JSON.parse(call.prompt.split("<conversation>\n")[1].split("\n</conversation>")[0]);

test("the selected CLI supplies visible models and an unavailable catalog preserves the default", async (t) => {
  const cli = await install(t);
  const { models } = await listLocalCliModels("codex", cli.shim, { host: cli.host });
  assert.deepEqual(models, [
    { id: "the-default", label: "Default choice" },
    { id: "provider/alternate", label: "Other model" },
  ]);
  await cli.setMode("catalog-offline");
  assert.match((await listLocalCliModels("codex", cli.shim, { host: cli.host })).message, /默认模型/);
  const fallback = await listLocalCliModels("claude", cli.shim, { host: cli.host });
  assert.deepEqual(fallback.models, []);
  assert.match(fallback.message, /默认模型/);
  const profile = cliProfileFromDraft({ provider: "codex", path: cli.shim, model: models[1].id });
  assert.equal(profile.cliModel, "provider/alternate");
  assert.equal(cliProfileFromDraft({ path: cli.shim, model: "" }).cliModel, "");
});

test("npm shims resolve to the packaged native binary or a Node launcher without a shell", async (t) => {
  const cli = await install(t);
  await assert.rejects(
    async () => resolveCodexCommand(cli.shim, hostWith([])),
    (error) => error.status === "missing" && /Node\.js/.test(error.message),
  );
  const viaNode = resolveCodexCommand(cli.shim, cli.host);
  assert.equal(viaNode.launcher, "node");
  assert.equal(
    viaNode.file.toLowerCase(),
    join(dirname(process.execPath), windows ? "node.exe" : "node").toLowerCase(),
  );
  assert.deepEqual(viaNode.prefix, [cli.script]);
  assert.deepEqual(resolveCodexCommand(cli.script, cli.host).prefix, [cli.script]);

  const triple = triples[process.platform + "-" + process.arch];
  if (triple) {
    const native = join(
      cli.pkg,
      "node_modules",
      "@openai",
      "codex-" + process.platform + "-" + process.arch,
      "vendor",
      triple,
      "codex",
      windows ? "codex.exe" : "codex",
    );
    await mkdir(dirname(native), { recursive: true });
    await writeFile(native, "");
    assert.deepEqual(resolveCodexCommand(cli.shim, cli.host), { file: native, prefix: [], launcher: "native" });
  }

  const unknown = join(cli.root, windows ? "other.cmd" : "other");
  await writeFile(unknown, windows ? "@echo off\r\necho hi\r\n" : "#!/bin/sh\necho hi\n");
  assert.throws(
    () => resolveCodexCommand(unknown, cli.host),
    (error) => error.status === "incompatible",
  );
  if (windows) {
    const exe = join(cli.root, "codex.exe");
    await writeFile(exe, "");
    assert.deepEqual(resolveCodexCommand(exe, cli.host), { file: exe, prefix: [], launcher: "native" });
  }
  assert.throws(
    () => resolveCodexCommand("codex", cli.host),
    (error) => error.status === "missing",
  );
  assert.throws(
    () => resolveCodexCommand(join(cli.root, "absent"), cli.host),
    (error) => error.status === "missing",
  );
  assert.throws(() => cliProfileFromDraft({ path: "codex", model: "" }), /绝对路径/);
  assert.throws(() => cliProfileFromDraft({ path: cli.shim, model: "bad model;" }), /模型名称/);
  assert.equal(cliProfileFromDraft({ path: " " + cli.shim + " ", model: "gpt-x" }).path, cli.shim);
});

test("discovery searches the extension host PATH and common user install folders", async (t) => {
  const cli = await install(t);
  const home = await temporary(t, "workbench-codex-home-");
  const user = windows ? join(home, "npm") : join(home, ".local", "bin");
  await mkdir(user, { recursive: true });
  const second = join(user, windows ? "codex.cmd" : "codex");
  await writeFile(second, "");
  const found = discoverCodex(
    hostWith([cli.root], { APPDATA: home, LOCALAPPDATA: home, USERPROFILE: home, HOME: home }),
  );
  assert.ok(found.includes(cli.shim));
  assert.ok(found.includes(second));
  assert.ok(found.indexOf(cli.shim) < found.indexOf(second));
});

test("inspection reports version, login, incompatibility and workspace trust", async (t) => {
  const cli = await install(t);
  const ready = await inspectCodex(cli.shim, { host: cli.host });
  assert.equal(ready.status, "ready");
  assert.equal(ready.version, "0.99.0");
  assert.equal(ready.account, "ChatGPT 账号");
  await cli.setMode("logout");
  const login = await inspectCodex(cli.shim, { host: cli.host });
  assert.equal(login.status, "login");
  assert.match(login.message, /codex login/);
  await cli.setMode("old");
  const old = await inspectCodex(cli.shim, { host: cli.host });
  assert.equal(old.status, "incompatible");
  assert.match(old.message, /0\.99\.0.*--ignore-user-config/);
  await cli.setMode("lax");
  assert.match((await inspectCodex(cli.shim, { host: cli.host })).message, /--strict-config/);
  await cli.setMode("tools");
  const tools = await inspectCodex(cli.shim, { host: cli.host });
  assert.equal(tools.status, "incompatible");
  assert.match(tools.message, /仍会向模型提供工具（exec）/);
  await cli.setMode("catalog-unknown");
  assert.match(
    (await inspectCodex(cli.shim, { host: cli.host })).message,
    /无法限制的工具设置（browser_tool_kind）/,
  );
  await cli.setMode("impostor");
  assert.equal((await inspectCodex(cli.shim, { host: cli.host })).status, "incompatible");
  assert.equal((await inspectCodex(join(cli.root, "absent"), { host: cli.host })).status, "missing");
  assert.deepEqual(await cli.calls(), []);
  setCliWorkspaceTrust(() => false);
  try {
    const untrusted = await inspectCodex(cli.shim, { host: cli.host });
    assert.equal(untrusted.status, "untrusted");
    await assert.rejects(probeModel(cliProfile(cli.shim), new AbortController().signal), /受限模式/);
  } finally {
    setCliWorkspaceTrust(() => true);
  }
  assert.deepEqual(await cli.calls(), []);
});

test("the CLI test sends only the workbench messages to an isolated read-only exec", async (t) => {
  const cli = await install(t);
  const events = [];
  const report = await probeModel(cliProfile(cli.script), new AbortController().signal, (event) =>
    events.push(event.phase),
  );
  assert.equal(report.flows[0].title, "翻倍");
  assert.equal(report.flows[0].steps[0].evidence[0].file, "sample.py");
  assert.deepEqual(
    events.filter((phase, index) => phase !== events[index - 1]),
    ["waiting", "connected", "working", "receiving", "validating"],
  );
  const [call] = await cli.calls();
  assert.deepEqual(call.args, execArgs(call));
  for (const flag of [
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--strict-config",
  ]) {
    assert.ok(call.args.includes(flag));
  }
  assert.equal(call.args[call.args.indexOf("--sandbox") + 1], "read-only");
  for (const value of [
    "mcp_servers={}",
    "features.shell_tool=false",
    "agents.enabled=false",
    "analytics.enabled=false",
    "tools.experimental_request_user_input={enabled=false}",
  ])
    assert.ok(call.args.includes(value));
  assert.deepEqual(
    call.catalog.models.map((model) => [
      model.slug,
      model.tool_mode,
      model.shell_type,
      model.apply_patch_tool_type,
      model.supports_search_tool,
      model.multi_agent_version,
    ]),
    [["fixture-model", "direct", "disabled", undefined, false, null]],
  );
  assert.equal(call.catalog.models[0].base_instructions, "业务说明".repeat(100_000));
  assert.equal(call.args.at(-1), "-");
  assert.match(basename(dirname(call.cwd)), /^logic-workbench-codex-/);
  assert.notEqual(call.cwd, process.cwd());
  assert.equal(existsSync(dirname(call.cwd)), false);
  const checks = await cli.checks();
  assert.deepEqual(
    checks.map((check) => check.args.slice(0, 2).join(" ")),
    ["debug models", "debug prompt-input"],
  );
  for (const check of checks) {
    assert.match(basename(dirname(check.home)), /^logic-workbench-codex-check-/);
    assert.equal(existsSync(check.home), false);
  }
  assert.ok(checks[1].args.includes('openai_base_url="http://127.0.0.1:9/v1"'));
  const messages = conversation(call);
  assert.deepEqual(
    messages.map((message) => message.role),
    ["system", "user"],
  );
  assert.equal(JSON.parse(messages[1].content).excerpts[0].file, "sample.py");
  assert.equal(call.prompt.includes(process.cwd()), false);
  assert.deepEqual(codexExecArgs("/tmp/x", "/tmp/m.json", "gpt-x").slice(-3), ["--model", "gpt-x", "-"]);
});

test("active CLI analysis can continue beyond the probe or request duration", async (t) => {
  const cli = await install(t);
  const connection = cliConnection(cliProfile(cli.shim), new AbortController().signal, undefined, "analysis", {
    host: cli.host,
    totalMs: 1,
  });
  t.after(() => connection.dispose());
  const answer = await connection.complete({ messages: [{ role: "user", content: "local sample" }] });
  assert.ok(answer.content);
});

test("cancellation and idle timeouts kill the CLI process tree", async (t) => {
  const cli = await install(t, "hang");
  const profile = cliProfile(cli.shim);
  const controller = new AbortController();
  const cancelled = cliConnection(profile, controller.signal, undefined, "analysis", { host: cli.host });
  const pending = cancelled.complete({ messages: [{ role: "user", content: "x" }] });
  const first = await cli.pids();
  controller.abort();
  await assert.rejects(pending, /已取消/);
  await exited(first);

  await cli.reset();
  const idle = cliConnection(profile, new AbortController().signal, undefined, "analysis", {
    host: cli.host,
    idleMs: 300,
  });
  await assert.rejects(
    idle.complete({ messages: [{ role: "user", content: "x" }] }),
    (error) => error.kind === "idle" && /停滞/.test(error.message),
  );
  await exited(await cli.pids());
  assert.equal(
    (await cli.calls()).some((call) => existsSync(dirname(call.cwd))),
    false,
  );
});

test("descendants left after the CLI exits are stopped", async (t) => {
  const cli = await install(t, "orphan");
  const connection = cliConnection(cliProfile(cli.shim), new AbortController().signal, undefined, "request", {
    host: cli.host,
  });
  const answer = await connection.complete({ messages: [{ role: "user", content: "x" }] });
  assert.match(answer.content, /翻倍/);
  await exited(await cli.pids());
});

test("aborted or closed connections never start the CLI", async (t) => {
  const cli = await install(t);
  const profile = cliProfile(cli.shim);
  const controller = new AbortController();
  controller.abort();
  const request = { messages: [{ role: "user", content: "x" }] };
  await assert.rejects(
    cliConnection(profile, controller.signal, undefined, "request", { host: cli.host }).complete(request),
    /已取消/,
  );
  assert.equal(
    (await inspectCodex(cli.shim, { host: cli.host, signal: controller.signal })).message,
    "已取消检测。",
  );
  const closed = cliConnection(profile, new AbortController().signal, undefined, "request", { host: cli.host });
  closed.dispose();
  await assert.rejects(closed.complete(request), /连接已关闭/);
  assert.deepEqual(await cli.calls(), []);
  assert.deepEqual(await cli.checks(), []);

  await cli.setMode("hang");
  const open = cliConnection(profile, new AbortController().signal, undefined, "analysis", { host: cli.host });
  const pending = open.complete(request);
  const pids = await cli.pids();
  open.dispose();
  await assert.rejects(pending, /连接已关闭/);
  await exited(pids);
});

test("editor host variables are not passed to the CLI", async (t) => {
  const cli = await install(t);
  const host = {
    ...cli.host,
    env: {
      ...cli.host.env,
      NODE_OPTIONS: "--require ./missing-workbench-hook.cjs",
      ELECTRON_RUN_AS_NODE: "1",
      VSCODE_IPC_HOOK: "pipe",
      WORKBENCH_KEEP: "1",
    },
  };
  await cliConnection(cliProfile(cli.shim), new AbortController().signal, undefined, "request", { host }).complete(
    { messages: [{ role: "user", content: "x" }] },
  );
  assert.deepEqual((await cli.calls())[0].env, { WORKBENCH_KEEP: "1" });
});

test("the model catalog is restricted to direct answers and unknown tool settings fail closed", () => {
  const restricted = JSON.parse(
    restrictCodexCatalog(
      JSON.stringify({
        models: [
          {
            slug: "m",
            tool_mode: "code_mode_only",
            shell_type: "unified_exec",
            apply_patch_tool_type: "freeform",
            web_search_tool_type: "text",
            supports_search_tool: true,
            experimental_supported_tools: ["clock"],
            multi_agent_version: "v2",
            include_skills_usage_instructions: true,
            context_window: 9,
          },
        ],
      }),
    ),
  );
  assert.deepEqual(restricted.models[0], {
    slug: "m",
    context_window: 9,
    tool_mode: "direct",
    shell_type: "disabled",
    experimental_supported_tools: [],
    multi_agent_version: null,
    supports_search_tool: false,
    node_repl_disabled: true,
    include_skills_usage_instructions: false,
    include_plugin_usage_instructions: false,
    include_apps_usage_instructions: false,
  });
  for (const text of [
    "not json",
    "{}",
    '{"models":[]}',
    '{"models":[{}]}',
    '{"models":[{"slug":"m","mcp_tools":["x"]}]}',
  ]) {
    assert.throws(
      () => restrictCodexCatalog(text),
      (error) => error.status === "incompatible",
    );
  }
  const message = { type: "message", role: "user", content: [{ type: "input_text", text: "tools" }] };
  assert.deepEqual(advertisedTools(JSON.stringify([message])), []);
  assert.deepEqual(
    advertisedTools(
      JSON.stringify([
        message,
        {
          type: "additional_tools",
          tools: [
            { type: "namespace", name: "collaboration", tools: [{ type: "function", name: "spawn_agent" }] },
          ],
        },
      ]),
    ),
    ["collaboration", "spawn_agent"],
  );
  assert.deepEqual(advertisedTools(JSON.stringify([{ type: "function_call", name: "x" }])), ["function_call"]);
  assert.equal(advertisedTools("{}"), undefined);
});

test("malformed output, tool attempts, login and launch failures are reported", async (t) => {
  const cli = await install(t);
  const ask = (path = cli.shim) =>
    cliConnection(cliProfile(path), new AbortController().signal, undefined, "request", {
      host: cli.host,
    }).complete({ messages: [{ role: "user", content: "x" }] });
  await cli.setMode("malformed");
  await assert.rejects(ask(), /无法解析/);
  await cli.setMode("tool");
  await assert.rejects(ask(), /未提供的工具（command_execution）/);
  await cli.setMode("expired");
  await assert.rejects(ask(), /codex login/);
  await cli.setMode("fail");
  await assert.rejects(ask(), /退出码 3.*boom/);
  await assert.rejects(ask(join(cli.root, "absent")), /找不到 Codex CLI/);
  await exited((await cli.calls()).map((call) => call.pid));
});

test("a rejected default model identifies the ChatGPT account and the actual model", async (t) => {
  const cli = await install(t, "account-model-rejected");
  assert.equal((await inspectCodex(cli.shim, { host: cli.host })).status, "ready");
  await assert.rejects(
    probeModel(cliProfile(cli.script), new AbortController().signal),
    (error) => error instanceof CliModelRejectedError && /ChatGPT.*gpt-6\.2-sol.*另选/.test(error.message),
  );
});

test("Codex CLI drives the validated AgentRun JSON actions with source evidence", async (t) => {
  const cli = await install(t, "agent");
  const file = "app.ts";
  const revision = {
    id: 3,
    files: {
      [file]: "export function run(){ return 'go'; }",
      "other.ts": "export const outside = 'SCOPE_SENTINEL';",
    },
    changes: [],
    status: "ready",
  };
  const controller = new ModelAnalysis(cliProfile(cli.script), () => {});
  await controller.run(revision, controller.view(revision).target, undefined, "all", false, {
    include: [file],
    exclude: [],
  });
  const report = controller.view(revision).report;
  assert.equal(report.flows[0].id, "entry");
  assert.equal(report.flows[0].steps[0].evidence[0].file, file);
  assert.equal(report.flows[0].steps[0].evidence[0].revision, 3);
  const calls = await cli.calls();
  assert.ok(calls.length >= 2);
  assert.equal(new Set(calls.map((call) => call.cwd)).size, calls.length);
  assert.equal((await cli.checks()).length, 2);
  for (const call of calls) {
    assert.deepEqual(call.args, execArgs(call));
    assert.equal(conversation(call)[0].role, "system");
    assert.doesNotMatch(call.prompt, /SCOPE_SENTINEL/);
  }
  assert.match(conversation(calls[1]).at(-1).content, /return 'go'/);
});
