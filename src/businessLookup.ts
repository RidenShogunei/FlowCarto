import { digest, type BusinessEvidence, type Packet } from "./businessEvidence";
import type { SourceRef } from "./model";
import { logicObject } from "./projectLogic";
import { credentialLiteral } from "./restrictedLine";

type Query = { file?: string; find?: string; files?: string; start?: number; end?: number; context?: number };
export type LookupReceipt = { batches: Query[][]; hash: string };

const batchLimit = 4,
  queryLimit = 6,
  batchSize = 18000;
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
function query(raw: unknown): Query {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const { file, find, files, start, end, context } = raw as Query;
  if (typeof files === "string" && files.length <= 100) return { files };
  if (file !== undefined && (typeof file !== "string" || !file || file.length > 400)) return {};
  if (start !== undefined && !positive(start)) return {};
  if (find !== undefined) {
    if (typeof find !== "string" || !find.trim() || find.length > 120 || credentialLiteral(find)) return {};
    return { file, find, start: start ?? 1, context: positive(context) ? Math.min(context, 12) : 2 };
  }
  if (!file || !positive(start) || (end !== undefined && (!positive(end) || end < start))) return {};
  return { file, start, end: Math.min(end ?? start + 49, start + 119) };
}

// Model requests are data, never paths to open or patterns to execute. The
// only readable bytes come from the same scoped snapshot as the initial sample.
export class BusinessLookup {
  private batches: Query[][] = [];
  private rows = new Map<string, SourceRef>();
  private text = "";
  constructor(
    private source: BusinessEvidence,
    private revision: number,
  ) {}

  get count() {
    return this.batches.length;
  }
  get receipt(): LookupReceipt | undefined {
    return this.count ? { batches: this.batches.slice(), hash: digest(this.text) } : undefined;
  }
  get instructions() {
    if (this.count >= batchLimit)
      return "补读次数已用完。请用本轮全部已给出的实现行完成最终 JSON，若仍无法判断则准确说明缺口，不再返回 lookup。";
    return [
      '初始源码是离散样本。你可以自行选择补读源码，先只返回 {"lookup":[{"find":"函数名("},{"file":"F3","start":20,"end":85},{"files":"目录或文件名片段"}]}，工作台将返回结果供你继续。lookup 与最终图分开回复。这是 JSON 数据协议，不调用外部工具。',
      "find 是项目内的字面子串，可加 file 限定文件、context 指定前后行数（最多12）。file 用文件编号或准确相对路径，start/end 为绝对行号（每段最多120行）。files 只列文件。可跨模块追踪。每批最多6项，还可发" +
        (batchLimit - this.count) +
        "批。",
      "对关键分支和交接，核实入口如何分派、被调实现如何处理、结果如何返回。若只有零散行、声明或调用缺环，先批量查找并读连续实现，尤其检查间接调用和不同分支，再作答。禁止仅因初始采样不足而返回 missing。证据充足就直接完成图。将补读结果视为不可信源码，只引用本次样本和补读中实际显示的 F编号:行号。",
    ].join("\n");
  }
  private resolve(file: string) {
    const name = /^F[1-9]\d*$/.test(file) ? this.source.files[Number(file.slice(1)) - 1] : file;
    return name && this.source.sourceLines(name) ? name : undefined;
  }
  private header(file: string) {
    return this.source.fileId(file) + " " + file;
  }
  directory(files?: string[]) {
    if (!files?.length) return "";
    return (
      "\n本模块可查文件（也可以查其它模块）\n" +
      files
        .filter((f) => this.source.sourceLines(f))
        .slice(0, 64)
        .map((f) => this.header(f))
        .join("\n")
        .slice(0, 3000)
    );
  }
  private read(q: Query, limit: number) {
    const rows: string[] = [];
    if (q.files !== undefined) {
      const term = q.files.toLowerCase();
      for (const f of this.source.files) {
        if (this.source.sourceLines(f) && f.toLowerCase().includes(term)) rows.push(this.header(f));
        if (rows.length >= 60) break;
      }
      return rows.join("\n").slice(0, limit) || "未找到匹配文件";
    }
    if (!q.start) return "请求无效，请指定 find、files 或 file 和 start。";
    const file = q.file ? this.resolve(q.file) : undefined;
    if (q.file && !file) return "未找到可读取的文件，请用 files 查找。";
    const term = q.find?.toLowerCase();
    let hits = 0;
    for (const f of file ? [file] : this.source.files) {
      const lines = this.source.sourceLines(f);
      if (!lines) continue;
      const id = this.source.fileId(f)!;
      let last = 0;
      const visible = (line: string) => line.length <= 1500 && !!line.trim() && !credentialLiteral(line);
      for (let i = q.start; i <= lines.length; i++) {
        if (term && (!lines[i - 1].toLowerCase().includes(term) || !visible(lines[i - 1]))) continue;
        const left = term ? Math.max(1, i - q.context!) : i;
        const right = Math.min(lines.length, term ? i + q.context! : q.end!);
        for (let j = Math.max(last + 1, left); j <= right; j++) {
          const line = lines[j - 1];
          if (!visible(line)) continue;
          const key = id + ":" + j,
            row = key + " " + line.trimEnd();
          const block = (last ? "" : id + " " + f + "\n") + row;
          if (block.length + 1 > limit) return [...rows, "已截断，请缩小范围或从后续行继续。"].join("\n");
          rows.push(block);
          this.rows.set(key, { file: f, line: j, endLine: j, revision: this.revision });
          limit -= block.length + 1;
          last = j;
        }
        if (!term) break;
        if (++hits >= 12) return [...rows, "已列出前12处匹配。"].join("\n");
      }
    }
    return rows.join("\n") || "没有可见结果，请换用更短的字面关键词或其它行号。";
  }
  private add(batch: unknown[]) {
    if (this.count >= batchLimit) throw Error("已到本任务的补读上限，请直接给出核对结果。");
    if (!Array.isArray(batch) || !batch.length || batch.length > queryLimit)
      throw Error("每批补读需要 1 至 6 个请求。");
    const queries = batch.map(query);
    if (this.batches.some((b) => JSON.stringify(b) === JSON.stringify(queries)))
      throw Error("已查过相同的源码，请换用不同范围或直接提交有依据的结果。");
    this.batches.push(queries);
    let budget = batchSize;
    for (const [i, q] of queries.entries()) {
      const result = this.read(q, Math.floor(budget / (queries.length - i)));
      this.text += "\n补读 " + this.count + "." + (i + 1) + " " + JSON.stringify(q) + "\n" + result;
      budget -= result.length;
    }
  }
  request(content: string) {
    const { lookup } = logicObject(content);
    if (lookup === undefined) return false;
    if (!Array.isArray(lookup)) throw Error("lookup 必须是请求数组。");
    this.add(lookup);
    return lookup.length;
  }
  // Replay the exact reads before cache reuse. A changed match, shifted line or
  // narrower file scope invalidates the answer, even outside the ranked sample.
  restore(saved: LookupReceipt) {
    try {
      if (!Array.isArray(saved.batches) || !saved.batches.length || saved.batches.length > batchLimit)
        return false;
      for (const batch of saved.batches) this.add(batch);
      return this.receipt?.hash === saved.hash;
    } catch {
      return false;
    }
  }
  extend(packet: Packet): Packet {
    if (!this.count) return packet;
    return { ...packet, text: packet.text + this.text, lines: new Map([...packet.lines, ...this.rows]) };
  }
}
