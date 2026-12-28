import { readFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse, type ParseError } from "jsonc-parser/lib/esm/main.js";
import type { CliProvider, SupportedCli } from "./cliProviders";

const constantPrompt = "你是FlowCarto的分析后端。使用用户消息中的取材和格式说明作答。";

export type AdditionalCli = Exclude<SupportedCli, "codex">;

export const additionalCliHelp: Record<AdditionalCli, string[]> = {
  copilot: [
    "--available-tools",
    "--disable-builtin-mcps",
    "--no-custom-instructions",
    "--output-format",
    "--no-auto-update",
  ],
  claude: [
    "--print",
    "--tools",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--setting-sources",
    "--permission-prompts",
    "--no-session-persistence",
    "--include-partial-messages",
  ],
  opencode: ["--pure"],
};

export function isAdditionalCli(provider: CliProvider): provider is AdditionalCli {
  return Object.hasOwn(additionalCliHelp, provider);
}

function userDirectory(env: NodeJS.ProcessEnv) {
  return env[process.platform === "win32" ? "USERPROFILE" : "HOME"] ?? homedir();
}

async function readJson(path: string) {
  const input = await readFile(path, "utf8").catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  return input === undefined ? undefined : parseSettings(input);
}

function parseSettings(input: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parse(input.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
  if (errors.length || typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("CLI 配置格式无效，请在对应 CLI 中检查配置。");
  }
  return value as Record<string, unknown>;
}

async function copilotSettings(root: string, env: NodeJS.ProcessEnv) {
  const path = join(env.COPILOT_HOME ?? join(userDirectory(env), ".copilot"), "config.json");
  const config = await readJson(path);
  const credentials = Object.fromEntries(
    Object.entries(config ?? {}).filter(([key]) =>
      [
        "logged_in_users",
        "last_logged_in_user",
        "loggedInUsers",
        "lastLoggedInUser",
        "copilot_tokens",
        "github_tokens",
      ].includes(key),
    ),
  );
  await writeFile(join(root, "config.json"), JSON.stringify(credentials), { encoding: "utf8", mode: 0o600 });
}

async function openCodeSettings(root: string, env: NodeJS.ProcessEnv, v2: boolean) {
  const configRoot =
    env.OPENCODE_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(userDirectory(env), ".config"), "opencode");
  const paths = [
    join(configRoot, "config.json"),
    join(configRoot, "opencode.json"),
    join(configRoot, "opencode.jsonc"),
    env.OPENCODE_CONFIG,
  ].filter((path): path is string => !!path);
  const configuration: Record<string, unknown> = {};
  const sharedKeys = [
    "provider",
    ...(v2 ? ["providers"] : []),
    "model",
    "small_model",
    "disabled_providers",
    "enabled_providers",
  ];
  for (const path of paths) Object.assign(configuration, await readJson(path));
  if (env.OPENCODE_CONFIG_CONTENT) Object.assign(configuration, parseSettings(env.OPENCODE_CONFIG_CONTENT));
  const options = Object.fromEntries(
    sharedKeys.filter((key) => Object.hasOwn(configuration, key)).map((key) => [key, configuration[key]]),
  );
  const config = join(root, "opencode.json");
  const deny = { "*": "deny" };
  await writeFile(
    config,
    JSON.stringify({
      ...options,
      share: "disabled",
      default_agent: "workbench",
      mcp: {},
      instructions: [],
      ...(v2
        ? {
            update: "disable",
            snapshots: false,
            // V2 removed --pure. Load only provider discovery and our tool-free agent.
            plugins: [
              "-*",
              "opencode.models.dev",
              "opencode.provider.*",
              "opencode.config.provider",
              "opencode.config.agent",
            ],
            permissions: [{ action: "*", resource: "*", effect: "deny" }],
            agents: {
              workbench: {
                mode: "primary",
                description: constantPrompt,
                system: constantPrompt,
                permissions: [{ action: "*", resource: "*", effect: "deny" }],
              },
            },
          }
        : {
            autoupdate: false,
            permission: deny,
            agent: {
              workbench: {
                mode: "primary",
                description: constantPrompt,
                prompt: constantPrompt,
                permission: deny,
              },
            },
          }),
    }),
    { encoding: "utf8", mode: 0o600 },
  );
  return config;
}

export async function additionalCliLaunch(
  provider: AdditionalCli,
  model: string,
  root: string,
  env: NodeJS.ProcessEnv,
  version = "1",
) {
  const modelArgs = model ? ["--model", model] : [];
  if (provider === "copilot") {
    await copilotSettings(root, env);
    return {
      args: [
        "--available-tools=workbench_no_native_tool",
        "--disable-builtin-mcps",
        "--no-custom-instructions",
        "--disable-client-telemetry",
        "--sync-session=off",
        "--no-auto-update",
        "--no-color",
        "--silent",
        "--output-format",
        "json",
        ...modelArgs,
      ],
      env: {
        COPILOT_HOME: root,
        COPILOT_ALLOW_ALL: "false",
        COPILOT_ASSISTED_APPROVAL: "false",
        COPILOT_PLUGIN_DIR_ONLY: "true",
        COPILOT_MCP_TOOL_CACHE: "false",
        COPILOT_DISABLE_LOGIN_SHELL_ENV: "true",
        COPILOT_PROVIDERS_CONFIG: undefined,
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: undefined,
        COPILOT_SKILLS_DIRS: undefined,
        COPILOT_PROVIDER_API_KEY_COMMAND: undefined,
      },
    };
  }
  if (provider === "claude") {
    return {
      args: [
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--no-session-persistence",
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--disable-slash-commands",
        "--permission-prompts",
        "none",
        "--setting-sources",
        "",
        "--settings",
        '{"disableAllHooks":true,"enabledPlugins":{}}',
        ...modelArgs,
      ],
      env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
    };
  }
  const v2 = version.startsWith("2.");
  const config = await openCodeSettings(root, env, v2);
  const isolated = join(root, "config");
  await mkdir(isolated);
  return {
    args: [
      v2 ? "--standalone" : "--pure",
      "run",
      ...(v2 ? ["--archived"] : []),
      "--format",
      "json",
      "--agent",
      "workbench",
      ...modelArgs,
    ],
    env: {
      OPENCODE_CONFIG: config,
      OPENCODE_CONFIG_DIR: isolated,
      XDG_CONFIG_HOME: isolated,
      OPENCODE_CONFIG_CONTENT: undefined,
      OPENCODE_PERMISSION: undefined,
      OPENCODE_SERVER: undefined,
      OPENCODE_SERVER_URL: undefined,
      OPENCODE_DISABLE_CLAUDE_CODE: "true",
      OPENCODE_DISABLE_PROJECT_CONFIG: "true",
      OPENCODE_CONFIG_PROJECT_DISABLE: "true",
      OPENCODE_DISABLE_AUTOUPDATE: "true",
      OPENCODE_DISABLE_LSP: "true",
    },
  };
}

interface Event {
  type: string;
  item?: { type: string; text?: unknown };
  message?: unknown;
  usage?: { input_tokens?: unknown; output_tokens?: unknown };
}

const message = (text: unknown): Event => ({ type: "item.completed", item: { type: "agent_message", text } });
const toolAttempt: Event = { type: "item.completed", item: { type: "native_tool" } };
const working: Event = { type: "turn.started" };
const connected: Event = { type: "thread.started" };
const done: Event = { type: "turn.completed" };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function additionalCliEvent(provider: AdditionalCli, value: unknown): Event | undefined {
  const event = record(value);
  const { type } = event;
  if (typeof type !== "string") throw new Error("模型 CLI 返回了无效的事件。");
  if (type === "error" || type === "session.error") {
    return {
      type: "error",
      message:
        event.message ??
        record(event.data).message ??
        record(event.error).message ??
        record(record(event.error).data).message,
    };
  }
  if (provider === "copilot") {
    if (type === "session.start") return connected;
    if (
      type === "assistant.turn_start" ||
      type === "assistant.message_delta" ||
      type === "assistant.reasoning_delta"
    )
      return working;
    if (type.startsWith("tool.execution") || type === "permission.requested") return toolAttempt;
    if (type === "assistant.message") {
      const { content, toolRequests } = record(event.data);
      return Array.isArray(toolRequests) && toolRequests.length ? toolAttempt : message(content);
    }
    if (type === "result" && event.exitCode === 0) return done;
    return undefined;
  }
  if (provider === "claude") {
    if (type === "system" && event.subtype === "init") return connected;
    if (type === "stream_event") return working;
    const blocks = record(event.message).content;
    if (type === "assistant" && Array.isArray(blocks) && blocks.some((part) => record(part).type === "tool_use"))
      return toolAttempt;
    if (type !== "result") return undefined;
    if (event.is_error === true)
      return {
        type: "error",
        message: event.result ?? (Array.isArray(event.errors) ? event.errors.join("\n") : undefined),
      };
    return { ...message(event.result), usage: record(event.usage) };
  }
  if (type === "step_start") return connected;
  if (type === "reasoning") return working;
  if (type === "tool_use" || type === "tool") return toolAttempt;
  if (type === "text") return message(record(event.part).text);
  if (type === "step_finish") {
    const { input, output } = record(record(event.part).tokens);
    return { ...done, usage: { input_tokens: input, output_tokens: output } };
  }
  return undefined;
}
