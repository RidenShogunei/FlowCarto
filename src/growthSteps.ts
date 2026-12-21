import type { SourceRef } from "./model";
import type { Integration } from "./businessGrowth";
import { restrictedLine } from "./businessEvidence";

export type FlowCall = { at: SourceRef; target: SourceRef; name: string; optional: boolean; via?: SourceRef };
export type FlowStep = { title: string; detail: string; refs: SourceRef[]; optional?: boolean };

const same = (a: SourceRef, b: SourceRef) => a.file === b.file && a.line === b.line;
const words = (name: string) => name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
const test = (c: FlowCall, pattern: RegExp) => pattern.test(words(c.name));
const site = (call: FlowCall) => call.via ?? call.at;

// Only materialize steps backed by indexed calls or explicit output sites.
// Optional paths are rendered with a bypass. Names are local descriptions,
// not a model verdict or a claim that the script has run.
export function describeFlow(
  file: string,
  text: string,
  entry: SourceRef,
  evaluation: boolean,
  calls: FlowCall[],
  links: Integration[],
) {
  const steps: FlowStep[] = [];
  const lines = text.split(/\r?\n/);
  const inputs = links.filter((l) => l.direction === "invoked");
  function add(title: string, detail: string, refs: SourceRef[], optional = false) {
    const unique = refs.filter((r, i) => refs.findIndex((s) => same(r, s)) === i);
    if (!unique.length) return;
    const step = steps.length;
    steps.push({ title, detail, refs: unique.slice(0, 6), optional });
    for (const link of links) {
      const ref = link.direction === "invoked" ? link.target : link.site;
      if (link.step === undefined && unique.some((r) => same(r, ref))) link.step = step;
    }
  }
  const main = calls.filter(
    (c) =>
      same(site(c), c.at) && !(c.target.file === file && c.at.line >= entry.line && c.at.line <= entry.endLine),
  );
  const group = (selected: FlowCall[]) => calls.filter((c) => selected.some((s) => same(site(c), s.at)));
  const references = (selected: FlowCall[]) => [...selected, ...group(selected)].map((c) => c.at);
  const targets = (selected: FlowCall[]) => [
    ...new Set(links.filter((l) => selected.some((c) => same(l.site, c.at))).map((l) => l.rootTitle)),
  ];
  if (evaluation) {
    const prepare = main.filter((c) => test(c, /(?:^|_)(?:cases?|fixtures?|samples?|dataset)(?:_|$)/));
    const checks = main.filter((c) =>
      test(c, /(?:^|_)(?:compare|score|evaluate|verdict|metrics?|assert|validate_results?)(?:_|$)/),
    );
    const replay = main.filter((c) => test(c, /(?:^|_)(?:replay|simulate)(?:_|$)/));
    const execute = main.filter(
      (c) =>
        !prepare.includes(c) &&
        !checks.includes(c) &&
        !replay.includes(c) &&
        test(c, /(?:^|_)(?:execute|predict|compile|normalize|query|run|invoke|infer)(?:_|$)/),
    );
    // A target such as price() need not contain a verb like "execute".
    // Accept a resolved business call between preparation and comparison.
    if (checks.length && !execute.length) {
      const measured = main.filter(
        (c) =>
          c.at.line > (prepare[0]?.at.line ?? 0) &&
          c.at.line < checks[0].at.line &&
          !replay.includes(c) &&
          links.some((l) => l.direction !== "invoked" && same(l.site, c.at)),
      );
      execute.push(...measured);
    }
    if (
      checks.length &&
      execute.length &&
      checks[0].at.line >= execute[0].at.line &&
      (!prepare.length || prepare[0].at.line < execute[0].at.line)
    ) {
      const actions = targets(group(execute));
      const query = actions.some((x) => /查询|检索|query/i.test(x));
      const name =
        /snapshot/i.test(file) && /\bsnapshot\b|_snapshot\b/.test(text)
          ? "快照基准评测"
          : query
            ? "查询基准评测"
            : "基准评测";
      const phases: { at: number; render: () => void }[] = [];
      if (prepare.length)
        phases.push({
          at: prepare[0].at.line,
          render: () => add("构建评测用例", "准备待执行的样本与输入条件。", [entry, ...references(prepare)]),
        });
      phases.push({
        at: execute[0].at.line,
        render: () =>
          add(
            query ? "执行待测查询" : "执行待测逻辑",
            query
              ? "规范查询条件，执行查询并收集实际结果。"
              : actions.length
                ? "复用「" + actions.join("、") + "」的实现，得到待核对的结果。"
                : "运行待测逻辑，收集实际结果。",
            references(execute),
          ),
      });
      phases.push({
        at: checks[0].at.line,
        render: () =>
          add(
            "核对评测结果",
            checks.some((c) => test(c, /compare/)) ? "对照参考值和实际结果，记录差异。" : "根据评测条件计算结果。",
            references(checks),
          ),
      });
      if (replay.length) {
        const dialogue = replay.some((c) => test(c, /dialog|conversation|chat/));
        const optional = replay.every(
          (c) =>
            c.optional &&
            (/\bif\s+[\w.]+.*\belse\b|\?/.test(lines[c.at.line - 1] ?? "") ||
              /\bif\s+[\w.]*replay\w*/i.test(lines[c.at.line - 2] ?? "")),
        );
        const used = [
          ...new Set(
            links
              .filter((l) => l.direction === "uses" && group(replay).some((c) => same(l.site, c.at)))
              .map((l) => l.rootTitle),
          ),
        ];
        phases.push({
          at: replay[0].at.line,
          render: () =>
            add(
              dialogue ? "回放对话" : "回放用例",
              (optional ? "启用回放时，" : "") +
                (used.length ? "调用「" + used.join("、") + "」的实现核对结果。" : "重放输入并核对输出。"),
              references(replay),
              optional,
            ),
        });
        for (const link of links) link.optional = optional && group(replay).some((c) => same(c.at, link.site));
      } else for (const link of links) link.optional = false;
      phases.sort((a, b) => a.at - b.at).forEach((p) => p.render());
      const last = phases.at(-1)!.at;
      const end = lines.findIndex(
        (l, i) =>
          i + 1 > last &&
          i < last + 70 &&
          !restrictedLine(l) &&
          /^\s*(?:with\s+\w+\.open\(\s*["'][xwa]|(?:\w+\.)+(?:write_text|writeFileSync|writeFile|write)\(|json\.dump\()/.test(
            l,
          ),
      );
      if (end >= 0)
        add("写出评测报告", "保存评测结果，供后续核查。", [{ ...entry, line: end + 1, endLine: end + 1 }]);
      const summary = steps
        .filter((s) => !s.optional)
        .slice(0, 3)
        .map((s) =>
          s.title.replace("构建评测用例", "准备").replace("执行待测", "执行").replace("核对评测结果", "对照"),
        )
        .join(" → ");
      return { title: name, summary, steps };
    }
  }

  // For general additions prefer the user's existing business terminology.
  // Don't promote a helper that merely shares infrastructure with an old flow.
  if (!links.some((l) => l.direction !== "shared")) return;
  const used = links.filter((l) => l.direction === "uses");
  const root = inputs[0]?.rootTitle ?? used[0]?.rootTitle;
  const title = evaluation ? "评测入口" : root + (inputs.length ? "扩展" : "的新入口");
  add(
    inputs.length ? "接收上游调用" : "启动独立入口",
    inputs.length ? "由「" + inputs[0].title + "」调用。" : "从新增入口开始执行。",
    [entry, ...inputs.map((l) => l.target)],
  );
  const groups = new Set(used.map((l) => l.rule));
  for (const key of [...groups].slice(0, 6)) {
    const calls = used.filter((l) => l.rule === key);
    add(
      "复用" + calls[0].title,
      "调用已有实现，运行结果取决于传入参数。",
      calls.map((l) => l.site),
    );
  }
  return { title, summary: inputs.length ? "原流程调用新增模块" : "复用「" + root + "」的实现", steps };
}
