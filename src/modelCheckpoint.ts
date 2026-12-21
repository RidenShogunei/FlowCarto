type Reading = {
  evidence: string;
  file: string;
  line: number;
  endLine: number;
  group?: string;
  text: string;
};

const payloadBudget = 24 * 1024;
const retainedBudget = 2 * 1024 * 1024;

interface SavedReadings {
  readings: Reading[];
  lines: [string, [number, number][]][];
  progress: number;
  scopedProgress: number;
}

function reading(input: unknown): Reading | undefined {
  if (!input || typeof input !== "object") return;
  const item = input as Partial<Reading>;
  if (
    typeof item.evidence !== "string" ||
    typeof item.file !== "string" ||
    typeof item.line !== "number" ||
    typeof item.text !== "string"
  )
    return;
  return {
    evidence: item.evidence,
    file: item.file,
    line: item.line,
    endLine: item.endLine ?? item.line,
    group: item.group,
    text: item.text,
  };
}

export class ModelCheckpoint {
  private readonly readings = new Map<string, Reading>();
  private readonly lines = new Map<string, [number, number][]>();
  private retained = 0;
  private progress = 0;
  private scopedProgress = 0;

  get version() {
    return this.progress;
  }
  get scopeVersion() {
    return this.scopedProgress;
  }

  snapshot(): SavedReadings {
    return {
      readings: [...this.readings.values()],
      lines: [...this.lines],
      progress: this.progress,
      scopedProgress: this.scopedProgress,
    };
  }

  restore(saved: SavedReadings, evidence: ReadonlyMap<string, { file: string; line: number; endLine: number }>) {
    for (const reading of saved.readings) {
      const ref = evidence.get(reading.evidence);
      if (!ref || ref.file !== reading.file || ref.line !== reading.line || ref.endLine !== reading.endLine) {
        throw new Error("缓存阅读记录缺少对应的源码引用。");
      }
      this.retained += Buffer.byteLength(reading.text);
      this.readings.set(reading.evidence, reading);
    }
    if (this.retained > retainedBudget) throw new Error("缓存阅读记录超出容量。");
    for (const [file, spans] of saved.lines) this.lines.set(file, spans);
    this.progress = saved.progress;
    this.scopedProgress = saved.scopedProgress;
  }

  firstUnreadLine(file: string, start: number, end: number): number | undefined {
    let line = start;
    for (const [from, to] of this.lines.get(file) ?? []) {
      if (line < from) break;
      if (line <= to) line = to + 1;
      if (line > end) return;
    }
    return line <= end ? line : undefined;
  }

  add(result: object, scope: ReadonlySet<string>) {
    const list = "items" in result && Array.isArray(result.items) ? result.items : [result];
    const newlyRead: Pick<Reading, "file" | "line" | "endLine">[] = [];
    for (const item of list) {
      const value = reading(item);
      if (!value) continue;
      const spans = this.lines.get(value.file) ?? [];
      if (!spans.some(([from, to]) => from <= value.line && to >= value.endLine)) {
        if (scope.has(value.file)) {
          let line = value.line;
          for (const [from, to] of spans) {
            if (from > value.endLine || line > value.endLine) break;
            if (line < from) newlyRead.push({ file: value.file, line, endLine: from - 1 });
            line = Math.max(line, to + 1);
          }
          if (line <= value.endLine) newlyRead.push({ file: value.file, line, endLine: value.endLine });
          this.scopedProgress++;
        }
        spans.push([value.line, value.endLine]);
        spans.sort(([a], [b]) => a - b);
        const merged: [number, number][] = [];
        for (const [from, to] of spans) {
          const last = merged.at(-1);
          if (last && last[1] + 1 >= from) last[1] = Math.max(last[1], to);
          else merged.push([from, to]);
        }
        this.lines.set(value.file, merged);
        this.progress++;
      }
      if (this.readings.has(value.evidence)) continue;
      this.readings.set(value.evidence, value);
      this.retained += Buffer.byteLength(value.text);
      while (this.retained > retainedBudget) {
        const first = this.readings.entries().next().value;
        if (!first) break;
        this.readings.delete(first[0]);
        this.retained -= Buffer.byteLength(first[1].text);
      }
    }
    return newlyRead;
  }

  sample(
    priorityFiles: readonly string[],
    sceneEvidence: ReadonlySet<string>,
    anchors: readonly Pick<Reading, "file" | "line">[],
    files?: ReadonlySet<string>,
  ) {
    const recent = [...this.readings.values()].reverse().filter((item) => !files || files.has(item.file));
    const priorities = new Set(priorityFiles);
    const ordered = [
      ...priorityFiles.flatMap((file) => recent.filter((item) => item.file === file).slice(0, 1)),
      ...anchors.flatMap(({ file, line }) =>
        recent.filter((item) => item.file === file && item.line <= line && line <= item.endLine).slice(0, 1),
      ),
      ...recent.filter((item) => sceneEvidence.has(item.evidence)),
      ...recent.filter((item) => priorities.has(item.file)),
      ...recent,
    ];
    let size = 0;
    const chosen = new Set<string>();
    const output: Reading[] = [];
    for (const item of ordered) {
      if (chosen.has(item.evidence)) continue;
      const bytes = Buffer.byteLength(JSON.stringify(item));
      if (size + bytes > payloadBudget) continue;
      chosen.add(item.evidence);
      size += bytes;
      output.push(item);
    }
    return output;
  }
}
