"""Offline, optional call-site analysis. Only the supplied snapshot is materialised."""
import ast
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path, PurePosixPath
import sys
import tempfile
from collections import defaultdict
from contextlib import chdir


def dotted(expr):
    if isinstance(expr, ast.Name):
        return expr.id
    if isinstance(expr, ast.Attribute):
        value = dotted(expr.value)
        return value + "." + expr.attr if value else expr.attr
    return ""


def signature(values):
    return hashlib.sha256("|".join(values).encode()).hexdigest()[:16]


def pycg(files):
    if sys.version_info < (3, 12) or importlib.metadata.version("pycg") != "1.0.0":
        raise ImportError
    from pycg.pycg import CallGraphGenerator
    with tempfile.TemporaryDirectory(dir=os.environ.get("FLOWCARTO_SCRATCH")) as folder, chdir(folder):
        for path, source in files.items():
            file = Path(path)
            if (not path.endswith(".py") or "\\" in path or ":" in path or file.is_absolute()
                    or ".." in file.parts or file.as_posix() != path
                    or not file.resolve().is_relative_to(Path(folder))):
                raise ValueError("path")
            file.parent.mkdir(parents=True, exist_ok=True)
            with file.open("x", encoding="utf-8", newline="") as output:
                output.write(source)
        generator = CallGraphGenerator(list(files), folder)
        generator.analyze()
        return generator.document()


def fact(kind, site, targets, rule, status="candidate", **extra):
    producer = ({"name": "PyCG", "version": "1.0.0"} if rule == "dispatch" else
                {"name": "Python AST", "version": ".".join(map(str, sys.version_info[:3]))})
    return dict(producer=dict(producer, rule=rule), kind=kind, status=status, site=site,
                targets=targets, conditions=[], support=[], conflicts=[]) | extra


class Source:
    def __init__(self, path, text):
        self.path = path
        self.lines = text.split("\n")
        self.tree = ast.parse(text)
        self.parents = {child: node for node in ast.walk(self.tree) for child in ast.iter_child_nodes(node)}
        self.calls = {(node.lineno, node.col_offset, node.end_lineno, node.end_col_offset): node
                      for node in ast.walk(self.tree) if isinstance(node, ast.Call)}

    def ref(self, node):
        def column(line, offset):
            return len(self.lines[line - 1].encode()[:offset].decode().encode("utf-16-le")) // 2
        return dict(file=self.path, line=node.lineno, endLine=node.end_lineno,
                    column=column(node.lineno, node.col_offset),
                    endColumn=column(node.end_lineno, node.end_col_offset))

    def parents_of(self, node):
        while node in self.parents:
            node = self.parents[node]
            yield node

    def scope(self, node):
        return ".".join(reversed([p.name for p in self.parents_of(node)
                                  if isinstance(p, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))]))

    def call_role(self, node):
        """Distinguish a branch test from calls merely inside its body."""
        for parent in self.parents_of(node):
            if isinstance(parent, (ast.If, ast.IfExp, ast.While, ast.Assert)) and parent.test is node:
                return "condition"
            if isinstance(parent, (ast.Return, ast.Yield, ast.YieldFrom)):
                return "return"
            if isinstance(parent, ast.Raise):
                return "block"
            if isinstance(parent, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                targets = parent.targets if isinstance(parent, ast.Assign) else [parent.target]
                if any(isinstance(t, (ast.Attribute, ast.Subscript)) for t in targets):
                    return "write"
            if isinstance(parent, (ast.stmt, ast.Lambda)):
                break
            node = parent
        return None

    def guards(self, node):
        refs, signs = [], []
        for parent in self.parents_of(node):
            if isinstance(parent, (ast.If, ast.IfExp)):
                if node != parent.test:
                    refs.append(self.ref(parent.test))
                    other = parent.orelse
                    inverse = node in other if isinstance(other, list) else node == other
                    signs.append(str(inverse) + ast.dump(parent.test))
            node = parent
        return refs, signature(signs)

    def filters(self):
        # Follow a direct comprehension input, or one local assignment in the
        # same straight-line block. Never infer flow from adjacent calls alone.
        for expr in ast.walk(self.tree):
            if not isinstance(expr, (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)):
                continue
            gen = expr.generators[0]
            if not gen.ifs or not isinstance(gen.target, ast.Name):
                continue
            tests = [test for test in gen.ifs if any(isinstance(n, ast.Name) and n.id == gen.target.id
                                                       for n in ast.walk(test))]
            if not tests:
                continue
            source, via = gen.iter, []
            if isinstance(source, ast.Name):
                stmt = next((p for p in self.parents_of(expr) if isinstance(p, ast.stmt)), None)
                body = getattr(self.parents.get(stmt), "body", [])
                if not isinstance(body, list) or stmt not in body or body.index(stmt) == 0:
                    continue
                prev = body[body.index(stmt)-1]
                if not (isinstance(prev, ast.Assign) and len(prev.targets) == 1
                        and isinstance(prev.targets[0], ast.Name) and prev.targets[0].id == source.id):
                    continue
                via = [self.ref(prev.targets[0]), self.ref(source)]
                source = prev.value
            guards = []
            if isinstance(source, ast.IfExp) and isinstance(source.orelse, (ast.List, ast.Tuple)) and not source.orelse.elts:
                guards.append(source.test)
                source = source.body
            if isinstance(source, ast.Await):
                source = source.value
            if not isinstance(source, ast.Call):
                continue
            yield fact("filter", self.ref(source), [self.ref(x) for x in tests], "return-to-filter", "observed",
                       conditions=[self.ref(g) for g in guards], support=via,
                       signature=signature([ast.dump(n) for n in guards + tests]),
                       consumer=self.scope(expr) + ":" + dotted(source.func),
                       reason="返回值在当前进程按条件筛选，服务端策略未知")

    def callbacks(self):
        for cls in ast.walk(self.tree):
            if not isinstance(cls, ast.ClassDef):
                continue
            methods = {n.name: n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
            pools = {}
            for node in ast.walk(cls):
                if (isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)
                        and dotted(node.value.func).split(".")[-1] in ("ThreadPoolExecutor", "ProcessPoolExecutor")):
                    pools[dotted(node.targets[0])] = node.value
            for call in self.calls.values():
                if not (isinstance(call.func, ast.Attribute) and call.func.attr == "submit" and call.args
                        and cls == next((p for p in self.parents_of(call) if isinstance(p, ast.ClassDef)), None)):
                    continue
                arg = call.args[0]
                pool = pools.get(dotted(call.func.value))
                if not isinstance(arg, ast.Attribute) or dotted(arg.value) != "self" or pool is None:
                    continue
                target = methods.get(arg.attr)
                if target:
                    yield fact("callback", self.ref(call), [self.ref(target)], "executor-submit",
                               conditions=self.guards(call)[0], signature=self.guards(call)[1],
                               support=[self.ref(pool), self.ref(arg)],
                               consumer=self.scope(call) + ":submit", labels=[cls.name+"."+target.name],
                               reason="提交给执行器的回调，是否执行未知")


def dispatch(sources, doc):
    defs = doc["definitions"]
    modules = {k: PurePosixPath(v.get("file", "").replace("\\", "/")).as_posix()
               for k, v in doc["modules"].items() if v.get("status") == "analysed"}

    def definition(name):
        info = defs.get(name, {})
        file = modules.get(info.get("module"))
        if file in sources and info.get("kind") == "function":
            start, end = info["lines"]
            return dict(file=file, line=start, endLine=end)

    calls, constructors = [], defaultdict(list)
    methods = {key.rsplit(".", 1)[-1] for key, info in defs.items() if info.get("kind") == "function"}
    for owner, group in doc["calls"].items():
        file = modules.get(defs.get(owner, {}).get("module"))
        src = sources.get(file)
        if not src:
            continue
        for row in group:
            node = src.calls.get((row["line"], row["col"], *row["end"]))
            if not node:
                continue
            names = sorted(n for n in row["callees"] if definition(n))
            if not names:
                if (row.get("unresolved") and isinstance(node.func, ast.Attribute)
                        and node.func.attr in methods and not row["callees"]):
                    yield fact("call", src.ref(node), [], "dispatch", "unknown",
                               reason="接收对象未能解析，未按同名方法连线", partial=True,
                               consumer=src.scope(node) + ":" + dotted(node.func))
                continue
            calls.append((src, node, names, len(names) != len(row["callees"])))
            for name in names:
                if not name.endswith(".__init__"):
                    continue
                assignment = next((p for p in src.parents_of(node) if isinstance(p, (ast.Assign, ast.AnnAssign))), None)
                if not assignment:
                    continue
                target = assignment.targets[0] if isinstance(assignment, ast.Assign) else assignment.target
                slot = dotted(target)
                if not slot:
                    continue
                guards, guard_hash = src.guards(node)
                constructors[name.rsplit(".", 1)[0]].append((
                    (file, src.scope(node), slot), src.ref(node), guards, guard_hash))
    for src, node, names, partial in calls:
        refs = [definition(n) for n in names]
        labels = [n.removeprefix(defs[n]["module"] + ".") for n in names]
        conditions, key = src.guards(node)
        record = fact("call", src.ref(node), refs, "dispatch",
                      consumer=src.scope(node) + ":" + dotted(node.func), labels=labels,
                      conditions=conditions, signature=key, partial=partial, role=src.call_role(node),
                      reason="可能的调用目标，运行时选择未知")
        if isinstance(node.func, ast.Attribute):
            # Tie alternative constructors to the same variable and enclosing
            # scope. Classes with a coincidentally identical method do not count.
            receiver = dotted(node.func.value).split(".")[-1]
            bindings = [[r for r in constructors.get(n.rsplit(".", 1)[0], [])
                         if r[0][2].split(".")[-1] == receiver] for n in names]
            slots = set.intersection(*({r[0] for r in rows} for rows in bindings))
            if len(slots) == 1:
                chosen = [[r for r in rows if r[0] in slots] for rows in bindings]
                if all(len(rows) == 1 for rows in chosen):
                    rows = [items[0] for items in chosen]
                    record["support"] = [r[1] for r in rows]
                    record["guards"] = [r[2] for r in rows]
                    record["conditions"] = conditions + [g for r in rows for g in r[2]]
                    record["signature"] = signature([key] + [r[3] for r in rows])
                    record["assembled"] = (not partial and all(r[2] for r in rows)
                                           and len({r[3] for r in rows}) == len(rows))
        yield record


def analyze(files, configs):
    sources, warnings, results = {}, [], []
    for path, text in files.items():
        try:
            src = Source(path, text)
            sources[path] = src
            results.extend(src.filters())
            results.extend(src.callbacks())
        except (SyntaxError, ValueError, RecursionError):
            warnings.append("语法不完整，已跳过部分文件")
    try:
        from endpoint_evidence import endpoint_evidence
        if importlib.metadata.version("PyYAML") != "6.0.3":
            raise ImportError
        results.extend(endpoint_evidence(files, configs))
    except Exception:
        warnings.append("配置解析不可用")
    engine = False
    if sources:
        try:
            doc = pycg({f: files[f] for f in sources})
            results.extend(dispatch(sources, doc))
            engine = True
            if any(v.get("kind") == "source" and v.get("status") != "analysed" for v in doc["modules"].values()):
                warnings.append("部分模块未能解析")
        except (ImportError, importlib.metadata.PackageNotFoundError):
            warnings.append("未安装可选的 PyCG 1.0.0，沿用本地索引")
        except Exception:
            warnings.append("PyCG 批量解析失败，沿用本地索引")
    if len(results) > 12000:
        warnings.append("调用记录已达上限")
        results.sort(key=lambda r: r["kind"] == "call" and len(r["targets"]) < 2)
    findings = results[:12000]
    flow = None
    if engine:
        from decision_uses import enrich
        flow = enrich(sources, findings)
    return dict(pycg=engine, resultFlow=flow, warnings=sorted(set(warnings)), findings=findings)


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    payload = json.loads(sys.stdin.buffer.read())
    output = analyze(payload["files"], payload.get("configs", {}))
    sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode())
