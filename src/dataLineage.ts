import type {
  ArchitectureView,
  DataHandoff,
  DataLineage,
  DataPort,
  RuleChange,
  StructureLink,
} from "./architecture";
import type { SourceRef } from "./model";
import { assessPath } from "./ruleChanges.ts";

const site = (r: SourceRef) => JSON.stringify([r.file, r.line]);
const endpoint = (p: DataPort) => [p.source.file, p.owner?.file, p.ownerName, p.operation];
const resource = (p: DataPort) => JSON.stringify([p.kind, p.resource, p.definition?.file, p.name, p.channel]);
const pair = (w: DataPort, r: DataPort) => JSON.stringify([resource(w), endpoint(w), endpoint(r)]);
const name = (p: DataPort) => p.ownerName ?? p.source.file;
const maxPairs = 320;
const distinct = <T>(values: T[]) => [...new Set(values)];

function by<T>(items: T[], key: (item: T) => string) {
  const index = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    if (!index.has(id)) index.set(id, []);
    index.get(id)!.push(item);
  }
  return index;
}

function connect(view: ArchitectureView) {
  const handoffs: DataHandoff[] = [],
    pending: DataLineage["pending"] = [];
  const ports = view.ports ?? [],
    matched = new Set<DataPort>(),
    different = new Set<DataPort>();
  const ready = ports.filter((p) => p.resource && p.definition && !p.pending);
  const readers = by(
    ready.filter((p) => p.direction === "read"),
    resource,
  );
  const occurrences = new Map<string, number>();
  let limited = false,
    visits = 0;
  outer: for (const writer of ready) {
    if (writer.direction !== "write") continue;
    for (const reader of readers.get(resource(writer)) ?? []) {
      if (++visits > 12000 || handoffs.length >= maxPairs) {
        limited = true;
        break outer;
      }
      if (
        writer.source.file === reader.source.file &&
        writer.ownerName === reader.ownerName &&
        writer.owner?.file === reader.owner?.file
      )
        continue;
      const fields =
        writer.fields?.filter((f) => !reader.fields || reader.fields.includes(f)) ?? reader.fields ?? [];
      if (writer.fields?.length && reader.fields?.length && !fields.length) {
        different.add(writer);
        different.add(reader);
        continue;
      }
      const key = pair(writer, reader),
        n = occurrences.get(key) ?? 0;
      occurrences.set(key, n + 1);
      matched.add(writer);
      matched.add(reader);
      handoffs.push({
        id: key + "#" + n,
        writer,
        reader,
        fields,
        reasons: [],
        origins: [],
        upstream: [],
        transfers: [],
      });
    }
  }
  for (const port of ports)
    if (!matched.has(port)) {
      if (pending.length >= 100) {
        limited = true;
        break;
      }
      const reason =
        port.pending ??
        (different.has(port)
          ? "两端字段没有交集，未据此推断影响"
          : port.direction === "write"
            ? "还缺同一资源上的接收或读取依据"
            : "还缺同一资源上的发送或写入依据");
      pending.push({ port, reason });
    }
  return { handoffs, pending, limited };
}

function fingerprint(h: DataHandoff) {
  return JSON.stringify([h.writer.fingerprint, h.reader.fingerprint, h.fields]);
}
function changedFields(a: DataPort, b: DataPort) {
  if (!a.fieldHashes || !b.fieldHashes) return;
  return distinct([...Object.keys(a.fieldHashes), ...Object.keys(b.fieldHashes)]).filter(
    (f) => a.fieldHashes![f] !== b.fieldHashes![f],
  );
}
function compare(current: DataHandoff[], old: DataHandoff[]) {
  const groups = by(old, (h) => pair(h.writer, h.reader));
  const next = by(current, (h) => pair(h.writer, h.reader));
  const removed: DataHandoff[] = [];
  // Match identical sites first. Never pair the nth call across an ambiguous reorder.
  for (const [key, items] of next) {
    const prev = groups.get(key) ?? [];
    const unmatched = items.filter((h) => {
      const i = prev.findIndex((o) => fingerprint(o) === fingerprint(h));
      if (i < 0) return true;
      prev.splice(i, 1);
      return false;
    });
    if (prev.length === 1 && unmatched.length === 1) {
      const before = prev.pop()!,
        now = unmatched[0];
      now.change = "edited";
      now.previous = { writer: before.writer, reader: before.reader };
      if (before.writer.fingerprint !== now.writer.fingerprint) {
        const fields = changedFields(before.writer, now.writer);
        const relevant = fields?.filter((f) => !now.reader.fields || now.reader.fields.includes(f));
        const sameConditions = JSON.stringify(before.writer.conditions) === JSON.stringify(now.writer.conditions);
        if (!sameConditions) now.reasons.push("写入条件变化");
        if (!fields?.length || relevant?.length)
          now.reasons.push(relevant?.length ? "写入字段变化 · " + relevant.join("、") : "写入内容或表达式变化");
      }
      if (before.reader.fingerprint !== now.reader.fingerprint) now.reasons.push("读取或接收逻辑变化");
    } else
      for (const h of unmatched) {
        h.change = "added";
        h.reasons.push("新增数据交接");
      }
  }
  for (const group of groups.values())
    for (const h of group) removed.push({ ...h, change: "removed", reasons: ["原交接已移除"] });
  return removed;
}

function provenance(view: ArchitectureView, links: DataHandoff[], rules: RuleChange[]) {
  const calls = view.links.filter((l) => l.target && l.kind === "call" && !l.unresolved && !l.pending);
  const sites = by(calls, (l) => site(l.source));
  const changed = by(
    rules.filter((r) => r.kind !== "unchanged"),
    (r) => site(r.source),
  );
  const received = by(links, (h) => site(h.reader.source));
  const callbacks = by(
    links.filter((h) => h.reader.kind === "event" && !!h.reader.owner),
    (h) => site(h.reader.owner!),
  );
  const downstream = new Map<string, { to: DataHandoff; read: string[]; field?: string }[]>();
  const affected = new Map<DataHandoff, Set<string>>();
  const queue: { h: DataHandoff; field: string }[] = [];
  function mark(h: DataHandoff, field = "*") {
    const seen = affected.get(h) ?? new Set<string>();
    if (seen.has(field) || seen.has("*")) return false;
    seen.add(field);
    affected.set(h, seen);
    queue.push({ h, field });
    return true;
  }
  const files = new Map(view.files.map((f) => [f.file, f]));
  const returns = by(
    calls.filter((l) => l.flow?.returned),
    (l) => l.source.file,
  );
  let limited = false;
  for (const h of links) {
    const fields = h.reader.fields;
    if (h.reasons.length) {
      const delta = h.previous && changedFields(h.previous.writer, h.writer);
      if (
        delta?.length &&
        h.previous?.reader.fingerprint === h.reader.fingerprint &&
        JSON.stringify(h.previous.writer.conditions) === JSON.stringify(h.writer.conditions)
      ) {
        for (const key of delta) if (!fields || fields.includes(key)) mark(h, key);
      } else mark(h);
    }
    for (const input of h.writer.inputs ?? []) {
      if (input.field && fields && !fields.includes(input.field)) continue;
      const matches =
        input.parameter && h.writer.owner ? callbacks.get(site(h.writer.owner)) : received.get(site(input.ref));
      for (const prev of matches ?? []) {
        if (prev === h) continue;
        if (input.parameter) {
          if (!h.writer.owner || !prev.reader.owner || site(prev.reader.owner) !== site(h.writer.owner)) continue;
          if (
            h.writer.ownerColumn !== undefined
              ? prev.reader.ownerColumn !== h.writer.ownerColumn
              : prev.reader.ownerName !== h.writer.ownerName
          )
            continue;
        } else if (
          (prev.reader.kind === "table" ? "execute" : prev.reader.operation) !== input.label ||
          prev.reader.column !== input.column ||
          prev.reader.source.endLine !== input.ref.endLine
        )
          continue;
        if (input.reads?.length && prev.fields.length && !input.reads.some((f) => prev.fields.includes(f)))
          continue;
        if (!h.upstream.includes(prev.id)) h.upstream.push(prev.id);
        const read = input.reads ?? prev.fields;
        h.transfers.push({ id: prev.id, read, field: input.field });
        const list = downstream.get(prev.id) ?? [];
        list.push({ to: h, read, field: input.field });
        downstream.set(prev.id, list);
      }
      if (input.parameter) continue;
      const paths = (sites.get(site(input.ref)) ?? []).filter(
        (l) =>
          l.source.endLine === input.ref.endLine &&
          (l.label.split(".").at(-1) === input.label ||
            l.flow?.callee === input.label ||
            l.label.endsWith(" → " + input.label)),
      );
      if (paths.length !== 1) continue;
      const queue: StructureLink[][] = [paths];
      const seen = new Set<StructureLink>();
      for (let i = 0; i < queue.length && i < 96; i++) {
        const path = queue[i],
          last = path.at(-1)!,
          target = last.target!;
        if (seen.has(last)) continue;
        seen.add(last);
        const changes = (changed.get(site(target)) ?? []).filter(
          (r) => !last.flow?.callee || r.name === last.flow.callee,
        );
        for (const row of changes) {
          const verdict = assessPath(row, path, []);
          if (verdict.status === "bypassed") continue;
          mark(h, input.field);
          h.reasons.push(row.name + " 的返回路径变化，可能传入 " + (input.field ?? h.writer.name));
          h.origins.push(row.source);
        }
        const fn = files
          .get(target.file)
          ?.procedures?.find((p) => p.line === target.line && (!last.flow?.callee || p.name === last.flow.callee));
        if (!fn) continue;
        for (const l of returns.get(target.file) ?? []) {
          if (
            l.source.line < fn.line ||
            l.source.endLine > fn.endLine ||
            (l.flow?.caller && l.flow.caller !== fn.name)
          )
            continue;
          if (queue.length >= 96 || path.length >= 16) {
            limited = true;
            break;
          }
          queue.push([...path, l]);
        }
      }
    }
    h.reasons = distinct(h.reasons);
    h.origins = distinct(h.origins);
  }
  // Continue only where the next payload actually references the earlier read.
  for (const { h: origin, field } of queue)
    for (const edge of downstream.get(origin.id) ?? []) {
      if (field !== "*" && edge.read.length && !edge.read.includes(field)) continue;
      const h = edge.to;
      if (!mark(h, edge.field)) continue;
      const from = origin.writer.name + (field === "*" ? "" : "." + field);
      const to = h.writer.name + (edge.field ? "." + edge.field : "");
      h.reasons.push(from + " 的值参与写入 " + to);
      if (!h.origins.includes(origin.reader.source)) h.origins.push(origin.reader.source);
    }
  return limited;
}

export function dataLineage(
  after: ArchitectureView,
  before?: ArchitectureView,
  rules: RuleChange[] = [],
): DataLineage | undefined {
  if (after.pending || after.partial || (!after.ports?.length && !before?.ports?.length)) return;
  const connected = connect(after);
  const old = before && connect(before);
  const removed = old && !old.limited && !connected.limited ? compare(connected.handoffs, old.handoffs) : [];
  const limited = provenance(after, connected.handoffs, rules);
  return { ...connected, removed, limited: limited || connected.limited || !!old?.limited };
}

export function handoffLabel(h: DataHandoff) {
  return name(h.writer) + " → " + (h.writer.channel ?? h.writer.name) + " → " + name(h.reader);
}
