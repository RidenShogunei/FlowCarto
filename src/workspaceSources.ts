import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import * as path from "node:path";
import { captureProjectSnapshot, gitEnvironment } from "./projectSnapshot.ts";
import type { Files } from "./session";

const scriptOutput = /(?:^|\/)(?:dist|build|out|coverage|\.next|\.nuxt|\.svelte-kit)\//;
const metadataNames = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "pyproject.toml",
  "requirements.txt",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "readme",
  "readme.md",
  "readme.rst",
  "readme.txt",
]);

export function isProjectMetadata(file: string) {
  return metadataNames.has(file.split("/").at(-1)?.toLowerCase() ?? "");
}

export function isScript(file: string) {
  return (
    /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) &&
    !/\.min\.[cm]?js$|\.d\.[cm]?ts$/.test(file) &&
    !scriptOutput.test(file)
  );
}

export function pythonSources(files: Files) {
  return Object.fromEntries(Object.entries(files).filter(([file]) => file.endsWith(".py")));
}

export async function scanSources(root: string, includeMetadata = false) {
  const { files, inventory, notice, excludedPaths } = await captureProjectSnapshot(root, undefined, new Map());
  const supported = (file: string) =>
    file.endsWith(".py") || isScript(file) || (includeMetadata && isProjectMetadata(file));
  return {
    files: Object.fromEntries(Object.entries(files).filter(([file]) => supported(file))),
    inventory,
    unavailable: inventory.unavailable.filter(supported),
    gitIndexed: inventory.gitFiltered,
    excludedPaths,
    notice,
  };
}

export async function confirmedOutsideIndex(root: string, previousPaths: string[], gitIndexed: boolean) {
  const onDisk = (
    await Promise.all(
      previousPaths.map(async (file) => {
        try {
          return (await lstat(path.join(root, file))).isFile() ? file : undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
      }),
    )
  ).filter((file): file is string => !!file);
  if (!onDisk.length) return true;
  if (!gitIndexed) return false;
  return new Promise<boolean>((resolve) => {
    const child = execFile(
      "git",
      ["check-ignore", "-z", "--stdin"],
      { cwd: root, env: gitEnvironment(), encoding: "utf8", timeout: 5000, windowsHide: true },
      (error, out) => {
        if (error) {
          resolve(false);
          return;
        }
        const ignored = new Set(out.split("\0"));
        resolve(onDisk.every((file) => ignored.has(file)));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(onDisk.join("\0") + "\0", "utf8");
  });
}
