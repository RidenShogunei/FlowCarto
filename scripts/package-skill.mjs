import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { buildCanvas } from "./build-canvas.mjs";

// Both hosts use the same instructions and runtime; host metadata stays outside this directory.
export async function packageSkill(folder) {
  await mkdir(join(folder, "scripts/analyzer"), { recursive: true });
  await cp("codex/skills/flowcarto/SKILL.md", join(folder, "SKILL.md"));
  await buildCanvas(join(folder, "scripts"), true);
}
