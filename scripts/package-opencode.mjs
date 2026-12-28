import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { packageSkill } from "./package-skill.mjs";

const root = process.argv[2] ?? "dist/opencode";
const skill = join(root, "skills/flowcarto");
const { version } = JSON.parse(await readFile("package.json", "utf8"));
await packageSkill(skill);
await writeFile(join(skill, "flowcarto.json"), JSON.stringify({ name: "flowcarto", version }) + "\n");
for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.txt"]) await cp(file, join(skill, file));
await cp("scripts/install-opencode.mjs", join(root, "install.mjs"));
await cp("docs/opencode.md", join(root, "安装说明.md"));
