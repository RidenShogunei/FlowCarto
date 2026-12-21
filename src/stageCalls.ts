import type { StructureSymbol } from "./architecture";
import type { Explanation, ModelFlow, SourceRef } from "./model";
import type { Revision } from "./session";

type Hop = { title: string; source: SourceRef; target: SourceRef };
type StageCall = Hop & { via?: Hop };
type FileCalls = { direct: Hop[]; local: { via: Hop; outgoing: Hop[] }[] };

const contains = (range: SourceRef, point: SourceRef) =>
  range.file === point.file && range.line <= point.line && point.endLine <= range.endLine;

/** Calls starting in the cited ranges, optionally via one resolved local function. */
export function stageCalls(
  revision: Revision,
  flows: ModelFlow[],
  available: (file: string) => boolean,
): ModelFlow[] {
  const unavailable = new Set(revision.inventory?.unavailable);
  const allowed = new Map<string, boolean>();
  function usable(ref: SourceRef, captured = revision.id) {
    if (ref.revision !== undefined && ref.revision !== captured) return false;
    if (
      !Number.isSafeInteger(ref.line) ||
      !Number.isSafeInteger(ref.endLine) ||
      ref.line < 1 ||
      ref.endLine < ref.line
    )
      return false;
    if (!allowed.has(ref.file))
      allowed.set(
        ref.file,
        Object.hasOwn(revision.files, ref.file) && !unavailable.has(ref.file) && available(ref.file),
      );
    return allowed.get(ref.file);
  }

  const byFile = new Map<string, FileCalls>();
  for (const flow of flows)
    for (const step of flow.steps)
      for (const ref of step.evidence) {
        if (usable(ref) && !byFile.has(ref.file)) byFile.set(ref.file, { direct: [], local: [] });
      }
  for (const index of Object.values(revision.indexes ?? {})) {
    if (!index || index.failed || !byFile.size) continue;
    // The session can reuse a language index when its inputs have not changed.
    // Only accept references from that index, then bind both ends to this snapshot.
    const files = new Map(index.structure.files.map((file) => [file.file, file]));
    const outgoing = new Map<StructureSymbol, Hop[]>();
    function callsFrom(symbol: StructureSymbol) {
      const result = outgoing.get(symbol) ?? [];
      outgoing.set(symbol, result);
      return result;
    }
    for (const link of index.structure.links) {
      const { source, target } = link;
      const calls = byFile.get(source.file);
      if (
        !calls ||
        link.kind !== "call" ||
        link.pending ||
        link.unresolved ||
        !target ||
        !usable(source, index.revision) ||
        !usable(target, index.revision)
      )
        continue;
      const matches =
        files
          .get(target.file)
          ?.symbols.filter(
            (item) =>
              item.kind === "function" && item.source.line === target.line && usable(item.source, index.revision),
          ) ?? [];
      const symbol = matches.length === 1 ? matches[0] : undefined;
      const title = symbol?.name ?? link.label.split(" → ").at(-1)!;
      const hop = {
        title,
        source: { ...source, revision: revision.id },
        target: { ...target, revision: revision.id },
      };
      if (source.file === target.file) {
        if (symbol && contains(symbol.source, target) && !contains(symbol.source, source)) {
          calls.local.push({ via: hop, outgoing: callsFrom(symbol) });
        }
        continue;
      }
      calls.direct.push(hop);
      // The Python index records the lexical caller in its label, including nested
      // functions which may not be listed among top-level symbols. A broad range
      // alone (e.g. a JS callback with no indexed caller) cannot prove this hop.
      const owners =
        files
          .get(source.file)
          ?.symbols.filter(
            (item) => (item.kind === "function" || item.kind === "class") && contains(item.source, source),
          ) ?? [];
      const owner = owners[0];
      if (owners.length === 1 && owner.kind === "function" && link.label.startsWith(owner.name + " → ")) {
        callsFrom(owner).push(hop);
      }
    }
  }

  return flows.map((flow) => {
    const seen = new Set<string>();
    const found: StageCall[][] = flow.steps.map(() => []);
    function add(i: number, call: StageCall) {
      const { source, target } = call;
      const key = JSON.stringify([source.file, source.line, target.file, target.line]);
      if (!seen.has(key)) {
        seen.add(key);
        found[i].push(call);
      }
    }
    // A later step may directly cite a call reached through an earlier relay.
    for (const indirect of [false, true])
      for (const [i, step] of flow.steps.entries()) {
        for (const ref of step.evidence) {
          const file = byFile.get(ref.file);
          if (!file || !usable(ref)) continue;
          if (indirect) {
            for (const { via, outgoing } of file.local) {
              if (contains(ref, via.source)) for (const call of outgoing) add(i, { ...call, via });
            }
          } else for (const call of file.direct) if (contains(ref, call.source)) add(i, call);
        }
      }
    const steps = flow.steps.map((original, i) => {
      // Recompute on every projection so a changed scope cannot retain old targets.
      const { calls: _previous, ...step } = original as Explanation & { calls?: StageCall[] };
      const calls = found[i];
      return calls.length ? { ...step, calls } : step;
    });
    return { ...flow, steps };
  });
}
