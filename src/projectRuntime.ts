import { createHash } from "node:crypto";
import { mkdir, open, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { LocalCache } from "./canvasCache";

import { projectKey } from "./canvasModels";

// A discovery record is private to the OS user. Do not place it in a repository.
// Probe without sending the bearer token, since the OS may have reused the port.
export function instanceId(token: string) {
  return createHash("sha256")
    .update("flowcarto-runtime-v1/" + token)
    .digest("hex");
}
export function endpoint(url: string) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#(?:[a-f0-9]{64})$/.test(url)) throw Error("无效的本机画布地址");
  return new URL(url);
}
const versionPattern = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
export const runtimeVersionHeader = "x-flowcarto-version";

function older(current: string | null, requested: string) {
  if (!current || !versionPattern.test(current)) return true;
  const a = current.split(".").map(Number);
  const b = requested.split(".").map(Number);
  const first = a.findIndex((value, i) => value !== b[i]);
  return first >= 0 && a[first] < b[first];
}

async function probe(address: string, attempts = 3) {
  const { origin, hash } = endpoint(address);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(origin + "/instance", { redirect: "error", signal: AbortSignal.timeout(4500) });
      if (res.ok && (await res.text()) === instanceId(hash.slice(1)))
        return { version: res.headers.get(runtimeVersionHeader) };
      return undefined;
    } catch (error) {
      const cause = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
      if (cause?.code === "ECONNREFUSED") return undefined;
      // An interrupted loopback request does not prove that the service died.
      if (attempt === attempts) throw Error("多次连接仍无法确认项目后台状态，请稍后重试。", { cause: error });
      await wait(attempt * 300);
    }
  }
}

async function retire(address: string) {
  const { origin, hash } = endpoint(address);
  const res = await fetch(origin + "/stop", {
    method: "POST",
    headers: { Authorization: "Bearer " + hash.slice(1) },
    redirect: "error",
    signal: AbortSignal.timeout(35000),
  });
  if (!res.ok || (await res.json()).stopped !== true) throw Error("旧版项目后台未确认保存并退出。");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    // An accepted /stop can close its socket during this last probe.
    if (!(await probe(address, 1).catch(() => undefined))) return;
    await wait(150);
  }
  throw Error("旧版项目后台尚未退出。");
}

export async function connectRuntime(
  root: string,
  launch: () => Promise<string>,
  dir = join(homedir(), ".flowcarto", "runtime"),
  version?: string,
) {
  const key = await projectKey(root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, key + ".lock");
  // Serialize cold starts, including the first launch from two different editors.
  const end = Date.now() + 150000;
  let handle;
  while (!handle) {
    try {
      handle = await open(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await stat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > 135000) await unlink(lock).catch(() => {});
      if (Date.now() > end) throw Error("本地画布启动超时，请稍后重试");
      await wait(150);
    }
  }
  try {
    let failure: string | undefined;
    const registry = new LocalCache<string>(
      key,
      (err) => {
        failure = err;
      },
      dir,
      endpoint,
      "画布地址",
    );
    const record = await registry.read();
    if (record) {
      const service = await probe(record.map);
      if (service) {
        if (!version || !older(service.version, version)) return record.map;
        // /stop replies after the worker flushes its map and index. Do not run
        // two workers against the same cache, even during an upgrade.
        await retire(record.map);
      }
    }
    const url = await launch();
    endpoint(url);
    registry.write(url);
    await registry.flush();
    if (failure) throw Error(failure);
    return url;
  } finally {
    await handle.close();
    await unlink(lock).catch(() => {});
  }
}
