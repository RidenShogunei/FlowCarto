export const themes = {
  paper: ["纸白靛蓝", "#414bc9", "#4554d6", "#7671dc", "#f6f5ef"],
  glacier: ["冰川蓝紫", "#45d5ff", "#578bff", "#9674ff", "#0b101b"],
  aurora: ["极光青绿", "#00e6b0", "#22d3ee", "#528cff", "#08171b"],
  nebula: ["星云紫", "#be9aff", "#886eff", "#e38bff", "#120f20"],
  neon: ["赛博霓虹", "#24dfff", "#8764ff", "#ff419d", "#100d1c"],
  amber: ["黑金琥珀", "#ffda92", "#f7bb54", "#f58a45", "#171410"],
  emerald: ["翡翠绿", "#50f6b3", "#16e696", "#00bca0", "#0a1715"],
  ember: ["熔岩橙红", "#ffaa63", "#ff715b", "#ed4f81", "#1a1014"],
  titanium: ["钛银冰蓝", "#dde8f4", "#9eb9d6", "#65b8ff", "#11151a"],
} as const;
export type Theme = keyof typeof themes;
export const isTheme = (value: unknown): value is Theme =>
  typeof value === "string" && Object.hasOwn(themes, value);
