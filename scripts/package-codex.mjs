import { build } from "esbuild";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function packageCodex(root) {
  const plugin = join(root, "plugins/flowcarto");
  const scripts = join(plugin, "skills/flowcarto/scripts");
  const catalog = join(root, ".agents/plugins");
  await mkdir(catalog, { recursive: true });
  await mkdir(join(scripts, "analyzer"), { recursive: true });
  await cp("docs/codex.md", join(root, "安装说明.md"));
  await cp("codex/marketplace.json", join(catalog, "marketplace.json"));
  await cp("codex/skills", join(plugin, "skills"), { recursive: true });
  const manifest = JSON.parse(await readFile("codex/plugin.json", "utf8"));
  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  if (manifest.version !== pkg.version) throw new Error("Codex and VSIX versions differ");
  await writeFile(join(plugin, "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.txt", "media/flowcarto.png"]) {
    await cp(file, join(plugin, file.split("/").at(-1)));
  }
  for (const file of await readdir("analyzer")) {
    if (file.endsWith(".py")) await cp(join("analyzer", file), join(scripts, "analyzer", file));
  }
  const icon = (await readFile("media/flowcarto.png")).toString("base64");
  await build({
    define: { FLOWCARTO_ICON: JSON.stringify(icon) },
    entryPoints: { inspect: "src/codexInspect.ts", canvas: "src/codexCanvas.ts" },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    minify: true,
    legalComments: "linked",
    outdir: scripts,
    outExtension: { ".js": ".cjs" },
  });
  await build({
    entryPoints: ["src/view/codexCanvas.tsx"],
    bundle: true,
    platform: "browser",
    target: "chrome120",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: join(scripts, "viewer.js"),
  });
}

await packageCodex(process.argv[2] ?? "dist/codex");
