import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: 'export * from "./src/codexCli"; export * from "./src/cliAdapters";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const {
  additionalCliEvent,
  additionalCliLaunch,
  resolveLocalCliCommand,
  cliConnection,
  cliProfileFromDraft,
  inspectLocalCli,
  setCliWorkspaceTrust,
} = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

async function scratch(t) {
  const path = await mkdtemp(join(tmpdir(), "workbench-local-cli-test-"));
  t.after(() => rm(path, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 }));
  return path;
}

test("CLI profiles keep legacy Codex choices and record the selected provider", async (t) => {
  const root = await scratch(t);
  const path = join(root, "tool");
  assert.equal(cliProfileFromDraft({ path, model: "" }).cli, "codex");
  const profile = cliProfileFromDraft({ provider: "opencode", path, model: "local/model-a" });
  assert.equal(profile.cli, "opencode");
  assert.equal(profile.model, "OpenCode · local/model-a");
  assert.throws(() => cliProfileFromDraft({ provider: "unknown", path, model: "" }), /受支持/);
});

test("each provider's tool policy is applied before source evidence is sent", async (t) => {
  const root = await scratch(t);
  const user = join(root, "user");
  const temporary = join(root, "session");
  await Promise.all([mkdir(user), mkdir(temporary)]);
  await writeFile(
    join(user, "config.json"),
    JSON.stringify({ logged_in_users: [{ login: "fixture-account" }], trustedFolders: ["unexpected"] }),
  );
  const copilot = await additionalCliLaunch("copilot", "claude-sonnet", temporary, { COPILOT_HOME: user });
  assert.ok(copilot.args.includes("--available-tools=workbench_no_native_tool"));
  assert.ok(copilot.args.includes("--disable-builtin-mcps"));
  assert.ok(copilot.args.includes("--sync-session=off"));
  assert.equal(copilot.env.COPILOT_ALLOW_ALL, "false");
  assert.deepEqual(JSON.parse(await readFile(join(temporary, "config.json"), "utf8")), {
    logged_in_users: [{ login: "fixture-account" }],
  });

  const claude = await additionalCliLaunch("claude", "", temporary, {});
  assert.equal(claude.args[claude.args.indexOf("--tools") + 1], "");
  assert.ok(claude.args.includes("--strict-mcp-config"));
  assert.ok(claude.args.includes("--no-session-persistence"));

  const open = await additionalCliLaunch("opencode", "local/model", temporary, {
    XDG_CONFIG_HOME: root,
    OPENCODE_CONFIG_CONTENT:
      '{/* external settings */"provider":{"local":{"name":"Fixture"}},"plugin":["extra"],"instructions":["notes.md"],"permission":"allow",}',
  });
  const written = JSON.parse(await readFile(open.env.OPENCODE_CONFIG, "utf8"));
  assert.deepEqual(written.provider, { local: { name: "Fixture" } });
  assert.deepEqual(written.agent.workbench.permission, { "*": "deny" });
  assert.deepEqual(written.instructions, []);
  assert.equal(written.plugin, undefined);
  assert.ok(open.args.includes("--pure"));
  assert.equal(open.env.OPENCODE_CONFIG_CONTENT, undefined);
});

test("vendor protocol replies and tool attempts are distinguished", () => {
  assert.equal(
    additionalCliEvent("copilot", { type: "assistant.message", data: { content: "reply", toolRequests: [] } }).item
      .text,
    "reply",
  );
  assert.equal(
    additionalCliEvent("copilot", { type: "assistant.message", data: { toolRequests: [{}] } }).item.type,
    "native_tool",
  );
  assert.equal(additionalCliEvent("claude", { type: "result", result: "reply" }).item.text, "reply");
  assert.equal(
    additionalCliEvent("claude", { type: "result", is_error: true, errors: ["login"] }).message,
    "login",
  );
  assert.equal(additionalCliEvent("opencode", { type: "text", part: { text: "reply" } }).item.text, "reply");
  assert.equal(additionalCliEvent("opencode", { type: "tool_use", part: {} }).item.type, "native_tool");
});

test("the Copilot backend reads JSONL, delivers a multiline UTF-8 prompt and can be cancelled", async (t) => {
  const root = await scratch(t);
  const script = join(root, "node_modules", "@github", "copilot", "npm-loader.js");
  const shim = join(root, process.platform === "win32" ? "copilot.cmd" : "copilot");
  const windows = process.platform === "win32";
  const program = [
    'const fs=require("node:fs");',
    'const path=require("node:path");',
    "const args=process.argv.slice(2);",
    'if(args.includes("--version")){console.log("GitHub Copilot CLI 1.0.123.");process.exit(0);}',
    'if(args.includes("--help")){console.error("--available-tools --disable-builtin-mcps --no-custom-instructions --output-format --no-auto-update");process.exit(0);}',
    'if(!args.includes("--available-tools=workbench_no_native_tool"))process.exit(1);',
    'const input=fs.readFileSync(0,"utf8");',
    'if(input.includes("wait-for-cancel")){fs.writeFileSync(process.env.WORKBENCH_TEST_PID,String(process.pid));setInterval(()=>{},1000);}',
    "else {",
    'const start=input.indexOf("<conversation>\\n")+15;',
    'const conversation=JSON.parse(input.slice(start,input.indexOf("\\n</conversation>")));',
    'console.log(JSON.stringify({type:"assistant.message",data:{content:conversation.at(-1).content,toolRequests:[]}}));',
    'console.log(JSON.stringify({type:"result",exitCode:0}));',
    "}",
  ].join("\n");
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, program);
  if (windows)
    await writeFile(shim, '@echo off\r\nnode "%dp0%\\node_modules\\@github\\copilot\\npm-loader.js" %*\r\n');
  else await writeFile(shim, "#!/usr/bin/env node\n" + program, { mode: 0o755 });
  const pidFile = join(root, "pid");
  const host = {
    platform: process.platform,
    arch: process.arch,
    env: { ...process.env, PATH: dirname(process.execPath), COPILOT_HOME: root, WORKBENCH_TEST_PID: pidFile },
  };
  setCliWorkspaceTrust(() => true);
  const inspection = await inspectLocalCli("copilot", shim, { host });
  assert.equal(inspection.status, "detected");
  assert.equal(inspection.version, "1.0.123");
  const profile = cliProfileFromDraft({ path: shim, model: "", provider: "copilot" });
  const abort = new AbortController();
  const connection = cliConnection(profile, abort.signal, undefined, "analysis", { host });
  t.after(() => connection.dispose());
  const text = "范围内的证据\n".repeat(5000);
  assert.equal((await connection.complete({ messages: [{ role: "user", content: text }] })).content, text);
  const running = assert.rejects(
    connection.complete({ messages: [{ role: "user", content: "wait-for-cancel" }] }),
    /已取消/,
  );
  let pid;
  for (let i = 0; i < 300 && !pid; i++) {
    pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
    if (!pid) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  abort.abort();
  await running;
  assert.ok(pid);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test(
  "Windows OpenCode npm shim selects the native binary without a shell",
  { skip: process.platform !== "win32" },
  async (t) => {
    const root = await scratch(t);
    const binary = join(root, "node_modules", "opencode-ai", "bin", "opencode.exe");
    await mkdir(dirname(binary), { recursive: true });
    await writeFile(binary, "fixture");
    const shim = join(root, "opencode.cmd");
    await writeFile(shim, String.raw`"%dp0%\node_modules\opencode-ai\bin\opencode.exe" %*`);
    assert.deepEqual(resolveLocalCliCommand("opencode", shim), { file: binary, prefix: [], launcher: "native" });
  },
);
