export const cliProviders = {
  codex: { name: "Codex CLI", command: "codex", login: "codex login", supported: true },
  copilot: { name: "GitHub Copilot CLI", command: "copilot", login: "copilot 里的 /login", supported: true },
  cursor: { name: "Cursor Agent", command: "cursor-agent", login: "cursor-agent login", supported: false },
  claude: { name: "Claude Code", command: "claude", login: "claude auth login", supported: true },
  opencode: { name: "OpenCode", command: "opencode", login: "opencode auth login", supported: true },
  kimi: { name: "Kimi Code CLI", command: "kimi", login: "kimi login", supported: false },
} as const;

export type CliProvider = keyof typeof cliProviders;
export type SupportedCli = {
  [Provider in CliProvider]: (typeof cliProviders)[Provider]["supported"] extends true ? Provider : never;
}[CliProvider];

export function cliProvider(value: unknown): CliProvider | undefined {
  return typeof value === "string" && Object.hasOwn(cliProviders, value) ? (value as CliProvider) : undefined;
}
