import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import * as path from "node:path";
import type { Files } from "./session";

export interface ProjectInventory {
  readonly gitFiltered: boolean;
  readonly excluded: number;
  readonly unavailable: readonly string[];
  readonly byteLimitReached: boolean;
}

interface ProjectSnapshot {
  files: Files;
  readAttempts: number;
  inventory: ProjectInventory;
  excludedPaths: ReadonlySet<string>;
  unstable: readonly string[];
  notice?: string;
}

const ignoredDirectories = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  ".tox",
  ".nox",
  "node_modules",
  "__pycache__",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".npm",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "dist",
  "build",
  "out",
  "coverage",
  ".turbo",
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".secrets",
  ".kube",
]);
const credentialNames =
  /^(?:\.env(?:[._-].*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.gitconfig|\.sentryclirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|secrets?(?:[._-].*)?|credentials?(?:[._-].*)?|service[-_]?account(?:[._-].*)?)$/i;
const knownBinary =
  /\.(?:png|jpe?g|gif|webp|ico|psd|mp[34]|m4a|woff2?|ttf|otf|pdf|vsix|zip|gz|tar|exe|dll|db|sqlite[3]?|pyc|class|wasm)$/i;
const privateKey = /\.(?:pem|key|pfx|p12|jks|kdbx)$/i;
const secretText = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const textControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const fileByteLimit = 512 * 1024;
const snapshotByteLimit = 64 * 1024 * 1024;

export function validProjectPath(file: string) {
  return (
    typeof file === "string" &&
    file.length > 0 &&
    file.length <= 4096 &&
    !/[\\:\u0000-\u001f]/.test(file) &&
    file.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export function projectPathExcluded(file: string) {
  if (!validProjectPath(file)) return true;
  const parts = file.toLowerCase().split("/");
  const name = parts.at(-1)!;
  return (
    parts.some((part) => ignoredDirectories.has(part) || credentialNames.test(part)) ||
    /\.docker\/config\.json$/i.test(file) ||
    /\.config\/gcloud\//i.test(file) ||
    privateKey.test(name) ||
    knownBinary.test(name) ||
    /\.(?:log|swp|tmp|bak)$/i.test(name)
  );
}

export function gitEnvironment() {
  const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  // Inherited shell overrides must not redirect a selected folder to another repo or index.
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "GIT_CEILING_DIRECTORIES",
  ]) {
    delete environment[key];
  }
  for (const key of Object.keys(environment)) {
    const entry = key.match(/^GIT_CONFIG_KEY_(\d+)$/);
    if (entry) environment["GIT_CONFIG_VALUE_" + entry[1]] ??= "";
  }
  return environment;
}

function gitFileNames(root: string) {
  return new Promise<string[] | undefined>((resolve, reject) => {
    execFile(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      {
        cwd: root,
        env: gitEnvironment(),
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, output, stderr) => {
        if (!error) resolve([...new Set(output.split("\0").filter(Boolean))]);
        else if (error.code === "ENOENT" || /^fatal: not a git repository\b/m.test(stderr)) resolve(undefined);
        else
          reject(
            Object.assign(new Error("暂时无法确认 Git 文件范围，仍显示上次读取的内容。"), {
              code: "GIT_INVENTORY",
            }),
          );
      },
    );
  });
}

type NameInventory = {
  paths: string[];
  excluded: Set<string>;
  gitFiltered: boolean;
  blockedDirectories: string[];
};

async function findProjectFiles(root: string): Promise<NameInventory> {
  const tracked = await gitFileNames(root);
  if (tracked) {
    const excluded = new Set(tracked.filter(projectPathExcluded));
    const paths = tracked.filter((file) => !excluded.has(file)).sort();
    return { paths, excluded, gitFiltered: true, blockedDirectories: [] };
  }

  const pending = [""],
    paths: string[] = [],
    blockedDirectories: string[] = [];
  const excluded = new Set<string>();
  while (pending.length) {
    const directory = pending.pop()!;
    const entries = await readdir(path.join(root, directory), { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (!directory) throw error;
        if (error.code !== "ENOENT") blockedDirectories.push(directory + "/");
        return [];
      },
    );
    for (const entry of entries) {
      const file = directory ? directory + "/" + entry.name : entry.name;
      if (projectPathExcluded(file)) excluded.add(file);
      else if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile()) paths.push(file);
      else excluded.add(file);
    }
  }
  return { paths: paths.sort(), excluded, gitFiltered: false, blockedDirectories };
}

type CapturedText =
  | { file: string; content: string; bytes: number }
  | { file: string; excluded: true }
  | { file: string; missing: true }
  | { file: string; unreadable: true; unstable?: boolean };

function sameFile(first: Stats, last: Stats) {
  return (
    first.dev === last.dev &&
    first.ino === last.ino &&
    first.size === last.size &&
    first.mtimeMs === last.mtimeMs &&
    first.ctimeMs === last.ctimeMs
  );
}

function samePath(left: string, right: string) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function readProjectText(
  root: string,
  realRoot: string,
  file: string,
  decoder: TextDecoder,
): Promise<CapturedText> {
  const filename = path.join(root, file);
  let seen = false;
  try {
    const info = await lstat(filename);
    seen = true;
    if (!info.isFile()) return { file, excluded: true };
    const real = await realpath(filename);
    const actual = path.relative(realRoot, real).split(path.sep).join("/");
    if (projectPathExcluded(actual) || !samePath(actual, file)) return { file, excluded: true };
    if (info.size > fileByteLimit) return { file, unreadable: true };
    const handle = await open(real, "r");
    let data: Buffer;
    try {
      if (!sameFile(info, await handle.stat())) return { file, unreadable: true, unstable: true };
      // Read at most the limit plus one byte, even if a writer keeps appending.
      const buffer = Buffer.allocUnsafe(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (
        offset !== info.size ||
        !sameFile(info, await handle.stat()) ||
        !sameFile(info, await lstat(filename)) ||
        !samePath(real, await realpath(filename))
      )
        return { file, unreadable: true, unstable: true };
      data = buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
    let content: string;
    try {
      content = decoder.decode(data);
    } catch {
      return { file, excluded: true };
    }
    if (textControls.test(content) || secretText.test(content)) return { file, excluded: true };
    return { file, content, bytes: data.byteLength };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!seen && code === "ENOENT") return { file, missing: true };
    return { file, unreadable: true, unstable: code === "ENOENT" || code === "EBUSY" || code === "EPERM" };
  }
}

function touched(file: string, dirty: ReadonlyMap<string, boolean>) {
  let candidate = file;
  while (candidate) {
    if (dirty.has(candidate)) return true;
    const separator = candidate.lastIndexOf("/");
    if (separator < 0) break;
    candidate = candidate.slice(0, separator);
  }
  return false;
}

export async function captureProjectSnapshot(
  root: string,
  previous: { files: Files; inventory?: ProjectInventory } | undefined,
  dirty: ReadonlyMap<string, boolean>,
  force = false,
): Promise<ProjectSnapshot> {
  const prior = previous?.files ?? {};
  const oldInventory = previous?.inventory;
  const readerFiles = [...dirty.keys()].filter((file) => !projectPathExcluded(file));
  const canUpdate =
    !force &&
    oldInventory &&
    !oldInventory.byteLimitReached &&
    readerFiles.length > 0 &&
    readerFiles.length === dirty.size &&
    readerFiles.every((file) => dirty.get(file) === false && Object.hasOwn(prior, file));
  let names: NameInventory | undefined;
  let captures: readonly string[] = readerFiles;
  const files: Files = Object.create(null);
  const unavailable = new Set<string>();
  const excludedPaths = new Set<string>();
  const unstable: string[] = [];
  let excluded = oldInventory?.excluded ?? 0;
  let byteLimitReached = false;

  if (canUpdate) {
    Object.assign(files, prior);
    for (const file of oldInventory.unavailable) unavailable.add(file);
  } else {
    names = await findProjectFiles(root);
    if (oldInventory?.gitFiltered && !names.gitFiltered) {
      throw Object.assign(new Error("暂时无法确认 Git 文件范围，仍显示上次读取的内容。"), {
        code: "GIT_INVENTORY",
      });
    }
    for (const file of names.excluded) excludedPaths.add(file);
    excluded = 0;
    const changedPolicy = [...dirty.keys()].some((file) => file.split("/").at(-1) === ".gitignore");
    const reuse = !force && !changedPolicy && oldInventory && !oldInventory.byteLimitReached;
    const missingBytes = new Set(oldInventory?.unavailable);
    captures = names.paths.filter((file) => {
      if (!reuse || touched(file, dirty) || !Object.hasOwn(prior, file) || missingBytes.has(file)) return true;
      files[file] = prior[file];
      return false;
    });
    for (const directory of names.blockedDirectories) {
      unavailable.add(directory);
      for (const file of Object.keys(prior))
        if (file.startsWith(directory)) {
          files[file] = prior[file];
          unavailable.add(file);
        }
    }
  }

  for (const file of captures) delete files[file];
  let bytes = Object.values(files).reduce((sum, content) => sum + Buffer.byteLength(content), 0);
  const realRoot = await realpath(root);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let i = 0; i < captures.length; i += 24) {
    const batch = await Promise.all(
      captures.slice(i, i + 24).map((file) => readProjectText(root, realRoot, file, decoder)),
    );
    for (const result of batch) {
      const { file } = result;
      unavailable.delete(file);
      if ("content" in result) {
        if (bytes + result.bytes <= snapshotByteLimit) {
          files[file] = result.content;
          bytes += result.bytes;
        } else {
          unavailable.add(file);
          byteLimitReached = true;
        }
      } else if ("excluded" in result) {
        excludedPaths.add(file);
      } else if ("unreadable" in result) {
        unavailable.add(file);
        if (result.unstable) unstable.push(file);
        if (Object.hasOwn(prior, file) && bytes + Buffer.byteLength(prior[file]) <= snapshotByteLimit) {
          // The local canvas can preserve the last seen file until the disk becomes readable.
          // The agent refuses these stale bytes because this revision could differ.
          files[file] = prior[file];
          bytes += Buffer.byteLength(prior[file]);
        }
      }
    }
  }

  const inventory: ProjectInventory = {
    gitFiltered: names?.gitFiltered ?? oldInventory?.gitFiltered ?? false,
    excluded: excluded + excludedPaths.size,
    unavailable: [...unavailable].sort(),
    byteLimitReached,
  };
  const notices = [];
  if (byteLimitReached) notices.push("部分项目文件超出快照总容量");
  if (unavailable.size) notices.push(unavailable.size + " 个路径暂时无法读取或超出快照限制");
  return {
    files,
    inventory,
    excludedPaths,
    unstable,
    readAttempts: captures.length,
    notice: notices.length ? notices.join("。") + "。" : undefined,
  };
}
