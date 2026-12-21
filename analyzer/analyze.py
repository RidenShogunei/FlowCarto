"""Analyze captured Python source without importing the project."""

import ast
import json
import sys
from dataclasses import dataclass
from pathlib import Path, PurePosixPath


@dataclass
class Module:
    name: str
    path: str
    body: list[ast.stmt]


def parse_module(path: str, text: str) -> Module:
    parts = PurePosixPath(path).with_suffix("").parts
    package = ".".join(parts[:-1])
    name = package if parts[-1] == "__init__" and package else ".".join(parts)
    return Module(name, path, ast.parse(text, filename=path).body)


def parsed_source(path: str, text: str) -> Module | dict:
    try:
        return parse_module(path, text)
    except (SyntaxError, ValueError, RecursionError) as error:
        return {"file": path, "line": getattr(error, "lineno", None) or 1, "message": str(error)}


def analyze_parsed(sources, *, architecture_only, include_structure):
    from project_graph import ProjectMap
    from python_structure import discover

    modules = []
    issues = []
    for source in sources:
        (modules if isinstance(source, Module) else issues).append(source)
    mapping = ProjectMap(modules)
    if architecture_only:
        mapping.inventory()
        mapping.routes()
        mapping.calls()
        project = {
            "routes": sorted(mapping.starts),
            "nodes": [node for node in mapping.nodes.values() if node["kind"] == "route"],
            "edges": [],
            "notices": [],
        }
    else:
        project = mapping.build()
    result = {"files": len(modules) + len(issues), "project": project, "issues": issues}
    if architecture_only or include_structure:
        result["pythonStructure"] = discover(modules, mapping)
    return result


def analyze(files: dict[str, str], *, architecture_only=False, include_structure=True):
    return analyze_parsed((parsed_source(path, text) for path, text in sorted(files.items())),
                          architecture_only=architecture_only, include_structure=include_structure)


# JSON-only syntax snapshots. Never import a type specified by a cache file.
_AST_TYPES = {name: cls for name, cls in vars(ast).items()
              if isinstance(cls, type) and issubclass(cls, ast.AST) and cls.__name__ == name}


def _freeze(value):
    if isinstance(value, ast.AST):
        fields = value._fields + value._attributes
        return [type(value).__name__, *(_freeze(getattr(value, k, None)) for k in fields)]
    if isinstance(value, list):
        return ["list", *map(_freeze, value)]
    if isinstance(value, bytes):
        return ["bytes", value.hex()]
    if value is Ellipsis:
        return ["ellipsis"]
    if type(value) in (int, float, complex):
        return [type(value).__name__, str(value)]
    return value


def _thaw(value):
    if not isinstance(value, list):
        return value
    tag, *values = value
    if tag == "list":
        return list(map(_thaw, values))
    if tag == "bytes":
        return bytes.fromhex(values[0])
    if tag == "ellipsis":
        return Ellipsis
    if tag in ("int", "float", "complex"):
        return {"int": int, "float": float, "complex": complex}[tag](values[0])
    cls = _AST_TYPES[tag]
    fields = cls._fields + cls._attributes
    return cls(**dict(zip(fields, map(_thaw, values), strict=True)))


def incremental_architecture(files, cache):
    version = list(sys.version_info[:2])
    previous = cache.get("trees", {}) if cache.get("version") == version else {}
    parsed, trees, sources = [], {}, []
    for path, text in sorted(files.items()):
        if path in previous:
            try:
                item = previous[path]
                if "error" in item:
                    source = item["error"]
                else:
                    source = Module(item["name"], path, _thaw(item["tree"]))
            except (KeyError, TypeError, ValueError, RecursionError, IndexError):
                pass
            else:
                sources.append(source)
                trees[path] = item
                continue
        parsed.append(path)
        source = parsed_source(path, text)
        sources.append(source)
        try:
            trees[path] = ({"name": source.name, "tree": _freeze(source.body)}
                           if isinstance(source, Module) else {"error": source})
        except RecursionError:
            pass
    result = analyze_parsed(sources, architecture_only=True, include_structure=True)
    result.update(parsed=parsed, syntax={"version": version, "trees": trees})
    return result


def serve_architecture():
    sources: dict[str, Module | dict] = {}
    for line in sys.stdin.buffer:
        request = json.loads(line)
        if request["reset"]:
            sources.clear()
        for path in request["removed"]:
            sources.pop(path, None)
        for path, text in request["changed"].items():
            sources[path] = parsed_source(path, text)
        result = analyze_parsed((sources[path] for path in sorted(sources)),
                                architecture_only=True, include_structure=True)
        result["parsedFiles"] = len(request["changed"])
        print(json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    if sys.version_info < (3, 11):
        sys.exit("Python 3.11+ is required.")
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    if sys.argv[1:] == ["--architecture-server"]:
        serve_architecture()
    else:
        payload = json.load(sys.stdin.buffer)
        if payload.get("architectureOnly") and "syntax" in payload:
            result = incremental_architecture(payload["files"], payload["syntax"])
        else:
            result = analyze(payload["files"], architecture_only=payload.get("architectureOnly") is True,
                             include_structure=payload.get("includeStructure") is not False)
        print(json.dumps(result, ensure_ascii=True))
