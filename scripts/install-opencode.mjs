import { cp, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

async function replaceDirectory(source, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (attempt >= 9 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      await wait(100 * (attempt + 1));
    }
  }
}

const removeDirectory = (path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

// Runs from the extracted release. Only our managed skill is replaced; OpenCode config is untouched.
export async function installOpenCode(bundle, config) {
  const source = join(bundle, "skills/flowcarto");
  const meta = JSON.parse(await readFile(join(source, "flowcarto.json"), "utf8"));
  if (meta.name !== "flowcarto" || !/^\d+\.\d+\.\d+$/.test(meta.version)) throw Error("无效的 FlowCarto 安装包。");
  for (const file of [
    "SKILL.md",
    "scripts/canvas.cjs",
    "scripts/inspect.cjs",
    "scripts/viewer.js",
    "scripts/viewer.css",
  ]) {
    if (!(await lstat(join(source, file))).isFile()) throw Error("安装包缺少 " + file);
  }
  const skills = resolve(config, "skills");
  await mkdir(skills, { recursive: true });
  const target = join(skills, "flowcarto");
  const lockPath = join(skills, ".flowcarto-install.lock");
  const lock = await open(lockPath, "wx");
  const stage = join(skills, ".flowcarto-stage-" + randomUUID());
  const backup = join(skills, ".flowcarto-backup-" + randomUUID());
  let moved = false;
  let installed = false;
  try {
    const existing = await lstat(target).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing) {
      const old =
        !existing.isSymbolicLink() &&
        existing.isDirectory() &&
        (await readFile(join(target, "flowcarto.json"), "utf8")
          .then(JSON.parse)
          .catch(() => undefined));
      if (!old || old.name !== "flowcarto")
        throw Error("已有同名技能不属于 FlowCarto 安装包，请先将它移到其他目录：" + target);
    }
    await cp(source, stage, { recursive: true });
    if (existing) {
      await replaceDirectory(target, backup);
      moved = true;
    }
    try {
      await replaceDirectory(stage, target);
      installed = true;
    } catch (error) {
      if (moved) {
        try {
          await replaceDirectory(backup, target);
        } catch {
          throw Error("安装未完成，原技能已保留在：" + backup, { cause: error });
        }
      }
      throw error;
    }
    return { version: meta.version, target };
  } finally {
    try {
      await removeDirectory(stage);
      if (installed && moved) await removeDirectory(backup);
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length > 2) throw Error("用法：node install.mjs（安装到当前用户的 OpenCode 技能目录）");
    const config =
      process.env.OPENCODE_CONFIG_DIR ??
      join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode");
    const result = await installOpenCode(dirname(fileURLToPath(import.meta.url)), config);
    console.log(
      `已安装 FlowCarto ${result.version}：${result.target}\n在 OpenCode 新会话中输入：用 FlowCarto 打开当前项目的实时画布。`,
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
