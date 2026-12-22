import type { BusinessChange } from "./businessChanges";
import type { PatchScope } from "./businessPatch";
import { restrictedLine } from "./restrictedLine";

// Keep file membership and nearby lines out of the set of proven edits.
// The model may associate a step or explain an actual handoff, never invent one.
export type ReviewChoice = {
  id: string;
  title: string;
  basis: string;
  role: "step" | "effect";
};
export type Judgment = {
  id: string;
  title: string;
  basis: string;
  status: "step" | "conditional" | "excluded";
  reason: string;
  when?: string;
  line: number;
};

export function reviewChoices(item: BusinessChange, graph?: PatchScope) {
  const choices: ReviewChoice[] = [];
  function offer(id: string, title: string, basis: string, role: ReviewChoice["role"]) {
    if (
      choices.length >= 10 ||
      choices.some((x) => x.id === id) ||
      item.direct.some((t) => t.id === id) ||
      [id, title, basis].some((s) => s.length > 160 || restrictedLine(s))
    )
      return;
    choices.push({ id, title, basis, role });
  }
  if (!item.direct.length) {
    for (const a of graph?.anchors ?? []) if (a.id !== a.root && !a.call) offer(a.id, a.title, a.basis, "step");
    for (const t of item.possible)
      if (t.id.split("/").length > 2 && t.candidate && t.gap !== undefined && t.why.startsWith("同一函数内"))
        offer(t.id, t.title, t.why, "step");
  }
  for (const t of item.possible)
    if (t.site) offer(t.id, t.title, t.why + (t.outcome ? " · " + t.outcome : ""), "effect");
  const roots = new Set(item.direct.map((t) => t.id.split("/").slice(0, 2).join("/")));
  for (const e of graph?.effects ?? [])
    if (roots.has(e.from) && !e.via.includes(" → ")) offer(e.id, e.title, "直接交接 · " + e.via, "effect");
  return choices;
}

// Same validation for fresh replies and disk restores. Line numbers are
// relative to the submitted diff, not arbitrary coordinates in a source file.
export function checkedJudgments(
  input: { review?: ReviewChoice[]; before: string[]; after: string[] },
  raw: unknown,
) {
  if (!input.review?.length || !Array.isArray(raw)) return;
  const rows = raw.slice(0, 10);
  const result: Judgment[] = [];
  const lines = input.after.length ? input.after : input.before;
  const clean = (v: unknown) =>
    typeof v === "string" && v.trim().length >= 2 && v.length <= 160 && !restrictedLine(v) ? v.trim() : "";
  for (const offer of input.review) {
    const matches = rows.filter((x) => x?.id === offer.id);
    if (matches.length !== 1) continue;
    const { line, status } = matches[0],
      reason = clean(matches[0].reason),
      when = clean(matches[0].when);
    if (!reason || !Number.isInteger(line) || line < 1 || !lines[line - 1]?.trim()) continue;
    if (status === "step" && offer.role === "step" && !result.some((x) => x.status === "step"))
      result.push({ id: offer.id, title: offer.title, basis: offer.basis, status, line, reason });
    if (status === "conditional" && offer.role === "effect" && when && when !== reason)
      result.push({ id: offer.id, title: offer.title, basis: offer.basis, status, line, reason, when });
    if (status === "excluded" && offer.role === "effect")
      result.push({ id: offer.id, title: offer.title, basis: offer.basis, status, line, reason });
  }
  return result.length ? result : undefined;
}
