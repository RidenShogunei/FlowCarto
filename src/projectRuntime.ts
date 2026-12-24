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
async function alive(address: string) {
  const { origin, hash } = endpoint(address);
  try {
    const res = await fetch(origin + "/instance", { redirect: "error", signal: AbortSignal.timeout(3000) });
    return res.ok && (await res.text()) === instanceId(hash.slice(1));
  } catch {
    return false;
  }
}

export async function connectRuntime(
  root: string,
  launch: () => Promise<string>,
  dir = join(homedir(), ".flowcarto", "runtime"),
) {
  const key = await projectKey(root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, key + ".lock");
  // Serialize cold starts, including the first launch from two different editors.
  const end = Date.now() + 90000;
  let handle;
  while (!handle) {
    try {
      handle = await open(lock, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await stat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > 75000) await unlink(lock).catch(() => {});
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
    if (record && (await alive(record.map))) return record.map;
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
