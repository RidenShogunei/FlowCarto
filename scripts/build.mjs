import { buildCanvas } from "./build-canvas.mjs";
import { cp, mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist", { recursive: true });
await Promise.all([
  buildCanvas("dist/canvas"),
  build({
    entryPoints: ["src/extension.ts"],
    outfile: "dist/extension.cjs",
    bundle: true,
    platform: "node",
    target: "node20",
    external: ["vscode", "./script-structure.cjs"],
    minify: true,
  }),
  build({
    entryPoints: ["src/scriptStructure.ts"],
    outfile: "dist/script-structure.cjs",
    bundle: true,
    platform: "node",
    target: "node20",
    minify: true,
    legalComments: "linked",
  }),
  build({
    entryPoints: ["src/view/main.tsx"],
    outfile: "dist/workbench.js",
    bundle: true,
    platform: "browser",
    target: "chrome120",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  }),
  cp("src/view/index.html", "dist/index.html"),
  cp("src/view/tokens.css", "dist/tokens.css"),
  cp("src/view/styles.css", "dist/styles.css"),
]);
