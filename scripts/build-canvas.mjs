import { build } from "esbuild";
import { cp, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

// Keep the editor and browser assets byte-identical. Only the transport differs.
export async function buildCanvas(outdir, withInspector = false) {
  const icon = (await readFile("media/flowcarto.png")).toString("base64");
  const { version } = JSON.parse(await readFile("package.json", "utf8"));
  const entryPoints = { canvas: "src/codexCanvas.ts" };
  if (withInspector) entryPoints.inspect = "src/codexInspect.ts";
  await build({
    define: { FLOWCARTO_ICON: JSON.stringify(icon), FLOWCARTO_VERSION: JSON.stringify(version) },
    entryPoints,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    minify: true,
    legalComments: "linked",
    outdir,
    outExtension: { ".js": ".cjs" },
  });
  await build({
    entryPoints: ["src/view/codexCanvas.tsx"],
    bundle: true,
    platform: "browser",
    target: "chrome120",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: join(outdir, "viewer.js"),
  });
  for (const file of await readdir("analyzer")) {
    if (file.endsWith(".py")) await cp(join("analyzer", file), join(outdir, "analyzer", file));
  }
}
