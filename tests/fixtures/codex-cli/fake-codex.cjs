// Deterministic stand-in for the Codex CLI. It never contacts a model service.
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { join } = require("node:path");

const args = process.argv.slice(2);
const mode = existsSync(join(__dirname, "mode")) ? readFileSync(join(__dirname, "mode"), "utf8").trim() : "success";
const emit = event => process.stdout.write(JSON.stringify(event) + "\n");
const flags = ["--json", "--color", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
  "--sandbox", "--cd", "--config", "--model", "--output-schema", "--strict-config"];
const config = name => args.filter((_, index) => args[index - 1] === "--config" || args[index - 1] === "-c")
  .find(value => value.startsWith(name + "="))?.slice(name.length + 1);
const catalogFile = () => JSON.parse(config("model_catalog_json") ?? "null");

if (args[0] === "--version") {
  process.stdout.write(mode === "impostor" ? "something 1.0.0\n" : "codex-cli 0.99.0\n");
} else if (args[0] === "exec" && args[1] === "--help") {
  const listed = mode === "old" ? flags.filter(flag => flag !== "--ignore-user-config" && flag !== "--ignore-rules")
    : mode === "lax" ? flags.filter(flag => flag !== "--strict-config") : flags;
  process.stdout.write("Run Codex non-interactively\n\nOptions:\n" + listed.map(flag => "      " + flag + " <VALUE>\n").join(""));
} else if (args[0] === "login" && args[1] === "status") {
  if (mode === "logout") {
    process.stderr.write("Not logged in\n");
    process.exitCode = 1;
  } else process.stderr.write("Logged in using ChatGPT\n");
} else if (args[0] === "debug" && args[1] === "models" && args[2] === "--bundled") {
  check();
  // Shaped like the real catalog, whose metadata turns on code mode, shells, patching, search and sub-agents.
  const model = {slug:"fixture-model",context_window:1000,base_instructions:"业务说明".repeat(100_000),tool_mode:"code_mode_only",shell_type:"unified_exec",
    apply_patch_tool_type:"freeform",web_search_tool_type:"text_and_image",supports_search_tool:true,
    experimental_supported_tools:["clock"],multi_agent_version:"v2",multi_agent_reasoning_effort:"low",node_repl_disabled:false};
  if (mode === "catalog-unknown") model.browser_tool_kind = "full";
  emit({models:[model]});
} else if (args[0] === "debug" && args[1] === "models") {
  if (mode === "catalog-offline") process.exitCode=1;
  else emit({models:[
    {slug:"the-default",display_name:"Default choice",visibility:"list"},
    {slug:"provider/alternate",display_name:"Other model",visibility:"list"},
    {slug:"provider/alternate",display_name:"Duplicate choice",visibility:"list"},
    {slug:"internal-model",visibility:"hide"},
  ]});
} else if (args[0] === "debug" && args[1] === "prompt-input") {
  check();
  const restricted = catalogFile() && JSON.parse(readFileSync(catalogFile(), "utf8")).models.every(model =>
    model.tool_mode === "direct" && model.shell_type === "disabled" && !model.apply_patch_tool_type);
  const items = [{type:"message",role:"developer",content:[{type:"input_text",text:"permissions"}]},
    {type:"message",role:"user",content:[{type:"input_text",text:args.at(-1)}]}];
  if (mode === "tools" || !restricted || config("agents.enabled") !== "false") {
    items.splice(1, 0, {type:"additional_tools",role:"developer",tools:[{type:"function",name:"exec"}]});
  }
  emit(items);
} else if (args[0] === "exec") {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => { input += chunk; });
  process.stdin.on("end", () => run(input));
} else {
  process.stderr.write("error: unexpected argument '" + args[0] + "'\n");
  process.exitCode = 2;
}

function check() {
  appendFileSync(join(__dirname, "checks.jsonl"), JSON.stringify({args, cwd:process.cwd(), home:process.env.CODEX_HOME}) + "\n");
}

function run(prompt) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:NODE_OPTIONS|ELECTRON_|VSCODE_|WORKBENCH_)/i.test(key)));
  const catalog = catalogFile() && JSON.parse(readFileSync(catalogFile(), "utf8"));
  appendFileSync(join(__dirname, "calls.jsonl"), JSON.stringify({args, cwd:process.cwd(), prompt, pid:process.pid, env, catalog}) + "\n");
  const conversation = JSON.parse(prompt.split("<conversation>\n")[1].split("\n</conversation>")[0]);
  emit({type:"thread.started",thread_id:"fixture"});
  emit({type:"turn.started"});
  if (mode === "hang") {
    const grandchild = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"ignore"});
    writeFileSync(join(__dirname, "pids.json"), JSON.stringify([process.pid, grandchild.pid]));
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "orphan") {
    const orphan = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"ignore", detached:process.platform === "win32"});
    orphan.unref();
    writeFileSync(join(__dirname, "pids.json"), JSON.stringify([process.pid, orphan.pid]));
  }
  if (mode === "malformed") {
    process.stdout.write("this is not json\n");
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "tool") {
    emit({type:"item.started",item:{id:"c1",type:"command_execution",command:"ls",aggregated_output:"",status:"in_progress"}});
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "expired") {
    emit({type:"turn.failed",error:{message:"unexpected status 401 Unauthorized: token expired"}});
    process.exitCode = 1;
    return;
  }
  if (mode === "account-model-rejected") {
    emit({type:"turn.failed",error:{message:"The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."}});
    process.exitCode = 1;
    return;
  }
  if (mode === "fail") {
    process.stderr.write("boom: internal failure\n");
    process.exitCode = 3;
    return;
  }
  emit({type:"item.completed",item:{id:"r1",type:"reasoning",text:"thinking"}});
  emit({type:"item.completed",item:{id:"m0",type:"agent_message",text:"looking at the material",phase:"commentary"}});
  emit({type:"item.completed",item:{id:"m1",type:"agent_message",text:answer(conversation)}});
  emit({type:"turn.completed",usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}});
}

function answer(messages) {
  if (mode !== "agent") {
    return JSON.stringify({flows:[{title:"翻倍",steps:[{title:"返回两倍",detail:"把输入乘以二后返回。",evidence:["E1"]}]}],modules:[]});
  }
  const initial = JSON.parse(messages[1].content);
  let last = {};
  try { last = JSON.parse(messages.at(-1).content); } catch { /* plain text turn */ }
  const evidence = last.results?.[0]?.result?.evidence ?? initial.checkpoint.readings[0]?.evidence;
  const lines = records => records.map(record => JSON.stringify(record)).join("\n") + "\n";
  if (!evidence) return lines([{type:"action",tool:"read_file",args:{file:"app.ts"}}]);
  return lines([
    {type:"scene",id:"entry",title:"执行 entry",trigger:"收到命令",outcome:"返回审核结果",anchor:evidence},
    {type:"step",scene:"entry",id:"audit",title:"核对额度",detail:"读取记录后生成审核结果。",evidence:[evidence]},
    {type:"scene_done",scene:"entry"},
    {type:"review",path:initial.coverageTargets[0].id,scene:"entry",entry:evidence,outcome:evidence,branches:[]},
    {type:"done",sufficient:true},
  ]);
}
